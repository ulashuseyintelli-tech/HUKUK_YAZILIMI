/**
 * S40 — 11 iş türünün her biri GERÇEK Postgres üzerinde ayrı ayrı: ya gerekçeli tek atlama kaydı ya hata kuyruğu.
 *
 * Dayanak: talimat tercihi (26.12.2026); CASE_OPENED ve INTEREST_POLICY_ASSIGNED için owner kararı 27.12.2026, soru 41-A. Bütün veriler sentetiktir.
 */
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { buildCanonicalWriteEnvelopeV1 } from '../../../../common/canonical-write-envelope';
import { parseBackfillArgs, runBackfill, runRollback } from '../../../case/backfill/due-to-claimitem-backfill.core';
import { appendClaimItemContinuity } from '../../../claim-item/claim-item-lifecycle-contract';
import { ClaimItemWriteGateService } from '../../../claim-item/claim-item-write-gate.service';
import { ClaimItemWriterRouterService } from '../../../claim-item/claim-item-writer-router.service';
import { CLAIM_ITEM_HUMAN_WRITE_POLICY_REF } from '../../../claim-item/claim-item-writer-routes';
import { DomainEventIngestService } from '../../domain-event-ingest';
import { ActionHandlerService } from '../action-handler.service';
import { FactStoreService } from '../factstore.service';
import { OutboxService } from '../outbox.service';
import { TimelineService } from '../timeline.service';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('S40 atlama listesi kapısı: CI onaylı TEST_DATABASE_URL ister.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;
const platform = { kind: 'platform' } as const;

describeWithDisposableDb('S40 — olay ya tek etki ya gerekçeli atlama (gerçek Postgres)', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;
  let db: any;
  const ingest = new DomainEventIngestService();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    db = prisma;
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  const isci = (outbox = new OutboxService(db), istemci: any = db) => new ActionHandlerService(
    istemci, outbox, new TimelineService(db), new FactStoreService(db),
  );

  async function dosya() {
    const ek = randomUUID().slice(0, 8);
    const tenantId = `test-s40-${ek}`;
    await prisma.tenant.create({ data: { id: tenantId, name: `S40 ${ek}`, slug: tenantId } });
    const satir = await prisma.case.create({
      data: { tenantId, fileNumber: `TEST-S40-${ek}`, type: 'GENERAL_EXECUTION' },
    });
    return { tenantId, caseId: satir.id };
  }

  async function olayYaz(f: { tenantId: string; caseId: string }, eventType: string) {
    const eventId = randomUUID();
    await prisma.$transaction((tx) => ingest.appendInTransaction(tx, {
      header: {
        eventId, aggregateType: 'Case', aggregateId: f.caseId, eventType,
        occurredAt: new Date().toISOString(), occurredAtConfidence: 'SYSTEM_VERIFIED',
        actor: { type: 'HUMAN', userId: 's40-test' }, causedBy: randomUUID(), tenantId: f.tenantId,
      },
      payload: { tenantId: f.tenantId, caseId: f.caseId },
    } as any));
    return db.icrabotOutboxAction.findUniqueOrThrow({ where: { idempotencyKey: `evt:${eventId}` } });
  }

  const satirOku = (id: string) => db.icrabotOutboxAction.findUniqueOrThrow({ where: { id } });
  async function atlamaKayitlari(caseId: string, actionId: string) {
    const hepsi = await db.icrabotTimelineEntry.findMany({ where: { caseId, type: 'OUTCOME' } });
    return hepsi.filter((e: any) => e.body?.action_id === actionId);
  }

  async function atlandiginiDogrula(f: { tenantId: string; caseId: string }, action: any) {
    const sonuc = await isci().dispatch(action.id, platform);
    expect(sonuc.success).toBe(true);
    expect(await satirOku(action.id)).toMatchObject({ status: 'done', attemptCount: 1, lastError: null });
    const kayitlar = await atlamaKayitlari(f.caseId, action.id);
    expect(kayitlar).toHaveLength(1);
    expect(kayitlar[0]).toMatchObject({
      tenantId: f.tenantId, severity: 'info', source: 'system',
      body: { action_id: action.id, action_type: action.actionType, status: 'skipped', event_id: action.payload.eventId },
    });
    expect(kayitlar[0].body.reason.length).toBeGreaterThan(20);
    expect(kayitlar[0].body.effect_completed_at.length).toBeGreaterThan(20);
  }

  describe('atlanan türler: tek gerekçeli kayıt, satır tamamlanır', () => {
    it.each([
      'CLAIM_ITEM_CREATED', 'CLAIM_ITEM_UPDATED', 'CLAIM_ITEM_CANCELLED', 'CLAIM_ITEM_WAIVED', 'CLAIM_ITEM_ROLLED_BACK',
      'OVERPAYMENT_BLOCKED', 'OVERPAYMENT_RECORDED', 'PAYMENT_ALLOCATION_COMPLETED', 'CASE_OPENED', 'INTEREST_POLICY_ASSIGNED',
    ])('%s', async (tur) => {
      const f = await dosya();
      await atlandiginiDogrula(f, await olayYaz(f, tur));
    });
  });

  describe('kanıtlanamayan türler: hata kuyruğunda kalır, atlama kaydı yazılmaz', () => {
    it.each(['CLAIM_ITEM_COLLECTED'])('%s', async (tur) => {
      const f = await dosya();
      const action = await olayYaz(f, tur);
      const sonuc = await isci().dispatch(action.id, platform);
      expect(sonuc).toEqual(expect.objectContaining({ success: false, deadLettered: true, error: 'NO_REGISTERED_HANDLER' }));
      const satir = await satirOku(action.id);
      expect(satir.status).toBe('dead');
      expect(satir.lastError).toEqual(expect.objectContaining({ reasonCode: 'NO_REGISTERED_HANDLER' }));
      expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(0);
    });
  });

  it('gerçek kalem yazıcılarının ürettiği beş olay: iş etkisi satırda tamam, her olay tek atlama kaydıyla kapanır', async () => {
    const f = await dosya();
    const yazici = new ClaimItemWriterRouterService(db, new ClaimItemWriteGateService(db), ingest);
    const kalem = async () => {
      const due = await prisma.due.create({
        data: { caseId: f.caseId, type: 'PRINCIPAL', amount: 100, dueDate: new Date('2026-01-01T00:00:00Z'), currency: 'TRY' },
      });
      const ortak = {
        route: 'DUE_BRIDGE' as const, tenantId: f.tenantId, caseId: f.caseId, sourceId: due.id,
        initiatedByUserId: 'requester-1', currency: 'TRY',
      };
      const item = await yazici.createSystemClaimItem<any>({
        ...ortak,
        data: {
          tenantId: f.tenantId, caseId: f.caseId, itemType: 'PRINCIPAL', originalAmount: 100, demandedAmount: 100,
          collectedAmount: 0, amount: 100, currency: 'TRY', liableDebtorIds: [], metadata: { dueSync: { sourceDueId: due.id } },
        },
      });
      return { ortak, id: item.id as string };
    };
    const a = await kalem();
    await yazici.updateSystemClaimItem({ ...a.ortak, claimItemId: a.id, data: { description: 'sentetik' } });
    await yazici.cancelSystemClaimItem({ ...a.ortak, claimItemId: a.id });
    const b = await kalem();
    // Feragat yalnız büro onayının uygulama yolundan yazılır; burada o yolun ortak yazım + süreklilik sözleşmesi koşar.
    await prisma.$transaction(async (tx) => {
      const before = await tx.claimItem.findUniqueOrThrow({ where: { id: b.id } });
      const after = await tx.claimItem.update({ where: { id: b.id }, data: { status: 'WAIVED' } });
      const an = new Date().toISOString();
      await appendClaimItemContinuity({
        tx, domainEventIngest: ingest, operation: 'UPDATE', before: before as any, after: after as any,
        envelope: buildCanonicalWriteEnvelopeV1({
          tenantId: f.tenantId, caseId: f.caseId, target: { aggregateType: 'ClaimItem' as const, aggregateId: b.id },
          actor: { type: 'HUMAN', userId: 'approver-1' }, correlationId: `s40:${b.id}`, idempotencyKey: `s40-waive:${b.id}`,
          occurredAt: an, effectiveAt: an,
          source: { sourceType: 'USER_COMMAND', sourceId: b.id, evidenceRefs: [`claim-item:${b.id}`] },
          authority: { policyRef: CLAIM_ITEM_HUMAN_WRITE_POLICY_REF }, currency: 'TRY',
        }) as any,
        auditAction: 'CLAIM_ITEM_HIGH_IMPACT_UPDATE_APPLIED', auditUserId: 'approver-1',
        auditSource: 'USER_HIGH_IMPACT_CHANGE_REQUEST', approvalRequired: true,
      });
    });

    const g = await dosya();
    await prisma.due.create({
      data: { caseId: g.caseId, type: 'PRINCIPAL', amount: 100, dueDate: new Date('2026-01-01T00:00:00Z'), currency: 'TRY' },
    });
    const uygulama = await runBackfill(db, parseBackfillArgs(['--apply', '--tenant', g.tenantId]), { now: () => new Date(), domainEventIngest: ingest });
    await runRollback(db, parseBackfillArgs(['--rollback', uygulama.runId, '--apply']), { now: () => new Date(), domainEventIngest: ingest });

    expect((await prisma.claimItem.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('CANCELLED');
    expect((await prisma.claimItem.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('WAIVED');
    expect(await prisma.claimItem.count({ where: { caseId: g.caseId } })).toBe(0);

    const satirlar = await db.icrabotOutboxAction.findMany({ where: { caseId: { in: [f.caseId, g.caseId] } } });
    expect(new Set(satirlar.map((s: any) => s.actionType.split(':')[1]))).toEqual(new Set([
      'CLAIM_ITEM_CREATED', 'CLAIM_ITEM_UPDATED', 'CLAIM_ITEM_CANCELLED', 'CLAIM_ITEM_WAIVED', 'CLAIM_ITEM_ROLLED_BACK',
    ]));
    for (const satir of satirlar) await atlandiginiDogrula(satir.caseId === f.caseId ? f : g, satir);
  });

  it('çift teslim: ikinci dispatch kayıt çoğaltmaz', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
    await isci().dispatch(action.id, platform);
    const ikinci = await isci().dispatch(action.id, platform);
    expect(ikinci).toEqual(expect.objectContaining({ success: false, skipped: true }));
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(1);
  });

  it('eşzamanlı teslim: sekiz işçiden yalnız biri kapatır, tek kayıt', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_UPDATED');
    const sonuclar = await Promise.all(Array.from({ length: 8 }, () => isci().dispatch(action.id, platform)));
    expect(sonuclar.filter((s) => s.success)).toHaveLength(1);
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(1);
    expect(await satirOku(action.id)).toMatchObject({ status: 'done', attemptCount: 1 });
  });

  it('satır sonradan yeniden kuyruğa alınırsa ikinci kayıt yazılmaz, satır yine kapanır', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'OVERPAYMENT_RECORDED');
    await isci().dispatch(action.id, platform);
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { status: 'failed', nextRetryAt: new Date(0) } });
    const sonuc = await isci().dispatch(action.id, platform);
    expect(sonuc.success).toBe(true);
    expect((await satirOku(action.id)).status).toBe('done');
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(1);
  });

  it('satır işlem sırasında başkasınca geri alınmışsa kayıt da yazılmaz (ikisi tek işlem)', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
    // claim alınmadan (status pending) tamamlama denemesi: ne kayıt yazılır ne durum değişir.
    await expect((new OutboxService(db) as any).completePredefinedSkip({
      actionId: action.id, caseId: f.caseId, tenantId: f.tenantId, runId: null, actionType: action.actionType,
      eventId: action.payload.eventId,
      skip: { actionType: action.actionType, reason: 'x', effectCompletedAt: 'y' },
    })).resolves.toBe('CLAIM_LOST');
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(0);
    expect((await satirOku(action.id)).status).toBe('pending');
  });

  describe('geç kalan işçi: satırı başka işçi kapattıktan sonra durum yazmaz', () => {
    /** Bu işçinin claim'i bayat sayılıp geri alınır, ikinci işçi satırı gerekçeli atlamayla kapatır. */
    async function digerIsciKapatir(actionId: string) {
      await new OutboxService(db).recoverStaleProcessingActions(new Date(Date.now() + 3_600_000));
      expect((await isci().dispatch(actionId, platform)).success).toBe(true);
    }
    // 6: bayat claim geri alma ve kapanışla birlikte deneme sınırına ulaşan satır (önceden `dead` oluyordu).
    const baslat = async (attemptCount: number) => {
      const f = await dosya();
      const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
      await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { attemptCount } });
      return { f, action };
    };
    async function kapaliKaldiginiDogrula(caseId: string, actionId: string, attemptCount: number, sonuc: any) {
      expect(await satirOku(actionId)).toMatchObject({ status: 'done', attemptCount: attemptCount + 2, lastError: null, nextRetryAt: null });
      expect(await atlamaKayitlari(caseId, actionId)).toHaveLength(1);
      expect(sonuc).toEqual(expect.objectContaining({ success: false, skipped: true }));
      expect(sonuc.retryScheduled).toBeUndefined();
      expect(sonuc.deadLettered).toBeUndefined();
    }

    it.each([0, 6])('claim kaybı (önceki deneme %s)', async (n) => {
      const { f, action } = await baslat(n);
      class GecKalan extends OutboxService {
        override async completePredefinedSkip(p: any) {
          await digerIsciKapatir(action.id);
          return super.completePredefinedSkip(p);
        }
      }
      await kapaliKaldiginiDogrula(f.caseId, action.id, n, await isci(new GecKalan(db)).dispatch(action.id, platform));
    });

    it.each([0, 6])('atlama yazımında gerçek hata (önceki deneme %s)', async (n) => {
      const { f, action } = await baslat(n);
      class Hatali extends OutboxService {
        override async completePredefinedSkip(): Promise<never> {
          await digerIsciKapatir(action.id);
          throw new Error('sentetik bağlantı hatası');
        }
      }
      await kapaliKaldiginiDogrula(f.caseId, action.id, n, await isci(new Hatali(db)).dispatch(action.id, platform));
    });

    it.each([0, 6])('dosya sahipliği sorgusunda hata (önceki deneme %s)', async (n) => {
      const { f, action } = await baslat(n);
      const istemci = {
        icrabotOutboxAction: db.icrabotOutboxAction,
        case: { findUnique: async () => { await digerIsciKapatir(action.id); throw new Error('sentetik bağlantı hatası'); } },
      };
      await kapaliKaldiginiDogrula(f.caseId, action.id, n, await isci(undefined, istemci).dispatch(action.id, platform));
    });
  });

  it.each([[0, 'failed'], [7, 'dead']])('satır hâlâ bu işçideyken hata: deneme sayılır, durum yazılır (%s -> %s)', async (n, durum) => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { attemptCount: n } });
    class Hatali extends OutboxService {
      override async completePredefinedSkip(): Promise<never> { throw new Error('sentetik bağlantı hatası'); }
    }
    const sonuc = await isci(new Hatali(db)).dispatch(action.id, platform);
    expect(sonuc).toEqual(expect.objectContaining({ success: false, retryScheduled: durum === 'failed', deadLettered: durum === 'dead' }));
    expect(await satirOku(action.id)).toMatchObject({
      status: durum, attemptCount: Number(n) + 1, lastError: { error: 'sentetik bağlantı hatası' },
    });
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(0);
  });

  it('eski hata kuyruğu satırı elle yeniden denenirse atlama kaydıyla kapanır', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { status: 'dead', lastError: { error: 'NO_REGISTERED_HANDLER' } } });
    expect(await isci().dispatch(action.id, platform)).toEqual(expect.objectContaining({ success: false, skipped: true }));
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { status: 'pending', attemptCount: 0, lastError: null } });
    await atlandiginiDogrula(f, action);
  });

  it.each([
    ['olay kimliği yok', (p: any) => ({ ...p, eventId: undefined })],
    ['olay kimliği uydurma', (p: any) => ({ ...p, eventId: randomUUID() })],
  ])('kaynak olay kanıtı yoksa (%s) atlanmaz, hata kuyruğuna düşer', async (_ad, boz) => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
    const payload = JSON.parse(JSON.stringify(boz(action.payload)));
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { payload } });
    const sonuc = await isci().dispatch(action.id, platform);
    expect(sonuc).toEqual(expect.objectContaining({ deadLettered: true, error: 'SKIP_SOURCE_EVENT_NOT_FOUND' }));
    expect((await satirOku(action.id)).status).toBe('dead');
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(0);
  });

  it('kaynak olayın türü farklıysa atlanmaz', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'CASE_OPENED');
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { actionType: 'EVENT_PUBLISHED:CLAIM_ITEM_CREATED' } });
    expect((await isci().dispatch(action.id, platform)).error).toBe('SKIP_SOURCE_EVENT_NOT_FOUND');
  });

  it('dosya başka büroya aitse atlama kaydı yazılmaz', async () => {
    const f = await dosya();
    const diger = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED');
    await db.icrabotOutboxAction.update({ where: { id: action.id }, data: { tenantId: diger.tenantId } });
    expect((await isci().dispatch(action.id, platform)).error).toBe('TENANT_MISMATCH');
    expect(await atlamaKayitlari(f.caseId, action.id)).toHaveLength(0);
  });

  it('listede olmayan yeni tür hata kuyruğuna düşer', async () => {
    const f = await dosya();
    const action = await olayYaz(f, 'CLAIM_ITEM_CREATED_V2');
    expect((await isci().dispatch(action.id, platform)).error).toBe('NO_REGISTERED_HANDLER');
    expect((await satirOku(action.id)).status).toBe('dead');
  });
});
