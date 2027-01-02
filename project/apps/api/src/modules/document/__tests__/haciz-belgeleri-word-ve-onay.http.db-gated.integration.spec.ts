jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { PREVIEW_MARK, PREVIEW_NOTICE } from '../../template-engine/approval-preview';
import type { DocumentTextKey } from '../../template-engine/document-text-registry';
import { extractPdfText } from '../../template-engine/__tests__/pdf-text-extract';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';
import { DocumentModule } from '../document.module';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ISARET: Record<string, string> = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>' };
const duz = (text: string): string => text.replace(/\s+/g, '');
const parca = (file: Buffer, ad: string): string => new AdmZip(file).readAsText(ad);
const xmlMetni = (xml: string): string =>
  Array.from(xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), ([, t]) => t.replace(/&(amp|apos|quot|lt|gt);/g, (_, ad: string) => ISARET[ad])).join('');
const wordMetni = (file: Buffer): string => xmlMetni(parca(file, 'word/document.xml'));

/**
 * Haciz müzekkeresi, satış talebi, 89 ihbarnameleri ve alacak haczi talebi: Word çıktısı PDF ile aynı metni taşır (talimat bölüm 10);
 * metni onaylanmamış belge kesin belge olarak çıkmaz (S5-A, S44-A). Bütün veriler sentetiktir.
 */
const URL_ = resolveTestDatabaseUrl(process.env);
(URL_ ? describe : describe.skip)('haciz ve satış belgeleri: Word, metin onayı, taslak (HTTP)', () => {
  jest.setTimeout(300_000);
  const s = randomUUID().slice(0, 8);
  const tenantId = `test-haciz-${s}`;
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  let db: PrismaClient;
  let app: INestApplication;
  let admin: string; let izinsiz: string; let izleyici: string; let clientId: string; let hesapli: string; let hesapsiz: string; let lawyerId: string;
  const post = (path: string, body: object, who = admin) => request(app.getHttpServer()).post(path).set('x-test-user-id', who).send(body).responseType('blob');
  const get = (path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', admin);
  const hata = (res: request.Response): { code?: string; message?: string; onayBekleyenMetinler?: Array<{ anahtar: string }> } => JSON.parse((res.body as Buffer).toString('utf8'));

  async function dosya(o: { borclular?: string[]; daire?: string } = {}) {
    const row = await db.case.create({ data: {
      tenantId, clientId, fileNumber: `BURO-${randomUUID().slice(0, 6)}`, executionFileNumber: '2026/4377', executionOfficeId: o.daire ?? hesapli, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION',
      currency: 'TRY', interestType: 'YASAL', caseDate: day('2026-02-01'), startDate: day('2026-02-01'), caseStatus: 'DERDEST',
    } as never });
    await db.caseClient.create({ data: { caseId: row.id, clientId } as never });
    await db.caseLawyer.create({ data: { caseId: row.id, lawyerId } as never });
    const borclular: string[] = [];
    for (const name of o.borclular ?? ['Sentetik Borçlu Çelik & Oğulları Ltd. Şti.']) {
      const debtor = await db.debtor.create({ data: { tenantId, type: 'COMPANY', name, vkn: '1112223334', identityNo: '1112223334' } as never });
      await db.debtorAddress.create({ data: { debtorId: debtor.id, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
      borclular.push((await db.caseDebtor.create({ data: { caseId: row.id, debtorId: debtor.id, role: 'ASIL_BORCLU' } as never })).id);
    }
    await db.claimItem.create({ data: { tenantId, caseId: row.id, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: 'TRY', description: 'Asıl alacak', dueDate: day('2026-01-05'), interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin, noInterestConfirmedAt: new Date() } as never });
    return { id: row.id, borclular };
  }
  const ucuncu = async (caseDebtorId: string) => (await db.thirdParty.create({ data: {
    tenantId, caseDebtorId, type: 'BANKA', name: 'Sentetik Banka A.Ş.', address: 'Sentetik Bulvar 9', ihbarname89_1_date: day('2026-03-02'), ihbarname89_1_served_on: day('2026-03-04'),
    ihbarname89_2_date: day('2026-04-01'), ihbarname89_2_served_on: day('2026-04-03'),
  } as never })).id;

  const ALACAK_HACZI = { externalOffice: 'Sentetik 9. İcra Müdürlüğü', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Lojistik A.Ş.', claimAmount: 88_777.43 };
  /** [ad, uç, gövde, metin anahtarı] */
  const BELGELER: Array<[string, string, object, string]> = [
    ['banka haczi', 'seizure-notice', { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }, 'HACIZ_BANKA'],
    ['araç haczi', 'seizure-notice', { targetType: 'VEHICLE', targetDetails: { plate: '35 SNT 777' } }, 'HACIZ_ARAC'],
    ['taşınmaz haczi', 'seizure-notice', { targetType: 'PROPERTY', targetDetails: { description: 'Sentetik ilçe 7774 ada 3 parsel' } }, 'HACIZ_TASINMAZ'],
    ['maaş haczi', 'seizure-notice', { targetType: 'SALARY', targetDetails: { employer: 'Sentetik İşveren <A&B>' } }, 'MAAS_HACZI'],
    ['satış talebi', 'sale-request', { assetDetails: { items: ['Sentetik hacizli mal', 'Sentetik tezgâh'], assetKind: 'DIGER' } }, 'SATIS_TALEBI'],
    ['araç satış talebi', 'sale-request', { assetDetails: { items: ['35 SNT 777 plakalı araç'], assetKind: 'ARAC', expensesPaid: true } }, 'SATIS_TALEBI'],
    ['89/1', 'ihbarname-89-1', { name: 'Sentetik Banka A.Ş.', type: 'BANKA', address: 'Sentetik Bulvar 9' }, 'IHBARNAME_89_1'],
    ['89/2', 'ihbarname-89-2', { name: 'Sentetik Banka A.Ş.', type: 'BANKA', firstIhbarnameDate: '02.03.2026' }, 'IHBARNAME_89_2'],
    ['89/3', 'ihbarname-89-3', { name: 'Sentetik Banka A.Ş.', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026' }, 'IHBARNAME_89_3'],
    ['alacak haczi', 'alacak-haczi-talebi', ALACAK_HACZI, 'ALACAK_HACZI_TALEBI'],
  ];
  const govdeOf = async (uc: string, govde: object, caseDebtorId: string) => (/89-[23]$/.test(uc) ? { ...govde, thirdPartyId: await ucuncu(caseDebtorId) } : govde);
  const onayli = async (is: () => Promise<void>, ...keys: string[]) => {
    await metinOnayla(db, tenantId, admin, ...(keys as DocumentTextKey[]));
    try { await is(); } finally { await metinOnayiniGeriAl(db, tenantId, admin, ...(keys as DocumentTextKey[])); }
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL_ } } });
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } as never });
    const user = async (role: string) => (await db.user.create({ data: { tenantId, email: `${role}-${randomUUID().slice(0, 6)}@example.test`, name: 'Sentetik', surname: 'Kullanıcı', role } as never })).id;
    admin = await user('ADMIN'); izinsiz = await user('USER'); izleyici = await user('VIEWER');
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } });
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.24, validFrom: day('2020-01-01'), validTo: SENTETIK_ORAN_SONU, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: s } as never });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890', address: 'Çınarlı Mah. No:7', city: 'İzmir' } as never })).id;
    await grantClientFinance(db, tenantId, admin, clientId);
    lawyerId = (await db.lawyer.create({ data: { tenantId, officeId, userId: admin, lawyerRank: 'PARTNER', name: 'Sentetik', surname: 'Örnekvekil', barNumber: '12345', barCity: 'İzmir', address: 'Büro Adresi 1' } as never })).id;
    hesapli = (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir', bankName: 'Sentetik Kamu Bankası', branchName: 'Adliye Şubesi', iban: 'TR00 0000 0000 0000 0000 0000 77' } as never })).id;
    hesapsiz = (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 8. İcra Müdürlüğü', city: 'İzmir' } as never })).id;
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, DocumentModule, CollectionModule]);
    app.useLogger(false);
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  describe('Word çıktısı (talimat bölüm 10)', () => {
    it.each(BELGELER)('%s: Word iner ve metni PDF ile birebir aynıdır', async (_ad, uc, ham, anahtar) => {
      const { id, borclular } = await dosya();
      const govde = await govdeOf(uc, ham, borclular[0]);
      await onayli(async () => {
        const pdf = await post(`/documents/case/${id}/${uc}`, govde);
        const word = await post(`/documents/case/${id}/${uc}/word`, govde);
        expect({ pdf: pdf.status, word: word.status, tur: word.headers['content-type'], ad: word.headers['content-disposition'] })
          .toEqual({ pdf: 201, word: 201, tur: DOCX, ad: String(pdf.headers['content-disposition']).replace('.pdf', '.docx') });
        const metin = duz(wordMetni(word.body));
        expect(metin.length).toBeGreaterThan(200);
        expect(metin).toBe(duz(extractPdfText(pdf.body).text));
        expect(metin).not.toContain(duz(PREVIEW_MARK));
      }, anahtar);
    });

    it('Word da PDF ile aynı kapılardan geçer: borçlu seçimi, mali izin, izleyici, yabancı dosya, eksik bilgi', async () => {
      await onayli(async () => {
        const { id } = await dosya({ borclular: ['Sentetik Bir A.Ş.', 'Sentetik İki A.Ş.'] });
        const tek = await dosya();
        const banka = { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } };
        const sonuc = async (path: string, body: object, who?: string) => { const res = await post(path, body, who); return [res.status, hata(res).code]; };
        for (const ek of ['', '/word']) {
          expect(await sonuc(`/documents/case/${id}/seizure-notice${ek}`, banka)).toEqual([400, 'BORCLU_SECILMEDI']);
          expect(await sonuc(`/documents/case/${tek.id}/seizure-notice${ek}`, { targetType: 'BANK' })).toEqual([400, 'HACIZ_HEDEFI_EKSIK']);
          expect(await sonuc(`/documents/case/${tek.id}/sale-request${ek}`, {})).toEqual([400, 'SATILACAK_MAL_EKSIK']);
          expect((await sonuc(`/documents/case/${tek.id}/seizure-notice${ek}`, banka, izleyici))[0]).toBe(403);
          expect((await sonuc(`/documents/case/${randomUUID()}/seizure-notice${ek}`, banka))[0]).toBe(404);
        }
        const [pdf, word] = await Promise.all(['', '/word'].map((ek) => sonuc(`/documents/case/${tek.id}/seizure-notice${ek}`, banka, izinsiz)));
        expect(word).toEqual(pdf);
        expect(word[0]).toBe(403);
        expect((await post(`/documents/case/${tek.id}/payment-order/word`, {})).status).toBe(404);
      }, 'HACIZ_BANKA', 'SATIS_TALEBI');
    });
  });

  describe('metin onayı (S5-A, S44-A)', () => {
    const kenar = (file: Buffer) => {
      const [satir] = /<w:pgMar [^>]*>/.exec(new AdmZip(file).readAsText('word/document.xml'))!;
      const oku = (ad: string) => Number(new RegExp(`w:${ad}="(\\d+)"`).exec(satir)![1]);
      return { top: oku('top'), bottom: oku('bottom'), left: oku('left'), right: oku('right'), header: oku('header') };
    };
    it.each(BELGELER)('%s: metni onaylı değilse kesin belge hiçbir biçimde çıkmaz; yalnız taslak ibareli önizleme verilir, kayıt oluşmaz', async (_ad, uc, ham, anahtar) => {
      const { id, borclular } = await dosya();
      const govde = await govdeOf(uc, ham, borclular[0]);
      const path = `/documents/case/${id}/${uc}`;
      const baslangicta = await db.interestCalculationRecord.count({ where: { caseId: id } });
      for (const ek of ['', '/word']) {
        const res = await post(`${path}${ek}`, govde);
        expect({ ek, status: res.status, pdf: (res.body as Buffer).subarray(0, 4).toString('latin1') === '%PDF' }).toEqual({ ek, status: 400, pdf: false });
        expect({ ek, code: hata(res).code, bekleyen: hata(res).onayBekleyenMetinler?.map((m) => m.anahtar) }).toEqual({ ek, code: 'RESMI_METIN_ONAY_BEKLIYOR', bekleyen: [anahtar] });
      }
      const once = await db.interestCalculationRecord.count({ where: { caseId: id } });
      expect(once).toBe(baslangicta); // reddedilen istek de hesap kaydı bırakmaz
      const pdf = await post(`${path}/taslak?format=pdf`, govde);
      const word = await post(`${path}/taslak?format=docx`, govde);
      expect([pdf.status, word.status, pdf.headers['cache-control'], word.headers['cache-control']]).toEqual([201, 201, 'no-store', 'no-store']);
      for (const res of [pdf, word]) expect(res.headers['content-disposition']).toContain('ONAY-BEKLEYEN-TASLAK-');
      const sayfalar = extractPdfText(pdf.body).pages;
      expect(sayfalar.every((sayfa) => duz(sayfa).includes(duz(PREVIEW_NOTICE)))).toBe(true);
      const ustBilgi = new AdmZip(word.body as Buffer).getEntries().filter(({ entryName }) => /^word\/header\d+\.xml$/.test(entryName)).map((e) => e.getData().toString('utf8')).join('');
      expect([ustBilgi.includes(PREVIEW_NOTICE.replace(/'/g, '&apos;')), ustBilgi.includes('OnayBekleyenTaslak')]).toEqual([true, true]);
      expect(duz(wordMetni(word.body))).toContain(duz('Sentetik Borçlu Çelik & Oğulları Ltd. Şti.'));
      // 8 puntoluk üst bilgi satırı (en çok 240 twip) gövdeden önce biter; gövdenin yeri onaylı belgedekiyle aynıdır
      const taslakKenari = kenar(word.body);
      expect({ ust: taslakKenari.top, bosluk: taslakKenari.top - taslakKenari.header - 240 >= 100 }).toEqual({ ust: taslakKenari.top, bosluk: true });
      expect(await db.interestCalculationRecord.count({ where: { caseId: id } })).toBe(once);
      await onayli(async () => {
        const kesin = await post(path, govde);
        expect(kesin.status).toBe(201);
        expect(duz(extractPdfText(kesin.body).text)).not.toContain(duz(PREVIEW_MARK));
        const kesinKenari = kenar((await post(`${path}/word`, govde)).body);
        expect(kesinKenari).toEqual({ ...taslakKenari, header: 708 });
        const gereksiz = await post(`${path}/taslak?format=pdf`, govde);
        expect([gereksiz.status, hata(gereksiz).code]).toEqual([400, 'ONAY_BEKLEYEN_METIN_YOK']);
      }, anahtar);
    });

    it('taslak metin onayı dışındaki kapıları aşmaz: mali izin, izleyici, eksik bilgi; biçim yalnız PDF ve Word', async () => {
      const { id } = await dosya();
      const banka = { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } };
      const uc = `/documents/case/${id}/seizure-notice/taslak`;
      for (const who of [izinsiz, izleyici]) expect((await post(uc, banka, who)).status).toBe(403);
      expect((await post(uc, { targetType: 'BANK' })).status).toBe(400);
      expect((await post(`${uc}?format=xml`, banka)).status).toBe(400);
    });

    it('beş belgenin metni Belge Metinleri ekranının listesindedir ve onay bekler', async () => {
      const { metinler } = (await get('/document-texts')).body as { metinler: Array<{ anahtar: string; durum?: string; ornek?: string; baslik: string }> };
      for (const [anahtar, soz] of [
        ['HACIZ_BANKA', 'borçlu adına bankanızda bulunan hesaplara bu tutarla sınırlı olarak haciz konulması rica olunur.'],
        ['HACIZ_ARAC', 'üzerine haciz şerhi konulması rica olunur.'],
        ['HACIZ_TASINMAZ', 'Alacaklının tebliğe yarar adresi: '],
        ['SATIS_TALEBI', 'haczedilen ve aşağıda belirtilen malların kıymet takdirinin yapılmasını ve satışını talep ediyorum.'],
        ['ALACAK_HACZI_TALEBI', 'tahsil edilecek paranın dairenizin banka hesabına gönderilmesini talep ederim.'],
      ]) {
        const satir = metinler.find((m) => m.anahtar === anahtar);
        expect({ anahtar, var: Boolean(satir), soz: JSON.stringify(satir ?? {}).includes(soz) }).toEqual({ anahtar, var: true, soz: true });
      }
    });

    it('kayıtlı haciz şablonunun metni onay listesinde olmadığından içeriği yalnız taslak ibaresiyle verilir', async () => {
      const { id } = await dosya();
      const code = `SNT_HACIZ_${s}`;
      await db.documentTemplate.create({ data: { code, name: code, title: 'BANKA HACİZ MÜZEKKERESİ', category: 'HACIZ_MUZEKKERESI', templateContent: 'Borçlu {{debtor.name}} hesaplarına haciz konulması' } as never });
      const { status, body } = await get(`/documents/case/${id}/generate/${code}`);
      expect([status, String(body.content).split('\n')[0]]).toEqual([200, PREVIEW_NOTICE]);
    });
  });

  describe('zorunlu bilgi eksikse belge boş yer bırakmaz, durur', () => {
    const IHBAR = ['IHBARNAME_89_1', 'IHBARNAME_89_2', 'IHBARNAME_89_3'];
    const ihbar = (id: string, n: number, ek: object = {}) => post(`/documents/case/${id}/ihbarname-89-${n}`, { name: 'Sentetik Banka A.Ş.', type: 'BANKA', address: 'Sentetik Bulvar 9', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', ...ek });
    const kayitSayisi = (caseId: string) => db.interestCalculationRecord.count({ where: { caseId } });
    const adressizMuvekkil = async (caseId: string) => {
      const { id } = await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Adressiz A.Ş.', displayName: 'Sentetik Adressiz A.Ş.' } as never });
      await grantClientFinance(db, tenantId, admin, id);
      await db.case.update({ where: { id: caseId }, data: { clientId: id } });
      await db.caseClient.updateMany({ where: { caseId }, data: { clientId: id } });
    };
    const adressizVekil = async (caseId: string) => {
      const { id } = await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: 'Adressiz', barNumber: '777', barCity: 'İzmir' } as never });
      await db.caseLawyer.updateMany({ where: { caseId }, data: { lawyerId: id } });
    };
    const adressizBorclu = async (_caseId: string, caseDebtorId: string) => {
      const { debtorId } = await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtorId } });
      await db.debtorAddress.deleteMany({ where: { debtorId } });
    };

    it.each<[string, (caseId: string, caseDebtorId: string) => Promise<void>, string]>([
      ['alacaklı', adressizMuvekkil, 'alacaklı (Sentetik Adressiz A.Ş.)'],
      ['alacaklı vekili', adressizVekil, 'alacaklı vekili (Av. Sentetik Adressiz)'],
      ['borçlu', adressizBorclu, 'borçlu (Sentetik Borçlu Çelik & Oğulları Ltd. Şti.)'],
    ])('89 ihbarnameleri: %s adresi kayıtlı değilse üçü de durur, hesap kaydı kalmaz (Yönetmelik m. 42/2, 43, 44)', async (_ad, boz, eksik) => {
      const { id, borclular } = await dosya();
      const thirdPartyId = await ucuncu(borclular[0]);
      await boz(id, borclular[0]);
      await onayli(async () => {
        for (const n of [1, 2, 3]) {
          const res = await ihbar(id, n, { thirdPartyId });
          expect({ n, status: res.status, code: hata(res).code, eksik: hata(res).message?.includes(eksik) }).toEqual({ n, status: 400, code: 'TARAF_ADRESI_EKSIK', eksik: true });
        }
      }, ...IHBAR);
      expect(await kayitSayisi(id)).toBe(0);
    });

    it('üçüncü kişinin adresi 89/1 de istekten, 89/2 ve 89/3 te kayıttan aranır', async () => {
      const { id, borclular } = await dosya();
      const thirdPartyId = await ucuncu(borclular[0]);
      await db.thirdParty.update({ where: { id: thirdPartyId }, data: { address: '' } });
      await onayli(async () => {
        for (const [n, ek] of [[1, { address: ' ' }], [2, { thirdPartyId }], [3, { thirdPartyId }]] as Array<[number, object]>) {
          expect({ n, code: hata(await ihbar(id, n, ek)).code }).toEqual({ n, code: 'TARAF_ADRESI_EKSIK' });
        }
      }, ...IHBAR);
    });

    it('yalnız ili ya da ilçesi kayıtlı alacaklı ve borçlu adressiz sayılır: 89/1-2-3 ve taşınmaz müzekkeresi durur', async () => {
      const sonuc = async (res: request.Response) => ({ code: hata(res).code, message: hata(res).message });
      const tasinmaz = { targetType: 'PROPERTY', targetDetails: { description: 'Sentetik ilçe 7774 ada 3 parsel' } };
      await onayli(async () => {
        const a = await dosya();
        await adressizMuvekkil(a.id);
        const { clientId: muvekkil } = await db.case.findUniqueOrThrow({ where: { id: a.id } });
        await db.client.update({ where: { id: muvekkil! }, data: { city: 'İzmir', district: 'Konak' } });
        const b = await dosya();
        const { debtorId } = await db.caseDebtor.findUniqueOrThrow({ where: { id: b.borclular[0] } });
        await db.debtorAddress.updateMany({ where: { debtorId }, data: { street: ' ' } });
        for (const [{ id, borclular }, kim] of [[a, 'alacaklı (Sentetik Adressiz A.Ş.)'], [b, 'borçlu (Sentetik Borçlu Çelik & Oğulları Ltd. Şti.)']] as const) {
          const thirdPartyId = await ucuncu(borclular[0]);
          for (const n of [1, 2, 3]) {
            const res = await ihbar(id, n, { thirdPartyId });
            expect({ n, kim, status: res.status }).toEqual({ n, kim, status: 400 });
            expect(await sonuc(res)).toEqual({ code: 'TARAF_ADRESI_EKSIK', message: expect.stringContaining(kim) });
          }
        }
        const res = await post(`/documents/case/${a.id}/seizure-notice`, tasinmaz);
        expect([res.status, (await sonuc(res)).code]).toEqual([400, 'TARAF_ADRESI_EKSIK']);
      }, ...IHBAR, 'HACIZ_TASINMAZ');
    });

    it('üçüncü kişinin ayrı yazılmış ili adrese eklenir: 89/1 de istekten, 89/2 ve 89/3 te kayıttan', async () => {
      const { id, borclular } = await dosya();
      const thirdPartyId = await ucuncu(borclular[0]);
      await db.thirdParty.update({ where: { id: thirdPartyId }, data: { city: 'Şanlıurfa' } });
      await onayli(async () => {
        for (const n of [1, 2, 3]) {
          const res = await ihbar(id, n, { thirdPartyId, ...(n === 1 ? { city: 'Şanlıurfa' } : {}) });
          expect({ n, status: res.status, adres: duz(extractPdfText(res.body).text).includes(duz('Sentetik Bulvar 9 / Şanlıurfa')) }).toEqual({ n, status: 201, adres: true });
        }
        expect(hata(await ihbar(id, 1, { address: '', city: 'Şanlıurfa' })).code).toBe('TARAF_ADRESI_EKSIK'); // il tek başına adres değildir
      }, ...IHBAR);
    });

    it('kayıtlı borçlu vekilinin adresi istekte bildirilmezse ihbarname durur; bildirilirse adı ve adresi yazılır', async () => {
      const { id, borclular } = await dosya();
      await db.caseDebtor.update({ where: { id: borclular[0] }, data: { debtorLawyerName: 'Sentetik Borçluvekili' } });
      const thirdPartyId = await ucuncu(borclular[0]);
      await onayli(async () => {
        for (const n of [1, 2, 3]) {
          const yok = await ihbar(id, n, { thirdPartyId });
          expect({ n, code: hata(yok).code, kim: hata(yok).message?.includes('borçlu vekili (Av. Sentetik Borçluvekili)'), yol: /"Borçlu vekilinin adresi" alanına yazın/.test(hata(yok).message ?? ''), kayit: hata(yok).message?.includes('kaydedip') })
            .toEqual({ n, code: 'TARAF_ADRESI_EKSIK', kim: true, yol: true, kayit: false });
          const res = await ihbar(id, n, { thirdPartyId, debtorLawyerAddress: 'Vekil Sokak 77' });
          const metin = duz(extractPdfText(res.body).text);
          expect({ n, status: res.status, ad: metin.includes(duz('Av. Sentetik Borçluvekili')), adres: metin.includes(duz('Vekil Sokak 77')) }).toEqual({ n, status: 201, ad: true, adres: true });
        }
      }, ...IHBAR);
    });

    it('89/2 ve 89/3 önceki ihbarnamenin kayıtlı tebliğ gününü ve borcu yazar; mali izni olmayana çıkmaz', async () => {
      const { id, borclular } = await dosya();
      const thirdPartyId = await ucuncu(borclular[0]);
      await onayli(async () => {
        for (const [n, teblig, hazirlik] of [[2, '04.03.2026', '02.03.2026'], [3, '03.04.2026', '01.04.2026']] as Array<[number, string, string]>) {
          const res = await ihbar(id, n, { thirdPartyId });
          const metin = duz(extractPdfText(res.body).text);
          expect({ n, teblig: metin.includes(`${teblig}tarihindetebliğedil`), hazirlik: metin.includes(hazirlik), borc: metin.includes(duz('yalnız asıl alacaktan oluşan ₺777,43 tutarındaki borcu için')) }).toEqual({ n, teblig: true, hazirlik: false, borc: true });
          const once = await kayitSayisi(id);
          expect((await post(`/documents/case/${id}/ihbarname-89-${n}`, { name: 'x', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', thirdPartyId }, izinsiz)).status).toBe(403);
          expect(await kayitSayisi(id)).toBe(once);
        }
      }, ...IHBAR);
    });

    it('taşınmaz müzekkeresi alacaklının adresini yazar, adres yoksa durur (İİK m. 91/1)', async () => {
      const govde = { targetType: 'PROPERTY', targetDetails: { description: 'Sentetik ilçe 7774 ada 3 parsel' } };
      const { id } = await dosya();
      await onayli(async () => {
        expect(duz(extractPdfText((await post(`/documents/case/${id}/seizure-notice`, govde)).body).text)).toContain(duz('Alacaklının tebliğe yarar adresi: Çınarlı Mah. No:7'));
        await adressizMuvekkil(id);
        expect(hata(await post(`/documents/case/${id}/seizure-notice`, govde)).code).toBe('TARAF_ADRESI_EKSIK');
      }, 'HACIZ_TASINMAZ');
    });

    it('alacak haczi talebi takibin yürüdüğü icra dairesine yazılır; daire kayıtlı değilse durur', async () => {
      const { id } = await dosya();
      await onayli(async () => {
        const metin = duz(extractPdfText((await post(`/documents/case/${id}/alacak-haczi-talebi`, ALACAK_HACZI)).body).text);
        const [takip, oteki] = ['Sentetik 3. İcra Müdürlüğü', ALACAK_HACZI.externalOffice].map((ad) => metin.toLocaleUpperCase('tr').indexOf(duz(ad).toLocaleUpperCase('tr')));
        expect([takip >= 0, oteki > takip, metin.includes('Sayın')]).toEqual([true, true, false]);
        await db.case.update({ where: { id }, data: { executionOfficeId: null } });
        expect(hata(await post(`/documents/case/${id}/alacak-haczi-talebi`, ALACAK_HACZI)).code).toBe('ICRA_DAIRESI_EKSIK');
      }, 'ALACAK_HACZI_TALEBI');
    });

    it('satış talebi: araçta muhafaza, kıymet takdiri ve satış birlikte istenir; gider cümlesi yalnız açık bildirimle basılır (İİK m. 106)', async () => {
      const { id } = await dosya();
      const metin = async (ek: object) => duz(extractPdfText((await post(`/documents/case/${id}/sale-request`, { assetDetails: { items: ['Sentetik mal'], ...ek } })).body).text);
      await onayli(async () => {
        for (const expensesPaid of [undefined, false, 'evet']) expect(await metin({ assetKind: 'DIGER', expensesPaid })).not.toContain(duz('peşin olarak yatırılmıştır'));
        const diger = await metin({ assetKind: 'DIGER', expensesPaid: true });
        expect([diger.includes(duz('Kıymet takdiri ve satış giderlerinin tamamı peşin olarak yatırılmıştır.')), diger.toLocaleLowerCase('tr').includes('muhafaza')]).toEqual([true, false]);
        const arac = await metin({ assetKind: 'ARAC', expensesPaid: true });
        for (const soz of ['aracın muhafaza altına alınmasını, kıymet takdirinin yapılmasını ve satışını talep ediyorum', 'Muhafaza, kıymet takdiri ve satış giderlerinin tamamı peşin olarak yatırılmıştır.']) expect(arac).toContain(duz(soz));
      }, 'SATIS_TALEBI');
    });
  });

  it('alacak haczi talebinde imza son sayfaya tek başına düşmez: önceki bilgi bölümü de o sayfadadır', async () => {
    const ayri: string[] = [];
    let ikiSayfali = 0;
    await onayli(async () => {
      for (const daire of [hesapli, hesapsiz]) {
        for (let satir = 0; satir <= 14; satir += 1) {
          const { id } = await dosya({ daire, borclular: [`Sentetik Borçlu ${'Uzun Unvanlı Sanayi '.repeat(satir)}A.Ş.`] });
          const res = await post(`/documents/case/${id}/alacak-haczi-talebi`, ALACAK_HACZI);
          const { pages } = extractPdfText(res.body);
          if (pages.length < 2) continue;
          ikiSayfali += 1;
          const son = duz(pages[pages.length - 1]);
          const onceki = daire === hesapli ? 'PARANINGÖNDERİLECEĞİHESAP:' : 'TakipTutarı:';
          if (son.includes('BaroSicilNo') && !(son.includes(onceki) && son.includes('arzederim'))) ayri.push(`${daire === hesapli ? 'hesaplı' : 'hesapsız'}-${satir}`);
        }
      }
    }, 'ALACAK_HACZI_TALEBI');
    expect(ikiSayfali).toBeGreaterThan(0);
    expect(ayri).toEqual([]);
  });

  describe('satış talebi ve haciz müzekkeresinde imza son sayfaya tek başına düşmez', () => {
    const uzun = (adet: number) => 'Sentetik Uzun Unvanlı '.repeat(adet);
    /** [ad, uç, içeriği uzatan gövde, metin anahtarı, son sayfada imzayla birlikte bulunması gerekenler] */
    const IMZALI: Array<[string, string, (adet: number) => object, string, string[]]> = [
      ['satış talebi', 'sale-request', (n) => ({ assetDetails: { items: Array.from({ length: n + 20 }, (_, i) => `Sentetik hacizli mal ${i + 1}`), assetKind: 'DIGER' } }), 'SATIS_TALEBI', ['ALACAKMİKTARI:', 'arzederim', 'BaroSicilNo']],
      ['banka haczi', 'seizure-notice', (n) => ({ targetType: 'BANK', targetDetails: { bankName: `${uzun(n * 8)}Banka` } }), 'HACIZ_BANKA', ['HESAPBİLGİLERİ:', 'İcraMüdürü', 'Mühür']],
      ['araç haczi', 'seizure-notice', (n) => ({ targetType: 'VEHICLE', targetDetails: { plate: `35 SNT 777 ${uzun(n * 8)}` } }), 'HACIZ_ARAC', ['HESAPBİLGİLERİ:', 'İcraMüdürü', 'Mühür']],
      ['taşınmaz haczi', 'seizure-notice', (n) => ({ targetType: 'PROPERTY', targetDetails: { description: uzun(n * 8) } }), 'HACIZ_TASINMAZ', ['HESAPBİLGİLERİ:', 'İcraMüdürü', 'Mühür']],
      ['maaş haczi', 'seizure-notice', (n) => ({ targetType: 'SALARY', targetDetails: { employer: `${uzun(n * 8)}İşveren` } }), 'MAAS_HACZI', ['HESAPBİLGİLERİ:', 'İcraMüdürü', 'Mühür']],
    ];
    it.each(IMZALI)('%s', async (_ad, uc, govde, anahtar, birlikte) => {
      const ayri: number[] = [];
      let ikiSayfali = 0;
      const { id } = await dosya();
      await onayli(async () => {
        for (let n = 0; n <= 24; n += 1) {
          const res = await post(`/documents/case/${id}/${uc}`, govde(n));
          expect(res.status).toBe(201);
          const { pages } = extractPdfText(res.body);
          if (pages.length < 2) continue;
          ikiSayfali += 1;
          const son = duz(pages[pages.length - 1]);
          if (!birlikte.every((parca_) => son.includes(parca_))) ayri.push(n);
        }
        // Word aynı bloğu "sonrakiyle birlikte tut" ile taşır: ilk parçadan imzaya kadar hiçbir satır koparılabilir değildir
        const xml = parca((await post(`/documents/case/${id}/${uc}/word`, govde(0))).body, 'word/document.xml');
        const satirlar = Array.from(xml.matchAll(/<w:p>.*?<\/w:p>/gs), ([p]) => ({ metin: duz(xmlMetni(p)), tut: /<w:keepNext\/>/.test(p) }));
        const blok = satirlar.slice(satirlar.findIndex(({ metin }) => metin.includes(birlikte[0])), satirlar.findIndex(({ metin }) => metin.includes(birlikte[2])) + 1);
        expect(blok.length).toBeGreaterThan(3);
        expect(blok.filter(({ tut }) => !tut)).toEqual([]);
      }, anahtar);
      expect(ikiSayfali).toBeGreaterThan(0);
      expect(ayri).toEqual([]);
    });
  });

  it('89/3, önceki ihbarname süresi dolmadığı için reddedilirse hesap kaydı kalmaz', async () => {
    const { id, borclular } = await dosya();
    const { id: thirdPartyId } = await db.thirdParty.create({ data: { tenantId, caseDebtorId: borclular[0], type: 'BANKA', name: 'Sentetik Banka A.Ş.', address: 'Sentetik Bulvar 9', ihbarname89_1_date: day('2026-03-02'), ihbarname89_2_date: day('2026-04-01') } as never });
    await onayli(async () => {
      const res = await post(`/documents/case/${id}/ihbarname-89-3`, { name: 'Sentetik Banka A.Ş.', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', thirdPartyId });
      expect(res.status).toBe(400);
    }, 'IHBARNAME_89_3');
    expect(await db.interestCalculationRecord.count({ where: { caseId: id } })).toBe(0);
  });

  describe('çok taraflı dosya', () => {
    const SAYI = 60;
    it.each(BELGELER.filter(([, uc]) => /^(ihbarname|alacak)/.test(uc)))('%s: 60 alacaklıda imza, hesap ve bütün adresler PDF te kalır, Word aynı metni taşır', async (_ad, uc, ham, anahtar) => {
      // Hesabı kayıtlı olmayan dairede alacak haczi talebinin alacaklı satırı kapanışa en yakın yerdedir
      const ihbarname = uc.startsWith('ihbarname');
      const { id, borclular } = await dosya(ihbarname ? {} : { daire: hesapsiz });
      const no = (n: number) => String(n).padStart(2, '0');
      for (let n = 1; n <= SAYI; n += 1) {
        const ad = `Sentetik Alacaklı ${no(n)} Uluslararası Sanayi ve Ticaret Anonim Şirketi`;
        const { id: muvekkil } = await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: ad, displayName: ad, address: `Sentetik Uzun Mahalle Adı, Sentetik Organize Sanayi Bölgesi, Sentetik Cadde No:${no(n)}A Kat 4`, city: 'İzmir' } as never });
        await grantClientFinance(db, tenantId, admin, muvekkil);
        await db.caseClient.create({ data: { caseId: id, clientId: muvekkil } as never });
      }
      const govde = await govdeOf(uc, ham, borclular[0]);
      await onayli(async () => {
        const pdf = await post(`/documents/case/${id}/${uc}`, govde);
        const word = await post(`/documents/case/${id}/${uc}/word`, govde);
        expect([pdf.status, word.status]).toEqual([201, 201]);
        const { text, pages } = extractPdfText(pdf.body);
        const metin = duz(text);
        expect(metin).toBe(duz(wordMetni(word.body)));
        const sonSayfa = duz(pages[pages.length - 1]);
        if (ihbarname) {
          expect(Array.from({ length: SAYI }, (_, i) => no(i + 1)).filter((n) => !metin.includes(`CaddeNo:${n}AKat4`))).toEqual([]);
          expect([sonSayfa.includes('IBAN:'), sonSayfa.includes('İmza-Mühür')]).toEqual([true, true]); // hesap ve imza ayrılmaz
        } else {
          expect(Array.from({ length: SAYI }, (_, i) => no(i + 1)).filter((n) => metin.split(`SentetikAlacaklı${n}`).length < 3)).toEqual([]); // metinde ve dosya bilgisinde
          expect([sonSayfa.includes(duz('Gereğini saygılarımla arz ederim.')), sonSayfa.includes('12345')]).toEqual([true, true]);
        }
      }, anahtar);
    });
  });

  describe('kalan borç yoksa haciz, satış ve 89 belgesi çıkmaz', () => {
    const tahsil = async (caseId: string, caseDebtorId: string, amount: number) => {
      const res = await request(app.getHttpServer()).post('/collections').set('x-test-user-id', admin).send({ caseId, idempotencyKey: randomUUID(), caseDebtorId, amount, currency: 'TRY', type: 'BANK_TRANSFER', date: '2026-02-01', sourceType: 'MANUAL' });
      expect(res.status).toBe(201);
    };
    const kayitlar = (caseId: string) => db.interestCalculationRecord.count({ where: { caseId } });

    it.each([['tam ödeme', 777.43, {}], ['faiz işleyen kalemde tam ödeme', 777.43, { interestAccrualStatus: 'ACCRUES', noInterestReason: null, interestStartDate: day('2026-02-01'), interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' }]])('%s: on belgenin PDF, Word ve taslağı aynı nedenle durur, hesap kaydı oluşmaz', async (_ad, odeme, kalem) => {
      const { id, borclular } = await dosya();
      await db.claimItem.updateMany({ where: { caseId: id }, data: kalem as never });
      await tahsil(id, borclular[0], odeme);
      const once = await kayitlar(id);
      const sonuclar: unknown[] = []; const beklenen: unknown[] = [];
      const dene = async (ad: string, yol: string, govde: object) => {
        const res = await post(yol, govde);
        sonuclar.push([ad, res.status, res.status === 400 && hata(res).code, res.status === 400 && /kalan borç/.test(hata(res).message ?? '')]);
        beklenen.push([ad, 400, 'KALAN_BORC_YOK', true]);
      };
      for (const [ad, uc, ham, anahtar] of BELGELER) {
        const govde = await govdeOf(uc, ham, borclular[0]);
        const yol = `/documents/case/${id}/${uc}`;
        for (const ek of ['/taslak?format=pdf', '/taslak?format=docx']) await dene(`${ad}${ek}`, yol + ek, govde);
        await onayli(async () => { for (const ek of ['', '/word']) await dene(`${ad}${ek}`, yol + ek, govde); }, anahtar);
      }
      expect(sonuclar).toEqual(beklenen);
      expect(await kayitlar(id)).toBe(once);
    });

    it('kayıtlı haciz ve satış şablonu da durur; haczin kaldırılması ve öteki yazılar etkilenmez', async () => {
      const { id, borclular } = await dosya();
      const sablon = async (ad: string, category: string) => {
        const code = `SNT_${ad}_${randomUUID().slice(0, 6)}`;
        await db.documentTemplate.create({ data: { code, name: code, title: code, category, templateContent: 'Borçlu {{debtor.name}}, tutar {{total}} TL' } as never });
        return code;
      };
      const kodlar = [await sablon('HACIZ', 'HACIZ_MUZEKKERESI'), await sablon('SATIS', 'SATIS_ILANI'), await sablon('HACIZ_FEKKI', 'HACIZ_MUZEKKERESI'), await sablon('FERAGAT', 'DIGER'), await sablon('IADE', 'REDDIYAT')];
      const uret = async () => Promise.all(kodlar.map(async (code) => { const { status, body } = await get(`/documents/case/${id}/generate/${code}`); return status === 200 ? 200 : body.code; }));
      expect(await uret()).toEqual([200, 200, 200, 200, 200]);
      await tahsil(id, borclular[0], 777.43);
      const sayi = () => db.interestCalculationRecord.count({ where: { caseId: id, purpose: { in: kodlar.slice(0, 2).map((code) => `SABLON:${code}`) } } as never });
      const once = await sayi();
      expect(await uret()).toEqual(['KALAN_BORC_YOK', 'KALAN_BORC_YOK', 200, 200, 200]);
      expect(await sayi()).toBe(once);
    });

    it('öteki türde saklanan 89, alacak haczi, haciz ve satış şablonu da durur; geri alma, kaldırma ve feragat yazıları durmaz', async () => {
      const { id, borclular } = await dosya();
      const sablon = async (ad: string, title: string, category = 'DIGER') => {
        const code = `${ad}_${randomUUID().slice(0, 6)}`;
        await db.documentTemplate.create({ data: { code, name: code, title, category, templateContent: 'Borçlu {{debtor.name}}, tutar {{total}} TL' } as never });
        return code;
      };
      const duran = [
        await sablon('SNT_A', '89/1 HACİZ İHBARNAMESİ'), await sablon('IHBARNAME_89_2', 'Sentetik yazı'), await sablon('ALACAK_HACZI_TALEBI', 'Sentetik yazı'), await sablon('SNT_B', 'Alacağın Haczi Talebi'),
        await sablon('SNT_C', 'Maaş Haciz Müzekkeresi'), await sablon('SNT_D', 'SATIŞ TALEBİ'), await sablon('SNT_J', 'İtirazın kaldırılması kararı üzerine haciz müzekkeresi', 'HACIZ_MUZEKKERESI'),
      ];
      const gecen = [
        await sablon('HACIZ_SERBEST', 'Sentetik yazı', 'HACIZ_MUZEKKERESI'), await sablon('SNT_E', 'Haczin Kaldırılması', 'HACIZ_MUZEKKERESI'), await sablon('SNT_F', '89/1 haciz ihbarnamesinin geri alınması'),
        await sablon('SNT_G', 'Alacak haczinden feragat'), await sablon('SNT_H', 'Tahsilat bildirimi'), await sablon('SNT_I', 'Ödeme ihbarnamesi'),
      ];
      await tahsil(id, borclular[0], 777.43);
      const once = await kayitlar(id);
      const uret = async (kodlar: string[]) => { const sonuc: unknown[] = []; for (const code of kodlar) { const { status, body } = await get(`/documents/case/${id}/generate/${code}`); sonuc.push(status === 200 ? 200 : body.code); } return sonuc; };
      expect(await uret(duran)).toEqual(Array(7).fill('KALAN_BORC_YOK'));
      expect(await kayitlar(id)).toBe(once);
      expect(await uret(gecen)).toEqual(Array(6).fill(200));
    });

    it('bir kuruş borç kaldıysa belge çıkar', async () => {
      const { id, borclular } = await dosya();
      await tahsil(id, borclular[0], 777.42);
      await onayli(async () => {
        const res = await post(`/documents/case/${id}/seizure-notice`, BELGELER[0][2]);
        expect([res.status, duz(extractPdfText(res.body).text).includes('₺0,01')]).toEqual([201, true]);
      }, 'HACIZ_BANKA');
    });
  });

  describe('89 ihbarnamelerinde vekil, adres ve zorunlu metin', () => {
    const IHBAR = ['IHBARNAME_89_1', 'IHBARNAME_89_2', 'IHBARNAME_89_3'];
    const ihbar = (id: string, n: number, ek: object = {}) => post(`/documents/case/${id}/ihbarname-89-${n}`, { name: 'Sentetik Banka A.Ş.', type: 'BANKA', address: 'Sentetik Bulvar 9', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', ...ek });

    it('stajyer ve pasif avukat vekil diye yazılmaz, adresi olmaması belgeyi durdurmaz; uygun avukat yoksa vekil satırı olmaz', async () => {
      const { id, borclular } = await dosya();
      const thirdPartyId = await ucuncu(borclular[0]);
      for (const [surname, ek, role] of [['Stajyerkişi', { lawyerRank: 'INTERN', role: 'INTERN' }, 'INTERN'], ['Pasifkişi', { isActive: false }, 'ASSIGNED']] as const) {
        const { id: avukat } = await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname, ...ek } as never });
        await db.caseLawyer.create({ data: { caseId: id, lawyerId: avukat, role } as never });
      }
      const oku = async () => {
        const sonuc: unknown[] = [];
        for (const n of [1, 2, 3]) {
          const res = await ihbar(id, n, { thirdPartyId });
          const metin = res.status === 201 ? duz(extractPdfText(res.body).text) : '';
          sonuc.push([res.status, metin.includes('Stajyerkişi'), metin.includes('Pasifkişi'), metin.split('Alacaklıvekili:').length - 1]);
        }
        return sonuc;
      };
      await onayli(async () => {
        expect(await oku()).toEqual(Array(3).fill([201, false, false, 1]));
        await db.caseLawyer.deleteMany({ where: { caseId: id, lawyerId } });
        expect(await oku()).toEqual(Array(3).fill([201, false, false, 0]));
      }, ...IHBAR);
    });

    it('yalnız il, ilçe ya da noktalama olan adres üçüncü kişide, borçlu vekilinde, alacaklı vekilinde ve borçluda eksik sayılır', async () => {
      const { id, borclular } = await dosya();
      const thirdPartyId = await ucuncu(borclular[0]);
      const kim = async (n: number, ek: object = {}) => { const res = await ihbar(id, n, { thirdPartyId, ...ek }); return res.status === 201 ? 201 : [hata(res).code, /yok: (.*?\))\. /.exec(hata(res).message ?? '')?.[1]]; };
      const ucuncuEksik = ['TARAF_ADRESI_EKSIK', 'üçüncü kişi (Sentetik Banka A.Ş.)'];
      await onayli(async () => {
        for (const address of ['Ankara', 'Kadıköy / İstanbul', '-', '\u200b']) {
          await db.thirdParty.update({ where: { id: thirdPartyId }, data: { address } });
          for (const n of [1, 2, 3]) expect([address, n, await kim(n, { address })]).toEqual([address, n, ucuncuEksik]);
        }
        expect(await kim(1, { address: 'Konak', city: 'İzmir' })).toEqual(ucuncuEksik);
        for (const address of ['Sentetik Köyü', 'PK 77 Ankara', 'Sentetik Sitesi']) {
          await db.thirdParty.update({ where: { id: thirdPartyId }, data: { address } });
          for (const n of [1, 2, 3]) expect([address, n, await kim(n, { address })]).toEqual([address, n, 201]);
        }
        await db.caseDebtor.update({ where: { id: borclular[0] }, data: { debtorLawyerName: 'Sentetik Borçluvekili' } });
        for (const debtorLawyerAddress of ['İzmir', 'Konak/İzmir', '...']) {
          for (const n of [1, 2, 3]) expect([debtorLawyerAddress, n, await kim(n, { address: 'Sentetik Bulvar 9', debtorLawyerAddress })]).toEqual([debtorLawyerAddress, n, ['TARAF_ADRESI_EKSIK', 'borçlu vekili (Av. Sentetik Borçluvekili)']]);
        }
        const { debtorId } = await db.caseDebtor.findUniqueOrThrow({ where: { id: borclular[0] } });
        await db.debtorAddress.updateMany({ where: { debtorId }, data: { street: 'İstanbul' } });
        const { id: avukat } = await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: 'İlvekil', address: 'İzmir' } as never });
        await db.caseLawyer.updateMany({ where: { caseId: id }, data: { lawyerId: avukat } });
        expect(await kim(1, { address: 'Sentetik Bulvar 9', debtorLawyerAddress: 'Vekil Sokak 77' })).toEqual(['TARAF_ADRESI_EKSIK', 'alacaklı vekili (Av. Sentetik İlvekil), borçlu (Sentetik Borçlu Çelik & Oğulları Ltd. Şti.)']);
      }, ...IHBAR);
    });

    it('metin olmayan adres belgeye yazılmaz, istek eksik adresle durur', async () => {
      const { id, borclular } = await dosya();
      const sonuc = async (ek: object) => { const res = await ihbar(id, 1, ek); return [res.status, res.status === 400 && hata(res).code]; };
      await onayli(async () => {
        for (const address of [{ a: 1 }, 5, ['Sentetik Sokak', 'No:5']]) expect([address, await sonuc({ address })]).toEqual([address, [400, 'TARAF_ADRESI_EKSIK']]);
        await db.caseDebtor.update({ where: { id: borclular[0] }, data: { debtorLawyerName: 'Sentetik Borçluvekili' } });
        for (const debtorLawyerAddress of [{ a: 1 }, 5, ['Sentetik Sokak', 'No:5']]) expect([debtorLawyerAddress, await sonuc({ debtorLawyerAddress })]).toEqual([debtorLawyerAddress, [400, 'TARAF_ADRESI_EKSIK']]);
      }, 'IHBARNAME_89_1');
    });

    it('sokak alanına köy adı yazılmış borçlunun ilçesi ve ili ayrıca kayıtlıysa belge çıkar', async () => {
      const { id, borclular } = await dosya();
      const { debtorId } = await db.caseDebtor.findUniqueOrThrow({ where: { id: borclular[0] } });
      const adres = (street: string) => db.debtorAddress.updateMany({ where: { debtorId }, data: { street, district: 'Sungurlu', city: 'Çorum' } });
      await onayli(async () => {
        await adres('Yukarısentetik');
        const res = await ihbar(id, 1);
        expect([res.status, duz(extractPdfText(res.body).text).includes(duz('Yukarısentetik / Sungurlu / Çorum'))]).toEqual([201, true]);
        await adres('Sungurlu');
        expect(hata(await ihbar(id, 1))).toMatchObject({ code: 'TARAF_ADRESI_EKSIK', message: expect.stringContaining('"köyü" ya da "mahallesi"') });
      }, 'IHBARNAME_89_1');
    });

    it('satış ve alacak haczi taleplerini stajyer ya da pasif avukat imzalamaz; imza yetkilisi önce gelir, uygun avukat yoksa ad yeri boş kalır', async () => {
      const { id } = await dosya();
      await db.caseLawyer.deleteMany({ where: { caseId: id } });
      const ekle = async (surname: string, ek: object, baglanti: object = {}) => {
        const { id: avukat } = await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname, barNumber: '77', ...ek } as never });
        await db.caseLawyer.create({ data: { caseId: id, lawyerId: avukat, role: 'ASSIGNED', ...baglanti } as never });
      };
      const code = `SNT_IMZA_${randomUUID().slice(0, 6)}`;
      await db.documentTemplate.create({ data: { code, name: code, title: 'Sentetik yazı', category: 'DIGER', templateContent: 'İmza: {{lawyer.name}}' } as never });
      const imzalar = async () => {
        const sonuc: unknown[] = [];
        for (const [, uc, govde] of BELGELER.filter(([, uc]) => ['sale-request', 'alacak-haczi-talebi'].includes(uc))) {
          const res = await post(`/documents/case/${id}/${uc}`, govde);
          const metin = res.status === 201 ? duz(extractPdfText(res.body).text) : '';
          sonuc.push([res.status, ['Stajyerkişi', 'Pasifkişi', 'Ekipkişi', 'Yetkilikişi', 'AlacaklıVekili'].filter((ad) => metin.includes(ad)), metin.includes('BaroSicilNo')]);
        }
        return [...sonuc, String((await get(`/documents/case/${id}/generate/${code}`)).body.content).replace(/^İmza: /, '').trim()];
      };
      await onayli(async () => {
        await ekle('Stajyerkişi', { lawyerRank: 'INTERN', role: 'INTERN' }, { role: 'INTERN' });
        await ekle('Pasifkişi', { isActive: false });
        const bos = await imzalar();
        expect(bos.slice(0, 3)).toEqual(Array(3).fill([201, ['AlacaklıVekili'], false]));
        expect(bos[3]).not.toMatch(/kişi/);
        await ekle('Ekipkişi', {});
        expect(await imzalar()).toEqual([...Array(3).fill([201, ['Ekipkişi'], true]), 'Sentetik Ekipkişi']);
        await ekle('Yetkilikişi', {}, { hasSignatureAuthority: true });
        expect(await imzalar()).toEqual([...Array(3).fill([201, ['Yetkilikişi'], true]), 'Sentetik Yetkilikişi']);
      }, 'SATIS_TALEBI', 'ALACAK_HACZI_TALEBI');
    });

    it('il adıyla biten üçüncü kişi adresine il ikinci kez yazılmaz', async () => {
      const { id } = await dosya();
      await onayli(async () => {
        const metin = duz(extractPdfText((await ihbar(id, 1, { address: 'Sentetik Cad. No:9 ŞANLIURFA', city: 'Şanlıurfa' })).body).text);
        expect([metin.includes(duz('Sentetik Cad. No:9 ŞANLIURFA')), metin.includes('ŞANLIURFA/')]).toEqual([true, false]);
      }, 'IHBARNAME_89_1');
    });

    it('görünmez karakterden ibaret zorunlu metin boş sayılır', async () => {
      const { id } = await dosya();
      const bos = '\u200b\u2060';
      for (const [uc, govde, code] of [
        ['ihbarname-89-1', { name: bos, type: 'BANKA', address: 'Sentetik Bulvar 9' }, 'UCUNCU_KISI_ADI_EKSIK'],
        ['seizure-notice', { targetType: 'BANK', targetDetails: { bankName: bos } }, 'HACIZ_HEDEFI_EKSIK'],
        ['sale-request', { assetDetails: { items: [bos], assetKind: 'DIGER' } }, 'SATILACAK_MAL_EKSIK'],
        ['alacak-haczi-talebi', { ...ALACAK_HACZI, externalOffice: bos }, 'DIS_DOSYA_BILGISI_EKSIK'],
        ['alacak-haczi-talebi', { ...ALACAK_HACZI, externalCaseNo: bos }, 'DIS_DOSYA_BILGISI_EKSIK'],
        ['alacak-haczi-talebi', { ...ALACAK_HACZI, counterpartyName: bos }, 'DIS_DOSYA_BILGISI_EKSIK'],
      ] as Array<[string, object, string]>) {
        const res = await post(`/documents/case/${id}/${uc}/taslak`, govde);
        expect([uc, res.status, res.status === 400 && hata(res).code]).toEqual([uc, 400, code]);
      }
    });

    it('öteki dosyadaki alacak tutarı yalnız sayı ya da ondalık metindir ve kuruşa yuvarlanınca sıfırdan büyüktür', async () => {
      const { id } = await dosya();
      const iste = (claimAmount: unknown) => post(`/documents/case/${id}/alacak-haczi-talebi`, { ...ALACAK_HACZI, claimAmount });
      await onayli(async () => {
        for (const tutar of [0, -5, 0.004, '0.004', '0', true, [5], ['5'], { a: 1 }, '1e3', '0x10', 'Infinity', '1e999', '', ' ', '5 TL', '777,43', null]) {
          const res = await iste(tutar);
          expect([tutar, res.status, res.status === 400 && hata(res).code]).toEqual([tutar, 400, 'DIS_DOSYA_BILGISI_EKSIK']);
        }
        for (const [tutar, yazi] of [[0.01, '₺0,01'], ['88777.43', '₺88.777,43'], ['5', '₺5,00'], [0.005, '₺0,01']] as const) {
          const res = await iste(tutar);
          expect([tutar, res.status, duz(extractPdfText(res.body).text).includes(`AlacakTutarı:${yazi}`)]).toEqual([tutar, 201, true]);
        }
      }, 'ALACAK_HACZI_TALEBI');
    });
  });

  describe('tutarın kapsamı kalan borçtan okunur', () => {
    const kalem = (caseId: string, itemType: string, amount: number) => db.claimItem.create({ data: {
      tenantId, caseId, itemType, status: 'ACTIVE', originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: itemType, dueDate: day('2026-01-20'), issueDate: day('2026-01-20'),
      interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin, noInterestConfirmedAt: new Date(),
    } as never });
    it.each<[string, number, Array<[string, number]>, string]>([
      ['masrafın tamamı ödendi, diğer alacak duruyor', 100, [['EXPENSE', 100], ['OTHER', 50]], 'faiz ve diğer alacaklar dahil'],
      ['masrafın tamamı ödendi, cezai şart duruyor', 100, [['EXPENSE', 100], ['CONTRACTUAL_PENALTY', 50]], 'faiz ve diğer alacaklar dahil'],
      ['masrafın bir kısmı ödendi', 40, [['EXPENSE', 100], ['OTHER', 50]], 'faiz, giderler ve diğer alacaklar dahil'],
      ['masraf ve diğer alacağın tamamı ödendi', 150, [['EXPENSE', 100], ['OTHER', 50]], 'faiz dahil'],
      ['ödeme yok, çek tazminatının tutarı sıfır', 0, [['EXPENSE', 100], ['CHECK_PENALTY', 0]], 'faiz ve giderler dahil'],
    ])('%s', async (_ad, odeme, kalemler, kapsam) => {
      const { id, borclular } = await dosya();
      await db.claimItem.updateMany({ where: { caseId: id }, data: { interestAccrualStatus: 'ACCRUES', noInterestReason: null, interestStartDate: day('2026-02-01'), interestStartDateProvenance: 'ENFORCEMENT_PROCEEDING_DATE' } as never });
      for (const [tur, tutar] of kalemler) await kalem(id, tur, tutar);
      if (odeme > 0) {
        const tahsilat = await request(app.getHttpServer()).post('/collections').set('x-test-user-id', admin).send({ caseId: id, idempotencyKey: randomUUID(), caseDebtorId: borclular[0], amount: odeme, currency: 'TRY', type: 'BANK_TRANSFER', date: '2026-02-01', sourceType: 'MANUAL' });
        expect(tahsilat.status).toBe(201);
      }
      await onayli(async () => {
        const res = await post(`/documents/case/${id}/seizure-notice`, { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } });
        expect({ status: res.status, soz: duz(extractPdfText(res.body).text).match(/Borçlunun(.*?)₺/)?.[1] }).toEqual({ status: 201, soz: duz(kapsam) });
      }, 'HACIZ_BANKA');
    });
  });
});
