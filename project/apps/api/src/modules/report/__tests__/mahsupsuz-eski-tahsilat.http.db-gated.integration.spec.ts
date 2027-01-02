/**
 * Soru 50-A: mahsup (defter) kaydı olmayan onaylı tahsilat, para birimi dosyanınkiyle aynı olsa da hesabı ve borç belgelerini
 * durdurur; neden yazılır. 7.000 TL eski ödemenin sessizce yok sayılması (89/1'in tam borcu yazması) kalıcı regresyondur.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; veri sentetik.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('kullanılmaz'); } }));
import { type INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { SENTETIK_DOGRULAMA, sentetikOranSil, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyToday } from '../../../common/turkey-calendar';
import { BalanceShadowCompareModule } from '../../balance-shadow-compare/balance-shadow-compare.module';
import { CaseModule } from '../../case/case.module';
import { ClientModule } from '../../client/client.module';
import { ClientStatementModule } from '../../client-statement/client-statement.module';
import { CollectionModule } from '../../collection/collection.module';
import { FinancialInputAdapter } from '../../debtor-scoring/inputs/financial-input.adapter';
import { DocumentModule } from '../../document/document.module';
import { CalculationRecordService } from '../../interest-engine/calculation-record/calculation-record.service';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { PolicyEngineModule } from '../../policy-engine/policy-engine.module';
import { SummaryEngineModule } from '../../summary-engine/summary-engine.module';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';
import { ReportModule } from '../report.module';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('S50 DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const dbDescribe = url ? describe : describe.skip;
const gun = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
const TAKIP = '2026-09-01';
const NEDEN = /mahsup kaydı olmayan eski tahsilat/i;

const yasal = { interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestRate: 31, interestType: 'YASAL', interestStartDate: gun(TAKIP), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' };

dbDescribe('S50-A: mahsup kaydı olmayan eski tahsilat hesabı ve borç belgelerini durdurur', () => {
  jest.setTimeout(300_000);
  const ek = randomUUID().slice(0, 8);
  const tenantId = `test-ci-s50-${ek}`;
  let db: PrismaClient;
  let app: INestApplication;
  let userId: string;
  let izinsiz: string;
  let debtorId: string;
  let lawyerId: string;
  let bugun: string;
  let sira = 0;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    app = await buildScopeApp(() => db, [BalanceShadowCompareModule, CaseModule, ClientModule, ClientStatementModule, CollectionModule, InterestEngineModule, PolicyEngineModule, SummaryEngineModule, ReportModule, DocumentModule, TemplateEngineModule]);
    bugun = turkeyToday();
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    const kisi = async (ad: string) => (await db.user.create({ data: { tenantId, email: `${ad}-${ek}@example.test`, name: 'Sentetik', surname: ad, role: 'ADMIN' } })).id;
    [userId, izinsiz] = [await kisi('izinli'), await kisi('izinsiz')];
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik borçlu' } as never })).id;
    lawyerId = (await db.lawyer.create({ data: { tenantId, officeId, userId, lawyerRank: 'PARTNER', name: 'Sentetik', surname: 'Vekil', barNumber: '1', barCity: 'Ankara' } as never })).id;
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.31, validFrom: gun('2026-01-01'), validTo: gun('2099-12-31'), source: 'TCMB', sourceRef: 'sentetik', versionHash: `s50-${ek}` } as never });
  });
  afterAll(async () => {
    await app?.close();
    if (db) await sentetikOranSil(db, [tenantId]);
    await db?.$disconnect();
  });

  const al = (yol: string, kim = userId) => request(app.getHttpServer()).get(yol).set('x-test-user-id', kim);
  const gonder = (yol: string, govde: object) => request(app.getHttpServer()).post(yol).set('x-test-user-id', userId).send(govde);
  const govde = async (yol: string) => { const r = await al(yol); expect([yol, r.status]).toEqual([yol, 200]); return r.body.data ?? r.body; };

  /** `faizsiz`: işlemiş faiz sıfırdır; ayrım denetimi deftersiz ödemeyi "uyuşuyor" sayıyordu. */
  async function dosya(secenek: { faizsiz?: boolean; defterli?: boolean } = {}) {
    sira += 1;
    const clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: `Sentetik ${sira}`, name: `Sentetik ${sira}`, firstName: 'Sentetik', lastName: String(sira) } as never })).id;
    await grantClientFinance(db, tenantId, userId, clientId);
    const caseId = (await db.case.create({ data: { tenantId, clientId, fileNumber: `S50-${sira}-${ek}`, type: 'GENERAL_EXECUTION', currency: 'TRY', interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, principalAmount: 36_500, caseDate: gun(TAKIP), startDate: gun(TAKIP) } as never })).id;
    await db.caseClient.create({ data: { caseId, clientId } as never });
    await db.caseLawyer.create({ data: { caseId, lawyerId } as never });
    const caseDebtorId = (await db.caseDebtor.create({ data: { caseId, debtorId, role: 'ASIL_BORCLU' } as never })).id;
    await db.claimItem.create({ data: {
      tenantId, caseId, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 36_500, demandedAmount: 36_500, amount: 36_500, currency: 'TRY', description: 'Asıl alacak', liableDebtorIds: [],
      ...(secenek.faizsiz ? { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: userId, noInterestConfirmedAt: new Date() } : yasal),
    } as never });
    if (secenek.defterli) {
      const r = await gonder('/collections', { caseId, idempotencyKey: `s50-${randomUUID()}`, caseDebtorId, amount: 777.43, currency: 'TRY', type: 'BANK_TRANSFER', date: TAKIP, sourceType: 'MANUAL' });
      expect(r.status).toBe(201);
      expect(await db.collectionAllocationHold.count({ where: { tenantId, collection: { caseId } } })).toBe(0);
    }
    return { caseId, clientId, caseDebtorId };
  }
  /** Mahsup defteri kurulmadan önce yazılmış tahsilat: defter kaydı da bekletme kaydı da yok. */
  const eskiTahsilat = (caseId: string, tarih = TAKIP, tutar = 7_000) =>
    db.collection.create({ data: { tenantId, caseId, amount: tutar, currency: 'TRY', date: gun(tarih), status: 'CONFIRMED', type: 'BANK_TRANSFER', channel: 'BANKA', idempotencyKey: `eski-${randomUUID()}` } as never });

  /** Kalan borcu gösteren her uç: [uç, kalan borç, neden]. */
  async function kalanlar(caseId: string): Promise<Array<[string, number | null | undefined, string | undefined]>> {
    const rapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`);
    const faiz = await govde(`/reports/interest/${caseId}?endDate=${bugun}`);
    const ozet = await govde(`/cases/${caseId}/calculation-summary?date=${bugun}`);
    const motor = ozet.motorHesabi.paraBirimleri[0];
    const kapak = await govde(`/collections/cover/${caseId}`);
    const kapanis = await govde(`/collections/check-completion/${caseId}`);
    const ozetMotoru = await govde(`/summary-engine/case/${caseId}`);
    const finans = await govde(`/cases/${caseId}/finance-summary`);
    const on = (await gonder(`/cases/${caseId}/payment-preview`, { amount: 10, currency: 'TRY' })).body.balanceImpact;
    const ham = await govde(`/interest-engine/case/${caseId}/balance?asOfDate=${bugun}`);
    const gorunum = await govde(`/interest-engine/case/${caseId}/balance/display?asOfDate=${bugun}`);
    const kural = (await al(`/policy-engine/cases/${caseId}/next-actions`)).body.meta.debtUnavailableReason;
    return [
      ['borç raporu', rapor.balance.remainingDebt, rapor.balance.unavailableReason ?? rapor.claimDetails.interestUnavailableReason ?? JSON.stringify(rapor)],
      ['borç raporu, toplam', rapor.claimDetails.totalClaim, JSON.stringify(rapor)],
      ['faiz raporu', faiz.interestDetails.calculatedAmount, JSON.stringify(faiz)],
      ['hesap özeti', motor?.kalanBorc ?? null, [...(motor?.gerekceler ?? []), ...ozet.motorHesabi.gerekceler].join(' ')],
      ['hesap özeti, düz alan', ozet.kalanBorc, ozet.hesaplanamamaNedeni],
      ['kapak', kapak.remainingDebt, kapak.unavailableReason],
      ['kapanış kontrolü', kapanis.remainingDebt, kapanis.message],
      ['özet motoru', ozetMotoru.totals.sonBorc, ozetMotoru.unavailableReason],
      ['finans özeti', finans.balance, finans.unavailableReason],
      ['ödeme ön izlemesi', on.currentOutstandingAmount, on.unavailableReason],
      ['motor', ham.currencyResults[0]?.result?.totalDue ?? null, JSON.stringify(ham.diagnostics)],
      ['motor görünümü', gorunum.totals.outstandingAmount, JSON.stringify(ham.diagnostics)],
      ['kural motoru', null, kural],
    ];
  }
  const belge = async (yanit: request.Test) => {
    const r = await yanit.responseType('blob');
    const metin = Buffer.isBuffer(r.body) ? r.body.toString('utf8') : JSON.stringify(r.body);
    return r.status < 300 ? 'üretildi' : `${JSON.parse(metin).message}`;
  };
  const borcBelgeleri = async (caseId: string) => ({
    '89/1': await belge(gonder(`/documents/case/${caseId}/ihbarname-89-1`, { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres' })),
    'takip talebi': await belge(al(`/template-engine/takip-talebi/case/${caseId}`)),
    'ödeme emri': await belge(al(`/documents/case/${caseId}/payment-order`)),
  });

  it.each([
    ['defteri hiç olmayan faizli dosya', {}],
    ['defteri hiç olmayan faizsiz dosya', { faizsiz: true }],
    ['başka ödemesi deftere işlenmiş faizli dosya', { defterli: true }],
    ['başka ödemesi deftere işlenmiş faizsiz dosya', { defterli: true, faizsiz: true }],
  ])('%s: 7.000 TL eski ödeme varken hiçbir uç kalan borç yazmaz, hepsi nedenini söyler', async (_ad, secenek) => {
    const { caseId, clientId } = await dosya(secenek);
    // Ölçü duyarlıdır: eski ödeme yokken tutar vardır
    expect((await govde(`/collections/cover/${caseId}`)).remainingDebt).toBeGreaterThan(30_000);
    await eskiTahsilat(caseId);

    const sonuc = await kalanlar(caseId);
    expect(sonuc.filter(([, kalan]) => kalan !== null && kalan !== undefined).map(([uc, kalan]) => [uc, kalan])).toEqual([]);
    expect(sonuc.filter(([, , neden]) => !NEDEN.test(neden ?? '')).map(([uc, , neden]) => [uc, String(neden).slice(0, 300)])).toEqual([]);

    const belgeler = await borcBelgeleri(caseId);
    expect(belgeler['89/1']).toMatch(NEDEN);
    expect(Object.entries(belgeler).filter(([, metin]) => metin === 'üretildi')).toEqual([]);

    // Müvekkil ekstresi: dosya ve genel ekstre üretilmez, nedeni yazılır
    const donem = { periodStart: '2026-01-01', periodEnd: bugun };
    for (const r of [await gonder(`/client-statements/case/${caseId}`, { ...donem, clientId }), await gonder(`/client-statements/client/${clientId}`, donem)]) {
      expect([r.status, r.body.message]).toEqual([409, expect.stringMatching(NEDEN)]);
    }
    expect(await db.clientStatement.count({ where: { tenantId, clientId } })).toBe(0);
  });

  it('eski tahsilat takip gününden sonraysa takip belgeleri de durur', async () => {
    const { caseId } = await dosya();
    expect(await belge(al(`/template-engine/takip-talebi/case/${caseId}`))).toBe('üretildi');
    await eskiTahsilat(caseId, '2026-10-05');
    const belgeler = await borcBelgeleri(caseId);
    expect(Object.entries(belgeler).filter(([, metin]) => metin === 'üretildi')).toEqual([]);
  });

  it('risk puanı girdisi asıl alacak eksi tahsilata dönmez; hesap kaydı nedeniyle birlikte sonuçsuz saklanır', async () => {
    const { caseId } = await dosya({ defterli: true });
    await eskiTahsilat(caseId);
    const girdi = await new FinancialInputAdapter(db as never, app.get(CaseBalanceService, { strict: false })).build(tenantId, caseId, bugun);
    expect(girdi.financial).toEqual({ source: 'NOT_AVAILABLE', outstandingTotal: null, confirmedPaidTotal: null });
    expect(girdi.warnings.join(' ')).toMatch(NEDEN);
    const kayit = await app.get(CalculationRecordService, { strict: false }).record({ tenantId, caseId, hesapGunu: bugun, amac: 'BELGE', referansId: null, actorUserId: userId } as never);
    expect(kayit.status).toBe('HESAPLANMADI');
    expect(JSON.stringify(kayit.result)).toMatch(NEDEN);
  });

  it('yeni tahsilat eski mahsupsuz ödeme yok sayılarak bölünmez: bekletilir', async () => {
    const { caseId, caseDebtorId } = await dosya();
    await eskiTahsilat(caseId, '2026-09-10');
    const r = await gonder('/collections', { caseId, idempotencyKey: `s50-${randomUUID()}`, caseDebtorId, amount: 1_111.11, currency: 'TRY', type: 'BANK_TRANSFER', date: '2026-10-01', sourceType: 'MANUAL' });
    expect(r.status).toBe(201);
    expect(await db.collectionAllocationHold.count({ where: { tenantId, collection: { caseId }, status: 'HELD' } })).toBe(1);
  });

  it('iptal edilmiş eski tahsilat ile hesap gününden sonraki eski tahsilat o günün hesabını durdurmaz', async () => {
    const { caseId } = await dosya();
    const iptal = await eskiTahsilat(caseId);
    await db.collection.update({ where: { id: iptal.id }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    expect((await govde(`/collections/cover/${caseId}`)).remainingDebt).toBeGreaterThan(36_500);
    await eskiTahsilat(caseId, '2026-10-05');
    expect((await govde(`/interest-engine/case/${caseId}/balance?asOfDate=2026-10-01`)).currencyResults[0].result).not.toBeUndefined();
    expect((await govde(`/collections/cover/${caseId}`)).remainingDebt).toBeNull();
  });

  it('mali izni olmayan kişiye belge reddi eski ödemenin varlığını söylemez; faizsiz dosyada neden olarak faiz de gösterilmez', async () => {
   for (const faizsiz of [false, true]) {
    const { caseId } = await dosya({ faizsiz });
    await eskiTahsilat(caseId);
    const metinler = [await belge(al(`/template-engine/takip-talebi/case/${caseId}`, izinsiz)), await belge(al(`/documents/case/${caseId}/payment-order`, izinsiz))];
    for (const metin of metinler) {
      expect(metin).not.toBe('üretildi');
      expect(metin).not.toMatch(/tahsilat|ödeme var|mahsup|faiz/i);
    }
   }
  });
});
