jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler testte kapalı'); } }));
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { SENTETIK_DOGRULAMA, sentetikOranSatirlari, sentetikOranSil, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText, stripWhitespace } from './pdf-text-extract';

/**
 * Owner kararları (27–31.12.2026): S10-B yalnız UYAP kodu eksikse Word ve PDF çıkar, UYAP dosyası çıkmaz; S12-A takip talebi ile ödeme
 * emri birlikte durur; S13-A takip öncesi işlemiş faiz ayrı kalemdir; S28-A dosya kartı ile kalem çelişirse belge durur.
 * Tutar, oran ve kişiler sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl();
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('takip belgeleri birlikte çıkar, birlikte durur (HTTP + DB)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let clientId: string;
  let debtorId: string;
  let sequence = 0;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-belgebir-${suffix}`;
  const users = {} as Record<'yonetici' | 'avukat' | 'izinsiz', string>;
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const GUN = '2026-02-01';

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.tenant.create({ data: { id: tenantId, name: 'CI BELGEBIR', slug: tenantId } });
    await sentetikOranSatirlari(db, tenantId, { LEGAL_3095: 24 });
    const office = await db.office.findUniqueOrThrow({ where: { tenantId } });
    // Avans oranı takip gününden önce değişir: 16.01.2026
    for (const [annualRate, from, to] of [[0.4, '2020-01-01', '2026-01-16'], [0.3, '2026-01-16', null]] as const) {
      await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: 'COMMERCIAL_AVANS_3095_2_2', annualRate, validFrom: day(from), validTo: to ? day(to) : SENTETIK_ORAN_SONU, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: `bb-${suffix}-${from}` } });
    }
    for (const [key, role] of [['yonetici', 'ADMIN'], ['avukat', 'ADMIN'], ['izinsiz', 'ADMIN']] as const) {
      users[key] = (await db.user.create({ data: { tenantId, email: `bb-${key}-${suffix}@example.test`, name: 'Sentetik', surname: key, role } })).id;
    }
    await metinOnayla(db, tenantId, users.yonetici, 'ODEME_EMRI_ILAMSIZ', 'ISLEMIS_FAIZ'); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    await db.lawyer.create({ data: { tenantId, userId: users.avukat, name: 'Sentetik', surname: 'Vekil', barNumber: '1', barCity: 'Ankara' } as never });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    await grantClientFinance(db, tenantId, users.yonetici, clientId);
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, PdfModule, UyapExportModule, UyapModule, DocumentModule]);
  });

  afterAll(async () => {
    await app?.close();
    await db.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await sentetikOranSil(db, [tenantId]);
    await db.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await db.$disconnect();
  });

  type Kalem = Record<string, any>;
  const YASAL: Kalem = { interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: day(GUN) };
  const FAIZSIZ: Kalem = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', noInterestConfirmedById: 'sentetik-onay', noInterestConfirmedAt: day(GUN) };
  const ONCEDEN = (from: string, extra: Kalem = {}): Kalem => ({ ...YASAL, interestStartDate: day(from), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED', dueDate: day(from), ...extra });
  const kalemYaz = (caseId: string, item: Kalem, bag?: string) => {
    const { itemType = 'PRINCIPAL', amount = 777.43, ...rest } = item;
    return db.claimItem.create({
      data: {
        tenantId, caseId, itemType, originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: 'Sentetik kalem', status: 'ACTIVE', dueDate: day(GUN),
        ...(rest.interestTypeCode ? { interestAccrualStatus: 'ACCRUES' } : {}), ...rest, ...(bag ? { metadata: { dueSync: { sourceDueId: bag } } } : {}),
      } as never,
    });
  };
  async function dosya(items: Kalem[], data: Record<string, unknown> = {}): Promise<string> {
    const { id } = await db.case.create({
      data: {
        tenantId, fileNumber: `BB-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: day(GUN), caseDate: day(GUN), interestType: 'YASAL', ...data,
      } as never,
    });
    await db.caseClient.create({ data: { caseId: id, clientId } });
    await db.caseDebtor.create({ data: { caseId: id, debtorId } });
    for (const item of items) await kalemYaz(id, item);
    return id;
  }

  type Yol = [ad: string, yol: string];
  const get = (path: string, userId = users.yonetici) => request(app.getHttpServer()).get(path).set('x-test-user-id', userId).responseType('blob');
  const json = (res: { body: unknown }) => JSON.parse((res.body as Buffer).toString('utf8') || '{}') as Record<string, any>;
  const talep = (id: string): Yol[] => [
    ['talep metin', `/template-engine/takip-talebi/case/${id}`], ['talep PDF', `/template-engine/case/${id}/pdf?type=takip-talebi`],
    ['talep Word', `/template-engine/case/${id}/word?type=takip-talebi`], ['talep eski PDF', `/pdf/takip-talebi/${id}`],
  ];
  const emir = (id: string): Yol[] => [
    ['emir metin', `/template-engine/odeme-emri/case/${id}`], ['emir PDF', `/template-engine/case/${id}/pdf?type=odeme-emri`],
    ['emir Word', `/template-engine/case/${id}/word?type=odeme-emri`], ['emir eski PDF', `/documents/case/${id}/payment-order`],
  ];
  const yuklenen = (id: string): Yol[] => [
    ['talep UDF', `/template-engine/case/${id}/udf?type=takip-talebi`], ['talep XML', `/template-engine/case/${id}/xml?type=takip-talebi`],
    ['emir XML', `/template-engine/case/${id}/xml?type=odeme-emri`],
  ];
  const uyap = (id: string): Yol[] => [['UYAP indir', `/uyap-export/download/${id}`], ['UYAP XML', `/uyap/xml/case/${id}`], ['UYAP XML indir', `/uyap/xml/case/${id}/download`], ['eski UYAP XML', `/documents/case/${id}/uyap-xml`]];
  async function sonuc(yollar: Yol[]) {
    const out: Record<string, unknown> = {};
    for (const [ad, yol] of yollar) {
      const res = await get(yol);
      out[ad] = res.status === 400 ? json(res).code : res.status < 300 ? 'ÜRETİLDİ' : res.status;
    }
    return out;
  }
  const hepsi = (yollar: Yol[], deger: unknown) => Object.fromEntries(yollar.map(([ad]) => [ad, deger]));
  const ikiBelge = (id: string) => [...talep(id), ...emir(id)];
  const metin = async (yol: string) => String(json(await get(yol)).content);
  const pdfMetni = async (yol: string) => stripWhitespace(extractPdfText((await get(yol)).body as Buffer).text);
  const onizleme = async (id: string) => json(await get(`/documents/case/${id}/preview-data`));
  const farkKaydi = (id: string) => db.auditLog.count({ where: { tenantId, entityId: id, action: { startsWith: 'TAKIP_UYAP_FARKI_' } } });

  /** Masrafın tutarı takip talebinin kaynağında ve eski dosya satırında farklıdır. */
  const masrafFarki = async (asil: Kalem) => {
    const id = await dosya([]);
    const satir = (type: string, amount: number) => db.due.create({ data: { caseId: id, type, amount, currency: 'TRY', dueDate: day(GUN) } as never });
    await kalemYaz(id, asil, (await satir('PRINCIPAL', 777.43)).id);
    const { id: dueId } = await satir('EXPENSE', 70.02);
    await kalemYaz(id, { itemType: 'EXPENSE', amount: 61.17, ...FAIZSIZ });
    return { id, dueId };
  };

  describe('S10-B — yalnız UYAP kodu eksik', () => {
    const SOZLESME: Kalem = { interestTypeCode: 'CONTRACTUAL', interestRate: 36.5, interestStartDate: day(GUN) };
    const SABIT: Kalem = { interestType: 'SABIT', interestTypeCode: 'COMMERCIAL_FIXED', interestRate: 36.5, interestStartDate: day(GUN) };

    it.each([['sözleşme faizi', SOZLESME], ['sabit oranlı ticari faiz', SABIT]])('%s: Word, PDF ve metin çıkar; UYAP dosyası hiçbir yoldan çıkmaz', async (ad, kalem) => {
      const id = await dosya([kalem]);
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ÜRETİLDİ'));
      expect(await metin(talep(id)[0][1])).toContain('%36,50');
      expect(await sonuc(yuklenen(id))).toEqual(hepsi(yuklenen(id), 'FAIZ_KODU_DOGRULANMADI'));
      for (const [yol, neden] of Object.entries(await sonuc(uyap(id)))) expect({ yol, cikti: neden === 'ÜRETİLDİ' }).toEqual({ yol, cikti: false });
      const ekran = json(await get(`/template-engine/cases/${id}/uyap-farki`));
      expect(ekran).toMatchObject({ durum: 'FARK_YOK', engeller: [expect.stringContaining(`${ad} isteniyor`)] });
      expect(ekran.engeller[0]).toContain('Word ve PDF');
      expect(await farkKaydi(id)).toBe(0); // kod eksikliği fark kaydı açmaz, avukat kararı istemez
    });

    it('kod eksikken başka bir fark da varsa iki belge de durur; ileti kodu fark diye saymaz', async () => {
      const { id } = await masrafFarki(SOZLESME);
      const red = await sonuc(ikiBelge(id));
      for (const [yol, neden] of Object.entries(red)) expect({ yol, neden }).toEqual({ yol, neden: 'TAKIP_UYAP_FARKI' });
      expect(json(await get(talep(id)[0][1])).message).not.toContain('faiz türü kodu');
    });

    it('eskiden yalnız kod eksikliğiyle açılmış fark kaydı belgeyi kilitlemez', async () => {
      const id = await dosya([SOZLESME]);
      await db.auditLog.create({ data: { tenantId, action: 'TAKIP_UYAP_FARKI_TESPIT', entityType: 'Case', entityId: id, metadata: { sira: 1, farklar: [{ alan: 'faiz türü kodu', takipTalebi: 'diğer', uyap: 'diğer faizin UYAP kodu doğrulanmadı' }] } } as never });
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ÜRETİLDİ'));
    });
  });

  describe('S12-A — takip talebi ile ödeme emri birlikte durur', () => {
    it('fark varken de, fark giderilip avukat kararı beklenirken de ikisi aynı nedenle durur', async () => {
      const { id, dueId } = await masrafFarki(FAIZSIZ);
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'TAKIP_UYAP_FARKI'));
      await db.due.update({ where: { id: dueId }, data: { amount: 61.17 } });
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'TAKIP_UYAP_KARAR_BEKLIYOR'));
    });

    it('kaleme tablodakinden başka oran yazılmışsa ikisi de aynı nedenle durur', async () => {
      const id = await dosya([{ ...YASAL, interestRate: 40 }]);
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'TAKIP_UYAP_FARKI'));
    });
  });

  describe('S13-A — takip öncesi işlemiş faiz', () => {
    // 777,43 x %24 x 31 / 365 = 15,85
    it('dayanağı yazılı takip öncesi faiz bütün belgelerde ayrı kalemdir; faiz takip gününden istenir, toplam artar', async () => {
      const id = await dosya([ONCEDEN('2026-01-01')]);
      const yazi = await metin(talep(id)[0][1]);
      expect(yazi).toMatch(/15,85 TL\s+İşlemiş faiz \(01\.01\.2026 - 01\.02\.2026\)/i);
      expect(yazi).toContain('793,28 TL');
      expect(yazi).toContain('takip tarihinden itibaren asıl alacağa işleyecek');
      expect(yazi).not.toContain('01.01.2026 tarihinden itibaren');
      const emirYazisi = await metin(emir(id)[0][1]);
      for (const parca of ['15,85', '793,28', 'takip tarihinden itibaren']) expect(emirYazisi).toContain(parca);
      for (const yol of [talep(id)[1][1], talep(id)[3][1], emir(id)[1][1], emir(id)[3][1]]) {
        const pdf = await pdfMetni(yol);
        for (const parca of ['15,85', '793,28']) expect({ yol, parca, var: pdf.includes(parca) }).toEqual({ yol, parca, var: true });
      }
      const udf = json(await get(yuklenen(id)[0][1]));
      expect(udf.content.sections.find((s: { type: string }) => s.type === 'CLAIMS').data.totals).toMatchObject({ principal: 777.43, interest: 15.85, total: 793.28 });
      expect((await onizleme(id)).amounts).toMatchObject({ principal: 777.43, interest: 15.85, total: 793.28 });
      expect(await db.claimItem.count({ where: { caseId: id } })).toBe(1); // belge alacak kaydına yazmaz
    });

    // 777,43 x (%40 x 15 + %30 x 16) / 365 = 23,00
    it('oran takipten önce değişmişse dönemler ayrı ayrı hesaplanır, tutar yazılır; belge durmaz', async () => {
      const id = await dosya([ONCEDEN('2026-01-01', { interestType: 'TICARI', interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' })]);
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ÜRETİLDİ'));
      expect(await metin(talep(id)[0][1])).toMatch(/23,00 TL\s+İşlemiş faiz/i);
    });

    it('vadeleri farklı iki faturanın işlemiş faizi iki ayrı satırdır', async () => {
      const id = await dosya([ONCEDEN('2026-01-01'), ONCEDEN('2026-01-11', { amount: 1000 })]);
      const yazi = await metin(talep(id)[0][1]);
      expect(yazi).toMatch(/15,85 TL\s+İşlemiş faiz \(01\.01\.2026 - 01\.02\.2026\)/i);
      expect(yazi).toMatch(/13,81 TL\s+İşlemiş faiz \(11\.01\.2026 - 01\.02\.2026\)/i); // 1000 x %24 x 21 / 365
      expect(yazi).toContain('1.807,09 TL');
    });

    it.each(['ACTIVE', 'CANCELLED', 'WAIVED'])('işlemiş faiz kaydı varsa (%s) ikinci kez hesaplanmaz', async (status) => {
      const id = await dosya([ONCEDEN('2026-01-01'), { itemType: 'INTEREST', amount: 11.11, interestStartDate: day('2026-01-01'), interestEndDate: day(GUN), status, description: 'Kayıtlı işlemiş faiz' }]);
      const yazi = await metin(talep(id)[0][1]);
      expect(yazi).not.toContain('15,85');
      expect(yazi).toContain(status === 'ACTIVE' ? '788,54 TL' : '777,43 TL');
    });

    it('takipten önce ödeme varsa tutar tahmin edilmez: iki belge de durur, ileti ödemeyi söylemez', async () => {
      const id = await dosya([ONCEDEN('2026-01-01')]);
      await db.ledgerEntry.create({ data: { tenantId, caseId: id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 100, currency: 'TRY', entryDate: day('2026-01-15') } as never });
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ISLEMIS_FAIZ_KALEMI_GEREKLI'));
      for (const userId of [users.yonetici, users.izinsiz]) expect(json(await get(talep(id)[0][1], userId)).message).not.toMatch(/ödeme|tahsil/i);
    });

    it('kalem kaydı olmayan eski dosyada takip öncesi faiz hesaplanamaz: kalem girilene kadar iki belge de durur', async () => {
      const id = await dosya([]);
      await db.due.create({ data: { caseId: id, type: 'PRINCIPAL', amount: 777.43, currency: 'TRY', dueDate: day('2026-01-01'), interestType: 'YASAL', interestStartDate: day('2026-01-01') } as never });
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ISLEMIS_FAIZ_KALEMI_GEREKLI'));
      expect(json(await get(talep(id)[0][1])).message).toContain('alacak kalemi olarak');
    });

    it('işlemiş faize ayrıca faiz istenirse bütün belgeler açık nedenle durur (TBK m.121)', async () => {
      const id = await dosya([YASAL, { itemType: 'INTEREST', amount: 11.11, ...YASAL }]);
      const yollar = [...ikiBelge(id), ...yuklenen(id)];
      expect(await sonuc(yollar)).toEqual(hepsi(yollar, 'FAIZE_FAIZ_ISTENIYOR'));
      expect(json(await get(talep(id)[0][1])).message).toContain('işlemiş faiz');
    });
  });

  describe('S28-A — dosya kartı ile alacak kalemi', () => {
    const CELISKI = 'KART_KALEM_CELISKISI';
    it('asıl alacak tutarı farklıysa hiçbir belge çıkmaz; kart düzeltilince çıkar', async () => {
      const id = await dosya([YASAL], { principalAmount: 900 });
      const yollar = [...ikiBelge(id), ...yuklenen(id)];
      expect(await sonuc(yollar)).toEqual(hepsi(yollar, CELISKI));
      const { message } = json(await get(talep(id)[0][1]));
      for (const parca of ['900,00', '777,43']) expect(message).toContain(parca);
      expect((await onizleme(id)).amountsWarning).toBe(message);
      expect(json(await get(`/template-engine/cases/${id}/uyap-farki`)).engeller).toContain(message); // dosya sayfasındaki kart
      expect((await sonuc(uyap(id)))['UYAP XML']).not.toBe('ÜRETİLDİ');
      expect((await request(app.getHttpServer()).put(`/cases/${id}`).set('x-test-user-id', users.yonetici).send({ principalAmount: 777.43 })).status).toBe(200);
      expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ÜRETİLDİ'));
    });

    it('kart tutarı boşsa ya da fark onayla iptal / feragat edilmiş kalemse çelişki yoktur', async () => {
      const bos = await dosya([YASAL]);
      const iptal = await dosya([YASAL, { ...YASAL, amount: 122.57, status: 'WAIVED' }], { principalAmount: 900 });
      for (const id of [bos, iptal]) expect(await sonuc(ikiBelge(id))).toEqual(hepsi(ikiBelge(id), 'ÜRETİLDİ'));
    });

    it('kartta açıkça seçilmiş faiz türünü hiçbir kalem istemiyorsa durur; seçim açık değilse kart esas alınmaz', async () => {
      const acik = await dosya([YASAL], { interestType: 'TICARI', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } });
      expect(await sonuc(ikiBelge(acik))).toEqual(hepsi(ikiBelge(acik), CELISKI));
      const { message } = json(await get(talep(acik)[0][1]));
      for (const parca of ['Ticari (avans) faiz', 'Yasal Faiz']) expect(message).toContain(parca);
      expect((await request(app.getHttpServer()).put(`/cases/${acik}`).set('x-test-user-id', users.yonetici).send({ interestType: 'YASAL' })).status).toBe(200);
      expect(await sonuc(ikiBelge(acik))).toEqual(hepsi(ikiBelge(acik), 'ÜRETİLDİ'));
      expect((await db.case.findUniqueOrThrow({ where: { id: acik } })).metadata).toEqual({ interestTypeSource: 'REQUEST_EXPLICIT' });
      const varsayilan = await dosya([YASAL], { interestType: 'TICARI' });
      expect(await sonuc(ikiBelge(varsayilan))).toEqual(hepsi(ikiBelge(varsayilan), 'ÜRETİLDİ'));
    });
  });
});
