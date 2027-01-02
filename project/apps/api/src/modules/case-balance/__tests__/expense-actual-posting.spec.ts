/**
 * C1-B05-B — TYPED EXPENSE_ACTUAL posting komutu (unit).
 * Owner kabulleri: generic DEBIT/adjust/reversal ASLA typed sınıflandırma + intent üretmez;
 * yalnız postExpenseActual üretir; intent AYNI tx'te QUEUED doğar; dispatch commit SONRASI
 * best-effort'tur ve POSTED sonucu asla bozamaz; alıcı belirsizse gönderim YOK; POL-4 raw ID yok.
 */
import { Prisma } from '@prisma/client';
import { CaseBalanceService } from '../case-balance.service';
import { withFakeFinance } from '../../../../test/finance-access-tx';
import { withOwnerReads } from './owner-reads.fixture';

const D = (value: number | string) => new Prisma.Decimal(value);
const CREATED_AT = new Date('2026-08-09T10:00:00.000Z');

function buildHarness(options: {
  balance?: Prisma.Decimal;
  currency?: string;
  caseClients?: Array<{ clientId: string }>;
  caseClientId?: string | null;
  existingPosting?: { id: string } | null;
} = {}) {
  const balance = {
    id: 'case-balance-1',
    tenantId: 'tenant-1',
    caseId: 'case-1',
    balance: options.balance ?? D(1000),
    currency: options.currency ?? 'TRY',
    lowThreshold: D(500),
  };
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    balanceLedger: {
      findFirst: jest.fn().mockResolvedValue(options.existingPosting ?? null),
      create: jest.fn().mockResolvedValue({
        id: 'bl-actual-1',
        tenantId: 'tenant-1',
        caseBalanceId: balance.id,
        type: 'DEBIT',
        amount: D(-250),
        currency: options.currency ?? 'TRY',
        source: 'expense_actual:pk-1',
        sourceId: 'pk-1',
        createdById: 'user-1',
        createdAt: CREATED_AT,
      }),
    },
    client: { findFirstOrThrow: jest.fn().mockResolvedValue({ displayName: 'Deneme Müvekkil', name: null, email: 'muvekkil@local.test', isActive: true, contacts: [] }) },
    caseBalance: { update: jest.fn().mockResolvedValue({ balance: D(750), lowThreshold: D(500) }) },
  };
  const prisma = {
    case: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'case-1',
        clientId: options.caseClientId === undefined ? 'client-1' : options.caseClientId,
        fileNumber: '2026/77',
        executionFileNumber: '2026/900',
        caseClients: options.caseClients ?? [],
      }),
    },
    caseBalance: { findUnique: jest.fn().mockResolvedValue(balance), create: jest.fn() },
    office: { findFirst: jest.fn().mockResolvedValue({ name: 'TELLİ HUKUK', phone: '0212 000 00 00' }) },
    $transaction: jest.fn().mockImplementation(async (cb: (txArg: any) => Promise<unknown>) => cb(tx)),
  };
  const journalWriter = {
    write: jest.fn().mockResolvedValue({ ok: true, output: { status: 'CREATED', journalEntryId: 'j1', idempotencyKey: 'k', sourceVersion: 'v', lineCount: 2 } }),
  };
  const clientNotification = {
    enqueueEmailIntentInTransaction: jest.fn().mockResolvedValue({ notificationId: 'intent-1', created: true }),
  };
  const dispatcher = {
    dispatchQueuedIntent: jest.fn().mockResolvedValue({ status: 'sent', notificationId: 'intent-1', dedupeKey: 'x' }),
  };
  Object.assign(tx, { user:{findFirst:jest.fn().mockResolvedValue({lawyer:{tenantId:'tenant-1',isActive:true,lawyerRank:'PARTNER'},staffMember:null})}, case: prisma.case });
  Object.assign(tx.caseBalance,{updateMany:jest.fn().mockResolvedValue({count:1}),findUniqueOrThrow:jest.fn().mockResolvedValue({balance:D(960),lowThreshold:D(500)})});
  Object.assign(tx.caseBalance, { findUnique: prisma.caseBalance.findUnique, create: prisma.caseBalance.create });
  withOwnerReads(tx);
  withFakeFinance(tx, { tenantId: 'tenant-1', views: { 'user-1': ['client-1'], 'user-2': ['client-1'] } }, [{ id: 'case-1', tenantId: 'tenant-1', clientId: 'client-1' }]);
  const service = new CaseBalanceService(prisma as never, journalWriter as never, clientNotification as never, dispatcher as never);
  return { balance, tx, prisma, journalWriter, clientNotification, dispatcher, service };
}

const dto = { currency: 'TRY', amount: 250, postingKey: 'pk-1', description: 'Bilirkişi ücreti' };

describe('C1-B05-B postExpenseActual — typed posting + QUEUED intent', () => {
  it('H07 native USD posting keeps ledger/journal and notification currency consistent without conversion', async () => {
    const { service, tx, clientNotification } = buildHarness({ currency: 'USD' });
    await service.postExpenseActual('tenant-1', 'case-1', { ...dto, currency: 'USD' }, 'user-1');
    expect(tx.balanceLedger.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ currency: 'USD', amount: -250 }) }));
    expect(clientNotification.enqueueEmailIntentInTransaction).toHaveBeenCalledWith(tx, 'tenant-1', 'user-1', expect.objectContaining({ tokens: expect.objectContaining({ currency: 'USD' }) }));
  });
  it('happy path: ledger TYPED (entryKind+postingKey+source prefix) + intent AYNI tx + dispatch commit SONRASI', async () => {
    const { tx, clientNotification, dispatcher, journalWriter, service } = buildHarness();

    const result = await service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1');

    // Typed sınıflandırma yazım anında (owner outcome-1)
    expect(tx.balanceLedger.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        type: 'DEBIT',
        entryKind: 'EXPENSE_ACTUAL',
        postingKey: 'pk-1',
        source: 'expense_actual:pk-1',
        amount: -250,
      }),
    }));
    // Journal aynı tx'te (mevcut DEBIT yolu)
    expect(journalWriter.write).toHaveBeenCalledTimes(1);
    // Intent AYNI tx nesnesiyle enqueue edildi (outcome-4) — tx parametresi birebir aynı obje
    expect(clientNotification.enqueueEmailIntentInTransaction).toHaveBeenCalledWith(
      tx, 'tenant-1', 'user-1',
      expect.objectContaining({
        clientId: 'client-1',
        caseId: 'case-1',
        type: 'MASRAF_GERCEKLESEN',
        templateCode: 'EXPENSE_ACTUAL_POSTED',
        dedupeKey: 'EXPENSE_ACTUAL_POSTED:BalanceLedger:bl-actual-1:1',
      }),
    );
    // Dispatch commit sonrası (outcome-5) — intent id ile
    expect(dispatcher.dispatchQueuedIntent).toHaveBeenCalledWith('tenant-1', 'user-1', 'intent-1');
    expect(result).toEqual(expect.objectContaining({
      success: true,
      alreadyPosted: false,
      ledgerId: 'bl-actual-1',
      notification: expect.objectContaining({ outcome: 'QUEUED_AND_DISPATCHED', dispatchStatus: 'sent' }),
    }));
  });

  it('POL-4: token seti yalnız insan-okur alanlar — raw iç ID (case/client/ledger id) İÇERMEZ, tutar tr-TR', async () => {
    const { clientNotification, service } = buildHarness();
    await service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1');
    const tokens = clientNotification.enqueueEmailIntentInTransaction.mock.calls[0][3].tokens as Record<string, string>;
    const values = Object.values(tokens).join(' ');
    expect(values).not.toContain('case-1');
    expect(values).not.toContain('client-1');
    expect(values).not.toContain('bl-actual-1');
    expect(tokens.caseFileNumber).toBe('2026/77'); // insan-okur dosya referansı
    expect(tokens.amount).toBe('250,00'); // tr-TR
    expect(tokens.officeName).toBe('TELLİ HUKUK');
  });

  it('S12: ortak dosyada yalnız seçilen müvekkile hazırlanır, gönderim denenmez (broadcast yasak)', async () => {
    const { tx, clientNotification, dispatcher, service } = buildHarness({
      caseClients: [{ clientId: 'client-A' }, { clientId: 'client-B' }],
      caseClientId: null,
    });
    // Karar 20: ortak dosyada gider müvekkilin kendi avansından yazılır.
    (tx.balanceLedger as any).findMany.mockResolvedValue([
      { id: 'bl-a', type: 'CREDIT', amount: D(1000), currency: 'TRY', source: 'manual', sourceId: null, postingKey: null, owners: [{ clientId: 'client-A' }] },
    ]);
    // Soru 11-B: ortak dosyada bakiye, satır kilitliyken hareketlerle birlikte yeniden okunur.
    (tx.caseBalance as any).findFirst = jest.fn().mockResolvedValue({ id: 'bal-1', balance: D(1000), currency: 'TRY' });
    // FINAL R04 K2-A: müvekkil seçilmeden yazılmaz; seçilince yazılır.
    await expect(service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1')).rejects.toMatchObject({ response: { code: 'ADVANCE_CLIENT_REQUIRED' } });
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
    const result = await service.postExpenseActual('tenant-1', 'case-1', { ...dto, clientId: 'client-A' }, 'user-1');
    expect(tx.balanceLedger.create).toHaveBeenCalledTimes(1); // finansal kayıt POSTED
    expect(clientNotification.enqueueEmailIntentInTransaction.mock.calls.map((call: any[]) => call[3].clientId)).toEqual(['client-A']);
    expect(dispatcher.dispatchQueuedIntent).not.toHaveBeenCalled();
    expect(result.notification).toEqual({ outcome: 'PREPARED_NOT_SENT', notificationId: 'intent-1' });
  });

  it('CaseClient tekil ve Case.clientId AYNI müvekkil → tek aday, intent üretilir', async () => {
    const { clientNotification, service } = buildHarness({ caseClients: [{ clientId: 'client-1' }], caseClientId: 'client-1' });
    await service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1');
    expect(clientNotification.enqueueEmailIntentInTransaction).toHaveBeenCalledTimes(1);
  });

  // Yazılmış satır: içerik karşılaştırması bu alanlara bakar (R06b).
  const POSTED = { id: 'bl-existing', caseBalanceId: 'case-balance-1', type: 'DEBIT', currency: 'TRY', entryKind: 'EXPENSE_ACTUAL', amount: D(-250), description: dto.description };

  it.each([['tutar', { amount: D(-251) }], ['açıklama', { description: 'Başka' }], ['dosya', { caseBalanceId: 'baska' }], ['para birimi', { currency: 'USD' }], ['tür', { entryKind: null }]])(
    'aynı postingKey farklı %s → 409; yeni ledger/intent/mail YOK', async (_ad, over) => {
      const { tx, clientNotification, dispatcher, service } = buildHarness({ existingPosting: { ...POSTED, ...over } });
      await expect(service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1')).rejects.toMatchObject({ status: 409, response: { code: 'EXPENSE_ACTUAL_KEY_CONFLICT' } });
      expect(tx.balanceLedger.create).not.toHaveBeenCalled();
      expect(clientNotification.enqueueEmailIntentInTransaction).not.toHaveBeenCalled();
      expect(dispatcher.dispatchQueuedIntent).not.toHaveBeenCalled();
    });

  it('aynı postingKey replay → alreadyPosted; yeni ledger/intent/mail YOK', async () => {
    const { tx, clientNotification, dispatcher, service } = buildHarness({ existingPosting: POSTED });
    const result = await service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1');
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
    expect(clientNotification.enqueueEmailIntentInTransaction).not.toHaveBeenCalled();
    expect(dispatcher.dispatchQueuedIntent).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({
      alreadyPosted: true,
      ledgerId: 'bl-existing',
      notification: { outcome: 'ALREADY_POSTED_NO_NEW_INTENT' },
    }));
  });

  it('dispatch fırlatsa bile POSTED sonuç sağlam döner (outcome-6; mail finansal kaydı bozamaz)', async () => {
    const { dispatcher, service } = buildHarness();
    dispatcher.dispatchQueuedIntent.mockRejectedValue(new Error('provider infra down'));
    const result = await service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1');
    expect(result.success).toBe(true);
    expect(result.notification).toEqual({ outcome: 'QUEUED', notificationId: 'intent-1' });
  });

  it('geçersiz tutar / postingKey → reddedilir, tx AÇILMAZ', async () => {
    const { prisma, service } = buildHarness();
    await expect(service.postExpenseActual('tenant-1', 'case-1', { currency: 'TRY', amount: 0, postingKey: 'pk' }, 'u')).rejects.toThrow('Geçersiz tutar');
    await expect(service.postExpenseActual('tenant-1', 'case-1', { currency: 'TRY', amount: -5, postingKey: 'pk' }, 'u')).rejects.toThrow('Geçersiz tutar');
    await expect(service.postExpenseActual('tenant-1', 'case-1', { currency: 'TRY', amount: 10.005, postingKey: 'pk' }, 'u')).rejects.toThrow('en çok iki ondalık');
    await expect(service.postExpenseActual('tenant-1', 'case-1', { currency: 'TRY', amount: 10, postingKey: 'kötü anahtar!' }, 'u')).rejects.toThrow('Geçersiz postingKey');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('yetersiz bakiye → debit() ile birebir aynı red (politika icat edilmez)', async () => {
    const { service } = buildHarness({ balance: D(100) });
    // FINAL-R04: tutarlar Türkçe biçimde yazılır ("1750.5 TRY" değil).
    await expect(service.postExpenseActual('tenant-1', 'case-1', { ...dto, amount: 1750.5 }, 'user-1')).rejects.toThrow('Yetersiz bakiye. Mevcut: 100,00 TL, Gerekli: 1.750,50 TL');
  });

  // F07 R03 PR-8 (8.2): okuma ile yazım arasında bakiye değişirse (ör. satır kilidiyle çalışan ödeme ters kaydı)
  // düşüm koşullu yazımda reddedilir; bakiye eksiye inmez. Koşul, debit() ile birebir aynıdır.
  it('F07 PR-8: düşüm KOŞULLU yazılır (balance gte tutar); koşulsuz update çağrılmaz', async () => {
    const { tx, service } = buildHarness();
    await expect(service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1')).resolves.toMatchObject({ success: true, alreadyPosted: false, newBalance: 960 });
    expect(tx.caseBalance.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.caseBalance.updateMany).toHaveBeenCalledWith({
      where: { id: 'case-balance-1', tenantId: 'tenant-1', currency: 'TRY', balance: { gte: 250 } },
      data: { balance: { decrement: 250 } },
    });
    expect(tx.caseBalance.update).not.toHaveBeenCalled();
  });

  it('F07 PR-8: okuma sonrası bakiye düştüyse (koşullu yazım 0 satır) → 400; yevmiye, niyet ve dağıtım YOK', async () => {
    const { tx, service, journalWriter, clientNotification, dispatcher } = buildHarness();
    (tx.caseBalance as any).updateMany.mockResolvedValue({ count: 0 });
    await expect(service.postExpenseActual('tenant-1', 'case-1', dto, 'user-1')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Yetersiz bakiye') });
    expect(tx.caseBalance.update).not.toHaveBeenCalled();
    expect((tx.caseBalance as any).findUniqueOrThrow).not.toHaveBeenCalled();
    expect(journalWriter.write).not.toHaveBeenCalled();
    expect(clientNotification.enqueueEmailIntentInTransaction).not.toHaveBeenCalled();
    expect(dispatcher.dispatchQueuedIntent).not.toHaveBeenCalled();
  });

  it('notification bağımlılıkları yoksa açık red (fail-closed) — sessiz intent kaybı YOK', async () => {
    const prisma: any = { case: { findFirst: jest.fn() } };
    const svc = new CaseBalanceService(prisma, { write: jest.fn() } as never);
    await expect(svc.postExpenseActual('t', 'c', dto, 'u')).rejects.toThrow('yapılandırılmamış');
  });
});

describe('C1-B05-B — generic yollar TYPED sınıflandırma/intent ÜRETMEZ (owner kabul: generic DEBIT → mail yok)', () => {
  it('generic debit(): entryKind/postingKey YOK, notification intenti YOK', async () => {
    const { tx, clientNotification, dispatcher, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-generic', tenantId: 'tenant-1', caseBalanceId: 'case-balance-1', type: 'DEBIT',
      amount: D(-40), currency: 'TRY', source: 'operation:haciz', sourceId: 'op-1', createdById: 'u', createdAt: CREATED_AT,
    });
    await service.debit('tenant-1', 'case-1', { currency: 'TRY', amount: 40, source: 'operation:haciz', sourceId: 'op-1' }, 'user-1');

    const data = tx.balanceLedger.create.mock.calls[0][0].data;
    expect(data.entryKind).toBeUndefined();
    expect(data.postingKey).toBeUndefined();
    expect(clientNotification.enqueueEmailIntentInTransaction).not.toHaveBeenCalled();
    expect(dispatcher.dispatchQueuedIntent).not.toHaveBeenCalled();
  });

  it('reversal (reverseExpensePaymentCreditInTransaction): DEBIT ama typed DEĞİL, intent YOK → ikinci gerçekleşen-masraf maili imkânsız', async () => {
    const { tx, clientNotification, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({
      id: 'bl-rev', tenantId: 'tenant-1', caseBalanceId: 'case-balance-1', type: 'DEBIT',
      amount: D(-60), currency: 'TRY', source: 'expense_payment:pay-1:reversal', sourceId: 'pay-1', createdById: 'u', createdAt: CREATED_AT,
    });
    await service.reverseExpensePaymentCreditInTransaction(
      tx as never, 'tenant-1', 'case-1',
      { expensePaymentId: 'pay-1', originalBalanceLedgerId: 'bl-orig', caseBalanceId: 'case-balance-1', amount: D(60) },
      'user-1',
    );
    const data = tx.balanceLedger.create.mock.calls[0][0].data;
    expect(data.entryKind).toBeUndefined();
    expect(data.postingKey).toBeUndefined();
    expect(clientNotification.enqueueEmailIntentInTransaction).not.toHaveBeenCalled();
  });

  it('adjust(): typed alan YOK, intent YOK', async () => {
    const { tx, clientNotification, service } = buildHarness();
    tx.balanceLedger.create.mockResolvedValue({ id: 'bl-adj', type: 'ADJUST', amount: D(10), createdAt: CREATED_AT });
    await service.adjust('tenant-1', 'case-1', 10, 'düzeltme', 'user-1');
    const data = tx.balanceLedger.create.mock.calls[0][0].data;
    expect(data.entryKind).toBeUndefined();
    expect(data.postingKey).toBeUndefined();
    expect(clientNotification.enqueueEmailIntentInTransaction).not.toHaveBeenCalled();
  });
});
