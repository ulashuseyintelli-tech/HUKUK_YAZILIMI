/**
 * S40 — önceden tanımlı, gerekçeli atlama listesi (saf birim).
 *
 * Dayanak: talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
 * Kural: her olay ya tek etki ya önceden tanımlı gerekçeli atlama; listede olmayan tür hata kuyruğunda kalır.
 * İşleyici eksikliği geçerli atlama DEĞİLDİR.
 */
import { ActionHandlerService } from '../action-handler.service';
import { PREDEFINED_OUTBOX_SKIPS, resolvePredefinedOutboxSkip } from '../outbox-predefined-skips';

const ATLANAN = [
  'CLAIM_ITEM_CREATED',
  'CLAIM_ITEM_UPDATED',
  'CLAIM_ITEM_CANCELLED',
  'CLAIM_ITEM_WAIVED',
  'CLAIM_ITEM_ROLLED_BACK',
  'OVERPAYMENT_BLOCKED',
  'OVERPAYMENT_RECORDED',
  'PAYMENT_ALLOCATION_COMPLETED',
] as const;
/** Etkisinin başka yerde tamamlandığı koddan kanıtlanamayan türler: listede YOK, hata kuyruğunda kalır. */
const KANITLANAMAYAN = ['CASE_OPENED', 'INTEREST_POLICY_ASSIGNED', 'CLAIM_ITEM_COLLECTED'] as const;
const ISLEYICILI = ['PAYMENT_RECEIVED', 'PAYMENT_REVERSED', 'SERVICE_OCCURRENCE_RECORDED'] as const;

const platform = { kind: 'platform' } as const;

function kur(actionType: string, secenek: { caseTenant?: string; claimed?: boolean; completeError?: Error; sourceMissing?: boolean } = {}) {
  const row = {
    id: 'a1', caseId: 'case-1', tenantId: 'tenant-1', runId: null, actionType, idempotencyKey: 'evt:e1',
    payload: { eventId: 'e1' }, status: 'pending', attemptCount: 0, lastError: null, nextRetryAt: null,
  };
  const prisma: any = {
    icrabotOutboxAction: { findUnique: jest.fn(async () => row) },
    case: { findUnique: jest.fn(async () => ({ id: 'case-1', tenantId: secenek.caseTenant ?? 'tenant-1' })) },
  };
  const outbox: any = {
    claimForProcessing: jest.fn(async () => secenek.claimed ?? true),
    markDeadLetter: jest.fn(async () => undefined),
    markDone: jest.fn(async () => undefined),
    markFailed: jest.fn(async () => ({ status: 'failed', attemptCount: 1, nextRetryAt: new Date() })),
    completePredefinedSkip: jest.fn(async () => {
      if (secenek.completeError) throw secenek.completeError;
      return secenek.sourceMissing ? 'SOURCE_EVENT_NOT_FOUND' : 'COMPLETED';
    }),
  };
  const timeline: any = { addEntry: jest.fn() };
  const factStore: any = { write: jest.fn() };
  return { svc: new ActionHandlerService(prisma, outbox, timeline, factStore), outbox, timeline, factStore };
}

describe('S40 — atlama listesi kapalıdır ve gerekçelidir', () => {
  it('liste tam olarak kanıtlanan türlerden oluşur', () => {
    expect(PREDEFINED_OUTBOX_SKIPS.map((s) => s.actionType).sort()).toEqual(
      ATLANAN.map((t) => `EVENT_PUBLISHED:${t}`).sort(),
    );
  });

  it('her kayıt gerekçe ve etkinin tamamlandığı yeri taşır; liste çalışırken değiştirilemez', () => {
    for (const skip of PREDEFINED_OUTBOX_SKIPS) {
      expect(skip.reason.trim().length).toBeGreaterThan(20);
      expect(skip.effectCompletedAt.trim().length).toBeGreaterThan(20);
      expect(Object.isFrozen(skip)).toBe(true);
    }
    expect(Object.isFrozen(PREDEFINED_OUTBOX_SKIPS)).toBe(true);
  });

  it.each([...KANITLANAMAYAN, ...ISLEYICILI])('%s atlama listesinde değildir', (tur) => {
    expect(resolvePredefinedOutboxSkip(`EVENT_PUBLISHED:${tur}`)).toBeNull();
  });

  it.each(['CLAIM_ITEM_CREATED', 'event_published:claim_item_created', 'EVENT_PUBLISHED:CLAIM_ITEM_CREATED ',
    'EVENT_PUBLISHED:CLAIM_ITEM_CREATED_V2', 'EVENT_PUBLISHED:', '', '__proto__', 'constructor', 'toString'])(
    'benzer ya da bozuk ad "%s" atlanmaz (tam eşleşme)', (ad) => {
      expect(resolvePredefinedOutboxSkip(ad)).toBeNull();
    });
});

describe('S40 — dispatch', () => {
  it.each(ATLANAN)('%s: gerekçeli atlama ile kapanır; hata kuyruğuna düşmez', async (tur) => {
    const { svc, outbox, factStore } = kur(`EVENT_PUBLISHED:${tur}`);
    const sonuc = await svc.dispatch('a1', platform);
    expect(sonuc.success).toBe(true);
    expect(sonuc.predefinedSkip?.reason).toBe(resolvePredefinedOutboxSkip(`EVENT_PUBLISHED:${tur}`)?.reason);
    expect(outbox.completePredefinedSkip).toHaveBeenCalledTimes(1);
    expect(outbox.markDeadLetter).not.toHaveBeenCalled();
    expect(outbox.markDone).not.toHaveBeenCalled();
    expect(factStore.write).not.toHaveBeenCalled();
  });

  it.each(KANITLANAMAYAN)('%s: kanıtlanamadığı için NO_REGISTERED_HANDLER ile hata kuyruğunda kalır', async (tur) => {
    const { svc, outbox } = kur(`EVENT_PUBLISHED:${tur}`);
    const sonuc = await svc.dispatch('a1', platform);
    expect(sonuc).toEqual(expect.objectContaining({ success: false, deadLettered: true, error: 'NO_REGISTERED_HANDLER' }));
    expect(sonuc.predefinedSkip).toBeUndefined();
    expect(outbox.completePredefinedSkip).not.toHaveBeenCalled();
  });

  it('kayıtlı işleyici her zaman önceliklidir: işleyici varsa atlama uygulanmaz', async () => {
    const { svc, outbox } = kur('EVENT_PUBLISHED:CLAIM_ITEM_CREATED');
    const isleyici = jest.fn(async () => ({ ok: true }));
    svc.register('EVENT_PUBLISHED:CLAIM_ITEM_CREATED', isleyici);
    await svc.dispatch('a1', platform);
    expect(isleyici).toHaveBeenCalledTimes(1);
    expect(outbox.completePredefinedSkip).not.toHaveBeenCalled();
  });

  it('dosya başka büroya aitse atlama yazılmaz, TENANT_MISMATCH korunur', async () => {
    const { svc, outbox } = kur('EVENT_PUBLISHED:CLAIM_ITEM_CREATED', { caseTenant: 'tenant-2' });
    const sonuc = await svc.dispatch('a1', platform);
    expect(sonuc).toEqual(expect.objectContaining({ success: false, deadLettered: true, error: 'TENANT_MISMATCH' }));
    expect(outbox.completePredefinedSkip).not.toHaveBeenCalled();
  });

  it('çağıran başka bürodansa satır bulunamaz ve hiçbir şey yazılmaz', async () => {
    const { svc, outbox } = kur('EVENT_PUBLISHED:CLAIM_ITEM_CREATED');
    const sonuc = await svc.dispatch('a1', { kind: 'tenant', tenantId: 'tenant-2' });
    expect(sonuc.error).toBe('Action not found: a1');
    expect(outbox.claimForProcessing).not.toHaveBeenCalled();
  });

  it('claim başka işçideyse atlama kaydı yazılmaz', async () => {
    const { svc, outbox } = kur('EVENT_PUBLISHED:CLAIM_ITEM_CREATED', { claimed: false });
    const sonuc = await svc.dispatch('a1', platform);
    expect(sonuc).toEqual(expect.objectContaining({ success: false, skipped: true }));
    expect(outbox.completePredefinedSkip).not.toHaveBeenCalled();
  });

  it('atlama kaydı yazılamazsa sessizce tamamlandı sayılmaz; yeniden denenir', async () => {
    const { svc, outbox } = kur('EVENT_PUBLISHED:CLAIM_ITEM_CREATED', { completeError: new Error('db yok') });
    const sonuc = await svc.dispatch('a1', platform);
    expect(sonuc).toEqual(expect.objectContaining({ success: false, retryScheduled: true, deadLettered: false }));
    expect(outbox.markFailed).toHaveBeenCalledTimes(1);
  });

  it('kaynak olay kaydı yoksa etki kanıtsızdır: hata kuyruğuna düşer', async () => {
    const { svc, outbox } = kur('EVENT_PUBLISHED:CLAIM_ITEM_CREATED', { sourceMissing: true });
    const sonuc = await svc.dispatch('a1', platform);
    expect(sonuc).toEqual(expect.objectContaining({ success: false, deadLettered: true, error: 'SKIP_SOURCE_EVENT_NOT_FOUND' }));
    expect(outbox.markDeadLetter).toHaveBeenCalledWith('a1', expect.objectContaining({ reasonCode: 'SKIP_SOURCE_EVENT_NOT_FOUND' }));
  });
});
