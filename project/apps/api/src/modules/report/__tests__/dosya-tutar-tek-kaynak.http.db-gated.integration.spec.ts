/**
 * Dosya tutarı tek kaynak: aynı dosyanın toplam ve kalan borcunu gösteren bütün uçlar borç raporuyla (hesap motoru) aynı
 * sonucu verir; hesap durduysa hiçbiri tutar yazmaz ve nedenini söyler. Gerçek HTTP + tek kullanımlık PostgreSQL; veri sentetik.
 *
 * Yeni bir uç dosyanın borcunu gösteriyorsa `tutarlar()` listesine eklenir. `BORC_ALANI` taraması, listeye eklenmemiş borç
 * alanını da yakalar.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('kullanılmaz'); } }));
import { type INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { SABIT_METINLER, metinOnayla } from '../../../../test/belge-metni-onayi';
import { tebligliUcuncuKisi, ucuncuKisiNo } from '../../../../test/tebligli-ucuncu-kisi';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { SENTETIK_DOGRULAMA, sentetikOranSil, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyToday } from '../../../common/turkey-calendar';
import { BalanceDisplayShadowDiffModule } from '../../balance-display-shadow-diff/balance-display-shadow-diff.module';
import { CaseModule } from '../../case/case.module';
import { ClaimItemModule } from '../../claim-item/claim-item.module';
import { ClientModule } from '../../client/client.module';
import { ClientStatementService } from '../../client-statement/client-statement.service';
import { CollectionModule } from '../../collection/collection.module';
import { DocumentModule } from '../../document/document.module';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { FactStoreService } from '../../policy-engine/fact-store';
import { PolicyEngineModule } from '../../policy-engine/policy-engine.module';
import { SummaryEngineModule } from '../../summary-engine/summary-engine.module';
import { extractPdfText } from '../../template-engine/__tests__/pdf-text-extract';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';
import { loadEngineAccount } from '../../interest-engine/engine-account/load-engine-account';
import { ReportModule } from '../report.module';
import { explainDebtChange, type DebtChangeCurrency } from '../debt-change';

const url = resolveTestDatabaseUrl(process.env);
const dbDescribe = url ? describe : describe.skip;
const gun = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
const TAKIP = '2026-09-01';

type Kalem = { tutar: number; tur?: string; paraBirimi?: string; faizsiz?: boolean; ek?: Record<string, unknown> };
/**
 * `takipBelgesiFarki`: oran bulunmadığı için hesabı duran dosyanın ön izlemesinde görünen kayıtlı tutar; belge aynı nedenle durur.
 * Hesaplanabilen dosyada takip öncesi faiz belgeye ayrı kalem yazılır, belge ile rapor aynı tutardır (soru 13-A).
 */
interface Ornek { ad: string; paraBirimi?: string; dosya?: Record<string, unknown>; kalemler: Kalem[]; odeme?: Odeme; hesaplanir: boolean; takipBelgesiFarki?: number; kapilar?: Kapilar }
/** `mahsup` false: işlemiş faizi kalemlerde karşılanmayan ödeme bekletilir (YR-4), borçtan düşülmez. */
interface Odeme { tutar: number; gun: string; mahsup: boolean }

const yasal = { interestTypeCode: 'LEGAL_3095', interestRate: 31, interestType: 'YASAL', interestStartDate: gun(TAKIP), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' };
const usd = {
  interestTypeCode: 'CONTRACTUAL', interestRate: 10, interestStartDate: gun(TAKIP), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED',
  interestRateSchedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-01-01', validTo: '2099-01-01', annualRatePercent: 10, sourceReference: 'Sentetik belge' }],
};
const masraf: Kalem = { tur: 'EXPENSE', tutar: 1234.56, faizsiz: true, ek: { issueDate: gun(TAKIP) } };
/** Belgeyi tutar dışındaki bir nedenle durduran kapının kodu; yazılmayan belge üretilmek ve doğru tutarı yazmak zorundadır. */
type Kapilar = Partial<Record<'takip talebi' | 'Word' | 'XML' | 'ödeme emri' | 'UYAP dosyası' | '89/1', string>>;
const takipKapisi = (kod: string, odemeEmri: string | null = kod): Kapilar => ({ 'takip talebi': kod, Word: kod, XML: kod, ...(odemeEmri ? { 'ödeme emri': odemeEmri } : {}) });
const KARMA = takipKapisi('KARMA_FAIZ_METNI_ONAY_BEKLIYOR'); // ayrı talep cümlesi onay bekliyor (53-A)
const ORNEKLER: Ornek[] = [
  { ad: 'masraflı ve vekâlet ücretli', kapilar: KARMA, kalemler: [{ tutar: 36_500, ek: yasal }, masraf, { tur: 'ATTORNEY_FEE', tutar: 7_300.25, faizsiz: true, ek: { attorneyFeeBasis: 'JUDGMENT_AWARDED', issueDate: gun(TAKIP) } }], hesaplanir: true },
  { ad: 'masraflı ve kısmi ödemeli', kapilar: KARMA, kalemler: [{ tutar: 36_500, ek: yasal }, masraf], odeme: { tutar: 5_000, gun: TAKIP, mahsup: true }, hesaplanir: true },
  { ad: 'masraflı, ödemesi bekletilen', kapilar: { ...KARMA, '89/1': 'INTEREST_RATE_UNAVAILABLE' }, kalemler: [{ tutar: 36_500, ek: yasal }, masraf], odeme: { tutar: 5_000, gun: '2026-10-01', mahsup: false }, hesaplanir: true },
  // İşlemiş faiz satırının dönemi yeni faiz isteği değildir: takip talebi çıkar ve tutarı öteki belgelerle aynıdır (C1)
  { ad: 'takip öncesi faizli', kalemler: [{ tutar: 36_500, ek: { ...yasal, interestStartDate: gun('2026-07-01') } }, { tur: 'PRE_INTEREST', tutar: 517.31, faizsiz: true, ek: { interestStartDate: gun('2026-07-01'), interestEndDate: gun(TAKIP) } }], hesaplanir: true },
  { ad: 'döviz', kapilar: { ...takipKapisi('DOVIZ_TALEP_BILGISI_EKSIK'), XML: 'FAIZ_KODU_DOGRULANMADI' }, paraBirimi: 'USD', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 4_321, paraBirimi: 'USD', ek: usd }], hesaplanir: true },
  { ad: 'TL ve döviz birlikte', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 36_500, ek: yasal }, { tutar: 1_111, paraBirimi: 'USD', ek: usd }], hesaplanir: true },
  { ad: 'hesabı duran (faiz türü yok)', dosya: { metadata: {} , type: 'BOND', proceedingType: 'CAMBIO' }, kalemler: [{ tutar: 36_500, ek: { interestStartDate: gun(TAKIP), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' } }, masraf], hesaplanir: false },
  { ad: 'hesabı duran ve ödemeli (oran yok)', kapilar: takipKapisi('INTEREST_RATE_UNAVAILABLE'), kalemler: [{ tutar: 36_500, ek: { ...yasal, interestStartDate: gun('2020-01-01') } }], odeme: { tutar: 5_000, gun: '2026-10-01', mahsup: false }, hesaplanir: false, takipBelgesiFarki: 36_500 },
  { ad: 'faizi takipten önce başlayan, takip öncesi faiz kaydı olmayan', kalemler: [{ tutar: 36_500, ek: { ...yasal, interestStartDate: gun('2026-07-01') } }], hesaplanir: true },
  { ad: 'iptal ve feragat edilmiş kalemli', kalemler: [{ tutar: 36_500, ek: yasal }, { tutar: 9_000, ek: { ...yasal, status: 'CANCELLED' } }, { tutar: 777.43, ek: { ...yasal, status: 'WAIVED' } }], hesaplanir: true },
];

/** Bir uçta dosyanın borcu anlamına gelen alanlar. Kalem düzeyindeki tutarlar ve gölge karşılaştırma blokları borç sayılmaz. */
const BORC_ALANI = /^(kalanBorc|sonBorc|toplamBorc|remainingDebt|totalDebt|totalDue|outstandingAmount|currentOutstandingAmount|openBalance|kalanAlacak)$/;
const TANI_BLOGU = /^(canonicalShadow|canonicalCompatibility)$/;
function borcAlanlari(deger: unknown, yol = ''): Array<[string, number]> {
  if (Array.isArray(deger)) return deger.flatMap((x, i) => borcAlanlari(x, `${yol}[${i}]`));
  if (!deger || typeof deger !== 'object') return [];
  return Object.entries(deger).flatMap(([ad, x]) => {
    if (TANI_BLOGU.test(ad)) return [];
    if (typeof x === 'number' && BORC_ALANI.test(ad)) return [[`${yol}.${ad}`, x] as [string, number]];
    return borcAlanlari(x, `${yol}.${ad}`);
  });
}

dbDescribe('dosya tutarı bütün uçlarda aynı hesaptan gelir', () => {
  jest.setTimeout(300_000);
  const ek = randomUUID().slice(0, 8);
  const tenantId = `test-tek-kaynak-${ek}`;
  let db: PrismaClient;
  let app: INestApplication;
  let userId: string;
  let debtorId: string;
  let lawyerId: string;
  let daireId: string;
  let bugun: string;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    app = await buildScopeApp(() => db, [BalanceDisplayShadowDiffModule, CaseModule, ClaimItemModule, ClientModule, CollectionModule, InterestEngineModule, PolicyEngineModule, SummaryEngineModule, ReportModule, DocumentModule, TemplateEngineModule]);
    bugun = turkeyToday();
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik büro' } })).id;
    userId = (await db.user.create({ data: { tenantId, email: `${ek}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })).id;
    await metinOnayla(db, tenantId, userId, ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik borçlu' } as never })).id;
    await db.debtorAddress.create({ data: { debtorId, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
    daireId = (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' } as never })).id; // alacak haczi talebinin muhatabı
    lawyerId = (await db.lawyer.create({ data: { tenantId, officeId, userId, lawyerRank: 'PARTNER', name: 'Sentetik', surname: 'Vekil', barNumber: '1', barCity: 'Ankara', address: 'Büro Adresi 1' } as never })).id;
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.31, validFrom: gun('2026-01-01'), validTo: gun('2099-12-31'), source: 'TCMB', sourceRef: 'sentetik', versionHash: ek } });
  });
  afterAll(async () => {
    await app?.close();
    if (db) await sentetikOranSil(db, [tenantId]);
    await db?.$disconnect();
  });

  const al = (yol: string) => request(app.getHttpServer()).get(yol).set('x-test-user-id', userId);
  const gonder = (yol: string, govde: object) => request(app.getHttpServer()).post(yol).set('x-test-user-id', userId).send(govde);
  const govde = async (yol: string) => { const r = await al(yol); expect([yol, r.status]).toEqual([yol, 200]); return r.body.data ?? r.body; };

  async function dosyaKur(o: Ornek, i: number) {
    const paraBirimi = o.paraBirimi ?? 'TRY';
    const clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: `Sentetik ${i}`, name: `Sentetik ${i}`, firstName: 'Sentetik', lastName: String(i), address: 'Sentetik Cadde No:7', city: 'İzmir' } as never })).id;
    await grantClientFinance(db, tenantId, userId, clientId); // mali izin kapısı (soru 61-A) burada ölçülmez
    const caseId = (await db.case.create({ data: {
      tenantId, clientId, executionOfficeId: daireId, fileNumber: `TEK-${i}-${ek}`, type: 'GENERAL_EXECUTION', currency: paraBirimi, interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' },
      principalAmount: o.kalemler[0].tutar, caseDate: gun(TAKIP), startDate: gun(TAKIP), ...o.dosya,
    } as never })).id;
    await db.caseClient.create({ data: { caseId, clientId } as never });
    await db.caseLawyer.create({ data: { caseId, lawyerId } as never });
    const caseDebtorId = (await db.caseDebtor.create({ data: { caseId, debtorId, role: 'ASIL_BORCLU' } as never })).id;
    await tebligliUcuncuKisi(db, tenantId, caseId, caseDebtorId);
    for (const k of o.kalemler) {
      await db.claimItem.create({ data: {
        tenantId, caseId, itemType: k.tur ?? 'PRINCIPAL', status: 'ACTIVE', originalAmount: k.tutar, demandedAmount: k.tutar, amount: k.tutar, currency: k.paraBirimi ?? 'TRY',
        description: k.tur ?? 'Asıl alacak', liableDebtorIds: [],
        ...(k.faizsiz ? { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: userId, noInterestConfirmedAt: new Date() } : { interestAccrualStatus: 'ACCRUES' }),
        ...k.ek,
      } as never });
    }
    if (o.odeme) {
      const r = await gonder('/collections', { caseId, idempotencyKey: `tek-${randomUUID()}`, caseDebtorId, amount: o.odeme.tutar, currency: paraBirimi, type: 'BANK_TRANSFER', date: o.odeme.gun, sourceType: 'MANUAL' });
      expect(r.status).toBe(201);
      expect(await db.collectionAllocationHold.count({ where: { tenantId, collection: { caseId }, status: 'HELD' } })).toBe(o.odeme.mahsup ? 0 : 1);
    }
    return { caseId, clientId, paraBirimi };
  }

  /** Dosyanın borcunu gösteren her uç: [uç, toplam borç (undefined: uçta yok), kalan borç, tutar yoksa neden]. */
  async function tutarlar(caseId: string, paraBirimi: string) {
    const ozet = await govde(`/cases/${caseId}/calculation-summary?date=${bugun}`);
    const motor = ozet.motorHesabi.paraBirimleri.find((p: { paraBirimi: string }) => p.paraBirimi === paraBirimi);
    const kapak = await govde(`/collections/cover/${caseId}`);
    const kapanis = await govde(`/collections/check-completion/${caseId}`);
    const ozetMotoru = await govde(`/summary-engine/case/${caseId}`);
    const finans = await govde(`/cases/${caseId}/finance-summary`);
    const on = await gonder(`/cases/${caseId}/payment-preview`, { amount: 10, currency: paraBirimi });
    expect([200, 201]).toContain(on.status);
    const etki = on.body.balanceImpact;
    // Örneklerde bugüne kadar işlemiş faiz kalemlerde karşılanmıyor: yeni ödeme bekletilir (YR-4), borçtan düşülmez
    // Kalemleri birden çok para biriminde olan dosyada kayıt ödemeyi reddeder; önizleme aynı nedeni söyler
    const karisik = (await db.claimItem.findMany({ where: { caseId, status: 'ACTIVE' }, distinct: ['currency'] })).length > 1;
    if (karisik) expect(on.body.acceptance).toMatchObject({ wouldAccept: false, blockingReasons: ['COLLECTION_CURRENCY_MISMATCH'] });
    else expect(on.body.acceptance.warnings).toContain('ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED');
    const tekParaBirimi = ozet.paraBirimiDurumu.durum === 'TEK_PARA_BIRIMI_TL';
    return {
      ozet, etki, karisik,
      satirlar: [
        ['hesap özeti, motor paneli', motor?.toplamBorc ?? null, motor?.kalanBorc ?? null, (motor ?? ozet.motorHesabi).gerekceler.join(' ')],
        // Harç tarifesi TL olduğu için dövizli dosyada bu alanlar zaten tek sayı olarak gösterilmez: boş ve nedeni yazılı
        ['hesap özeti, düz alanlar', tekParaBirimi ? ozet.toplamBorc : 'yok', tekParaBirimi ? ozet.kalanBorc : 'yok', ozet.hesaplanamamaNedeni],
        ['kapak hesabı', kapak.totalClaim, kapak.remainingDebt, kapak.unavailableReason],
        ['kapanış kontrolü', 'yok', kapanis.remainingDebt, kapanis.message],
        ['özet motoru', ozetMotoru.totals.toplamBorc, ozetMotoru.totals.sonBorc, ozetMotoru.unavailableReason],
        ['finans özeti', 'yok', finans.balance, finans.unavailableReason],
        ['ödeme ön izlemesi', 'yok', etki.currentOutstandingAmount, etki.unavailableReason],
      ] as Array<[string, number | null | 'yok', number | null | 'yok', string | null | undefined]>,
    };
  }

  it.each(ORNEKLER.map((o, i) => [o.ad, o, i] as const))('%s', async (_ad, ornek, i) => {
    const { caseId, clientId, paraBirimi } = await dosyaKur(ornek, i);
    const rapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`);
    const toplam: number | null = rapor.claimDetails.totalClaim;
    const kalan: number | null = rapor.balance.remainingDebt;
    expect([toplam !== null, kalan !== null]).toEqual([ornek.hesaplanir, ornek.hesaplanir]);
    if (kalan !== null && toplam !== null) {
      // Ayırt edici: işlemiş faiz var, yani asıl alacak eksi tahsilat bu tutarı tutturamaz
      expect(rapor.claimDetails.interestAmount).toBeGreaterThan(0);
      expect(kalan).toBeCloseTo(toplam - (ornek.odeme?.mahsup ? ornek.odeme.tutar : 0), 2);
    }

    const { ozet, etki, karisik, satirlar } = await tutarlar(caseId, paraBirimi);
    expect(satirlar.map(([uc, t, k]) => [uc, t, k])).toEqual(satirlar.map(([uc, t, k]) => [uc, t === 'yok' ? 'yok' : toplam, k === 'yok' ? 'yok' : kalan]));
    if (!ornek.hesaplanir) {
      expect(satirlar.filter(([, , , neden]) => !String(neden ?? '').trim()).map(([uc]) => uc)).toEqual([]);
      // Boş tutar sıfır değildir ve yerine asıl alacak eksi tahsilat konmaz
      expect(etki).toMatchObject({ appliedAmount: 0, overpaymentAmount: 0, projectedOutstandingAmount: null }); // bekletilen ödeme
      expect([ozet.takipSonrasiFaiz, ozet.sonBorc, ozet.kalanAnapara, ...ozet.tahsilOranlari.map((x: { tutar: number | null }) => x.tutar)].filter((x) => x !== null)).toEqual([]);
    } else {
      expect(etki.projectedOutstandingAmount).toBe(kalan);
      if (!ornek.odeme && !ornek.takipBelgesiFarki && !/takip öncesi/.test(ornek.ad)) {
        // Takip gününde işlemiş faiz yoktur: ödeme mahsup edilir ve kalan borç ödeme kadar azalır
        const ilkGun = (await gonder(`/cases/${caseId}/payment-preview`, { amount: 10, currency: paraBirimi, paymentDate: TAKIP })).body;
        const ilkKalan = (await govde(`/reports/case-debt/${caseId}?calculationDate=${TAKIP}`)).balance.remainingDebt;
        expect(ilkGun.balanceImpact).toMatchObject({ currentOutstandingAmount: ilkKalan, appliedAmount: karisik ? 0 : 10, projectedOutstandingAmount: karisik ? ilkKalan : iki(ilkKalan - 10) });
      }
      if (ozet.paraBirimiDurumu.durum !== 'TEK_PARA_BIRIMI_TL') {
        expect([ozet.toplamBorc, ozet.sonBorc, ozet.kalanBorc]).toEqual([null, null, null]);
        expect(ozet.hesaplanamamaNedeni).toBeTruthy();
      }
    }

    // Kalan ana para da motorun mahsup sonucudur; hesap durduysa asıl alacak eksi tahsilat yazılmaz
    const motor = ozet.motorHesabi.paraBirimleri.find((p: { paraBirimi: string }) => p.paraBirimi === paraBirimi);
    expect(rapor.balance.remainingPrincipal).toBe(motor.kalanAnapara);

    // Faiz: rapor, hesap özeti ve özet motoru
    const faiz = await govde(`/reports/interest/${caseId}?endDate=${bugun}`);
    expect(motor.toplamFaiz).toBe(rapor.claimDetails.interestAmount);
    // Oran uyarısı: Hesap Özeti ve kapak aynı bilgiyi okur. Doğrulanmış tablo satırına dayanmayan tek dönem (banka oranı, kayıttan gelen takip öncesi faiz) yeter.
    if (ornek.hesaplanir) {
      const yalnizTablo = !ornek.kalemler.some((k) => (k.paraBirimi ?? 'TRY') !== 'TRY' || k.tur === 'PRE_INTEREST');
      expect([ozet.faizOranlariDogrulandi, rapor.claimDetails.interestRatesVerified]).toEqual([yalnizTablo, yalnizTablo]);
      expect(rapor.claimDetails.interestVerified).toBe(false); // soru 56-A kapısı ayrı ve kapalı
    }
    if (ozet.paraBirimiDurumu.durum === 'TEK_PARA_BIRIMI_TL') {
      expect([ozet.takipOncesiFaiz, ozet.takipSonrasiFaiz]).toEqual([motor.takipOncesiFaiz, motor.takipSonrasiFaiz]);
    }
    if (ornek.hesaplanir) expect(faiz.interestDetails.calculatedAmount).toBe(motor.toplamFaiz);

    // Belgeler ve dışa aktarma: takip günü belgeleri raporun o günkü toplamını, 89/1 bildirimi bugünkü kalan borcu yazar; hesap durduysa çıktı da durur
    const takipGunu: number | null = (await govde(`/reports/case-debt/${caseId}?calculationDate=${TAKIP}`)).claimDetails.totalClaim;
    const tekToplam = rapor.otherCurrencies.length === 0; // birden fazla para biriminde resmî belge durur
    const takipBelgesi = ornek.takipBelgesiFarki ?? (tekToplam ? takipGunu : null);
    const veri = (await govde(`/documents/case/${caseId}/preview-data`)).amounts;
    expect([veri.total, veri.total === null ? Boolean(veri.interestUnavailableReason) : true]).toEqual([takipBelgesi, true]);
    const belgeler: Record<string, string> = {};
    for (const [ad, yol] of [['takip talebi', `/template-engine/takip-talebi/case/${caseId}`], ['Word', `/template-engine/case/${caseId}/word`], ['XML', `/template-engine/case/${caseId}/xml`], ['ödeme emri', `/documents/case/${caseId}/payment-order`], ['UYAP dosyası', `/documents/case/${caseId}/uyap-xml`]]) {
      belgeler[ad] = belgeTutari(await al(yol).responseType('blob'), takipBelgesi);
    }
    for (const [ad, yol, istek] of GUN_BELGELERI) belgeler[ad] = belgeTutari(await gonder(`/documents/case/${caseId}/${yol}`, { ...istek, thirdPartyId: ucuncuKisiNo(caseId) }).responseType('blob'), tekToplam ? kalan : null);
    // Faiz isteyen dosyada /documents UYAP dosyası her zaman durur: biçim faizin türünü, oranını ve gününü yazamıyor
    const gunKapisi = ornek.kapilar?.['89/1'];
    const kapilar: Record<string, string | undefined> = {
      ...(takipBelgesi === null ? {} : { 'UYAP dosyası': 'UYAP_TAKIP_TALEBI_FAIZ_FARKI' }), ...ornek.kapilar, ...(gunKapisi ? Object.fromEntries(GUN_BELGELERI.map(([ad]) => [ad, gunKapisi])) : {}),
    };
    expect(belgeler).toEqual(Object.fromEntries(Object.keys(belgeler).map((ad) => [ad, kapilar[ad] ? `durdu: ${kapilar[ad]}` : 'uyumlu'])));

    // Kırılım: borç raporu ve kapak hesabı motorun asıl alacak / faiz / masraf ayrımını aynen yazar
    const kapak = await govde(`/collections/cover/${caseId}`);
    const yanToplam = (x: Record<string, number | null>) => (x.expenseAmount === null ? null : iki(x.expenseAmount! + x.feeAmount! + x.attorneyFeeAmount! + x.otherAmount!));
    const kirilim = [motor.asilAlacak, motor.toplamFaiz, ornek.hesaplanir ? motor.masrafVeFeri : null];
    expect([rapor.claimDetails.interestAmount, yanToplam(rapor.claimDetails)]).toEqual(kirilim.slice(1));
    expect([kapak.interestAmount, yanToplam(kapak)]).toEqual(kirilim.slice(1));
    if (ornek.hesaplanir) expect([rapor.claimDetails.principalAmount, kapak.principalAmount]).toEqual([motor.asilAlacak, motor.asilAlacak]);
    // Takip günü belgesinin kırılımı raporun o günkü kırılımıdır
    if (takipBelgesi !== null && !ornek.takipBelgesiFarki) {
      const ilk = (await govde(`/reports/case-debt/${caseId}?calculationDate=${TAKIP}`)).claimDetails;
      expect([veri.principal, veri.interest, veri.expenses]).toEqual([ilk.principalAmount, ilk.interestAmount, yanToplam(ilk)]);
    }
    // Müvekkil ekstresindeki ödenmemiş faiz satırı: motorun aynı günkü kalan faizi; hesap durduysa satır yok
    expect(await ekstreFaizTutarlari(caseId, paraBirimi)).toEqual(motor.kalanFaiz === null ? [] : [motor.kalanFaiz]);

    // Takip gününden bugüne fark: iki uçtaki tutar raporun aynı günkü kalan borcudur ve satırlar farkı kuruşu kuruşuna verir
    const ilkRapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${TAKIP}`);
    const degisim = await govde(`/reports/debt-change/${caseId}`);
    expect([degisim.ilkGun, degisim.sonGun]).toEqual([TAKIP, bugun]);
    const satir = degisim.paraBirimleri.find((x: DebtChangeCurrency) => x.paraBirimi === paraBirimi);
    expect([satir.ilkBorc, satir.sonBorc]).toEqual([ilkRapor.balance.remainingDebt, kalan]);
    for (const x of degisim.paraBirimleri as DebtChangeCurrency[]) degisimDenetle(x, ornek.hesaplanir);
    if (ornek.odeme && !ornek.odeme.mahsup) expect(satir.bekleyenTahsilatlar).toEqual([{ gun: ornek.odeme.gun, tutar: ornek.odeme.tutar }]);

    // Dosya listeleri: alacak toplamı iptal / feragat edilen kalemi saymaz; öteki para birimi dosya parasına katılmaz
    const alacaklar = new Map<string, number>();
    for (const k of ornek.kalemler) if (!['CANCELLED', 'WAIVED'].includes(String(k.ek?.status))) alacaklar.set(k.paraBirimi ?? paraBirimi, iki((alacaklar.get(k.paraBirimi ?? paraBirimi) ?? 0) + k.tutar));
    const claimTotals = [...alacaklar].map(([currency, total]) => ({ currency, total })).sort((x, y) => (x.currency < y.currency ? -1 : 1));
    for (const yol of ['/cases?limit=100', `/clients/${clientId}/cases`]) {
      const b = await govde(yol);
      const satir = (b.data ?? b.cases ?? b).find((c: { id: string }) => c.id === caseId);
      expect([yol, satir.totalClaim, satir.claimTotals]).toEqual([yol, claimTotals.length === 1 ? claimTotals[0].total : null, claimTotals]);
    }
    // Özet motoru: asıl alacak yalnız dosya para biriminden; öteki borç ayrıca ve raporla aynı
    const ozetMotoru = await govde(`/summary-engine/case/${caseId}`);
    const satirTutari = (key: string) => ozetMotoru.sections.flatMap((x: any) => x.lines).find((x: any) => x.key === key).amount;
    expect([satirTutari('principal_line'), ozetMotoru.otherCurrencies]).toEqual([motor.asilAlacak, rapor.otherCurrencies.map(({ totalCollected: _t, ...x }: any) => x)]);
    expect(ozetMotoru.sections.find((x: any) => x.key === 'toplam').sectionTotal).toBe(kalan);
    expect((await govde(`/cases/${caseId}/finance-summary`)).otherCurrencies).toEqual(ozetMotoru.otherCurrencies);

    // Liste ve ayrıntı uçlarında borç alanı yoktur; bir gün eklenirse raporun kalanı ya da toplamı olmak zorundadır
    const izinli = [toplam, kalan, ...rapor.otherCurrencies.flatMap((x: { totalClaim: number | null; remainingDebt: number | null }) => [x.totalClaim, x.remainingDebt])];
    for (const yol of ['/cases?limit=100', `/cases/${caseId}`, `/clients/${clientId}/cases`, '/reports/cases-with-summary', `/claim-items/case/${caseId}/summary`, `/cases/${caseId}/calculation-summary?date=${bugun}`, `/interest-engine/case/${caseId}/balance/display`, `/reports/case-debt/${caseId}?calculationDate=${bugun}`]) {
      const r = await al(yol);
      expect([yol, r.status]).toEqual([yol, 200]);
      const satir = /^\/(cases\?|reports\/cases)/.test(yol) ? (r.body.data ?? r.body.cases ?? r.body).find((c: { id: string }) => c.id === caseId) : r.body;
      expect(satir).toBeTruthy();
      expect([yol, borcAlanlari(satir).filter(([, tutar]) => !izinli.includes(tutar))]).toEqual([yol, []]);
    }
  });

  /** Kural motorunun önerileri: kapatma önerisi var mı, borç hesaplanamadıysa nedeni. */
  async function kuralMotoru(caseId: string, kim = userId) {
    const r = await al(`/policy-engine/cases/${caseId}/next-actions`).set('x-test-user-id', kim);
    expect(r.status).toBe(200);
    return { kapat: r.body.data.some((x: { actionCode: string }) => x.actionCode === 'FINALIZE_CASE'), neden: r.body.meta.debtUnavailableReason, govde: r.body };
  }
  const tamOdeme: Odeme = { tutar: 36_500, gun: TAKIP, mahsup: true };

  it('kural motoru kapatmayı yalnız motorun kalan borcu sıfırsa önerir; asıl alacak eksi tahsilat kapatma nedeni değildir', async () => {
    const odenen = (await dosyaKur({ ad: 'tam ödenen', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: tamOdeme, hesaplanir: true }, 93)).caseId;
    expect((await govde(`/collections/check-completion/${odenen}`)).canClose).toBe(true);
    expect(await kuralMotoru(odenen)).toMatchObject({ kapat: true, neden: undefined });

    // Masraf ödenmedi: olgu deposunda eski "borç = tahsilat" kaydı dursa da kapatma önerilmez
    const masrafli = (await dosyaKur({ ad: 'masrafı kalan', kalemler: [{ tutar: 36_500, ek: yasal }, { ...masraf, tutar: 777.43 }], odeme: tamOdeme, hesaplanir: true }, 94)).caseId;
    await app.get(FactStoreService, { strict: false }).writeFacts(masrafli, { 'case.total_debt_amount': 36_500, 'case.collected_amount': 36_500 } as never);
    expect((await govde(`/collections/check-completion/${masrafli}`)).remainingDebt).toBeGreaterThan(0);
    expect(await kuralMotoru(masrafli)).toMatchObject({ kapat: false, neden: undefined });

    // Dosya parasındaki borç bitti, sonradan eklenen döviz alacağı duruyor (iki para birimli dosyaya ödeme girişi zaten reddedilir)
    const ikiPara = (await dosyaKur({ ad: 'iki paralı', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 36_500, ek: yasal }], odeme: tamOdeme, hesaplanir: true }, 95)).caseId;
    expect((await kuralMotoru(ikiPara)).kapat).toBe(true);
    await db.claimItem.create({ data: { tenantId, caseId: ikiPara, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 1_111, demandedAmount: 1_111, amount: 1_111, currency: 'USD', description: 'Döviz alacağı', liableDebtorIds: [], interestAccrualStatus: 'ACCRUES', ...usd } as never });
    expect(await kuralMotoru(ikiPara)).toMatchObject({ kapat: false, neden: undefined });
  });

  it.each<[string, Ornek, RegExp]>([
    ['hesap durduysa', { ad: 'duran', kalemler: [{ tutar: 36_500, ek: { ...yasal, interestStartDate: gun('2020-01-01') } }], odeme: { tutar: 36_500, gun: '2026-10-01', mahsup: false }, hesaplanir: false }, /oran tablosunda oran yok/],
    ['tahsilat mahsup bekliyorsa', { ad: 'bekleyen', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: { tutar: 40_000, gun: '2026-10-01', mahsup: false }, hesaplanir: true }, /[Mm]ahsubu bekleyen/],
  ])('kural motoru %s karar üretmez ve nedenini yazar', async (_ad, ornek, neden) => {
    const { caseId } = await dosyaKur(ornek, 96 + (ornek.hesaplanir ? 1 : 0));
    await app.get(FactStoreService, { strict: false }).writeFacts(caseId, { 'case.total_debt_amount': 36_500, 'case.collected_amount': 36_500 } as never);
    const sonuc = await kuralMotoru(caseId);
    expect([sonuc.kapat, sonuc.neden]).toEqual([false, expect.stringMatching(neden)]);
  });

  it('mali izni olmayan kişiye kural motoru ödenmiş ve ödenmemiş dosyada aynı yanıtı verir', async () => {
    const izinsiz = (await db.user.create({ data: { tenantId, email: `izinsiz-${ek}@example.test`, name: 'Sentetik', surname: 'İzinsiz', role: 'ADMIN' } })).id;
    const kalemler: Kalem[] = [{ tutar: 36_500, ek: yasal }];
    const odenmemis = (await dosyaKur({ ad: 'ödenmemiş', kalemler, hesaplanir: true }, 98)).caseId;
    const odenmis = (await dosyaKur({ ad: 'ödenmiş', kalemler, odeme: tamOdeme, hesaplanir: true }, 99)).caseId;
    expect((await kuralMotoru(odenmis)).kapat).toBe(true); // ölçü duyarlıdır
    const [once, sonra] = [await kuralMotoru(odenmemis, izinsiz), await kuralMotoru(odenmis, izinsiz)];
    expect(sonra.govde).toEqual(once.govde);
    expect([sonra.kapat, sonra.neden]).toEqual([false, expect.stringMatching(/görme izniniz olmadığı için/)]);
    for (const yol of [`/cases/${odenmis}/finance-summary`, `/interest-engine/case/${odenmis}/balance`, `/interest-engine/case/${odenmis}/balance/display`, `/reports/case-debt/${odenmis}`, `/reports/interest/${odenmis}`, `/reports/debt-change/${odenmis}`]) {
      const r = await al(yol).set('x-test-user-id', izinsiz);
      expect([yol, r.status, r.body.code]).toEqual([yol, 403, 'CLIENT_FINANCE_SCOPE_DENIED']);
    }
  });

  it('kapanmış dosyaya kapatma önerilmez (tam ödenmiş, sonra kapatılmış)', async () => {
    const { caseId } = await dosyaKur({ ad: 'kapanan', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: tamOdeme, hesaplanir: true }, 100);
    expect((await kuralMotoru(caseId)).kapat).toBe(true);
    const sonuc: Array<[string, boolean]> = [];
    expect((await govde(`/collections/check-completion/${caseId}`)).canClose).toBe(true);
    for (const caseStatus of ['HITAM', 'INFAZ', 'FERAGAT', 'SULH']) {
      await db.case.update({ where: { id: caseId }, data: { caseStatus } as never });
      app.get(FactStoreService, { strict: false }).invalidateCache(caseId);
      sonuc.push([caseStatus, (await kuralMotoru(caseId)).kapat]);
      expect(await govde(`/collections/check-completion/${caseId}`)).toMatchObject({ canClose: false, remainingDebt: 0, message: 'Dosya zaten kapalı.' });
    }
    expect(sonuc).toEqual([['HITAM', false], ['INFAZ', false], ['FERAGAT', false], ['SULH', false]]);
  });

  it('tahsilat iptali onay beklerken kapanış ucu da kural motoru da "kapatılabilir" demez; talep reddedilince yeniden der', async () => {
    const { caseId } = await dosyaKur({ ad: 'iptal bekleyen', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: tamOdeme, hesaplanir: true }, 101);
    const tahsilat = await db.collection.findFirstOrThrow({ where: { tenantId, caseId } });
    const talep = await gonder(`/collections/${tahsilat.id}/cancel`, { cancelReason: 'Sentetik iptal gerekçesi' });
    expect([200, 201, 202]).toContain(talep.status);
    const kapanis = await govde(`/collections/check-completion/${caseId}`);
    expect([kapanis.canClose, kapanis.message]).toEqual([false, expect.stringMatching(/iptali onay bekliyor/)]);
    expect(await kuralMotoru(caseId)).toMatchObject({ kapat: false, neden: expect.stringMatching(/iptali onay bekliyor/) });

    await db.officeApprovalRequest.updateMany({ where: { tenantId, targetRef: tahsilat.id }, data: { status: 'REJECTED' } });
    expect((await govde(`/collections/check-completion/${caseId}`)).canClose).toBe(true);
    expect((await kuralMotoru(caseId)).kapat).toBe(true);
  });

  it('dövizli dosyada deftere girmemiş Türk Lirası ödeme varken kalan borç yazılmaz; finans özeti iki para birimini toplamaz', async () => {
    const { caseId, paraBirimi } = await dosyaKur({ ad: 'karışık ödemeli', paraBirimi: 'USD', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 4_321, paraBirimi: 'USD', ek: usd }], odeme: { tutar: 321, gun: TAKIP, mahsup: true }, hesaplanir: true }, 102);
    expect((await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`)).balance.remainingDebt).toBeGreaterThan(0);
    // Para birimi denetiminden önceki kayıt: bugün kayıt ucu bu ödemeyi reddeder
    await db.collection.create({ data: { tenantId, caseId, amount: 8_000, currency: 'TRY', date: gun(TAKIP), status: 'CONFIRMED', type: 'BANK_TRANSFER', channel: 'BANKA', idempotencyKey: `eski-${randomUUID()}` } as never });
    const finans = await govde(`/cases/${caseId}/finance-summary`);
    expect([finans.currency, finans.totalDues, finans.totalCollections, finans.otherCurrencyTotals]).toEqual(['USD', 0, 321, [{ currency: 'TRY', totalDues: 0, totalCollections: 8_000 }]]);
    expect(finans.collectionsByChannel.map((x: { amount: number }) => x.amount)).toEqual([321]);
    const { satirlar } = await tutarlar(caseId, paraBirimi);
    expect(satirlar.filter(([, , kalan]) => typeof kalan === 'number').map(([uc]) => uc)).toEqual([]);
    expect(satirlar.filter(([, , kalan]) => kalan === null).length).toBeGreaterThanOrEqual(5);
    expect((await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`)).balance.remainingDebt).toBeNull();
  });

  /** Müvekkil ekstresinde bu dosya için yazılacak ödenmemiş faiz satırı sayısı. */
  const ekstreFaizi = async (caseId: string, currency: string, donemSonu = bugun): Promise<number> => (await ekstreFaizTutarlari(caseId, currency, donemSonu)).length;
  async function ekstreFaizTutarlari(caseId: string, currency: string, donemSonu = bugun): Promise<number[]> {
    const servis = new ClientStatementService(db as never, {} as never, app.get(CaseBalanceService, { strict: false })) as any;
    return (await servis.loadAccruedInterest(tenantId, [caseId], gun(donemSonu), undefined, currency)).map((x: { amount: Prisma.Decimal }) => Number(x.amount));
  }

  it('borç değişimi: oran değişikliği, sonradan alınan ödeme ve tahsilattan sonraki matrah kalem kalem yazılır', async () => {
    const { caseId } = await dosyaKur({ ad: 'değişen', kalemler: [{ tutar: 36_500, ek: yasal }, { ...masraf, tutar: 777.43 }], hesaplanir: true }, 120);
    // Defterde olup dağılımı yazılmamış ödeme: ayrım doğrulanmadığı için uçta tutar yazılmaz; açıklama motorun kendi sonucuyla ölçülür
    const { id: collectionId } = await eskiOdeme(caseId, 5_000, 'TRY', '2026-10-01');
    await db.ledgerEntry.create({ data: { tenantId, caseId, collectionId, entryType: 'PAYMENT', amount: 5_000, currency: 'TRY', entryDate: gun('2026-10-01') } });
    const dun = async (gunu: string) => {
      const balance = await app.get(CaseBalanceService, { strict: false }).computeCaseBalance(tenantId, caseId, gunu);
      return { balance, account: await loadEngineAccount(db as never, { tenantId, caseId, balance }) };
    };
    const [satir] = explainDebtChange(await dun('2026-09-11'), await dun('2026-10-11'), new Map()).paraBirimleri;
    degisimDenetle(satir, true);
    // 36.500 × %31 / 365 = günde 31 TL. 11.09 – 01.10: 20 gün = 620. Ödeme: masraf 777,43 + 30 günlük faiz 930 + anapara 3.292,57
    expect(satir.tahsilatlar).toEqual([expect.objectContaining({ gun: '2026-10-01', dusulen: 5_000, artan: 0, masraf: 777.43, faiz: 930, anapara: 3_292.57 })]);
    expect(satir.faizler.map((x) => [x.baslangic, x.bitis, x.gun, x.matrah, x.tutar])).toEqual([
      ['2026-09-11', '2026-10-01', 20, 36_500, 620],
      ['2026-10-01', '2026-10-11', 10, 33_207.43, iki(33_207.43 * 0.31 * 10 / 365)],
    ]);
    const uc = (await govde(`/reports/debt-change/${caseId}?from=2026-09-11&to=2026-10-11`)).paraBirimleri[0];
    expect(uc).toMatchObject({ durum: 'HESAPLANMADI', ilkBorc: null, sonBorc: null, fark: null, faizler: [], tahsilatlar: [], neden: expect.stringMatching(/ayrımı doğrulanamadı/) });
  });

  it('borç değişimi: mahsup edilmiş ödeme aralıktaysa tahsilat satırıdır; gün hataları ve başka kiracının dosyası açıklanır', async () => {
    const { caseId } = await dosyaKur({ ad: 'aralıkta ödemeli', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: { tutar: 5_000, gun: TAKIP, mahsup: true }, hesaplanir: true }, 121);
    const [satir] = (await govde(`/reports/debt-change/${caseId}?from=2026-08-15&to=2026-09-11`)).paraBirimleri;
    degisimDenetle(satir, true);
    expect(satir).toMatchObject({ ilkBorc: 36_500, sonBorc: iki(31_500 + 31_500 * 0.31 * 10 / 365), tahsilatlar: [{ gun: TAKIP, dusulen: 5_000, anapara: 5_000, faiz: 0, masraf: 0 }] });
    for (const [sorgu, ileti] of [['from=2026-09-11&to=2026-09-11', /önce olmalıdır/], ['from=2026-09-12&to=2026-09-11', /önce olmalıdır/], ['from=2026-02-30', /takvimde yok/]] as const) {
      const r = await al(`/reports/debt-change/${caseId}?${sorgu}`);
      expect([sorgu, r.status, r.body.message]).toEqual([sorgu, 400, expect.stringMatching(ileti)]);
    }
    expect((await al(`/reports/debt-change/yok-${ek}`)).status).toBe(404);
  });

  it('tek defterli ödemesi iptal edilmiş dosyada da deftere girmemiş Türk Lirası ödeme varken kalan borç ve 89/1 çıkmaz', async () => {
    const { caseId, paraBirimi } = await dosyaKur({ ad: 'iptalli karışık', paraBirimi: 'USD', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 4_321, paraBirimi: 'USD', ek: usd }], odeme: { tutar: 321, gun: TAKIP, mahsup: true }, hesaplanir: true }, 104);
    const odeme = await db.ledgerEntry.findFirstOrThrow({ where: { tenantId, caseId, entryType: 'PAYMENT' } });
    const { id: _id, createdAt: _c, updatedAt: _u, ...alanlar } = odeme as any;
    await db.ledgerEntry.create({ data: { ...alanlar, collectionId: null, entryType: 'REVERSAL', reversesLedgerEntryId: odeme.id, amount: odeme.amount.negated(), metadata: undefined } as never });
    await db.collection.updateMany({ where: { tenantId, caseId }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    const kalan = async () => (await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`)).balance.remainingDebt;
    expect(await kalan()).toBeGreaterThan(4_321); // iptal tek başına hesabı durdurmaz
    expect(await ekstreFaizi(caseId, 'USD')).toBe(1);
    await db.collection.create({ data: { tenantId, caseId, amount: 8_000, currency: 'TRY', date: gun(TAKIP), status: 'CONFIRMED', type: 'BANK_TRANSFER', channel: 'BANKA', idempotencyKey: `eski-${randomUUID()}` } as never });
    expect(await kalan()).toBeNull();
    expect(await ekstreFaizi(caseId, 'USD')).toBe(0);
    const { satirlar } = await tutarlar(caseId, paraBirimi);
    expect(satirlar.filter(([, , tutar]) => typeof tutar === 'number').map(([uc]) => uc)).toEqual([]);
    const bildirim = await gonder(`/documents/case/${caseId}/ihbarname-89-1`, { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres' });
    expect([bildirim.status, bildirim.body.message]).toEqual([400, expect.stringMatching(/mahsup kaydı olmayan eski tahsilat/)]);
  });

  const tlyeCevrilen = { fxClaimForm: 'TAKIP_TARIHI_KURU', exchangeDate: gun(TAKIP), fxRate: 40, fxRateType: 'EFEKTIF_SATIS', fxRateSource: 'Sentetik kur' };
  const eskiOdeme = (caseId: string, amount: number, currency: string, odemeGunu: string) =>
    db.collection.create({ data: { tenantId, caseId, amount, currency, date: gun(odemeGunu), status: 'CONFIRMED', type: 'BANK_TRANSFER', channel: 'BANKA', idempotencyKey: `eski-${randomUUID()}` } as never });

  it.each([[TAKIP, 107], ['2026-10-01', 108]])('Türk Lirasına çevrilen alacakta deftere girmemiş döviz ödemesi (%s) varken hiçbir uç tam borcu yazmaz', async (odemeGunu, sira) => {
    const { caseId } = await dosyaKur({ ad: 'çevrilen, deftersiz ödemeli', paraBirimi: 'USD', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 777.43, paraBirimi: 'USD', ek: usd }], odeme: { tutar: 100, gun: TAKIP, mahsup: true }, hesaplanir: true }, sira);
    // S52-A'dan sonra çevrilen dosyada kursuz mahsup yapılmaz; eski derlemenin yazdığı döviz defteri çevrimden önceki ödemeyle kurulur
    await db.case.update({ where: { id: caseId }, data: tlyeCevrilen as never });
    await db.claimItem.updateMany({ where: { tenantId, caseId }, data: { ...yasal, interestRateSchedule: Prisma.DbNull } as never });
    const odeme = await db.ledgerEntry.findFirstOrThrow({ where: { tenantId, caseId, entryType: 'PAYMENT' } });
    await db.ledgerEntry.create({ data: { tenantId, caseId, entryType: 'REVERSAL', reversesLedgerEntryId: odeme.id, amount: odeme.amount.negated(), currency: odeme.currency, entryDate: odeme.entryDate } });
    await db.collection.updateMany({ where: { tenantId, caseId }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    const borc = async () => (await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`)).otherCurrencies.map((x: any) => [x.currency, x.remainingDebt !== null]);
    expect([await borc(), await ekstreFaizi(caseId, 'TRY')]).toEqual([[['TRY', true]], 1]);
    await eskiOdeme(caseId, 200, 'USD', odemeGunu);
    expect([await borc(), await ekstreFaizi(caseId, 'TRY')]).toEqual([[['TRY', false]], 0]);
    expect((await gonder(`/documents/case/${caseId}/ihbarname-89-1`, { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres' })).status).toBe(400);
  });

  // Soru 50-A: TAH hattının hesap kuralıyla (unledgered-collections.ts) koşulsuz çalışır; dosya yoksa test atlanmaz, düşer
  it.each([['takip gününde', TAKIP, 122], ['takipten sonra', '2026-10-05', 123]])('mahsup kaydı olmayan 7.000 TL eski ödeme (%s) varken hiçbir borç belgesi çıkmaz, ön izleme tutar yazmaz', async (_ad, odemeGunu, sira) => {
    const { caseId } = await dosyaKur({ ad: 'eski ödemeli', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: { tutar: 777.43, gun: TAKIP, mahsup: true }, hesaplanir: true }, sira);
    const sablon = `ESKI-ODEME-${sira}-${ek}`;
    await db.documentTemplate.create({ data: { code: sablon, name: sablon, title: sablon, category: 'HACIZ_MUZEKKERESI', templateContent: 'Borç: {{total}} TL', isActive: true } as never });
    const kayitlar = () => Promise.all([db.documentArtifact.count({ where: { tenantId, caseId } }), db.interestCalculationRecord.count({ where: { tenantId, caseId } })]);
    const belgeler = async () => {
      const sonuc: Array<[string, string]> = [];
      const ekle = async (ad: string, istek: request.Test) => {
        const r = await istek.responseType('blob');
        sonuc.push([ad, r.status < 300 ? 'üretildi' : JSON.parse(belgeMetni(r.body)).message]);
      };
      for (const yol of ['takip-talebi/case/:id', 'case/:id/word', 'case/:id/pdf', 'case/:id/xml', 'case/:id/udf', 'case/:id/udf/download', 'odeme-emri/case/:id', 'case/:id/word?type=odeme-emri', 'case/:id/pdf?type=odeme-emri']) {
        await ekle(yol, al(`/template-engine/${yol.replace(':id', caseId)}`));
      }
      for (const bicim of ['docx', 'pdf', 'xml']) for (const tur of bicim === 'xml' ? ['takip-talebi'] : ['takip-talebi', 'odeme-emri']) await ekle(`merkez ${tur} ${bicim}`, gonder(`/template-engine/cases/${caseId}/documents/${bicim}?type=${tur}`, {}));
      await ekle('kayıtlı şablon', al(`/documents/case/${caseId}/generate/${sablon}`));
      await ekle('ödeme emri', al(`/documents/case/${caseId}/payment-order`));
      for (const [ad, yol, istek] of GUN_BELGELERI) await ekle(ad, gonder(`/documents/case/${caseId}/${yol}`, { ...istek, thirdPartyId: ucuncuKisiNo(caseId) }));
      return sonuc;
    };
    // Ölçü duyarlıdır: eski ödeme yokken hepsi üretilir; `.udf` dosyası hiçbir dosyada verilmez (D08-03), dosyanın kendi engeli sayılmaz
    expect((await belgeler()).filter(([, sonuc]) => sonuc !== 'üretildi')).toEqual([['case/:id/udf/download', expect.stringMatching(/^UYAP'a yüklenecek dosya şu an verilmiyor/)]]);
    const once = await kayitlar();
    await eskiOdeme(caseId, 7_000, 'TRY', odemeGunu);
    expect((await belgeler()).filter(([, sonuc]) => !/mahsup kaydı olmayan eski tahsilat/.test(sonuc))).toEqual([]);
    const veri = (await govde(`/documents/case/${caseId}/preview-data`)).amounts;
    expect([veri.total, veri.interestUnavailableReason]).toEqual([null, expect.stringMatching(/mahsup kaydı olmayan eski tahsilat/)]);
    expect(await kayitlar()).toEqual(once); // duran belge ne kayıtlı çıktı ne hesap kaydı bırakır
    await db.documentTemplate.delete({ where: { code: sablon } });
  });

  it('ekstredeki faiz satırı: dövizli masraf kalemi ödemeyi sahiplenmez; dönem sonrası ve bekletilen ödeme satırı silmez', async () => {
    const TL: Kalem[] = [{ tutar: 36_500, ek: yasal }];
    const masrafli = (await dosyaKur({ ad: 'döviz masraflı', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [...TL, { ...masraf, tutar: 10, paraBirimi: 'USD' }], hesaplanir: true }, 109)).caseId;
    expect(await ekstreFaizi(masrafli, 'TRY')).toBe(1);
    await eskiOdeme(masrafli, 500, 'USD', '2026-10-01');
    expect(await ekstreFaizi(masrafli, 'TRY')).toBe(0);

    const donemli = (await dosyaKur({ ad: 'dönem sonrası', kalemler: TL, hesaplanir: true }, 110)).caseId;
    await eskiOdeme(donemli, 5_000, 'TRY', '2026-12-01');
    expect([await ekstreFaizi(donemli, 'TRY', '2026-10-31'), await ekstreFaizi(donemli, 'TRY', '2026-12-01')]).toEqual([1, 0]);

    // Ödeme alındıktan sonra eklenen döviz alacağı: dövizle ödeme kendi alacağına aittir, bekletilen TL ödeme borçtan düşülmez
    const bekleyen = (await dosyaKur({ ad: 'bekletilen', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: TL, odeme: { tutar: 5_000, gun: '2026-10-01', mahsup: false }, hesaplanir: true }, 111)).caseId;
    await db.claimItem.create({ data: { tenantId, caseId: bekleyen, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 1_111, demandedAmount: 1_111, amount: 1_111, currency: 'USD', description: 'Döviz alacağı', liableDebtorIds: [], interestAccrualStatus: 'ACCRUES', ...usd } as never });
    expect(await ekstreFaizi(bekleyen, 'TRY')).toBe(1);
    // Soru 50-A: mahsup kaydı olmayan eski tahsilat dosyanın bütün hesabını durdurur
    await eskiOdeme(bekleyen, 100, 'USD', '2026-10-01');
    expect([await ekstreFaizi(bekleyen, 'TRY'), await ekstreFaizi(bekleyen, 'USD')]).toEqual([0, 0]);
  });

  it('grup raporu iptal edilmiş tahsilatı saymaz; farklı para birimlerini tek sayıda toplamaz', async () => {
    const { caseId } = await dosyaKur({ ad: 'gruplu', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: { tutar: 5_000, gun: TAKIP, mahsup: true }, hesaplanir: true }, 105);
    const groupId = (await db.groupDefinition.create({ data: { tenantId, name: `Sentetik ${ek}` } as never })).id;
    await db.caseGroup.create({ data: { groupId, caseId } as never });
    const ozet = async () => { const r = await govde(`/reports/group/${groupId}`); return [r.totalAmount, r.totalCollection, r.collectionRate]; };
    expect(await ozet()).toEqual([36_500, 5_000, 14]);
    await db.collection.updateMany({ where: { tenantId, caseId }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    expect(await ozet()).toEqual([36_500, 0, 0]);
    const doviz = (await dosyaKur({ ad: 'gruplu döviz', paraBirimi: 'USD', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 10_000, paraBirimi: 'USD', ek: usd }], hesaplanir: true }, 106)).caseId;
    await db.caseGroup.create({ data: { groupId, caseId: doviz } as never });
    expect(await ozet()).toEqual([null, null, null]);
  });

  it("Türk Lirasına çevrilen döviz alacağında raporlar 'asıl alacak kayıtlı değil' demez; çevrildiğini ve tutarın yerini yazar", async () => {
    const { caseId } = await dosyaKur({ ad: 'çevrilen', paraBirimi: 'USD', dosya: tlyeCevrilen, kalemler: [{ tutar: 777.43, paraBirimi: 'USD', ek: yasal }], hesaplanir: false }, 91);
    const rapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`);
    const faiz = await govde(`/reports/interest/${caseId}?endDate=${bugun}`);
    for (const neden of [rapor.claimDetails.interestUnavailableReason, faiz.interestDetails.unavailableReason]) {
      expect(neden).toMatch(/Türk Lirasına çevrildi/);
      expect(neden).toMatch(/"TRY borcu" bölümünde/);
      expect(neden).not.toMatch(/kayıtlı değil/);
    }
    // Tutar değişmedi: dosya parasında sayı yok, çevrilen borç (777,43 × 40 + faizi) kendi satırında
    expect([rapor.claimDetails.totalClaim, rapor.balance.remainingDebt, faiz.interestDetails.calculatedAmount]).toEqual([null, null, null]);
    expect(rapor.otherCurrencies.map((x: any) => [x.currency, x.remainingDebt > 31_097.2])).toEqual([['TRY', true]]);
  });

  it('dövizle ödeme alındıktan sonra Türk Lirasına çevrilen alacakta da neden çevrilme olarak yazılır', async () => {
    const { caseId } = await dosyaKur({ ad: 'ödemeli çevrilen', paraBirimi: 'USD', dosya: { fxClaimForm: 'FIILI_ODEME_KURU' }, kalemler: [{ tutar: 777.43, paraBirimi: 'USD', ek: usd }], odeme: { tutar: 100, gun: TAKIP, mahsup: true }, hesaplanir: true }, 103);
    await db.case.update({ where: { id: caseId }, data: tlyeCevrilen as never });
    await db.claimItem.updateMany({ where: { tenantId, caseId }, data: { ...yasal, interestRateSchedule: Prisma.DbNull } as never });
    const rapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`);
    expect(rapor.claimDetails.interestUnavailableReason).toMatch(/Türk Lirasına çevrildi/);
    expect(rapor.claimDetails.interestUnavailableReason).not.toMatch(/asıl alacak kalemi kayıtlı değil/);
    // Ödeme kursuz mahsup edilmiş: neden, yapılabilecek yolu söyler (iptal, gerekçeli yeniden kayıt, kur)
    const motor = await govde(`/interest-engine/case/${caseId}/balance?asOfDate=${bugun}`);
    expect(JSON.stringify(motor.diagnostics)).toMatch(/ödeme günü kuru yazılmadan borçtan düşülmüş.*iptal edip gerekçesiyle yeniden kaydedin/);
    expect(JSON.stringify(motor.diagnostics)).not.toMatch(/Kuru kaynağıyla alacak kalemine yazın/);
    // Ödemenin günündeki kur kayıtlı değil: kalan borç hiçbir para biriminde yazılmaz
    expect([rapor.balance.remainingDebt, ...rapor.otherCurrencies.map((x: { remainingDebt: number | null }) => x.remainingDebt)].filter((x) => x !== null)).toEqual([]);
  });

  it('çevrilen alacağın Türk Lirası hesabı da durduysa rapor hesaplandı demez, duran hesabın nedenini yazar', async () => {
    const { caseId } = await dosyaKur({ ad: 'çevrilen, oransız', paraBirimi: 'USD', dosya: { ...tlyeCevrilen, fxClaimForm: 'VADE_KURU', exchangeDate: gun('2020-01-01') }, kalemler: [{ tutar: 777.43, paraBirimi: 'USD', ek: { ...yasal, interestStartDate: gun('2020-01-01'), dueDate: gun('2020-01-01') } }], hesaplanir: false }, 92);
    const rapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`);
    expect(rapor.claimDetails.interestUnavailableReason).toMatch(/Türk Lirasına çevrildi.*oran tablosunda oran yok/);
    expect(rapor.claimDetails.interestUnavailableReason).not.toMatch(/üzerinden hesaplandı/);
    expect(rapor.otherCurrencies.map((x: any) => [x.currency, x.remainingDebt])).toEqual([['TRY', null]]);
  });

  it('tahsilatın anapara / faiz ayrımı doğrulanamıyorsa hiçbir uç kalan borç yazmaz ve nedenini söyler (soru 19-A)', async () => {
    const { caseId, paraBirimi } = await dosyaKur({ ad: 'ayrımı bozulan', kalemler: [{ tutar: 36_500, ek: yasal }], odeme: { tutar: 5_000, gun: TAKIP, mahsup: true }, hesaplanir: true }, 90);
    // Müvekkil ekstresindeki ödenmemiş faiz satırı da aynı kurala uyar
    expect(await ekstreFaizi(caseId, 'TRY')).toBe(1);
    // Faiz başlangıcı sonradan öne alındı: kayıtlı mahsup o günkü işlemiş faizi karşılamamış olur
    await db.claimItem.updateMany({ where: { tenantId, caseId, itemType: 'PRINCIPAL' }, data: { interestStartDate: gun('2026-07-01') } });

    const rapor = await govde(`/reports/case-debt/${caseId}?calculationDate=${bugun}`);
    expect(rapor.claimDetails.totalClaim).toBeGreaterThan(36_500); // hesap durmadı; yalnız ayrım doğrulanmıyor
    expect(await ekstreFaizi(caseId, 'TRY')).toBe(0);
    expect([rapor.collectionDetails.allocationVerified, rapor.balance.remainingDebt]).toEqual([false, null]);
    const { etki, satirlar } = await tutarlar(caseId, paraBirimi);
    expect(satirlar.map(([uc, , kalan]) => [uc, kalan])).toEqual(satirlar.map(([uc]) => [uc, null]));
    expect(satirlar.filter(([, , , neden]) => !String(neden ?? '').trim()).map(([uc]) => uc)).toEqual([]);
    expect(etki.projectedOutstandingAmount).toBeNull();
    const ozetMotoru = await govde(`/summary-engine/case/${caseId}`);
    expect(ozetMotoru.unavailableReason).toMatch(/ayrımı doğrulanamadı/);
    expect(etki.unavailableReason).toMatch(/ayrımı doğrulanamadı/);
    expect(ozetMotoru.alternativeScenarios.filter((x: { amount: number | null }) => x.amount !== null)).toEqual([]);

    const oneriler = await kuralMotoru(caseId);
    expect([oneriler.kapat, oneriler.neden]).toEqual([false, expect.stringMatching(/ayrımı doğrulanamadı/)]);

    // Hesap motorunun kendi uçları da aynı kurala uyar: tutar boştur, neden yazılıdır; boş tutar sıfır yazılmaz
    const ham = await govde(`/interest-engine/case/${caseId}/balance?asOfDate=${bugun}`);
    expect(ham.currencyResults.map((x: any) => [x.currency, x.result, x.skippedReason])).toEqual([['TRY', null, 'COLLECTION_SPLIT_UNVERIFIED']]);
    expect(ham.diagnostics.perCurrency.map((x: any) => x.message).join(' ')).toMatch(/ayrımı doğrulanamadı/);
    const gorunum = await govde(`/interest-engine/case/${caseId}/balance/display?asOfDate=${bugun}`);
    expect([gorunum.status, gorunum.unavailableReason, gorunum.totals.outstandingAmount]).toEqual(['UNAVAILABLE', 'COLLECTION_SPLIT_UNVERIFIED', null]);
    expect(gorunum.currencies.map((x: any) => [x.remainingPrincipal, x.interest, x.claimRemaining])).toEqual([[null, null, null]]);
    const fark = await govde(`/interest-engine/case/${caseId}/balance/display/shadow-diff?asOfDate=${bugun}`);
    expect(JSON.stringify(fark)).toContain('COLLECTION_SPLIT_UNVERIFIED');
    expect(borcAlanlari([ham, gorunum, fark.totals.canonical])).toEqual([]); // `totals.legacy`: motordan önceki eski hesap, yalnız karşılaştırma girdisi
  });
});

const UCUNCU = { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres', firstIhbarnameDate: '01.10.2026', secondIhbarnameDate: '01.11.2026' };
/** Belge gününün kalan borcunu basan belgeler. */
const GUN_BELGELERI: ReadonlyArray<[string, string, object]> = [
  ['89/1', 'ihbarname-89-1', UCUNCU],
  ['89/2', 'ihbarname-89-2', UCUNCU],
  ['89/3', 'ihbarname-89-3', UCUNCU],
  ['haciz müzekkeresi', 'seizure-notice', { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }],
  ['satış talebi', 'sale-request', { assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' } }],
  ['alacak haczi', 'alacak-haczi-talebi', { externalOffice: 'Sentetik İcra', externalCaseNo: '2026/1', counterpartyName: 'Sentetik', claimAmount: 500, claimCurrency: 'EUR' }],
];

/** Satırların toplamı farkı kuruşu kuruşuna verir; hesap durduysa tutar da satır da yoktur, neden yazılıdır. */
function degisimDenetle(x: DebtChangeCurrency, hesaplanir: boolean): void {
  if (!hesaplanir) {
    expect([x.durum, x.fark, x.faizler, x.tahsilatlar, x.kalemler]).toEqual(['HESAPLANMADI', null, [], [], []]);
    expect(x.neden).toBeTruthy();
    return;
  }
  expect([x.durum, x.neden]).toEqual(['ACIKLANDI', undefined]);
  const topla = (satirlar: number[]) => satirlar.reduce((t, n) => t + Math.round(n * 100), 0);
  expect(topla(x.faizler.map((s) => s.tutar)) + topla(x.kalemler.map((s) => s.tutar)) - topla(x.tahsilatlar.map((s) => s.dusulen))).toBe(Math.round((x.sonBorc! - x.ilkBorc!) * 100));
  expect(x.faizler.every((s) => s.alacak && s.baslangic < s.bitis && s.gun > 0)).toBe(true);
}

const iki = (n: number): number => Math.round(n * 100) / 100;

/** 'uyumlu': tutar varsa belgede yazıyor; tutar yoksa belge nedeniyle durdu. Aksi hâlde ne olduğu. */
function belgeTutari(yanit: request.Response, tutar: number | null): string {
  const ham = Buffer.isBuffer(yanit.body) ? yanit.body : Buffer.from(JSON.stringify(yanit.body));
  const metin = belgeMetni(ham);
  if (tutar === null) return yanit.status === 400 && JSON.parse(metin).message ? 'uyumlu' : `durmadı: ${yanit.status}`;
  if (yanit.status >= 300) return `durdu: ${JSON.parse(metin).code ?? metin.slice(0, 700)}`;
  const yazilislar = [tutar.toLocaleString('tr-TR', { minimumFractionDigits: 2 }), tutar.toFixed(2), String(tutar)];
  const sayilar = metin.match(/\d[\d.,]*\d/g) ?? [];
  return sayilar.some((x) => yazilislar.includes(x)) ? 'uyumlu' : `tutar yok: ${yazilislar[0]}`;
}

/** İndirilen belgenin (PDF ya da docx) metni. */
function belgeMetni(b: Buffer): string {
  if (b.subarray(0, 4).toString() === '%PDF') return extractPdfText(b).text;
  if (b.subarray(0, 2).toString() === 'PK') return new AdmZip(b).readAsText('word/document.xml').split(/<[^>]*>/).join(' ');
  return b.toString('utf8');
}
