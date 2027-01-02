/**
 * Soru 25-A: teminat ayrı kayıt türüdür, hiçbir yolda ödeme sayılmaz. 45.000 TL teminat yüzünden 40.124,00 TL borcun sıfırlanması kalıcı
 * regresyondur. Gerçek HTTP + tek kullanımlık PostgreSQL; veri sentetik.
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
import { BankModule } from '../../bank/bank.module';
import { caseHasFinancialMovement } from '../../case/case-permanent-delete';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { DocumentModule } from '../../document/document.module';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { ReportModule } from '../../report/report.module';
import { CaseSecurityDepositModule } from '../case-security-deposit.module';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('S25 DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const dbDescribe = url ? describe : describe.skip;
const gun = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
const TAKIP = '2025-01-01', HESAP = '2025-06-01';

dbDescribe('S25-A: teminat ödeme sayılmaz', () => {
  jest.setTimeout(300_000);
  const ek = randomUUID().slice(0, 8), tenantId = `test-ci-s25-${ek}`;
  let db: PrismaClient, app: INestApplication, userId: string, izinsiz: string, izleyen: string, debtorId: string, lawyerId: string, sira = 0;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    app = await buildScopeApp(() => db, [CaseSecurityDepositModule, CaseModule, CollectionModule, InterestEngineModule, ReportModule, DocumentModule, BankModule]);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    const kisi = async (ad: string, role: 'ADMIN' | 'VIEWER' = 'ADMIN') => (await db.user.create({ data: { tenantId, email: `${ad}-${ek}@example.test`, name: 'Sentetik', surname: ad, role } })).id;
    [userId, izinsiz, izleyen] = [await kisi('izinli'), await kisi('izinsiz'), await kisi('izleyen', 'VIEWER')];
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik borçlu' } as never })).id;
    lawyerId = (await db.lawyer.create({ data: { tenantId, officeId, userId, lawyerRank: 'PARTNER', name: 'Sentetik', surname: 'Vekil', barNumber: '1', barCity: 'Ankara' } as never })).id;
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.24, validFrom: gun('2024-06-01'), validTo: gun('2099-12-31'), source: 'TCMB', sourceRef: 'sentetik', versionHash: `s25-${ek}` } as never });
  });
  afterAll(async () => {
    await app?.close();
    if (db) await sentetikOranSil(db, [tenantId]);
    await db?.$disconnect();
  });

  const al = (yol: string, kim = userId) => request(app.getHttpServer()).get(yol).set('x-test-user-id', kim);
  const gonder = (yol: string, govde: object, kim = userId) => request(app.getHttpServer()).post(yol).set('x-test-user-id', kim).send(govde);

  /** Referans ODEME-14: 36.500 TL asıl alacak, %24 yasal faiz, 151 gün → 3.624,00 faiz. */
  async function dosya() {
    sira += 1;
    const clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: `Sentetik ${sira}`, name: `Sentetik ${sira}`, firstName: 'Sentetik', lastName: String(sira) } as never })).id;
    for (const kim of [userId, izleyen]) await grantClientFinance(db, tenantId, kim, clientId);
    const caseId = (await db.case.create({ data: { tenantId, clientId, fileNumber: `S25-${sira}-${ek}`, type: 'GENERAL_EXECUTION', currency: 'TRY', interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, principalAmount: 36_500, caseDate: gun(TAKIP), startDate: gun(TAKIP) } as never })).id;
    await db.caseClient.create({ data: { caseId, clientId } as never });
    await db.caseLawyer.create({ data: { caseId, lawyerId } as never });
    await db.caseDebtor.create({ data: { caseId, debtorId, role: 'ASIL_BORCLU' } as never });
    await db.claimItem.create({ data: {
      tenantId, caseId, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 36_500, demandedAmount: 36_500, amount: 36_500, currency: 'TRY', description: 'Asıl alacak', liableDebtorIds: [],
      interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestRate: 24, interestType: 'YASAL', interestStartDate: gun(TAKIP), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED',
    } as never });
    return caseId;
  }
  const teminat = (over: object = {}) => ({ basis: 'STAY_OF_EXECUTION', form: 'CASH', amount: 45_000, currency: 'TRY', depositedAt: '2025-02-01', depositorName: 'Sentetik borçlu', heldBy: 'Sentetik İcra Dairesi', ...over });
  const odeme = (caseId: string, over: object = {}) => ({ caseId, idempotencyKey: `s25-${randomUUID()}`, amount: 777.43, currency: 'TRY', type: 'BANK_TRANSFER', date: '2025-03-01', sourceType: 'MANUAL', ...over });
  const izler = async (caseId: string) => [await db.collection.count({ where: { caseId } }), await db.ledgerEntry.count({ where: { caseId } }), await db.collectionAllocationHold.count({ where: { tenantId, collection: { caseId } } })];
  /** Borç yazan uçların ham yanıtı; ölçüm saatleri dışında karşılaştırılır. */
  const hesap = async (caseId: string) => {
    const oku = async (yol: string) => { const r = await al(yol); expect([yol, r.status]).toEqual([yol, 200]); return r.body.data ?? r.body; };
    const rapor = await oku(`/reports/case-debt/${caseId}?calculationDate=${HESAP}`);
    const ozet = await oku(`/cases/${caseId}/calculation-summary?date=${HESAP}`);
    const kapak = await oku(`/collections/cover/${caseId}`);
    const motor = await oku(`/interest-engine/case/${caseId}/balance?asOfDate=${HESAP}`);
    return { rapor: rapor.balance.remainingDebt, tahsilat: rapor.collectionDetails.totalCollected, ozet: ozet.motorHesabi.paraBirimleri[0].kalanBorc, kapak: [kapak.remainingDebt, kapak.totalCollected], motor: motor.currencyResults[0].result.totalDue };
  };

  it('45.000 TL teminat 40.124,00 TL borcu değiştirmez; tahsilat, defter ve bekletme kaydı oluşmaz', async () => {
    const caseId = await dosya();
    const once = await hesap(caseId);
    expect(once).toMatchObject({ rapor: 40_124, tahsilat: 0, ozet: 40_124, motor: 40_124 });
    const r = await gonder(`/cases/${caseId}/security-deposits`, teminat());
    expect([r.status, r.body.status, Number(r.body.amount)]).toEqual([201, 'HELD', 45_000]);
    expect(await izler(caseId)).toEqual([0, 0, 0]);
    expect(await hesap(caseId)).toEqual(once);
    expect((await al(`/cases/${caseId}/security-deposits`)).body).toHaveLength(1);
    expect((await al(`/cases/${caseId}/collections`)).body).toEqual([]);
    const iade = await gonder(`/cases/${caseId}/security-deposits/${r.body.id}/close`, { outcome: 'RETURNED', closedAt: '2025-04-01', reason: 'Takip kesinleşti' });
    expect([iade.status, iade.body.status]).toEqual([201, 'RETURNED']);
    expect(await hesap(caseId)).toEqual(once);
    expect(await db.auditLog.count({ where: { tenantId, entityType: 'CaseSecurityDeposit', entityId: r.body.id } })).toBe(2);
    expect(await caseHasFinancialMovement(db as never, tenantId, caseId)).toBe(true); // dosya kalıcı silinmez
  });

  it('alacaklıya ödenen teminat yalnız ayrıca yazılmış onaylı tahsilata bağlanır; borcu tahsilat düşürür', async () => {
    const [caseId, baska] = [await dosya(), await dosya()];
    const { body: t } = await gonder(`/cases/${caseId}/security-deposits`, teminat());
    const kapat = (over: object) => gonder(`/cases/${caseId}/security-deposits/${t.id}/close`, { outcome: 'PAID_TO_CREDITOR', closedAt: '2025-03-01', reason: 'Alacaklıya ödendi', ...over });
    expect([(await kapat({})).status, await izler(caseId)]).toEqual([400, [0, 0, 0]]);
    const yabanci = (await gonder('/collections', odeme(baska))).body.id;
    const erken = (await gonder('/collections', odeme(caseId, { date: '2025-01-15' }))).body.id;
    for (const collectionId of [yabanci, erken, 'yok']) expect([collectionId, (await kapat({ collectionId })).status]).toEqual([collectionId, 400]);
    const { body: p } = await gonder('/collections', odeme(caseId));
    const once = await izler(caseId);
    const ok = await kapat({ collectionId: p.id });
    expect([ok.status, ok.body.status, ok.body.collection.id]).toEqual([201, 'PAID_TO_CREDITOR', p.id]);
    expect(await izler(caseId)).toEqual(once);
    expect((await kapat({ outcome: 'RETURNED' })).status).toBe(409);
    const { body: ikinci } = await gonder(`/cases/${caseId}/security-deposits`, teminat());
    expect((await gonder(`/cases/${caseId}/security-deposits/${ikinci.id}/close`, { outcome: 'PAID_TO_CREDITOR', closedAt: '2025-03-01', reason: 'x', collectionId: p.id })).status).toBe(409);
  });

  it('eşzamanlı iki kapatmadan yalnız biri uygulanır', async () => {
    const caseId = await dosya();
    const { body: t } = await gonder(`/cases/${caseId}/security-deposits`, teminat());
    const yanit = await Promise.all(['RETURNED', 'CANCELLED'].map((outcome) => gonder(`/cases/${caseId}/security-deposits/${t.id}/close`, { outcome, closedAt: '2025-03-01', reason: 'x' })));
    expect(yanit.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it.each([['amount', 0], ['amount', 1.005], ['currency', 'TL'], ['basis', 'X'], ['depositedAt', '2099-01-01'], ['heldBy', ''], ['depositorName', undefined]])('geçersiz %s = %s yazılmaz', async (alan, deger) => {
    const caseId = await dosya();
    expect((await gonder(`/cases/${caseId}/security-deposits`, teminat({ [alan]: deger }))).status).toBe(400);
    expect(await db.caseSecurityDeposit.count({ where: { caseId } })).toBe(0);
  });

  it('mali izni olmayan kişi teminatın varlığını öğrenemez ve yazamaz; izleyen okur, yazamaz', async () => {
    const [bos, dolu] = [await dosya(), await dosya()];
    const { body: t } = await gonder(`/cases/${dolu}/security-deposits`, teminat());
    const yanit = async (caseId: string) => [await al(`/cases/${caseId}/security-deposits`, izinsiz), await gonder(`/cases/${caseId}/security-deposits`, teminat(), izinsiz), await gonder(`/cases/${caseId}/security-deposits/${t.id}/close`, { outcome: 'RETURNED', closedAt: '2025-03-01', reason: 'x' }, izinsiz)].map((r) => [r.status, r.body.code, r.body.message]);
    const [a, b] = [await yanit(bos), await yanit(dolu)];
    expect(a).toEqual(b);
    expect(b.map(([s]) => s)).toEqual([403, 403, 403]);
    expect((await al(`/cases/${dolu}/security-deposits`, izleyen)).status).toBe(200);
    expect((await gonder(`/cases/${dolu}/security-deposits`, teminat(), izleyen)).status).toBe(403);
    expect((await gonder(`/cases/${bos}/security-deposits/${t.id}/close`, { outcome: 'RETURNED', closedAt: '2025-03-01', reason: 'x' })).status).toBe(404);
  });

  describe('açıklaması teminattan söz eden para kendiliğinden tahsilat olmaz', () => {
    const KOD = 'COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT';
    it.each(['TEHİRİ İCRA TEMİNATI', 'TEMINAT BEDELI', 'icra teminatı'])('%s', async (description) => {
      const caseId = await dosya();
      const once = await hesap(caseId);
      const { caseId: _c, ...govde } = odeme(caseId, { description, channel: 'BANKA' });
      for (const r of [await gonder('/collections', odeme(caseId, { description })), await gonder('/collections', odeme(caseId, { notes: description })), await gonder(`/cases/${caseId}/collections`, govde)]) {
        expect([r.status, r.body.code]).toEqual([409, KOD]);
        expect(r.body.message).toMatch(/Teminat ödeme sayılmaz/);
      }
      expect(await izler(caseId)).toEqual([0, 0, 0]);
      expect(await hesap(caseId)).toEqual(once);
      // Kişi teminat olmadığını açıkça onaylarsa ödeme yazılır; tekrar isteği aynı kaydı döner
      const beyanli = { ...govde, confirmedNotSecurityDeposit: true };
      const [ilk, tekrar] = [await gonder(`/cases/${caseId}/collections`, beyanli), await gonder(`/cases/${caseId}/collections`, beyanli)];
      expect([ilk.status, tekrar.status, tekrar.body.id]).toEqual([201, 201, ilk.body.id]);
      expect((await izler(caseId))[0]).toBe(1);
    });
  });
});
