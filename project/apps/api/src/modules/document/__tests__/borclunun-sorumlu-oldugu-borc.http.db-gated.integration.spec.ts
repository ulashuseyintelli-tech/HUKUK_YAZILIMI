jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { CollectionService } from '../../collection/collection.service';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { reportInterestOf } from '../../report/report-interest';
import { extractPdfText } from '../../template-engine/__tests__/pdf-text-extract';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';
import { DocumentModule } from '../document.module';

/**
 * Haciz, satış, 89 ve alacak haczi yazıları tek borçluya ilişkindir: yazılan tutar o borçlunun sorumlu olduğu kalemlerin kalan borcudur.
 * Cirantadan çek tazminatı istenmez; cirantanın ödemesi de hesapta tazminata sayılmaz. Bütün veriler sentetiktir.
 */
const URL_ = resolveTestDatabaseUrl(process.env);
(URL_ ? describe : describe.skip)('borçlunun sorumlu olduğu borç (HTTP)', () => {
  jest.setTimeout(300_000);
  const s = randomUUID().slice(0, 8);
  const tenantId = `test-sorumlu-${s}`;
  const TAKIP = '2026-02-01';
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const tl = (n: number) => `₺${n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const duz = (text: string) => text.replace(/\s+/g, '');
  let db: PrismaClient;
  let app: INestApplication;
  let admin: string; let clientId: string; let lawyerId: string; let daire: string;

  const FAIZSIZ = () => ({ interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin, noInterestConfirmedAt: new Date() });
  const FAIZLI = () => ({ interestAccrualStatus: 'ACCRUES', interestTypeCode: 'LEGAL_3095', interestStartDate: day(TAKIP), interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' });

  /** Çek takibi: 100.000 TL çek iki borçludan, 10.000 TL tazminat yalnız keşideciden istenir. */
  async function dosya(anapara: object, tazminat: object = {}) {
    const row = await db.case.create({ data: {
      tenantId, clientId, fileNumber: `BURO-${randomUUID().slice(0, 6)}`, executionFileNumber: '2026/4377', executionOfficeId: daire, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION',
      currency: 'TRY', interestType: 'YASAL', caseDate: day(TAKIP), startDate: day(TAKIP), caseStatus: 'DERDEST',
    } as never });
    await db.caseClient.create({ data: { caseId: row.id, clientId } as never });
    await db.caseLawyer.create({ data: { caseId: row.id, lawyerId } as never });
    const taraf = async (name: string, role: string) => {
      const kisi = await db.debtor.create({ data: { tenantId, type: 'COMPANY', name, vkn: '1112223334', identityNo: '1112223334' } as never });
      await db.debtorAddress.create({ data: { debtorId: kisi.id, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
      const { id } = await db.caseDebtor.create({ data: { caseId: row.id, debtorId: kisi.id, role } as never });
      return { id, kisi: kisi.id };
    };
    const kesideci = await taraf('Sentetik Keşideci A.Ş.', 'KESIDECI');
    const ciranta = await taraf('Sentetik Ciranta Ltd. Şti.', 'CIRANTA');
    const kalem = (itemType: string, amount: number, sortOrder: number, liableDebtorIds: string[], extra: object) => db.claimItem.create({ data: {
      tenantId, caseId: row.id, itemType, status: 'ACTIVE', originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: itemType, sortOrder, dueDate: day(TAKIP),
      isAllDebtorsLiable: false, liableDebtorIds: [...liableDebtorIds].sort(), ...extra,
    } as never });
    const asil = await kalem('PRINCIPAL', 100_000, 1, [kesideci.kisi, ciranta.kisi], anapara);
    const ceza = await kalem('CHECK_PENALTY', 10_000, 2, [kesideci.kisi], { ...FAIZSIZ(), ...tazminat });
    return { id: row.id, kesideci, ciranta, asil: asil.id, ceza: ceza.id };
  }
  const tahsil = async (caseId: string, caseDebtorId: string, amount: number, date = TAKIP) => {
    const res = await request(app.getHttpServer()).post('/collections').set('x-test-user-id', admin)
      .send({ caseId, idempotencyKey: randomUUID(), caseDebtorId, amount, currency: 'TRY', type: 'BANK_TRANSFER', date, sourceType: 'MANUAL' });
    expect(res.status).toBe(201);
  };
  const motor = async (caseId: string) => {
    const faiz = reportInterestOf(await app.get(CaseBalanceService, { strict: false }).computeCaseBalance(tenantId, caseId, turkeyToday()), 'TRY');
    if (!faiz.available) throw new Error(faiz.reason);
    return { kalan: faiz.totals?.remainingDebt, anapara: faiz.totals?.remainingPrincipal, faiz: faiz.totals?.remainingInterest };
  };

  const YAZILAR = ['seizure-notice', 'sale-request', 'ihbarname-89-1', 'ihbarname-89-3', 'alacak-haczi-talebi'];
  const yaz = async (caseId: string, caseDebtorId: string, yazi: string, ek = '') => {
    const ucuncu = await db.thirdParty.create({ data: {
      tenantId, caseDebtorId, type: 'BANKA', name: 'Sentetik Banka A.Ş.', address: 'Sentetik Bulvar 9', ihbarname89_1_date: day('2026-03-02'), ihbarname89_1_served_on: day('2026-03-04'),
      ihbarname89_2_date: day('2026-04-01'), ihbarname89_2_served_on: day('2026-04-03'),
    } as never });
    const res = await request(app.getHttpServer()).post(`/documents/case/${caseId}/${yazi}${ek}`).set('x-test-user-id', admin).responseType('blob').send({
      caseDebtorId, targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' }, assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' }, name: 'Sentetik Banka A.Ş.', type: 'BANKA', address: 'Sentetik Bulvar 9',
      externalOffice: 'Sentetik 9. İcra Müdürlüğü', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Lojistik A.Ş.', claimAmount: 1, ...(yazi === 'ihbarname-89-3' ? { thirdPartyId: ucuncu.id, firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026' } : {}),
    });
    if (res.status !== 201) return String(JSON.parse((res.body as Buffer).toString('utf8')).code);
    const metin = ek === '/word' ? [...new AdmZip(res.body as Buffer).readAsText('word/document.xml').matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((parca) => parca[1]).join('') : extractPdfText(res.body).text;
    return duz(metin);
  };
  /** Beş yazının PDF ve Word çıktısında beklenen tutar yazar, ötekisi yazmaz; ya da hepsi aynı nedenle durur. */
  const dene = async (caseId: string, caseDebtorId: string, beklenen: number | string, yazmaz: number[] = []) => {
    const hatalar: unknown[] = [];
    for (const yazi of YAZILAR) for (const ek of ['', '/word']) {
      const metin = await yaz(caseId, caseDebtorId, yazi, ek);
      const uygun = typeof beklenen === 'string' ? metin === beklenen : metin.includes(tl(beklenen)) && yazmaz.every((n) => !metin.includes(tl(n)));
      if (!uygun) hatalar.push([yazi + ek, metin.match(/₺[\d.]+,\d\d/g) ?? metin.slice(0, 60)]);
    }
    expect(hatalar).toEqual([]);
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL_ } } });
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } as never });
    admin = (await db.user.create({ data: { tenantId, email: `a-${s}@example.test`, name: 'Sentetik', surname: 'Kullanıcı', role: 'ADMIN' } as never })).id;
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } });
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.24, validFrom: day('2020-01-01'), validTo: SENTETIK_ORAN_SONU, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: s } as never });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890', address: 'Sentetik Mah. No:7', city: 'İzmir' } as never })).id;
    await grantClientFinance(db, tenantId, admin, clientId);
    lawyerId = (await db.lawyer.create({ data: { tenantId, officeId, userId: admin, lawyerRank: 'PARTNER', name: 'Sentetik', surname: 'Örnekvekil', barNumber: '12345', barCity: 'İzmir', address: 'Büro Adresi 1' } as never })).id;
    daire = (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir', bankName: 'Sentetik Kamu Bankası', branchName: 'Adliye Şubesi', iban: 'TR00 0000 0000 0000 0000 0000 77' } as never })).id;
    await metinOnayla(db, tenantId, admin);
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, DocumentModule, CollectionModule]);
    app.useLogger(false);
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  it('faiz istenmeyen dosyada cirantanın yazısına çek tazminatı girmez, keşidecininkine girer', async () => {
    const d = await dosya(FAIZSIZ());
    await dene(d.id, d.ciranta.id, 100_000, [110_000]);
    await dene(d.id, d.kesideci.id, 110_000);
  });

  it('faiz işleyen dosyada cirantanın tutarı dosya borcundan yalnız tazminat kadar azdır', async () => {
    const d = await dosya(FAIZLI());
    const { kalan } = await motor(d.id);
    expect(kalan).toBeGreaterThan(110_000);
    await dene(d.id, d.ciranta.id, Number(kalan) - 10_000, [Number(kalan)]);
    await dene(d.id, d.kesideci.id, Number(kalan));
  });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada ciranta asıl alacağı ödeyince yalnız tazminat kalır; cirantaya yazı çıkmaz', async (ad, anapara) => {
    const d = await dosya(anapara());
    await tahsil(d.id, d.ciranta.id, 100_000);
    if (ad === 'faizli') expect(await motor(d.id)).toEqual({ kalan: 10_000, anapara: 0, faiz: 0 });
    await dene(d.id, d.ciranta.id, 'KALAN_BORC_YOK');
    await dene(d.id, d.kesideci.id, 10_000);
  });

  it('cirantanın kısmi ödemesi asıl alacağa, keşidecininki önce tazminata sayılır', async () => {
    const d = await dosya(FAIZLI());
    await tahsil(d.id, d.ciranta.id, 40_000);
    expect(await motor(d.id)).toMatchObject({ anapara: 60_000 });
    const { kalan } = await motor(d.id);
    await dene(d.id, d.ciranta.id, Number(kalan) - 10_000, [Number(kalan)]);
    await tahsil(d.id, d.kesideci.id, 30_000);
    const sonra = await motor(d.id);
    expect(sonra).toMatchObject({ anapara: 40_000 });
    await dene(d.id, d.ciranta.id, Number(sonra.kalan));
    await dene(d.id, d.kesideci.id, Number(sonra.kalan));
  });

  it('paylı giderde borçlunun ödemesi giderden yalnız kendi payı kadarını kapatır, kalanı asıl alacağa sayılır', async () => {
    const d = await dosya(FAIZLI());
    await db.claimItem.update({ where: { id: d.ceza }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    await db.claimItemLiabilitySet.create({ data: {
      tenantId, caseId: d.id, claimItemId: d.ceza, version: 1, mode: 'PROPORTIONAL', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
      parties: { create: [d.kesideci, d.ciranta].map((taraf, sortOrder) => ({ caseDebtorId: taraf.id, shareWeight: sortOrder === 0 ? 3 : 1, unlimited: false, sortOrder })) },
    } as never });
    await tahsil(d.id, d.ciranta.id, 40_000);
    const kalemler = await db.claimItem.findMany({ where: { caseId: d.id }, orderBy: { sortOrder: 'asc' } });
    expect(kalemler.map((kalem) => Number(kalem.collectedAmount))).toEqual([37_500, 2_500]);
    expect(await motor(d.id)).toMatchObject({ anapara: 62_500 });
    await dene(d.id, d.ciranta.id, 'BORCLU_SORUMLULUGU_BELIRSIZ');
  });

  it('yönergesi olmayan eski kayıtta defter ile hesap ayrışır: yazı tutar basmadan durur', async () => {
    const d = await dosya(FAIZLI());
    await tahsil(d.id, d.ciranta.id, 100_000);
    await db.ledgerEntry.updateMany({ where: { caseId: d.id }, data: { metadata: {} } });
    expect((await motor(d.id)).anapara).toBe(10_000);
    await dene(d.id, d.ciranta.id, 'INTEREST_RATE_UNAVAILABLE');
    await dene(d.id, d.kesideci.id, 'INTEREST_RATE_UNAVAILABLE');
  });

  it('paylı ya da tutarla sınırlı kalem ve hiç sorumlu olmayan borçlu: yazı açık nedenle durur', async () => {
    const sinirli = await dosya(FAIZLI());
    await db.claimItem.update({ where: { id: sinirli.asil }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    await dene(sinirli.id, sinirli.ciranta.id, 'BORCLU_SORUMLULUGU_BELIRSIZ');
    const yabanci = await dosya(FAIZLI());
    await db.claimItem.update({ where: { id: yabanci.asil }, data: { liableDebtorIds: [yabanci.kesideci.kisi] } });
    await dene(yabanci.id, yabanci.ciranta.id, 'BORCLU_SORUMLU_DEGIL');
  });

  it('kayıtlı haciz şablonu da seçilen borçlunun tutarını yazar', async () => {
    const d = await dosya(FAIZSIZ());
    const code = `SNT_HACIZ_${s}`;
    await db.documentTemplate.create({ data: { code, name: code, title: code, category: 'HACIZ_MUZEKKERESI', templateContent: 'Borçlu {{debtor.name}}, tutar {{total}}' } as never });
    const icerik = async (caseDebtorId: string) => String((await request(app.getHttpServer()).get(`/documents/case/${d.id}/generate/${code}?caseDebtorId=${caseDebtorId}`).set('x-test-user-id', admin)).body.content);
    expect(await icerik(d.ciranta.id)).toContain('100.000,00');
    expect(await icerik(d.kesideci.id)).toContain('110.000,00');
  });

  /** Dosyaya sonradan girilen kalem. */
  const ekle = (caseId: string, itemType: string, amount: number, gun: string, sorumlular?: string[]) => db.claimItem.create({ data: {
    tenantId, caseId, itemType, status: 'ACTIVE', originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: itemType, sortOrder: 9, dueDate: day(gun),
    isAllDebtorsLiable: !sorumlular, liableDebtorIds: sorumlular ?? [], ...FAIZSIZ(),
  } as never });
  const belgeTutari = async (caseId: string) => (await request(app.getHttpServer()).get(`/interest-engine/case/${caseId}/balance?asOfDate=${turkeyToday()}`).set('x-test-user-id', admin)).body;

  it('iki asıl alacaklı faizsiz dosyada ödemeden sonra girilen tazminat cirantanın yazısına eklenmez', async () => {
    const d = await dosya(FAIZSIZ());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await ekle(d.id, 'PRINCIPAL', 30_000, TAKIP, [d.kesideci.kisi, d.ciranta.kisi].sort());
    await tahsil(d.id, d.ciranta.id, 30_000, '2026-02-10');
    await ekle(d.id, 'CHECK_PENALTY', 8_000, TAKIP, [d.kesideci.kisi]);
    expect((await motor(d.id)).kalan).toBe(108_000);
    // Hesap faizsiz dosyada defterin dağılımını izler; cirantanın payı artık ayrılabilir, yazı durmak yerine doğru tutarı yazar
    await dene(d.id, d.ciranta.id, 100_000, [108_000]);
    await dene(d.id, d.kesideci.id, 108_000);
  });

  it('faizsiz dosyada ödemeden sonra girilen geçmiş günlü masraf kalan borcu durdurmaz', async () => {
    const d = await dosya(FAIZSIZ());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await tahsil(d.id, d.kesideci.id, 20_000, '2026-02-10');
    await ekle(d.id, 'EXPENSE', 1_500, '2026-02-05');
    await dene(d.id, d.kesideci.id, 81_500);
  });

  it('faizli dosyada günü ödemeden sonra olan masraf o ödemeyle kapanmaz; geç girilen ödeme dosyayı durdurmaz', async () => {
    const d = await dosya(FAIZLI());
    await db.claimItem.delete({ where: { id: d.ceza } });
    const masraf = await ekle(d.id, 'EXPENSE', 900, '2026-02-20');
    await tahsil(d.id, d.kesideci.id, 12_000, TAKIP);
    expect(Number((await db.claimItem.findUniqueOrThrow({ where: { id: masraf.id } })).collectedAmount)).toBe(0);
    expect(Number((await db.claimItem.findUniqueOrThrow({ where: { id: d.asil } })).collectedAmount)).toBe(12_000);
    const { kalan, anapara } = await motor(d.id);
    expect(anapara).toBe(88_000);
    await dene(d.id, d.kesideci.id, Number(kalan));
  });

  it('önceki ödeme iptal edilse de cirantanın ödemesi tazminata sayılmaz', async () => {
    const d = await dosya(FAIZLI());
    await tahsil(d.id, d.kesideci.id, 12_000);
    await tahsil(d.id, d.ciranta.id, 20_000);
    const kayitlar = await db.ledgerEntry.findMany({ where: { caseId: d.id }, orderBy: { createdAt: 'asc' } });
    expect((kayitlar[1].metadata as { allocationDirective?: { appliesTo?: { feeLimits?: object } } }).allocationDirective?.appliesTo?.feeLimits).toEqual({ [d.ceza]: 0 });
  });

  it('ayrı yazılmış vergi kalemi varken eksik borç gösterilmez: hesap ve yazı durur', async () => {
    const d = await dosya(FAIZLI());
    await ekle(d.id, 'TAX_KDV', 20_000, TAKIP);
    const bakiye = await belgeTutari(d.id);
    expect(bakiye.currencyResults[0].result).toBeNull();
    expect(JSON.stringify(bakiye)).toContain('TAX_PARENT_UNSUPPORTED');
    await dene(d.id, d.kesideci.id, 'INTEREST_RATE_UNAVAILABLE');
  });

  it.each(['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik'])('%s dilekçesi yalnız seçilen borçlunun sorumlu olduğu talebi yazar', async (tur) => {
    const d = await dosya(FAIZSIZ());
    const metin = async (ids: string[]) => {
      const res = await request(app.getHttpServer()).get(`/template-engine/${tur}/case/${d.id}?caseDebtorIds=${ids.join(',')}`).set('x-test-user-id', admin);
      return res.status === 200 ? `${res.text}${res.body?.content ?? ''}` : String(res.body.code);
    };
    expect(await metin([d.ciranta.id])).toContain('100.000,00');
    expect(await metin([d.ciranta.id])).not.toContain('110.000,00');
    for (const secim of [[d.kesideci.id], [d.kesideci.id, d.ciranta.id]]) expect(await metin(secim)).toContain('110.000,00');
    await db.claimItem.update({ where: { id: d.ceza }, data: { liableDebtorIds: [] } });
    expect(await metin([d.ciranta.id])).toBe('BORCLU_SORUMLULUGU_BELIRSIZ');
  });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada bütün borçtan artan ödeme günü sonraki masraftan düşülür', async (_ad, anapara) => {
    const d = await dosya(anapara());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await ekle(d.id, 'EXPENSE', 500, '2026-02-20');
    await tahsil(d.id, d.kesideci.id, 100_300, TAKIP);
    expect((await motor(d.id)).kalan).toBe(200);
    await dene(d.id, d.kesideci.id, 200, [500]);
    await tahsil(d.id, d.kesideci.id, 200, '2026-02-25');
    expect((await motor(d.id)).kalan).toBe(0);
    await dene(d.id, d.kesideci.id, 'KALAN_BORC_YOK');
  });

  it.each([['faizsiz', FAIZSIZ, 'CANCELLED'], ['faizsiz', FAIZSIZ, 'WAIVED'], ['faizli', FAIZLI, 'CANCELLED']])('%s dosyada ödenmiş kalem sonradan kapatılırsa (%s %s) ödemesi başka alacağa sayılmaz: yazı durur', async (_ad, anapara, status) => {
    const d = await dosya(anapara());
    await tahsil(d.id, d.kesideci.id, 12_000);
    await db.claimItem.update({ where: { id: d.ceza }, data: { status } as never });
    await dene(d.id, d.ciranta.id, 'INTEREST_RATE_UNAVAILABLE');
    await dene(d.id, d.kesideci.id, 'INTEREST_RATE_UNAVAILABLE');
  });

  it('faizsiz dosyada hesabın kalem dökümü defterle aynıdır', async () => {
    const d = await dosya(FAIZSIZ());
    await tahsil(d.id, d.kesideci.id, 30_000, '2026-02-10');
    await ekle(d.id, 'EXPENSE', 1_500, '2026-02-05');
    expect(await motor(d.id)).toMatchObject({ kalan: 81_500, anapara: 80_000 });
  });

  it.each(['tam sorumlu', 'paylı'])('önceki ödeme iptal edilince sonraki ödemenin sınırı eskiyse (%s) yazı eksik borç göstermez, durur', async (tur) => {
    const d = await dosya(FAIZLI());
    const payli = tur === 'paylı';
    if (payli) await db.claimItem.update({ where: { id: d.ceza }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    const kalem = payli ? d.ceza : d.asil;
    await db.claimItemLiabilitySet.create({ data: {
      tenantId, caseId: d.id, claimItemId: kalem, version: 1, mode: payli ? 'PROPORTIONAL' : 'JOINT_AND_SEVERAL', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
      parties: { create: [d.kesideci, d.ciranta].map((taraf, sortOrder) => ({ caseDebtorId: taraf.id, ...(payli ? { shareWeight: 1 } : {}), unlimited: false, sortOrder })) },
    } as never });
    await tahsil(d.id, d.kesideci.id, payli ? 2_000 : 10_000);
    await tahsil(d.id, d.kesideci.id, 20_000);
    const ilk = await db.collection.findFirstOrThrow({ where: { caseId: d.id }, orderBy: { createdAt: 'asc' } });
    await app.get(CollectionService, { strict: false }).cancel(tenantId, ilk.id, { cancelReason: 'sentetik iptal nedeni' }, admin, d.id);
    expect((await belgeTutari(d.id)).currencyResults[0].result).toBeNull();
    await dene(d.id, d.kesideci.id, payli ? 'BORCLU_SORUMLULUGU_BELIRSIZ' : 'INTEREST_RATE_UNAVAILABLE');
  });

  /** Ek kalemi iki borçlu arasında yarı yarıya paylı dosya. */
  const payliDosya = async (anapara: object) => {
    const d = await dosya(anapara);
    await db.claimItem.update({ where: { id: d.ceza }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    await db.claimItemLiabilitySet.create({ data: {
      tenantId, caseId: d.id, claimItemId: d.ceza, version: 1, mode: 'PROPORTIONAL', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
      parties: { create: [d.kesideci, d.ciranta].map((taraf, sortOrder) => ({ caseDebtorId: taraf.id, shareWeight: 1, unlimited: false, sortOrder })) },
    } as never });
    return d;
  };
  const iptalEt = async (caseId: string, sira = 0) => {
    const kayitlar = await db.collection.findMany({ where: { caseId, status: 'CONFIRMED' }, orderBy: { createdAt: 'asc' } });
    await app.get(CollectionService, { strict: false }).cancel(tenantId, kayitlar[sira].id, { cancelReason: 'sentetik iptal nedeni' }, admin, caseId);
  };
  /** Ayrımı denetlenmiş kalan borç; hesap durduysa null. */
  const denetliKalan = async (caseId: string) => (await belgeTutari(caseId)).currencyResults[0].result?.totalDue ?? null;

  it('iptal edilip yeniden girilen ve başka borçlununki iptal edilen ödeme paylı dosyayı durdurmaz', async () => {
    const dogru = await payliDosya(FAIZLI());
    await tahsil(dogru.id, dogru.ciranta.id, 15_000);
    const beklenen = await denetliKalan(dogru.id);
    expect(beklenen).not.toBeNull();
    const yeniden = await payliDosya(FAIZLI());
    await tahsil(yeniden.id, yeniden.ciranta.id, 12_000);
    await iptalEt(yeniden.id);
    await tahsil(yeniden.id, yeniden.ciranta.id, 15_000);
    expect(await denetliKalan(yeniden.id)).toBe(beklenen);
    const baskasi = await payliDosya(FAIZLI());
    await tahsil(baskasi.id, baskasi.kesideci.id, 3_000);
    await tahsil(baskasi.id, baskasi.ciranta.id, 15_000);
    await iptalEt(baskasi.id);
    expect(await denetliKalan(baskasi.id)).toBe(beklenen);
  });

  it('pay önceki ödemeyle tükenmişken o ödeme iptal edilirse sıfır sınır eskir: faizli hesap durur, yeniden girilince açılır', async () => {
    const d = await payliDosya(FAIZLI());
    await tahsil(d.id, d.ciranta.id, 5_000);
    await tahsil(d.id, d.ciranta.id, 20_000);
    await iptalEt(d.id);
    expect(await denetliKalan(d.id)).toBeNull();
    await iptalEt(d.id);
    await tahsil(d.id, d.ciranta.id, 20_000);
    expect((await motor(d.id)).anapara).toBe(85_000);
    expect(await denetliKalan(d.id)).not.toBeNull();
    const faizsiz = await payliDosya(FAIZSIZ());
    await tahsil(faizsiz.id, faizsiz.ciranta.id, 5_000);
    await tahsil(faizsiz.id, faizsiz.ciranta.id, 20_000);
    await iptalEt(faizsiz.id);
    expect((await motor(faizsiz.id)).kalan).toBe(90_000);
    expect(await denetliKalan(faizsiz.id)).not.toBeNull();
  });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada günü sonraki ortak masrafa sayılan ödeme, ödeyenin sorumlu olmadığı asıl alacağı düşürmez', async (ad, anapara) => {
    const d = await dosya(anapara());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await db.claimItem.update({ where: { id: d.asil }, data: { liableDebtorIds: [d.kesideci.kisi] } });
    await ekle(d.id, 'EXPENSE', 8_000, '2026-02-20', [d.kesideci.kisi, d.ciranta.kisi].sort());
    await tahsil(d.id, d.ciranta.id, 7_000);
    const { kalan, anapara: kalanAsil, faiz } = await motor(d.id);
    expect(kalanAsil).toBe(100_000);
    expect(kalan).toBeCloseTo(101_000 + Number(faiz), 2);
    await dene(d.id, d.kesideci.id, Number(kalan));
    await dene(d.id, d.ciranta.id, 1_000);
    if (ad === 'faizsiz') expect(kalan).toBe(101_000);
  });

  it.each([[568.11, 2_068.11], [700, 2_068.11], [1_000, 2_068.11], [2_000, 2_068.11]])('ödeyenin kayıtlı faizi (%s) işlemiş faizden büyükse artan para ileri günlü masrafına sayılır', async (kayitli, kalanBorc) => {
    const d = await dosya(FAIZLI());
    await db.claimItem.update({ where: { id: d.asil }, data: { originalAmount: 20_000, demandedAmount: 20_000, amount: 20_000, isAllDebtorsLiable: false, liableDebtorIds: [d.kesideci.kisi] } });
    await db.claimItem.update({ where: { id: d.ceza }, data: {
      itemType: 'PRINCIPAL', originalAmount: 8_000, demandedAmount: 8_000, amount: 8_000, isAllDebtorsLiable: false, liableDebtorIds: [d.ciranta.kisi], noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null, ...FAIZLI(),
    } as never });
    await ekle(d.id, 'POST_INTEREST', 5_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', kayitli, TAKIP, [d.ciranta.kisi]);
    await ekle(d.id, 'EXPENSE', 3_000, '2026-07-20', [d.ciranta.kisi]);
    const gun = new Date(day(TAKIP).getTime() + 108 * 86_400_000).toISOString().slice(0, 10);
    await tahsil(d.id, d.ciranta.id, 9_500, gun);
    await dene(d.id, d.ciranta.id, kalanBorc);
    expect(await denetliKalan(d.id)).not.toBeNull();
  });

  it('artan para ödeyenin henüz işlememiş faiz kaydına yazıldıysa başka borçlunun faizinden düşülmüş borç gösterilmez', async () => {
    const d = await dosya(FAIZLI());
    await db.claimItem.update({ where: { id: d.asil }, data: { isAllDebtorsLiable: false, liableDebtorIds: [d.kesideci.kisi] } });
    await db.claimItem.update({ where: { id: d.ceza }, data: { itemType: 'PRINCIPAL', isAllDebtorsLiable: false, liableDebtorIds: [d.ciranta.kisi], noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null, ...FAIZLI() } as never });
    await ekle(d.id, 'POST_INTEREST', 9_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', 3_000, TAKIP, [d.ciranta.kisi]);
    await tahsil(d.id, d.ciranta.id, 11_500, '2026-05-20');
    expect(await denetliKalan(d.id)).toBeNull();
  });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada tavanı aşan ödemenin fazlası öteki borçlunun borcundan düşülmez', async (_ad, anapara) => {
    const tavanli = async () => {
      const d = await dosya(anapara());
      await db.claimItem.delete({ where: { id: d.ceza } });
      await db.claimItem.update({ where: { id: d.asil }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
      await db.claimItemLiabilitySet.create({ data: {
        tenantId, caseId: d.id, claimItemId: d.asil, version: 1, mode: 'CAPPED', limitScope: 'ITEM_AMOUNT', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
        parties: { create: [{ caseDebtorId: d.kesideci.id, unlimited: true, sortOrder: 0 }, { caseDebtorId: d.ciranta.id, unlimited: false, limitAmount: 30_000, sortOrder: 1 }] },
      } as never });
      return d;
    };
    const tam = await tavanli();
    await tahsil(tam.id, tam.ciranta.id, 30_000);
    const beklenen = await denetliKalan(tam.id);
    expect(beklenen).not.toBeNull();
    const asan = await tavanli();
    await tahsil(asan.id, asan.ciranta.id, 31_000);
    expect(await denetliKalan(asan.id)).toBe(beklenen);
    await tahsil(tam.id, tam.kesideci.id, 10_000);
    await tahsil(asan.id, asan.kesideci.id, 10_000);
    expect(await denetliKalan(asan.id)).toBe(await denetliKalan(tam.id));
  });

  /** İki asıl alacak: keşideci ile ciranta ayrı ayrı sorumlu. */
  const ikiAsil = async (anapara: () => object, kesideciBorcu: number, cirantaBorcu: number) => {
    const d = await dosya(anapara());
    const kalem = (amount: number, kisi: string) => ({ originalAmount: amount, demandedAmount: amount, amount, isAllDebtorsLiable: false, liableDebtorIds: [kisi] });
    await db.claimItem.update({ where: { id: d.asil }, data: kalem(kesideciBorcu, d.kesideci.kisi) });
    await db.claimItem.update({ where: { id: d.ceza }, data: { itemType: 'PRINCIPAL', ...kalem(cirantaBorcu, d.ciranta.kisi), noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null, ...anapara() } as never });
    return d;
  };
  const tekAsil = async (anapara: () => object, amount: number, sorumlular?: (d: Awaited<ReturnType<typeof dosya>>) => string[]) => {
    const d = await dosya(anapara());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await db.claimItem.update({ where: { id: d.asil }, data: { originalAmount: amount, demandedAmount: amount, amount, ...(sorumlular ? { isAllDebtorsLiable: false, liableDebtorIds: sorumlular(d) } : {}) } });
    return d;
  };

  it('faizsiz dosyada önceki ödeme iptal edilince ortak takip öncesi faiz öteki borçlunun yazısında açık kalır', async () => {
    const d = await tekAsil(FAIZSIZ, 30_000, (x) => [x.kesideci.kisi]);
    await ekle(d.id, 'PRE_INTEREST', 2_400, TAKIP);
    await ekle(d.id, 'EXPENSE', 800, TAKIP, [d.ciranta.kisi]);
    await tahsil(d.id, d.ciranta.id, 3_200, '2026-03-10');
    await tahsil(d.id, d.kesideci.id, 7_000, '2026-06-15');
    await iptalEt(d.id);
    await dene(d.id, d.ciranta.id, 3_200);
    await dene(d.id, d.kesideci.id, 25_400);
    expect(await denetliKalan(d.id)).toBe(26_200);
  });

  it('faizsiz dosyada motorun bilmediği faiz kaydına yazılan para öteki borçlunun borcundan düşülmez', async () => {
    const d = await ikiAsil(FAIZSIZ, 20_000, 5_000);
    await ekle(d.id, 'POST_INTEREST', 2_000, TAKIP, [d.ciranta.kisi]);
    await tahsil(d.id, d.ciranta.id, 6_500);
    expect((await motor(d.id)).kalan).toBe(20_000);
    expect(await denetliKalan(d.id)).toBeNull();
  });

  it.each([['masraflı', 13_000, 381.10], ['kısmi', 6_000, null]])('yalnız keşideciden istenen takip öncesi faiz cirantanın ödemesinden düşülmez (%s)', async (_ad, odeme, beklenen) => {
    const d = await ikiAsil(FAIZLI, 30_000, 10_000);
    await ekle(d.id, 'PRE_INTEREST', 1_500, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', 9_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', 3_000, TAKIP, [d.ciranta.kisi]);
    if (beklenen) await ekle(d.id, 'EXPENSE', 2_500, '2026-08-10', [d.ciranta.kisi]);
    await tahsil(d.id, d.ciranta.id, odeme, '2026-06-15');
    expect(await denetliKalan(d.id)).not.toBeNull();
    const satirlar = (await belgeTutari(d.id)).currencyResults[0].result.finalDebtStates;
    const kova = (id: string) => satirlar.find((satir: { claimId: string }) => satir.claimId === id);
    expect(kova(d.asil).principal).toBe(30_000);
    expect(satirlar.reduce((sum: number, satir: { claimId: string; accruedInterest: number }) => sum + (satir.claimId === d.asil || satir.claimId === d.ceza ? 0 : satir.accruedInterest), 0)).toBe(1_500);
    if (beklenen) await dene(d.id, d.ciranta.id, beklenen);
    else expect(kova(d.ceza).principal).toBeCloseTo(4_881.10, 2);
  });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada tavanı dolmuş borçlunun ayrı kayıtla ödediği fazla tutar borçtan düşülmez', async (_ad, anapara) => {
    const tavanli = async () => {
      const d = await tekAsil(anapara, 60_000, () => []);
      await db.claimItemLiabilitySet.create({ data: {
        tenantId, caseId: d.id, claimItemId: d.asil, version: 1, mode: 'CAPPED', limitScope: 'ITEM_AMOUNT', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
        parties: { create: [{ caseDebtorId: d.kesideci.id, unlimited: true, sortOrder: 0 }, { caseDebtorId: d.ciranta.id, unlimited: false, limitAmount: 15_000, sortOrder: 1 }] },
      } as never });
      await tahsil(d.id, d.ciranta.id, 15_000);
      return d;
    };
    const [tam, fazla] = [await tavanli(), await tavanli()];
    await tahsil(fazla.id, fazla.ciranta.id, 700);
    expect(await denetliKalan(tam.id)).not.toBeNull();
    expect(await denetliKalan(fazla.id)).toBe(await denetliKalan(tam.id));
    if (_ad === 'faizli') for (const d of [tam, fazla]) await ekle(d.id, 'POST_INTEREST', 1_094.79, TAKIP);
    await tahsil(tam.id, tam.kesideci.id, 4_000, '2026-03-10');
    await tahsil(fazla.id, fazla.kesideci.id, 4_000, '2026-03-10');
    expect(await denetliKalan(tam.id)).not.toBeNull();
    expect(await denetliKalan(fazla.id)).toBe(await denetliKalan(tam.id));
  });

  it('faizsiz dosyada üç ödemeden ilki iptal edilse de sonrakiler sayılır', async () => {
    const d = await tekAsil(FAIZSIZ, 30_000);
    await ekle(d.id, 'PRE_INTEREST', 900, TAKIP);
    await tahsil(d.id, d.kesideci.id, 1_500, '2026-02-06');
    await tahsil(d.id, d.ciranta.id, 2_000, '2026-02-16');
    await tahsil(d.id, d.kesideci.id, 2_500, '2026-02-26');
    await iptalEt(d.id);
    expect(await denetliKalan(d.id)).toBe(26_400);
  });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada yalnız keşideciden istenen takip öncesi faiz sonraki ödemeleri bekletmez', async (ad, anapara) => {
    const d = await tekAsil(anapara, 30_000);
    await ekle(d.id, 'PRE_INTEREST', 900, TAKIP, [d.kesideci.kisi]);
    await tahsil(d.id, d.ciranta.id, 2_000);
    const { anapara: kalanAsil } = await motor(d.id);
    expect(kalanAsil).toBe(28_000);
    expect(await denetliKalan(d.id)).not.toBeNull();
    if (ad === 'faizli') return;
    await tahsil(d.id, d.kesideci.id, 1_500, '2026-02-16');
    await tahsil(d.id, d.ciranta.id, 300, '2026-02-26');
    expect(await db.collectionAllocationHold.count({ where: { caseId: d.id, status: 'HELD' } })).toBe(0);
    expect(await denetliKalan(d.id)).toBe(27_100);
    await dene(d.id, d.ciranta.id, 27_100);
  });

  it('faiz kaydı herkesten isteniyorsa asıl alacağın borçlusu olmayanın ödemesi hesabı durdurmaz', async () => {
    const d = await tekAsil(FAIZLI, 40_000, (x) => [x.kesideci.kisi]);
    await ekle(d.id, 'EXPENSE', 500, TAKIP);
    await ekle(d.id, 'POST_INTEREST', 236.71, TAKIP);
    await tahsil(d.id, d.ciranta.id, 600, '2026-02-11');
    expect(await denetliKalan(d.id)).not.toBeNull();
  });

  it.each([['ortak kayıt da varsa', true], ['yalnız ortak kayıt varsa', false]])('borcundan fazla ödeyenin parası öteki borçlunun ayrı alacağının faizinden düşülmez: %s yazı durur', async (_ad, ayri) => {
    const d = await ikiAsil(FAIZLI, 150_000, 6_000);
    await db.claimItem.update({ where: { id: d.ceza }, data: { isAllDebtorsLiable: true, liableDebtorIds: [] } });
    if (ayri) await ekle(d.id, 'POST_INTEREST', 40_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', ayri ? 4_000 : 40_000, TAKIP);
    await tahsil(d.id, d.ciranta.id, 10_000, '2026-06-10');
    expect(await denetliKalan(d.id)).toBeNull();
    await dene(d.id, d.kesideci.id, 'INTEREST_RATE_UNAVAILABLE');
  });

  it.each([['INTEREST', 'PRE_INTEREST'], ['PRE_INTEREST', 'PRE_INTEREST']])('sorumluları farklı iki kayıtlı faizde motor defterle aynı kaydı kapatır (ortak %s, ayrı %s)', async (ortak, ayri) => {
    const d = await tekAsil(FAIZLI, 50_000);
    const gun = (ay: string) => ({ interestStartDate: new Date(`2025-${ay}-01T00:00:00.000Z`), interestEndDate: new Date(`2025-${ay}-20T00:00:00.000Z`) });
    await ekle(d.id, ayri, 4_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, ortak, 4_000, TAKIP);
    const kayitlar = await db.claimItem.findMany({ where: { caseId: d.id, itemType: { in: ['INTEREST', 'PRE_INTEREST'] } } });
    for (const kayit of kayitlar) await db.claimItem.update({ where: { id: kayit.id }, data: kayit.isAllDebtorsLiable ? { ...gun('03'), sortOrder: 1 } : { ...gun('05'), sortOrder: 2 } });
    await ekle(d.id, 'POST_INTEREST', 30_000, TAKIP);
    await tahsil(d.id, d.kesideci.id, 4_000);
    const kalan = Number((await motor(d.id)).kalan);
    await dene(d.id, d.ciranta.id, kalan - 4_000, [kalan]);
    await dene(d.id, d.kesideci.id, kalan);
  });

  it('faizsiz dosyada bekleyen fazla ödeme varken önceki ödeme iptal edilirse kalan borç yazılmaz', async () => {
    const d = await tekAsil(FAIZSIZ, 60_000);
    await db.claimItem.update({ where: { id: d.asil }, data: { isAllDebtorsLiable: true, liableDebtorIds: [] } });
    await tahsil(d.id, undefined as never, 20_000, '2026-02-10');
    await tahsil(d.id, undefined as never, 50_000, '2026-02-20');
    expect(await db.collectionOverpayment.count({ where: { caseId: d.id, status: 'HELD' } })).toBe(1);
    await iptalEt(d.id);
    expect(await denetliKalan(d.id)).toBeNull();
  });

  it('kayıtlı faizin sorumlusu ödemeden sonra daraltılırsa hesap durmaz', async () => {
    const d = await tekAsil(FAIZLI, 60_000);
    await ekle(d.id, 'PRE_INTEREST', 1_200, TAKIP);
    await tahsil(d.id, d.ciranta.id, 5_000);
    const once = await denetliKalan(d.id);
    await db.claimItem.updateMany({ where: { caseId: d.id, itemType: 'PRE_INTEREST' }, data: { isAllDebtorsLiable: false, liableDebtorIds: [d.kesideci.kisi] } });
    expect(once).not.toBeNull();
    expect(await denetliKalan(d.id)).toBe(once);
  });

  it('kayıtlı faiz varken takip gününde yapılan ödeme hesabı durdurmaz', async () => {
    const d = await tekAsil(FAIZLI, 60_000);
    await ekle(d.id, 'PRE_INTEREST', 1_200, TAKIP);
    await tahsil(d.id, d.kesideci.id, 360, TAKIP);
    expect(await denetliKalan(d.id)).not.toBeNull();
  });

  it('kayıtlı faizde tavanlı borçlunun ödemesi tavan dışındaki faiz yüzünden durmaz', async () => {
    const d = await tekAsil(FAIZLI, 60_000);
    await ekle(d.id, 'PRE_INTEREST', 1_200, TAKIP);
    const faiz = await db.claimItem.findFirstOrThrow({ where: { caseId: d.id, itemType: 'PRE_INTEREST' } });
    await db.claimItem.update({ where: { id: faiz.id }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    await db.claimItemLiabilitySet.create({ data: {
      tenantId, caseId: d.id, claimItemId: faiz.id, version: 1, mode: 'CAPPED', limitScope: 'ITEM_AMOUNT', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
      parties: { create: [{ caseDebtorId: d.kesideci.id, unlimited: true, sortOrder: 0 }, { caseDebtorId: d.ciranta.id, unlimited: false, limitAmount: 300, sortOrder: 1 }] },
    } as never });
    await tahsil(d.id, d.ciranta.id, 5_000);
    const kalan = await denetliKalan(d.id);
    expect(kalan).not.toBeNull();
    expect(kalan).toBe((await motor(d.id)).kalan);
  });

  it('paylı alacağın tarafı olmayan borçlunun fazla ödemesi o alacağın faizinden düşülmez: hesap durur', async () => {
    const d = await ikiAsil(FAIZLI, 100_000, 5_000);
    const [ilk] = await db.claimItem.findMany({ where: { caseId: d.id, itemType: 'PRINCIPAL' }, orderBy: { amount: 'desc' } });
    await db.claimItem.update({ where: { id: ilk.id }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    await db.claimItemLiabilitySet.create({ data: {
      tenantId, caseId: d.id, claimItemId: ilk.id, version: 1, mode: 'CAPPED', limitScope: 'ITEM_AMOUNT', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
      parties: { create: [{ caseDebtorId: d.kesideci.id, unlimited: true, sortOrder: 0 }] },
    } as never });
    await ekle(d.id, 'PRE_INTEREST', 30_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', 9_000, TAKIP, [d.kesideci.kisi]);
    await ekle(d.id, 'POST_INTEREST', 3_000, TAKIP, [d.ciranta.kisi]);
    await tahsil(d.id, d.ciranta.id, 8_000, '2026-07-01');
    expect(await denetliKalan(d.id)).toBeNull();
  });

  /** Sorumlusu ayrılmamış 30.000 TL asıl alacak; ödeme borçlu belirtilmeden girilir. */
  const ortakDosya = async (anapara: () => object = FAIZSIZ) => {
    const d = await tekAsil(anapara, 30_000);
    await db.claimItem.update({ where: { id: d.asil }, data: { isAllDebtorsLiable: true, liableDebtorIds: [] } });
    return d;
  };
  const borclusuz = async (caseId: string, amount: number, date: string) => {
    const res = await request(app.getHttpServer()).post('/collections').set('x-test-user-id', admin)
      .send({ caseId, idempotencyKey: randomUUID(), amount, currency: 'TRY', type: 'BANK_TRANSFER', date, sourceType: 'MANUAL' });
    expect(res.status).toBe(201);
  };
  const onizle = async (caseId: string, amount: number, paymentDate: string) => {
    const res = await request(app.getHttpServer()).post(`/cases/${caseId}/payment-preview`).set('x-test-user-id', admin).send({ amount, currency: 'TRY', paymentDate });
    return [res.body.balanceImpact?.appliedAmount, res.body.balanceImpact?.overpaymentAmount];
  };

  it('tamamı fazla olan geç girilmiş ödeme borcu bitmiş dosyayı durdurmaz; önizleme de kayıtla aynı tutarı gösterir', async () => {
    const d = await ortakDosya();
    await borclusuz(d.id, 30_000, '2026-02-20');
    expect(await onizle(d.id, 4_000, '2026-02-12')).toEqual([0, 4_000]);
    await borclusuz(d.id, 4_000, '2026-02-12');
    expect(await denetliKalan(d.id)).toBe(0);
  });

  it('önizleme daha geç tarihli kayıtlı ödemeyi kalan borçtan düşer', async () => {
    const d = await ortakDosya();
    await borclusuz(d.id, 12_000, '2026-03-10');
    expect(await onizle(d.id, 20_000, '2026-02-12')).toEqual([18_000, 2_000]);
    await borclusuz(d.id, 20_000, '2026-02-12');
    const fazla = await db.collectionOverpayment.findFirstOrThrow({ where: { caseId: d.id } });
    expect(Number(fazla.remainingAmount)).toBe(2_000);
    expect(await denetliKalan(d.id)).toBe(0);
  });

  it('fazla ödeme beklerken eklenen takip sonrası faiz kaydı borcu bitmiş dosyayı durdurmaz, masraf durdurur', async () => {
    const d = await ortakDosya();
    await borclusuz(d.id, 33_000, '2026-02-20');
    await ekle(d.id, 'POST_INTEREST', 500, TAKIP);
    expect(await denetliKalan(d.id)).toBe(0);
    await ekle(d.id, 'EXPENSE', 500, TAKIP);
    expect(await denetliKalan(d.id)).toBeNull();
  });

  it('hiçbir kaleme yazılmamış eski ödeme varken borçlu kartı ödemeyi yok sayan tutar göstermez', async () => {
    const d = await ortakDosya();
    const kart = async () => {
      const { mahsupDogrulanamadi = false, borclular } = (await request(app.getHttpServer()).get(`/cases/${d.id}/debtor-balances`).set('x-test-user-id', admin)).body;
      return [mahsupDogrulanamadi, borclular[0].kalemler[0].kalan];
    };
    expect(await kart()).toEqual([false, 30_000]);
    await db.ledgerEntry.create({ data: { tenantId, caseId: d.id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 12_000, currency: 'TRY', entryDate: day('2026-02-12') } as never });
    expect((await motor(d.id)).kalan).toBe(18_000);
    expect(await kart()).toEqual([true, null]);
  });

  const eskiOdeme = (caseId: string, amount: number, gun: string) => db.ledgerEntry.create({ data: { tenantId, caseId, entryType: 'PAYMENT', status: 'CONFIRMED', amount, currency: 'TRY', entryDate: day(gun) } as never });

  it.each([['faizsiz', FAIZSIZ], ['faizli', FAIZLI]])('%s dosyada kimin yaptığı bilinmeyen eski ödeme varken cirantaya tutar yazılmaz; her kalemden sorumlu keşideciye dosyanın kalanı yazılır', async (_ad, anapara) => {
    const d = await dosya(anapara());
    await eskiOdeme(d.id, 500, '2026-02-12');
    const { kalan } = await motor(d.id);
    await dene(d.id, d.ciranta.id, 'INTEREST_RATE_UNAVAILABLE');
    await dene(d.id, d.kesideci.id, Number(kalan));
  });

  it('kaleme yazılmamış eski ödeme borcun tamamını kapattıysa iki borçluya da "kalan borç yok" denir', async () => {
    const d = await dosya(FAIZSIZ());
    await eskiOdeme(d.id, 110_000, '2026-02-12');
    await dene(d.id, d.ciranta.id, 'KALAN_BORC_YOK');
    await dene(d.id, d.kesideci.id, 'KALAN_BORC_YOK');
  });

  it.each([['önce', '2026-02-05'], ['sonra', '2026-03-10']])('yeni ödemeden %s yapılmış kaleme yazılmamış eski ödeme varken önizleme tutar göstermez, nedenini yazar', async (_ad, gun) => {
    const d = await ortakDosya();
    await eskiOdeme(d.id, 12_000, gun);
    const res = await request(app.getHttpServer()).post(`/cases/${d.id}/payment-preview`).set('x-test-user-id', admin).send({ amount: 20_000, currency: 'TRY', paymentDate: '2026-02-12' });
    expect(res.body.balanceImpact).toMatchObject({ currentOutstandingAmount: null, appliedAmount: null, overpaymentAmount: null, unavailableReason: expect.stringContaining('dağıtılmamış eski bir ödeme') });
  });

  it('dilekçedeki tutara takip sonrası faiz kaydı eklenmez', async () => {
    const d = await dosya(FAIZLI());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await ekle(d.id, 'POST_INTEREST', 4_000, TAKIP);
    for (const dilekce of ['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik']) {
      const res = await request(app.getHttpServer()).get(`/template-engine/${dilekce}/case/${d.id}?caseDebtorIds=${d.ciranta.id}`).set('x-test-user-id', admin);
      expect([dilekce, res.status]).toEqual([dilekce, 200]);
      expect(res.text).toContain('100.000');
      expect(res.text).not.toContain('104.000');
    }
  });

  it('faizsiz dosyada yalnız faiz payı farkı kalan borcu durdurmaz', async () => {
    const d = await dosya(FAIZSIZ());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await ekle(d.id, 'EXPENSE', 600, TAKIP);
    await ekle(d.id, 'PRE_INTEREST', 1_200, TAKIP);
    await tahsil(d.id, d.kesideci.id, 1_000);
    await tahsil(d.id, d.kesideci.id, 5_000);
    await iptalEt(d.id);
    expect(await denetliKalan(d.id)).toBe(96_800);
  });

  it('faizsiz dosyada aynı gün ödeme, iptal ve yeniden girişten sonra hesap defterle aynı kalır', async () => {
    const d = await dosya(FAIZSIZ());
    await db.claimItem.delete({ where: { id: d.ceza } });
    await ekle(d.id, 'EXPENSE', 900, '2026-02-20');
    await tahsil(d.id, d.kesideci.id, 40_000);
    await tahsil(d.id, d.kesideci.id, 60_400);
    await iptalEt(d.id);
    await tahsil(d.id, d.kesideci.id, 40_000);
    await dene(d.id, d.kesideci.id, 500);
  });

  it('masrafa bağlı vergi de günü ödemeden sonraysa o ödemeyle kapanmaz', async () => {
    const d = await dosya(FAIZSIZ());
    await db.claimItem.delete({ where: { id: d.ceza } });
    const vergi = await ekle(d.id, 'TAX_KDV', 180, '2026-02-20');
    await db.claimItem.update({ where: { id: vergi.id }, data: { metadata: { taxParentCategory: 'COST' } } });
    await tahsil(d.id, d.kesideci.id, 20_000, '2026-02-10');
    expect(Number((await db.claimItem.findUniqueOrThrow({ where: { id: vergi.id } })).collectedAmount)).toBe(0);
    expect((await motor(d.id)).kalan).toBe(80_180);
  });

  it.each(['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik'])('%s dilekçesi pasif borçlunun kalemini ve tavanı aşan tutarı yazmaz', async (tur) => {
    const metin = async (id: string, ids?: string[]) => {
      const res = await request(app.getHttpServer()).get(`/template-engine/${tur}/case/${id}${ids ? `?caseDebtorIds=${ids.join(',')}` : ''}`).set('x-test-user-id', admin);
      return res.status === 200 ? `${res.text}${res.body?.content ?? ''}` : String(res.body.code);
    };
    const d = await dosya(FAIZSIZ());
    await db.caseDebtor.update({ where: { id: d.kesideci.id }, data: { lifecycleStatus: 'PASSIVE' } as never });
    for (const secim of [undefined, [d.ciranta.id]]) {
      expect(await metin(d.id, secim)).toContain('100.000,00');
      expect(await metin(d.id, secim)).not.toContain('110.000,00');
    }
    expect(await metin(d.id, [d.kesideci.id])).toBe('BORCLU_DOSYADA_YOK');

    for (const [tavan, beklenen] of [[40_000, 'BORCLU_SORUMLULUGU_BELIRSIZ'], [60_000, '110.000,00']] as const) {
      const t = await dosya(FAIZSIZ());
      await db.claimItem.update({ where: { id: t.asil }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
      await db.claimItemLiabilitySet.create({ data: {
        tenantId, caseId: t.id, claimItemId: t.asil, version: 1, mode: 'CAPPED', limitScope: 'ITEM_AMOUNT', basis: 'COURT_JUDGMENT', decidedByUserId: admin, decidedAt: new Date(), appliedVia: 'SINGLE',
        parties: { create: [t.kesideci, t.ciranta].map((taraf, sortOrder) => ({ caseDebtorId: taraf.id, limitAmount: tavan, unlimited: false, sortOrder })) },
      } as never });
      expect(await metin(t.id, [t.kesideci.id, t.ciranta.id])).toContain(beklenen);
    }
  });

  it('saklanan hesap kaydı yazının hangi borçlu için hangi tutarla üretildiğini gösterir', async () => {
    const d = await dosya(FAIZSIZ());
    await yaz(d.id, d.ciranta.id, 'seizure-notice');
    const kayit = await db.interestCalculationRecord.findFirstOrThrow({ where: { caseId: d.id }, orderBy: { createdAt: 'desc' } });
    expect((kayit.input as { belge?: object }).belge).toMatchObject({ borcluId: d.ciranta.kisi, asilAlacak: 100_000, toplam: 100_000 });
  });
});
