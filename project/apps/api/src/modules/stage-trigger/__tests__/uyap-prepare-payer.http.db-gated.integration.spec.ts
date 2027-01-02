// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp, scopeFlag } from '../../../../test/p3-scope-world';
import { grantClientFinance, revokeClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseBalanceModule } from '../../case-balance/case-balance.module';
import { cleanupRemainingWorld, createRemainingWorld, createWorldUser, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import * as ownershipModule from '../../client-statement/client-statement-case-ownership';
import { CasePolicyEngine } from '../../policy-engine/case-policy-engine.service';
import { PolicyEngineModule } from '../../policy-engine/policy-engine.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TariffService } from '../../tariff/tariff.service';
import { StageTriggerModule } from '../stage-trigger.module';

/**
 * R06b A3 — UYAP hazırlığı dosya toplamı yetti diye "yeterli" demez: masrafı ödeyecek müvekkil belirsizse (birden çok müvekkil, hiç
 * müvekkil) ya da avans TL değilse sonuç hazır değildir ve nedeni yazılır. Öteki müvekkilin parasını ele veren tutar yazılmaz.
 * Hazırlık gönderim yapmaz ve gönderim yetkisi bildirmez. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('UYAP prepare payer requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const SHARED =
  'Dosyada birden çok müvekkil var; bu masrafı hangi müvekkilin ödeyeceği belirlenmediği için masraf avansı yeterli sayılmadı. ' +
  'Müvekkillerin kullanılabilir avansını dosyanın avans hareketlerinden kontrol edin.';

describeDb('A3 — UYAP hazırlığında masrafı ödeyecek müvekkil (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const uyapFlag = scopeFlag('UYAP_AVAILABLE');
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  let actor: string;
  let lawyerId: string;

  const post = (path: string, body: object = {}) =>
    request(app.getHttpServer()).post(`/cases/${w.caseId}/${path}`).set('x-test-user-id', actor).set('Idempotency-Key', randomUUID()).send(body);
  const credit = async (amount: number, clientId?: string, currency = 'TRY') => {
    const res = await post('balance/credit', { amount, currency, source: 'manual', ...(clientId ? { clientId } : {}) });
    expect([res.status, res.body.code]).toEqual([201, undefined]);
  };
  const prepare = async () => {
    const res = await post('uyap/prepare');
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toMatch(/[Gg]önderim yapabilirsiniz/);
    expect(await db.uyapRequestLog.count({ where: { caseId: w.caseId } })).toBe(0);
    const { cpeTraceId: _trace, ...body } = res.body as Record<string, any>;
    return body;
  };
  const addPoa = async (clientId: string) => {
    const poa = await db.clientPowerOfAttorney.create({
      data: { tenantId: w.tenantId, clientId, dateIssued: new Date('2026-01-10'), status: 'ACTIVE', isActive: true, isLimited: false, scopeType: 'GENEL' },
    });
    await db.poaLawyer.create({ data: { tenantId: w.tenantId, poaId: poa.id, lawyerId } });
  };
  const addB = async () => {
    const { id } = await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Ortakalacakli' } });
    await db.caseClient.create({ data: { caseId: w.caseId, clientId: id, role: 'ORTAK_ALACAKLI' } });
    await addPoa(id);
    await grantClientFinance(db, w.tenantId, actor, id); // soru 17-B: ortak dosyada iki müvekkilin de izni aranır
    return id;
  };

  beforeAll(async () => {
    uyapFlag.on();
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, CaseBalanceModule, StageTriggerModule, UyapModule, PolicyEngineModule]);
  });
  afterAll(async () => {
    uyapFlag.restore();
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
    actor = await createWorldUser(db, w, 'ortak');
    lawyerId = (await db.lawyer.create({ data: { tenantId: w.tenantId, userId: actor, name: 'Synthetic', surname: 'Ortak', lawyerRank: 'PARTNER' } })).id;
    await addPoa(w.clientId);
    await grantClientFinance(db, w.tenantId, actor, w.clientId);
    await db.costPackage.create({
      data: { tenantId: w.tenantId, code: 'UYAP_PRE', name: 'Sentetik paket', isSystem: true, items: { create: [{ itemCode: 'SABIT', label: 'Sabit', defaultAmount: 700, sortOrder: 1 }] } },
    });
    await db.expenseRequest.deleteMany({ where: { tenantId: w.tenantId } }); // masraf kapısı geçilmiş
  });
  afterEach(async () => {
    await db.poaLawyer.deleteMany({ where: { tenantId: w.tenantId } });
    await db.clientPowerOfAttorney.deleteMany({ where: { tenantId: w.tenantId } });
    await db.costPackage.deleteMany({ where: { tenantId: w.tenantId } });
    await cleanupRemainingWorld(db, w);
  });

  it('tek müvekkil: kendi avansı yetiyorsa hazır, yetmiyorsa masraf penceresi', async () => {
    await credit(699.99);
    expect(await prepare()).toMatchObject({ action: 'OPEN_EXPENSE_MODAL', blockReason: 'Yetersiz bakiye. Gerekli: 700,00 TL, Mevcut: 699,99 TL' });
    await credit(0.01);
    expect(await prepare()).toEqual({
      action: 'READY', caseStatus: 'READY_FOR_UYAP',
      suggestion: { title: 'Masraf kontrolü tamamlandı', description: 'Masraf avansı yeterli (700,00 TL). Bu sonuç UYAP gönderimi yapmaz; gönderim yetkisi ayrıca denetlenir.', packageCode: 'UYAP_PRE' },
    });
  });

  it('resmî harç yılın tarifesindendir: kayıtlı eski tutar aranmaz; tarife yoksa yüksek avans da "hazır" demez (KAYNAK-2027 A1)', async () => {
    const pkg = await db.costPackage.findFirstOrThrow({ where: { tenantId: w.tenantId, code: 'UYAP_PRE' } });
    await db.costPackageItem.create({ data: { packageId: pkg.id, itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', defaultAmount: 615.4, sortOrder: 2 } });
    await credit(1477.42);
    const tariff = jest.spyOn(app.get(TariffService, { strict: false }).constructor.prototype, 'getActiveSharedTariff');
    try {
      tariff.mockReturnValue({ fixedFees: { application_fee: { amount: 777.43 } } } as never);
      expect(await prepare()).toMatchObject({ action: 'OPEN_EXPENSE_MODAL', blockReason: 'Yetersiz bakiye. Gerekli: 1.477,43 TL, Mevcut: 1.477,42 TL' });
      tariff.mockReturnValue(null as never);
      await credit(100_000);
      const body = await prepare();
      expect(body).toMatchObject({ action: 'BLOCKED', suggestion: { title: 'Masraf tarifesi eksik' } });
      expect(body.blockReason).toMatch(/yılı harç ve masraf tarifesi kayıtlı değil/);
      expect(JSON.stringify(body)).not.toMatch(/615|700|TL/);
      expect(await db.expenseRequest.count({ where: { tenantId: w.tenantId } })).toBe(0);
    } finally {
      tariff.mockRestore();
    }
  });

  it('ortak dosya: dosya toplamı ve bir müvekkilin avansı yetse de hazır denmez; öteki müvekkilin tutarı yazılmaz', async () => {
    const b = await addB();
    await credit(100, w.clientId);
    await credit(5000, b);
    const body = await prepare();
    expect(body).toEqual({ action: 'BLOCKED', blockReason: SHARED, suggestion: { title: 'Masrafı ödeyecek müvekkil belirsiz', description: SHARED } });
    expect(JSON.stringify(body)).not.toMatch(/\d/);
  });

  it('ortak dosyada toplam da yetmiyorsa masraf penceresi açılır ama dosya toplamı yazılmaz', async () => {
    const b = await addB();
    await credit(100, w.clientId);
    await credit(123, b);
    const body = await prepare();
    expect(body).toMatchObject({ action: 'OPEN_EXPENSE_MODAL', blockReason: 'Yetersiz bakiye. Gerekli: 700,00 TL. Dosyada birden çok müvekkil olduğu için dosya toplamı gösterilmiyor.' });
    expect(JSON.stringify(body)).not.toMatch(/223|123/);
  });

  it('soru 11-B + 17-B: dosyanın bütün müvekkillerine mali izni olmayan kişi, toplam yetse de yetmese de aynı yanıtı alır', async () => {
    const b = await addB();
    await credit(100, w.clientId);
    await credit(123, b);
    await revokeClientFinance(db, w.tenantId, actor, b); // yalnız kendi müvekkilinin izni kalır
    const short = await prepare();
    await grantClientFinance(db, w.tenantId, actor, b); // yalnız avans girişi için
    await credit(5000, b);
    await revokeClientFinance(db, w.tenantId, actor, b);
    expect(await prepare()).toEqual(short);
    expect(short).toEqual({ action: 'BLOCKED', blockReason: SHARED, suggestion: { title: 'Masrafı ödeyecek müvekkil belirsiz', description: SHARED } });
  });

  it('soru 11-B: bir müvekkilin açığı dosya toplamını düşürse de ötekinin avansı yetiyorsa "yetersiz" denmez; ödeyen belirsizdir', async () => {
    const b = await addB();
    await credit(1000, b);
    const { id } = await db.caseBalance.update({ where: { caseId: w.caseId }, data: { balance: { decrement: 400 } } });
    const debt = await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: id, type: 'DEBIT', amount: -400, currency: 'TRY', source: 'manual' } });
    await db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: debt.id, clientId: w.clientId, basis: 'SELECTED', createdById: actor } });
    expect(await prepare()).toMatchObject({ action: 'BLOCKED', blockReason: SHARED });
  });

  it('M-1: bakiye ile sahiplik arasında yazılan avans yarım görülmez; yeten avansa "yetersiz" denmez', async () => {
    const b = await addB();
    await credit(700, b);
    const original = ownershipModule.loadCaseOwnership;
    let between = 0;
    const spy = jest.spyOn(ownershipModule, 'loadCaseOwnership').mockImplementation(async (tx, scope) => {
      if (between++ === 0) await credit(1, w.clientId); // avans yazımının kendi okuması yeniden araya girmez
      return original(tx, scope);
    });
    try {
      expect(await prepare()).toMatchObject({ action: 'BLOCKED', blockReason: SHARED });
      expect(between).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('dosyadan ayrılmış müvekkilin izi kalan dosya da ortak sayılır', async () => {
    const b = await addB();
    await credit(5000, b);
    await db.caseClient.deleteMany({ where: { caseId: w.caseId, clientId: b } });
    expect(await prepare()).toMatchObject({ action: 'BLOCKED', blockReason: SHARED });
  });

  it('bağlı müvekkil yoksa hazır denmez', async () => {
    await credit(5000);
    // Vekaletname kapısı müvekkil ister; burada yalnız masraf kararı ölçülür.
    const policy = jest.spyOn(app.get(CasePolicyEngine, { strict: false }), 'canPerformAction').mockResolvedValue({ allowed: true } as never);
    await db.collectionDisposition.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseClient.deleteMany({ where: { caseId: w.caseId } });
    await db.case.update({ where: { id: w.caseId }, data: { clientId: null } });
    try {
      expect(await prepare()).toMatchObject({ action: 'BLOCKED', suggestion: { title: 'Masrafı ödeyecek müvekkil belirsiz' } });
    } finally {
      policy.mockRestore();
    }
  });

  it('döviz avans TL masrafla karşılaştırılmaz', async () => {
    await db.caseBalance.deleteMany({ where: { caseId: w.caseId } }); // hesap ilk avansın para birimiyle açılır
    await credit(5000, undefined, 'USD');
    expect(await prepare()).toMatchObject({
      action: 'BLOCKED', blockReason: 'Masraf avansı hesabı USD; TL masrafla karşılaştırılamadığı için avans yeterli sayılmadı.',
      suggestion: { title: 'Avansın para birimi farklı' },
    });
  });
});
