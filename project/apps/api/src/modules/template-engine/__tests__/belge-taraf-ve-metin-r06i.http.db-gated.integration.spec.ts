jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as request from 'supertest';
import { metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { extractPdfText, readableDocumentText } from './pdf-text-extract';
import { CaseModule } from '../../case/case.module';
import { DebtorModule } from '../../debtor/debtor.module';
import { DocumentModule } from '../../document/document.module';
import { RelatedLawsuitsModule } from '../../related-lawsuits/related-lawsuits.module';
import { TemplateEngineModule } from '../template-engine.module';

const XML_ISARET: Record<string, string> = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>' };
/** Word gövdesinden yalnız metin düğümleri okunur; paragraf ve satır sonu yeni satırdır, XML işaretleri tek geçişte çözülür. */
const wordMetni = (file: Buffer): string => Array.from(
  new AdmZip(file).readAsText('word/document.xml').matchAll(/<\/w:p>|<w:br\/>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g),
  (m) => (m[1] === undefined ? '\n' : m[1].replace(/&(amp|apos|quot|lt|gt);/g, (_, ad: string) => XML_ISARET[ad])),
).join('');

/** Belgeler doğru kişiye, tam tarafla ve asıl nedenle çıkar (R06i, D04). Bütün veriler sentetiktir. */
const URL_ = resolveTestDatabaseUrl(process.env);
(URL_ ? describe : describe.skip)('belgede taraf, numara, metin ve neden (HTTP)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient; let app: INestApplication; let admin: string;
  const s = randomUUID().slice(0, 8); const tenantId = `test-d04-${s}`;
  const P: Record<string, string> = {}; let seq = 0;
  const day = (i: string) => new Date(`${i}T00:00:00.000Z`);
  const get = (p: string) => request(app.getHttpServer()).get(p).set('x-test-user-id', admin);
  const post = (p: string, b: object = {}) => request(app.getHttpServer()).post(p).set('x-test-user-id', admin).send(b);
  type Sonuc = { status: number; code?: string; message: string; metin: string };
  const oku = async (req: request.Test): Promise<Sonuc> => {
    const res = await req.responseType('blob');
    const raw = Buffer.isBuffer(res.body) ? res.body : Buffer.from(JSON.stringify(res.body ?? ''));
    const head = raw.subarray(0, 4).toString('latin1');
    if (head === '%PDF') return { status: res.status, message: '', metin: readableDocumentText(raw) };
    if (head.startsWith('PK')) return { status: res.status, message: '', metin: wordMetni(raw) };
    const text = raw.toString('utf8');
    try { const j = JSON.parse(text); return { status: res.status, code: j.code, message: String(j.message ?? ''), metin: typeof j.content === 'string' ? j.content : text }; } catch { return { status: res.status, message: '', metin: text }; }
  };
  const duz = (t: string) => t.replace(/\s+/g, '');
  const icerir = (t: string, ...p: string[]) => p.filter((x) => !duz(t).includes(duz(x)));

  type Kalem = { itemType?: string; amount: number; ad?: string; currency?: string };
  type Borclu = string | { b: string; role: string };
  async function dosya(extra: Record<string, unknown>, kalemler: Kalem[], o: { alacakli?: string[]; borclu?: Borclu[]; senet?: object; ilam?: object } = {}) {
    const { id } = await db.case.create({ data: { tenantId, clientId: P.a1, fileNumber: `BURO-${++seq}`, executionFileNumber: `2026/43${seq}`, executionOfficeId: P.daire, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', interestType: 'YASAL', caseDate: day('2026-02-01'), startDate: day('2026-02-01'), ...extra } as never });
    for (const c of o.alacakli ?? ['a1']) await db.caseClient.create({ data: { caseId: id, clientId: P[c] } as never });
    await db.caseLawyer.create({ data: { caseId: id, lawyerId: P.vekil } as never });
    const cds: string[] = [];
    for (const b of o.borclu ?? ['b1']) {
      const { b: key, role } = typeof b === 'string' ? { b, role: 'ASIL_BORCLU' } : b;
      cds.push((await db.caseDebtor.create({ data: { caseId: id, debtorId: P[key], role } as never })).id);
    }
    for (const k of kalemler) await db.claimItem.create({ data: { tenantId, caseId: id, itemType: k.itemType ?? 'PRINCIPAL', status: 'ACTIVE', originalAmount: k.amount, demandedAmount: k.amount, amount: k.amount, currency: k.currency ?? 'TRY', description: k.ad ?? 'Asıl alacak', dueDate: day('2026-01-05'), interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin, noInterestConfirmedAt: new Date() } as never });
    if (o.senet) await db.caseInstrument.create({ data: { tenantId, caseId: id, serialNo: 'SNT-1', issueDate: day('2025-12-05'), amount: kalemler[0].amount, currency: 'TRY', ...o.senet } as never });
    if (o.ilam) await db.caseJudgment.create({ data: { tenantId, caseId: id, courtName: 'Sentetik 1. Asliye Hukuk Mahkemesi', caseNo: '2025/101', decisionNo: '2026/202', decisionDate: day('2026-01-20'), judgmentSummary: 'Sentetik hüküm özeti', ...o.ilam } as never });
    return { id, cds };
  }
  const T = '/template-engine';
  const bicimler = async (id: string, tur: string) => ({ metin: await oku(get(`${T}/${tur}/case/${id}`)), pdf: await oku(get(`${T}/case/${id}/pdf?type=${tur}`)), word: await oku(get(`${T}/case/${id}/word?type=${tur}`)) });
  const eski = (id: string) => oku(get(`/documents/case/${id}/payment-order`));
  const ucuncu = (caseDebtorId: string, extra: object = {}) => db.thirdParty.create({ data: { tenantId, caseDebtorId, type: 'BANKA', name: 'Sentetik Banka', address: 'Sentetik Bulvar 9', ihbarname89_1_date: day('2026-03-02'), ihbarname89_1_served_on: day('2026-03-04'), ihbarname89_2_date: day('2026-04-01'), ihbarname89_2_served_on: day('2026-04-03'), ...extra } as never });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL_ } } });
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } as never });
    admin = (await db.user.create({ data: { tenantId, email: `d04-${s}@example.test`, name: 'Sentetik', surname: 'Yetkili', role: 'ADMIN' } as never })).id;
    await metinOnayla(db, tenantId, admin);
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } });
    await sentetikOranYaz(db, { data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.24, validFrom: day('2020-01-01'), validTo: SENTETIK_ORAN_SONU, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: s } as never });
    const mk = async (k: string, ad: string, ek: object) => { P[k] = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: ad, displayName: ad, address: 'Çınarlı Mah. No:7', city: 'İzmir', district: 'Ödemiş', ...ek } as never })).id; await grantClientFinance(db, tenantId, admin, P[k]); };
    await mk('a1', 'BİRİNCİ Alacaklı A.Ş.', { vkn: '1234567890' });
    await mk('a2', 'İKİNCİ Alacaklı Ltd. Şti.', { vkn: '9876543210', address: 'İkinci Cadde 22' });
    const bk = async (k: string, ad: string, ek: object = {}) => { P[k] = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: ad, ...ek } as never })).id; await db.debtorAddress.create({ data: { debtorId: P[k], street: `Gülşah Sokak No:1`, city: 'İstanbul', district: 'Üsküdar', fullText: 'Gülşah Sokak No:1' } as never }); };
    await bk('b1', 'BİRİNCİ Borçlu Ltd. Şti.', { vkn: '1112223334', identityNo: '1112223334' });
    await bk('b2', 'İKİNCİ Borçlu A.Ş.');
    await bk('kisi', 'Sentetik Gerçek Kişi', { type: 'INDIVIDUAL' });
    await bk('dolar', 'Sentetik $& Ortakları $1 $$ Ltd.');
    await bk('tereke', 'Müteveffa Sentetik Kişi Terekesi', { type: 'ESTATE', deceasedName: 'Müteveffa Sentetik Kişi' });
    await db.estateHeir.create({ data: { debtorId: P.tereke, name: 'Mirasçı Şükriye Sentetik', address: 'Mirasçı Adresi 5', district: 'Bornova', city: 'İzmir' } as never });
    await bk('mirascisiz', 'Mirasçısız Sentetik Tereke', { type: 'ESTATE' });
    P.vekil = (await db.lawyer.create({ data: { tenantId, name: 'Çiğdem', surname: 'Örnekoğlu', barNumber: '12345', barCity: 'İzmir', address: 'Büro Adresi 1' } as never })).id;
    P.daire = (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' } as never })).id;
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, DocumentModule, DebtorModule, RelatedLawsuitsModule]);
    app.useLogger(false);
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  describe('borçlusu belirli belgeler (D04-01, 07, 09)', () => {
    it('89/2 ve 89/3 borçluyu üçüncü kişi kaydından alır', async () => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }], { borclu: ['b1', 'b2'] });
      const { id: thirdPartyId } = await ucuncu(cds[1]);
      const { id: ilk } = await ucuncu(cds[1], { ihbarname89_1_date: null, ihbarname89_1_served_on: null, ihbarname89_2_date: null, ihbarname89_2_served_on: null });
      const govde = { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik Bulvar 9', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026' };
      for (const [asama, kisi] of [['89-1', ilk], ['89-2', thirdPartyId], ['89-3', thirdPartyId]]) {
        const { status, metin } = await oku(post(`/documents/case/${id}/ihbarname-${asama}`, { ...govde, thirdPartyId: kisi }));
        expect({ asama, status, eksik: icerir(metin, 'İKİNCİ Borçlu A.Ş.', '2026/43'), yanlis: duz(metin).includes(duz('BİRİNCİ Borçlu')), buro: metin.includes('BURO-') }).toEqual({ asama, status: 201, eksik: [], yanlis: false, buro: false });
      }
    });

    it('borçlu seçilmemişse haciz, satış, alacak haczi ve 89/1 durur; seçilince o borçluya yazılır', async () => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }], { borclu: ['b1', 'b2'] });
      const baska = await dosya({}, [{ amount: 5 }]);
      const uclar: Array<[string, object]> = [
        ['seizure-notice', { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }], ['sale-request', { assetDetails: { items: ['Sentetik mal'], assetKind: 'DIGER' } }],
        ['alacak-haczi-talebi', { externalOffice: 'Sentetik 9. İcra', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Kişi', claimAmount: 10 }], ['ihbarname-89-1', { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik Bulvar 9' }],
      ];
      for (const [uc, govde] of uclar) {
        const yok = await oku(post(`/documents/case/${id}/${uc}`, govde));
        const yabanci = await oku(post(`/documents/case/${id}/${uc}`, { ...govde, caseDebtorId: baska.cds[0] }));
        const var_ = await oku(post(`/documents/case/${id}/${uc}`, { ...govde, caseDebtorId: cds[1] }));
        expect({ uc, yok: yok.code, yabanci: yabanci.code, status: var_.status, eksik: icerir(var_.metin, 'İKİNCİ Borçlu'), yanlis: duz(var_.metin).includes(duz('BİRİNCİ Borçlu')) })
          .toEqual({ uc, yok: 'BORCLU_SECILMEDI', yabanci: 'BORCLU_DOSYADA_YOK', status: 201, eksik: [], yanlis: false });
      }
    });

    it('süresinde cevap veren üçüncü kişiye sonraki ihbarname çıkmaz; geç cevap engel değildir', async () => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }]);
      const iste = async (asama: string, extra: object) => (await oku(post(`/documents/case/${id}/ihbarname-${asama}`, { name: 'Sentetik Banka', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', thirdPartyId: (await ucuncu(cds[0], extra)).id })));
      const ilkAsama = { ihbarname89_2_date: null, ihbarname89_2_served_on: null };
      expect((await iste('89-2', { ...ilkAsama, responseDate: day('2026-03-10') })).code).toBe('IHBARNAMEYE_CEVAP_VAR');
      expect((await iste('89-2', { ...ilkAsama, responseDate: day('2026-03-25') })).status).toBe(201);
      expect((await iste('89-3', { responseDate: day('2026-04-08') })).code).toBe('IHBARNAMEYE_CEVAP_VAR');
    });

    it('icra dosya numarası yoksa büro numarası basılmaz', async () => {
      const { id } = await dosya({ executionFileNumber: null }, [{ amount: 777.43 }]);
      const { metin } = await eski(id);
      expect([icerir(metin, 'Dosya No: ....../......'), metin.includes('BURO-')]).toEqual([[], false]);
      const dilekce = await oku(get(`${T}/itirazin-iptali/case/${id}`));
      expect([dilekce.status, dilekce.metin.includes('[İCRA DOSYA NO]'), /BURO-\d+ sayılı/.test(dilekce.metin)]).toEqual([200, true, false]);
    });
  });

  describe('taraflar (D04-05, 06, 08, 15, 16, 20, 22)', () => {
    it('bütün alacaklılar ve borçlular her biçimde, tam adres ve doğru numarayla', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { alacakli: ['a1', 'a2'], borclu: ['b1', 'b2'] });
      for (const tur of ['takip-talebi', 'odeme-emri']) for (const [bicim, { metin }] of Object.entries(await bicimler(id, tur))) {
        const d = duz(metin);
        expect({ tur, bicim, eksik: icerir(metin, 'BİRİNCİ Alacaklı', 'İKİNCİ Alacaklı', 'İkinci Cadde 22', 'BİRİNCİ Borçlu', 'İKİNCİ Borçlu'), adres: d.split('GülşahSokakNo:1/Üsküdar/İstanbul').length - 1, tckn: /KimlikNo:1112223334/.test(d), vkn: d.includes('1112223334') })
          .toEqual({ tur, bicim, eksik: [], adres: 2, tckn: false, vkn: true });
      }
      const { metin } = await eski(id);
      expect(icerir(metin, 'BİRİNCİ Alacaklı', 'İKİNCİ Alacaklı', 'BİRİNCİ Borçlu', 'İKİNCİ Borçlu', 'Gülşah Sokak No:1 / Üsküdar / İstanbul', '2026/43')).toEqual([]);
    });

    it('stajyer ve kaydı pasif avukat vekil olarak yazılmaz; yalnız stajyer varsa avukatsız dosyadaki gibi belge çıkar', async () => {
      const avukat = async (surname: string, ek: object) => (await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname, barNumber: '77', ...ek } as never })).id;
      const [stajyer, pasif] = [await avukat('Stajyerkişi', { lawyerRank: 'INTERN', role: 'INTERN' }), await avukat('Pasifkişi', { isActive: false })];
      const { id } = await dosya({}, [{ amount: 777.43 }]);
      for (const lawyerId of [stajyer, pasif]) await db.caseLawyer.create({ data: { caseId: id, lawyerId, hasSignatureAuthority: true, isResponsible: lawyerId === stajyer } as never });
      const yazilan = async () => Object.fromEntries((await Promise.all(['takip-talebi', 'odeme-emri'].map(async (tur) => Object.entries(await bicimler(id, tur)).map(([bicim, { status, metin }]) => [`${tur} ${bicim}`, [status, ['Örnekoğlu', 'Stajyerkişi', 'Pasifkişi'].filter((ad) => duz(metin).toLocaleLowerCase('tr-TR').includes(ad.toLocaleLowerCase('tr-TR')))]])))).flat());
      const beklenen = (adlar: string[]) => Object.fromEntries(['takip-talebi', 'odeme-emri'].flatMap((tur) => ['metin', 'pdf', 'word'].map((bicim) => [`${tur} ${bicim}`, [200, adlar]])));
      expect(await yazilan()).toEqual(beklenen(['Örnekoğlu']));
      await db.caseLawyer.deleteMany({ where: { caseId: id, lawyerId: P.vekil } });
      expect(await yazilan()).toEqual(beklenen([]));
    });

    it('terekede mirasçılar adresiyle yazılır; mirasçı kaydı yoksa takip talebi nedeniyle durur', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { borclu: ['tereke'] });
      for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, 'takip-talebi'))) expect({ bicim, status, eksik: icerir(metin, 'Mirasçı Şükriye Sentetik', 'Mirasçı Adresi 5 / Bornova / İzmir') }).toEqual({ bicim, status: 200, eksik: [] });
      const yok = await dosya({}, [{ amount: 777.43 }], { borclu: ['mirascisiz'] });
      for (const { code } of Object.values(await bicimler(yok.id, 'takip-talebi'))) expect(code).toBe('MIRASCI_BILGISI_EKSIK');
      // Yalnız ili ya da ilçesi yazılı mirasçının adresi yoktur (VB-2)
      for (const address of ['', '  ']) {
        const tereke = await db.debtor.create({ data: { tenantId, type: 'ESTATE', name: 'Adresi Eksik Sentetik Tereke' } as never });
        P.adresiEksik = tereke.id;
        await db.estateHeir.create({ data: { debtorId: tereke.id, name: 'Sentetik Mirasçı', address, district: 'Bornova', city: 'İzmir' } as never });
        const ilsiz = await dosya({}, [{ amount: 777.43 }], { borclu: ['adresiEksik'] });
        const kodlar = [...Object.values(await bicimler(ilsiz.id, 'takip-talebi')), ...Object.values(await bicimler(ilsiz.id, 'odeme-emri')), await eski(ilsiz.id)].map(({ code }) => code);
        expect(kodlar).toEqual(Array(7).fill('MIRASCI_BILGISI_EKSIK'));
      }
    });

    it('adında $ geçen borçlu olduğu gibi yazılır; daire adı bir kez geçer', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { borclu: ['dolar'] });
      for (const yol of ['takip-talebi', 'odeme-emri', 'itirazin-iptali']) expect((await oku(get(`${T}/${yol}/case/${id}`))).metin).toContain('Sentetik $& Ortakları $1 $$ Ltd.');
      expect((await oku(get(`${T}/odeme-emri/case/${id}`))).metin).toContain('\nİzmir Sentetik 3. İcra Müdürlüğü\n');
    });
  });

  describe('metin (D04-10, 12, 17, 21, 23, 24)', () => {
    it('nafakada devam eden aylar bütün biçimlerde istenir; ilam özeti ve dayanak madde aynıdır', async () => {
      const { id } = await dosya({ proceedingType: 'JUDGMENT_ENFORCEMENT', judgmentExecutionType: 'MONEY_OR_SECURITY', subCategory: 'NAFAKA' }, [{ amount: 777.43, ad: 'Birikmiş nafaka' }], { ilam: {} });
      for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, 'takip-talebi'))) {
        expect({ bicim, status, eksik: icerir(metin, 'devam eden aylık nafaka bedellerinin tahsili', 'Özet: Sentetik hüküm özeti', '(İİK m.8, 32 vd.)') }).toEqual({ bicim, status: 200, eksik: [] });
      }
    });

    it('çek tazminatı istenmemişse hiçbir biçimde anılmaz', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 777.43 }], { senet: { instrumentType: 'CEK' } });
      for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, 'takip-talebi'))) expect({ bicim, status, anilir: /tazminat/i.test(metin) }).toEqual({ bicim, status: 200, anilir: false });
      for (const uc of ['udf', 'xml']) expect((await oku(get(`${T}/case/${id}/${uc}?type=odeme-emri`))).code).toBe('ODEME_EMRI_BELGE_KODU_YOK');
    });

    it('ödeme ve icra emri Türkçe harflerle yazılır', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }]);
      const { metin } = await oku(get(`${T}/odeme-emri/case/${id}`));
      expect([icerir(metin, 'ÖDEME EMRİ', 'BORÇLU', 'İşbu ödeme emrinin tebliğinden itibaren', 'Tebliğ Tarihi', 'İcra Müdürü'), /ODEME EMRI|Isbu|Icra Muduru/.test(metin)]).toEqual([[], false]);
    });

    it('görünmeyen denetim karakteri /documents belgelerine geçmez (VB-4)', async () => {
      const kirli = 'Bozuk\u0001Ad\u000bSon';
      P.kirli = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: `Sentetik ${kirli}` } as never })).id;
      await db.debtorAddress.create({ data: { debtorId: P.kirli, street: `Sokak ${kirli}`, city: 'İzmir', fullText: 'x' } });
      const { id, cds } = await dosya({}, [{ amount: 777.43, ad: `Kalem ${kirli}` }], { borclu: ['kirli'] });
      const { id: thirdPartyId } = await ucuncu(cds[0], { name: `Banka ${kirli}` });
      const kod = `VB4-${s}`;
      await db.documentTemplate.create({ data: { code: kod, name: kod, title: kod, category: 'DIGER', templateContent: 'Borçlu: {{debtor.name}}', variables: [] } as never });
      const belgeler = {
        odemeEmri: await eski(id),
        ihbarname: await oku(post(`/documents/case/${id}/ihbarname-89-3`, { name: 'x', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', thirdPartyId })),
        haciz: await oku(post(`/documents/case/${id}/seizure-notice`, { targetType: 'BANK', targetDetails: { bankName: `Banka ${kirli}` } })),
        sablon: await oku(get(`/documents/case/${id}/generate/${kod}`)),
      };
      await db.documentTemplate.delete({ where: { code: kod } });
      for (const [belge, { status, message, metin }] of Object.entries(belgeler)) {
        // eslint-disable-next-line no-control-regex
        expect({ belge, status, message, kontrol: /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(metin), temiz: duz(metin).includes('BozukAdSon') }).toEqual({ belge, status: expect.any(Number), message: '', kontrol: false, temiz: true });
      }
    });

    it('dilekçede tutar iki kuruş hanesiyle', async () => {
      const { id } = await dosya({}, [{ amount: 1234.5 }]);
      for (const yol of ['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik']) expect({ yol, tutar: (await oku(get(`${T}/${yol}/case/${id}`))).metin.match(/1\.234,\d+ TL/)?.[0] }).toEqual({ yol, tutar: '1.234,50 TL' });
    });

    it('dilekçe Word başlığında büro numarası, deliller arasında boş satır yoktur', async () => {
      const { id } = await dosya({}, [{ amount: 1234.5 }]);
      for (const [yol, baslik] of [['itirazin-iptali', 'İtirazın İptali Dilekçesi'], ['tasarrufun-iptali', 'Tasarrufun İptali Dilekçesi'], ['dolandiricilik', 'Dolandırıcılık Suç Duyurusu']]) {
        const { status, metin } = await oku(get(`${T}/${yol}/case/${id}/word`));
        expect({ yol, status, ilk: metin.split('\n')[0], buro: metin.includes('BURO-'), bos: /^- *$/m.test(metin), son: metin.includes('- Her türlü yasal delil') }).toEqual({ yol, status: 200, ilk: baslik, buro: false, bos: false, son: true });
      }
    });

    it('tasarrufun iptali dilekçesi süreyi İİK m. 284 ile yazar, davanın süresinde açıldığını kendiliğinden söylemez', async () => {
      const { id } = await dosya({}, [{ amount: 1234.5 }]);
      const { metin } = await oku(get(`${T}/tasarrufun-iptali/case/${id}`));
      expect(metin).toContain('5. Tasarruf [TASARRUF TARİHİ] tarihinde yapılmıştır. İİK m. 284 gereğince iptal davası hakkı, tasarrufun yapıldığı tarihten itibaren beş yıl geçmekle düşer.');
      expect(metin).not.toMatch(/m\. 280|içinde dava açılmıştır/);
    });

    it('çek tazminatı istenen dosyada cirantanın tazminattan sorumlu tutulmadığı yazılır; metin onaysızsa belge bekler', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }], { borclu: [{ b: 'b1', role: 'KESIDECI' }, { b: 'b2', role: 'CIRANTA' }], senet: { instrumentType: 'CEK' } });
      const cumle = 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir';
      for (const tur of ['takip-talebi', 'odeme-emri']) for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, tur))) expect({ tur, bicim, status, eksik: icerir(metin, cumle) }).toEqual({ tur, bicim, status: 200, eksik: [] });
      expect(icerir((await eski(id)).metin, cumle)).toEqual([]);
      await db.documentTextApproval.create({ data: { ...(await db.documentTextApproval.findFirstOrThrow({ where: { tenantId, textKey: 'CEK_TAZMINATI_SORUMLUSU' } })), id: undefined, createdAt: undefined, decision: 'GERI_ALMA' } as never });
      for (const { code } of Object.values(await bicimler(id, 'takip-talebi'))) expect(code).toBe('FAIZ_METNI_ONAY_BEKLIYOR');
      await metinOnayla(db, tenantId, admin, 'CEK_TAZMINATI_SORUMLUSU');
    });

    it('tek borçlulu dosyada çekin düzenleyeni başka kişiyse tazminatın keşideciden istendiği yazılır, UYAP biçimi durur (VB-1)', async () => {
      const cumle = 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir';
      const kalemler = [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }];
      for (const role of ['ASIL_BORCLU', 'KESIDECI']) for (const [drawerName, yazilir] of [['Dosyada Olmayan Sentetik Ltd. Şti.', true], ['BİRİNCİ Borçlu Ltd. Şti.', false]] as const) {
        const { id } = await dosya({ proceedingType: 'CAMBIO' }, kalemler, { borclu: [{ b: 'b1', role }], senet: { instrumentType: 'CEK', drawerName } });
        for (const tur of ['takip-talebi', 'odeme-emri']) for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, tur))) expect({ role, drawerName, tur, bicim, status, yazilir: icerir(metin, cumle).length === 0 }).toEqual({ role, drawerName, tur, bicim, status: 200, yazilir });
        expect(icerir((await eski(id)).metin, cumle).length === 0).toBe(yazilir);
        const { status, code } = await oku(get(`${T}/case/${id}/xml?type=takip-talebi`));
        expect({ role, drawerName, status, code }).toEqual({ role, drawerName, status: yazilir ? 400 : 200, code: yazilir ? 'CEK_TAZMINATI_UYAP_BICIMI_YOK' : undefined });
      }
    });
  });

  describe('çeki muris düzenlemişse (VD-1)', () => {
    const cumle = 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir';
    const kalemler = [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }];
    const muris = 'Sentetik Muris';
    const belgeler = async (id: string) => ({ ...(await bicimler(id, 'takip-talebi')), ...Object.fromEntries(Object.entries(await bicimler(id, 'odeme-emri')).map(([ad, sonuc]) => [`emir-${ad}`, sonuc])), eski: await eski(id) });
    beforeAll(async () => {
      const { status, body } = await post('/debtors', { type: 'ESTATE', deceasedName: muris, deceasedTckn: '10000000146', estateHeirs: [{ name: 'Mirasçı Sentetik', address: 'Mirasçı Adresi 5', city: 'İzmir' }] });
      expect([status, body.name]).toEqual([201, `${muris} Mirasçıları`]);
      P.muris = body.id;
      P.mirasci = (await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Mirasçı Sentetik' } as never })).id;
    });

    it.each(['KESIDECI', 'ASIL_BORCLU'])('terekeye karşı takipte (%s) cümle yazılmaz; düzenleyen belirsizse belge nedenini söyleyerek durur', async (role) => {
      const ac = async (drawerName: string) => (await dosya({ proceedingType: 'CAMBIO' }, kalemler, { borclu: [{ b: 'muris', role }], senet: { instrumentType: 'CEK', drawerName } })).id;
      for (const [bicim, { status, metin }] of Object.entries(await belgeler(await ac(muris)))) expect({ bicim, status, cumle: icerir(metin, cumle).length === 0, mirasci: icerir(metin, 'Mirasçı Adresi 5') }).toEqual({ bicim, status: 200, cumle: false, mirasci: [] });
      for (const [bicim, { status, code, message }] of Object.entries(await belgeler(await ac('Sentetik Başka Ad')))) expect({ bicim, status, code, neden: /muris/.test(message) }).toEqual({ bicim, status: 400, code: 'CEK_TAZMINATI_MIRASCI_BELIRSIZ', neden: true });
    });

    it('tereke ciranta ile birlikteyse ya da yalnız mirasçı takip ediliyorsa sorumluluk cümlesi yazılmaz, belge durur', async () => {
      for (const borclu of [[{ b: 'muris', role: 'KESIDECI' }, { b: 'b2', role: 'CIRANTA' }], [{ b: 'mirasci', role: 'MIRASCI' }]]) {
        const { id } = await dosya({ proceedingType: 'CAMBIO' }, kalemler, { borclu, senet: { instrumentType: 'CEK', drawerName: muris } });
        for (const [bicim, { status, code }] of Object.entries(await belgeler(id))) expect({ bicim, status, code }).toEqual({ bicim, status: 400, code: 'CEK_TAZMINATI_MIRASCI_BELIRSIZ' });
      }
    });

    it('şikâyet dilekçesi muris adıyla eşleşen terekede düzenleyenin öldüğünü söyler', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }], { borclu: ['muris', 'b2'], senet: { instrumentType: 'CEK', drawerName: muris } });
      const { status, message } = await oku(get(`${T}/karsiliksiz-cek/case/${id}`));
      expect([status, message.includes('çeki düzenleyen kişi ölmüş')]).toEqual([400, true]);
    });
  });

  describe('karşılıksız çek şikâyeti (D04-02, 03, 04)', () => {
    const cek = { instrumentType: 'CEK', bankName: 'Sentetik Bank', bankBranch: 'Şube', drawerName: 'İKİNCİ Borçlu A.Ş.', isBounced: true, bounceDate: day('2026-01-06'), presentmentDate: day('2026-01-06'), presentmentDateSource: 'Sentetik banka yazısı' };
    const sikayet = (id: string) => oku(get(`${T}/karsiliksiz-cek/case/${id}`));
    it('sanık çeki düzenleyendir; yalnız kayıtlı bilgi yazılır, tutar kendi para biriminde', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO', currency: 'USD' }, [{ amount: 1234.5, currency: 'USD' }], { borclu: ['b1', 'b2'], senet: { ...cek, currency: 'USD' } });
      const { status, metin } = await sikayet(id);
      expect({ status, sanik: /SANIK +: \[TÜZEL KİŞİNİN .*\]\n +Çek hesabı sahibi tüzel kişi: İKİNCİ Borçlu A\.Ş\.\n/.test(metin), keside: metin.includes('05.12.2025 keşide tarihli'), yazi: metin.includes('BinİkiyüzOtuzDört Amerikan Doları Elli Sent'), uydurma: /TANZİM EDİLDİĞİ|0,00 TRY|TRY lik|baskı tarihli|TCKN: \)|müvekkil şirket|Yargıtay/.test(metin) })
        .toEqual({ status: 200, sanik: true, keside: true, yazi: true, uydurma: false });
    });
    it('imza günü takip günü değil, dilekçenin üretildiği gündür (Türkiye takvimi)', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 777.43 }], { borclu: ['b2'], senet: cek });
      const bugun = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
      for (const yol of [`${T}/karsiliksiz-cek/case/${id}`, `${T}/karsiliksiz-cek/case/${id}/word`, `/related-lawsuits/generate/karsiliksiz-cek/${id}`, `/related-lawsuits/generate/karsiliksiz-cek/${id}/word`]) {
        const { status, metin } = await oku(get(yol));
        expect({ yol, status, imza: /(\d{2}\.\d{2}\.\d{4})\s+Müşteki Vekili/.exec(metin.replace(/\\n/g, '\n'))?.[1], takipGunu: metin.includes('01.02.2026') }).toEqual({ yol, status: 200, imza: bugun, takipGunu: false });
      }
    });
    it('dosyada vekil yazılabilecek avukat yoksa vekil satırı boş kalmaz, doldurulacak yer görünür', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 777.43 }], { borclu: ['b2'], senet: cek });
      const stajyer = (await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: 'Stajyervekil', lawyerRank: 'INTERN' } as never })).id;
      await db.caseLawyer.updateMany({ where: { caseId: id }, data: { lawyerId: stajyer } });
      const { status, metin } = await sikayet(id);
      expect({ status, vekil: /VEKİLLERİ +: \[VEKİL ADI\]\n +\[VEKİL ADRESİ\]/.test(metin), imza: /Müşteki Vekili\n +\[VEKİL ADI\]/.test(metin), stajyer: metin.includes('Stajyervekil') }).toEqual({ status: 200, vekil: true, imza: true, stajyer: false });
    });
    it.each([
      ['karşılıksız işlemi yok', { isBounced: false }, 'karşılıksızdır işlemi'], ['ibraz gününün dayanağı yok', { presentmentDateSource: null }, 'ibraz günü'], ['düzenleyen dosyada yok', { drawerName: 'Başka Sentetik Kişi' }, 'düzenleyen'],
    ])('%s: dilekçe eksiği söyleyerek durur', async (_ad, extra, neden) => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }], { borclu: ['b1', 'b2'], senet: { ...cek, ...extra } });
      const sonuc = await sikayet(id);
      expect([sonuc.status, sonuc.code]).toEqual([400, 'CEK_SIKAYETI_BILGISI_EKSIK']);
      expect(sonuc.message).toContain(neden);
    });
  });

  describe('neden (D04-13)', () => {
    const faizli = async (k: object, extra: object = {}) => {
      const { id } = await dosya({ metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, ...extra }, [{ amount: 100000 }]);
      await db.claimItem.updateMany({ where: { caseId: id }, data: { interestAccrualStatus: 'ACCRUES', noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null, interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED', ...k } as never });
      return [await oku(get(`${T}/takip-talebi/case/${id}`)), await oku(get(`${T}/case/${id}/pdf`)), await eski(id)];
    };
    it.each([
      ['faiz başlangıç günü yok', { interestTypeCode: 'LEGAL_3095', interestStartDateProvenance: null }, {}, 'başlangıç günü'],
      ['faiz türü yok', { interestStartDate: day('2026-01-05') }, { metadata: {} }, 'faiz türü'],
      ['akdi ve temerrüt dönemi çakışıyor', { interestTypeCode: 'CONTRACTUAL', interestRate: 30, interestStartDate: day('2025-12-01'), interestRateSchedule: [{ kind: 'AKDI', currency: 'TRY', validFrom: '2025-12-01', validTo: '2026-04-01', annualRatePercent: 30, sourceReference: 'Sentetik sözleşme m.1' }, { kind: 'TEMERRUT', currency: 'TRY', validFrom: '2026-02-01', validTo: null, annualRatePercent: 45, sourceReference: 'Sentetik sözleşme m.2' }] }, { interestType: 'SABIT' }, 'çakış'],
    ])('%s: ileti bunu söyler, belge farkını değil', async (_ad, kalem, extra, neden) => {
      for (const { status, code, message } of await faizli(kalem, extra)) expect({ status, fark: code === 'TAKIP_UYAP_FARKI', neden: message.toLocaleLowerCase('tr-TR').includes(neden) ? neden : message }).toEqual({ status: 400, fark: false, neden });
    });
  });

  it('imza yeri son sayfaya tek başına düşmez (D04-18)', async () => {
    const { id } = await dosya({}, Array.from({ length: 45 }, (_, i) => ({ amount: 100.01 + i, ad: `Fatura No SNT2026${i} mal bedeli` })), { borclu: ['b1', 'b2'] });
    const res = await get(`${T}/case/${id}/word?type=odeme-emri`).responseType('blob');
    const p = new AdmZip(res.body as Buffer).readAsText('word/document.xml').match(/<w:p>.*?<\/w:p>/gs)!.slice(-4);
    expect(p.map((x) => x.includes('<w:keepNext'))).toEqual([true, true, true, false]);
    expect(extractPdfText((await get(`${T}/case/${id}/pdf?type=odeme-emri`).responseType('blob')).body as Buffer).pageCount).toBeGreaterThan(1);
  });

  it('üçüncü kişinin cevap günü ihbarnamenin tebliğinden önce ya da ileri tarihli olamaz (D04-19)', async () => {
    const { cds } = await dosya({}, [{ amount: 777.43 }]);
    const { id } = await ucuncu(cds[0], { ihbarname89_2_date: null, ihbarname89_2_served_on: null });
    const yaz = async (responseDate: string) => { const r = await post(`/third-parties/${id}/response`, { responseDate, responseContent: 'Sentetik cevap' }); return [r.status, r.body.code]; };
    expect(await yaz('2025-01-01')).toEqual([400, 'CEVAP_GUNU_GECERSIZ']);
    expect(await yaz('2030-01-01')).toEqual([400, 'CEVAP_GUNU_GECERSIZ']);
    expect((await yaz('2026-03-09'))[0]).toBe(201);
  });

  describe('kayıtlı şablon (D04-Y01)', () => {
    const kod = (ad: string) => `${ad}_${s}`;
    const uret = (id: string, ad: string, q = '') => oku(get(`/documents/case/${id}/generate/${kod(ad)}${q}`));
    beforeAll(async () => {
      const kaynak = readFileSync('prisma/seed-document-templates.ts', 'utf8');
      for (const ad of ['TAKIP_TALEBI_GENEL', 'ODEME_EMRI_GENEL', 'HACIZ_BANKA', 'HACIZ_MAAS']) {
        const [, category, templateContent] = new RegExp(`code: '${ad}'[\\s\\S]*?category: '([A-Z_]+)'[\\s\\S]*?templateContent: \`([\\s\\S]*?)\``).exec(kaynak)!;
        await db.documentTemplate.create({ data: { code: kod(ad), name: ad, title: ad, category, templateContent, variables: [] } as never });
      }
    });

    it('takip talebi ve ödeme emri bütün tarafları, borçlu adresini ve icra dosya numarasını yazar', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { alacakli: ['a1', 'a2'], borclu: ['b1', 'b2'] });
      for (const ad of ['TAKIP_TALEBI_GENEL', 'ODEME_EMRI_GENEL']) {
        const { status, message, metin } = await uret(id, ad);
        const [bas] = metin.split('ALACAĞIN');
        expect({ ad, status, message, eksik: icerir(bas, 'BİRİNCİ Alacaklı A.Ş.', 'İKİNCİ Alacaklı Ltd. Şti.', 'BİRİNCİ Borçlu Ltd. Şti.', 'İKİNCİ Borçlu A.Ş.', '1112223334', 'DOSYA NO: 2026/43'), adres: metin.split('Gülşah Sokak No:1 / Üsküdar / İstanbul').length - 1, buro: metin.includes('BURO-') })
          .toEqual({ ad, status: 200, message: '', eksik: [], adres: 2, buro: false });
      }
      const numarasiz = await dosya({ executionFileNumber: null }, [{ amount: 777.43 }]);
      expect((await uret(numarasiz.id, 'TAKIP_TALEBI_GENEL')).metin).toContain('DOSYA NO: ....../......');
    });

    it('takip talebinde alacağın türü kod olarak değil Türkçe adıyla yazılır', async () => {
      const turler = { CHECK: 'Çek Takibi', BOND: 'Senet Takibi', GENERAL_EXECUTION: 'Genel Haciz Yolu', OTHER: 'Diğer' };
      for (const [type, ad] of Object.entries(turler)) {
        const { id } = await dosya({ type }, [{ amount: 777.43 }]);
        const { status, metin } = await uret(id, 'TAKIP_TALEBI_GENEL');
        expect({ type, status, tur: /ALACAĞIN TÜRÜ: *([^\n]*)/.exec(metin)?.[1].trim() }).toEqual({ type, status: 200, tur: ad });
      }
    });

    it('vekil yazılabilecek avukatı olmayan dosyada kayıtlı şablonun vekil satırı boş kalmaz', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }]);
      await db.caseLawyer.deleteMany({ where: { caseId: id } });
      const { status, metin } = await uret(id, 'TAKIP_TALEBI_GENEL');
      expect([status, metin.includes('[VEKİL ADI]')]).toEqual([200, true]);
    });

    it('haciz müzekkeresi borçlu seçilmeden çıkmaz, seçilen borçluya yazılır', async () => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }], { borclu: ['b1', 'b2'] });
      for (const ad of ['HACIZ_BANKA', 'HACIZ_MAAS']) {
        const yok = await get(`/documents/case/${id}/generate/${kod(ad)}`);
        expect([yok.status, yok.body.code, yok.body.borclular]).toEqual([400, 'BORCLU_SECILMEDI', [{ id: cds[0], name: 'BİRİNCİ Borçlu Ltd. Şti.' }, { id: cds[1], name: 'İKİNCİ Borçlu A.Ş.' }]]);
        const { status, metin } = await uret(id, ad, `?caseDebtorId=${cds[1]}`);
        expect({ ad, status, eksik: icerir(metin, 'İKİNCİ Borçlu A.Ş.', '2026/43'), yanlis: metin.includes('BİRİNCİ Borçlu'), buro: metin.includes('BURO-') }).toEqual({ ad, status: 200, eksik: [], yanlis: false, buro: false });
      }
    });

    it('şablonda yeri olmayan zorunlu bilgi (mirasçılar, tazminatın sorumlusu) varsa belge nedenini söyleyerek durur', async () => {
      const tereke = await dosya({}, [{ amount: 777.43 }], { borclu: ['tereke'] });
      const cekli = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }], { borclu: [{ b: 'b1', role: 'KESIDECI' }, { b: 'b2', role: 'CIRANTA' }], senet: { instrumentType: 'CEK' } });
      for (const [id, neden] of [[tereke.id, 'mirasçı'], [cekli.id, 'tazminat']]) {
        const { code, message } = await uret(id, 'TAKIP_TALEBI_GENEL');
        expect({ code, neden: message.includes(neden) ? neden : message }).toEqual({ code: 'DOCUMENT_TEMPLATE_NOT_SUITABLE', neden });
      }
    });
  });

  describe('çek tazminatının sorumlusu, bütün roller (D04-Y02)', () => {
    const cumle = 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir';
    it.each([
      ['KESIDECI', 'MUTESELSIL_KEFIL', null], ['KESIDECI', 'MUSETEREK_BORCLU', null], ['KESIDECI', 'LEHDAR', null], ['ASIL_BORCLU', 'ASIL_BORCLU', 'BİRİNCİ Borçlu Ltd. Şti.'],
    ])('%s ile %s (çekteki düzenleyen: %s)', async (r1, r2, drawerName) => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }], { borclu: [{ b: 'b1', role: r1 }, { b: 'b2', role: r2 }], senet: { instrumentType: 'CEK', drawerName } });
      for (const tur of ['takip-talebi', 'odeme-emri']) for (const [bicim, { status, metin, message }] of Object.entries(await bicimler(id, tur))) expect({ tur, bicim, status, message, eksik: icerir(metin, cumle) }).toEqual({ tur, bicim, status: 200, message: '', eksik: [] });
      expect((await oku(get(`${T}/case/${id}/udf?type=takip-talebi`))).code).toBe('CEK_TAZMINATI_UYAP_BICIMI_YOK');
    });
  });

  it('89/1 ihbarnamesine geç verilen cevap 89/3 ihbarnamesini engellemez (D04-Y03)', async () => {
    const { id, cds } = await dosya({}, [{ amount: 777.43 }]);
    const kisi = async (responseDate: string) => (await ucuncu(cds[0], { responseDate: day(responseDate) })).id;
    const iste = (thirdPartyId: string) => oku(post(`/documents/case/${id}/ihbarname-89-3`, { name: 'Sentetik Banka', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', thirdPartyId }));
    const gec = await kisi('2026-03-25');
    expect((await iste(gec)).status).toBe(201);
    const sonraki = await post(`/third-parties/${gec}/send-next`);
    expect([sonraki.status, sonraki.body.message ?? null, Boolean(sonraki.body.ihbarname89_3_date)]).toEqual([201, null, true]);
    for (const suresinde of ['2026-03-09', '2026-04-08']) {
      const thirdPartyId = await kisi(suresinde);
      expect((await iste(thirdPartyId)).code).toBe('IHBARNAMEYE_CEVAP_VAR');
      expect((await post(`/third-parties/${thirdPartyId}/send-next`)).status).toBe(400);
    }
  });

  describe('dilekçelerde taraflar (D04-Y04)', () => {
    it.each(['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik'])('%s: bütün alacaklılar yazılır; çok borçluda kime karşı olduğu sorulur', async (yol) => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }], { alacakli: ['a1', 'a2'], borclu: ['b1', 'b2'] });
      const sor = await get(`${T}/${yol}/case/${id}`);
      expect([sor.status, sor.body.code, sor.body.borclular?.length]).toEqual([400, 'BORCLU_SECILMEDI', 2]);
      const biri = await oku(get(`${T}/${yol}/case/${id}?caseDebtorIds=${cds[1]}`));
      expect({ status: biri.status, eksik: icerir(biri.metin, 'BİRİNCİ Alacaklı A.Ş.', 'İKİNCİ Alacaklı Ltd. Şti.', 'İkinci Cadde 22', 'İKİNCİ Borçlu A.Ş.'), yanlis: biri.metin.includes('BİRİNCİ Borçlu') }).toEqual({ status: 200, eksik: [], yanlis: false });
      for (const uc of ['', '/word']) {
        const hepsi = await oku(get(`${T}/${yol}/case/${id}${uc}?caseDebtorIds=${cds.join(',')}`));
        expect({ uc, status: hepsi.status, eksik: icerir(hepsi.metin, 'BİRİNCİ Alacaklı A.Ş.', 'İKİNCİ Alacaklı Ltd. Şti.', 'BİRİNCİ Borçlu Ltd. Şti.', 'İKİNCİ Borçlu A.Ş.') }).toEqual({ uc, status: 200, eksik: [] });
      }
      const baska = await dosya({}, [{ amount: 5 }]);
      expect((await oku(get(`${T}/${yol}/case/${id}?caseDebtorIds=${baska.cds[0]}`))).code).toBe('BORCLU_DOSYADA_YOK');
    });
  });

  describe('karşılıksız çek şikâyeti, ikinci tur (D04-Y05, Y06, Y07)', () => {
    const cek = { instrumentType: 'CEK', bankName: 'Sentetik Bank', bankBranch: 'Şube', drawerName: 'İKİNCİ Borçlu A.Ş.', isBounced: true, bounceDate: day('2025-12-12'), presentmentDate: day('2025-12-12'), presentmentDateSource: 'Sentetik banka yazısı' };
    const cekli = async (ilk: object, ...digerleri: object[]) => {
      const d = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }], { borclu: ['b1', 'b2', 'kisi'], senet: { ...cek, serialNo: 'CEK-A', ...ilk } });
      for (const ek of digerleri) await db.caseInstrument.create({ data: { tenantId, caseId: d.id, amount: 5000, currency: 'TRY', issueDate: day('2025-12-05'), ...cek, serialNo: 'CEK-B', ...ek } as never });
      return d;
    };
    const yollar = (id: string) => [`${T}/karsiliksiz-cek/case/${id}`, `/related-lawsuits/generate/karsiliksiz-cek/${id}`];

    it('iki karşılıksız çekte hangisi olduğu sorulur, seçilen çek yazılır; ilk çek ödenmişse ikincisi esas alınır (Y05)', async () => {
      const { id } = await cekli({}, { drawerName: 'Sentetik Gerçek Kişi' });
      for (const yol of yollar(id)) {
        const sor = await get(yol);
        expect([sor.status, sor.body.code, sor.body.cekler?.map((c: { serialNo: string }) => c.serialNo)]).toEqual([400, 'CEK_SECILMEDI', ['CEK-A', 'CEK-B']]);
        const { body, status } = await get(`${yol}?instrumentId=${sor.body.cekler[1].id}`);
        const metin = (body.document ?? body).content;
        expect({ status, a: metin.includes('CEK-A'), b: metin.includes('"CEK-B"'), tutar: metin.includes('5.000,00'), sanik: /SANIK +: (.*)/.exec(metin)?.[1] }).toEqual({ status: 200, a: false, b: true, tutar: true, sanik: 'Sentetik Gerçek Kişi' });
        expect((await oku(get(`${yol}/word?instrumentId=${sor.body.cekler[1].id}`))).metin).toContain('CEK-B');
      }
      const ters = await cekli({ isBounced: false, bounceDate: null }, {});
      const sonuc = await oku(get(yollar(ters.id)[0]));
      expect([sonuc.status, sonuc.metin.includes('"CEK-B"')]).toEqual([200, true]);
    });

    it.each([
      ['ibraz on ay sonra', { presentmentDate: day('2026-10-05'), bounceDate: day('2026-10-05') }, 'ibraz süresi'], ['ibraz keşide gününden önce', { presentmentDate: day('2025-12-01'), bounceDate: day('2025-12-01') }, 'düzenleme gününden önce'],
      ['muhatap banka boş', { bankName: null, bankBranch: null }, 'muhatap banka'], ['karşılıksız işlemi ibrazdan önce', { bounceDate: day('2025-12-10') }, 'karşılıksızdır işlemi'],
    ])('%s: dilekçe nedeniyle durur (Y06)', async (_ad, extra, neden) => {
      const { code, message } = await oku(get(yollar((await cekli(extra)).id)[0]));
      expect({ code, neden: message.includes(neden) ? neden : message }).toEqual({ code: 'CEK_SIKAYETI_BILGISI_EKSIK', neden });
    });

    it('on günü aşan ibrazda dilekçe sürenin çekin ödeneceği yere bağlı olduğunu bildirir (Y06)', async () => {
      const uyari = async (extra: object) => (await get(yollar((await cekli({ drawerName: 'Sentetik Gerçek Kişi', ...extra })).id)[1])).body.document;
      expect((await uyari({})).warnings).toBeUndefined();
      expect((await uyari({ presentmentDate: day('2026-01-05'), bounceDate: day('2026-01-05') })).warnings).toEqual([expect.stringContaining('on gün')]);
    });

    it('şirket çekinde sanık şirket değil, yazılması istenen gerçek kişidir (Y07)', async () => {
      const { body: { document } } = await get(yollar((await cekli({})).id)[1]);
      expect(/SANIK +: (.*)/.exec(document.content)?.[1]).toContain('[');
      expect({ sirketSanik: /(SANIK +: |Sanık )İKİNCİ Borçlu/.test(document.content), eksik: icerir(document.content, 'İKİNCİ Borçlu A.Ş.', '5941 sayılı Kanun m. 5/2'), uyari: document.warnings?.[0]?.includes('gerçek kişi') }).toEqual({ sirketSanik: false, eksik: [], uyari: true });
      const gercek = await oku(get(yollar((await cekli({ drawerName: 'Sentetik Gerçek Kişi' })).id)[0]));
      expect(/SANIK +: (.*)/.exec(gercek.metin)?.[1]).toBe('Sentetik Gerçek Kişi');
    });
  });

  it('terekeye karşı ödeme emri mirasçıları yazar, UYAP biçiminde ve mirasçı kaydı yokken durur (D04-Y08)', async () => {
    const { id } = await dosya({}, [{ amount: 777.43 }], { borclu: ['tereke'] });
    for (const [bicim, { status, metin }] of Object.entries({ ...(await bicimler(id, 'odeme-emri')), eski: await eski(id) })) expect({ bicim, status, eksik: icerir(metin, 'Mirasçı Şükriye Sentetik', 'Mirasçı Adresi 5 / Bornova / İzmir') }).toEqual({ bicim, status: 200, eksik: [] });
    for (const uc of ['udf', 'xml']) expect((await oku(get(`${T}/case/${id}/${uc}?type=odeme-emri`))).code).toBe('TEREKE_UYAP_BICIMI_YOK');
    const yok = await dosya({}, [{ amount: 777.43 }], { borclu: ['mirascisiz'] });
    for (const { code } of [...Object.values(await bicimler(yok.id, 'odeme-emri')), await eski(yok.id)]) expect(code).toBe('MIRASCI_BILGISI_EKSIK');
  });

  describe('dosyasız taslak (D04-Y09)', () => {
    const taslak = (o: object) => ({
      fileNumber: 'T-1', subCategory: 'GENEL', executionPath: 'HACIZ', caseType: 'GENERAL_EXECUTION', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' }, creditors: [{ type: 'COMPANY', name: 'Taslak Alacaklı', address: 'Adres A' }], lawyers: [{ name: 'Çiğdem Örnekoğlu', barNumber: '1', barCity: 'İzmir' }],
      debtors: [{ type: 'COMPANY', name: 'BİRİNCİ Taslak Borçlu', role: 'KESIDECI', address: 'Sok 1' }, { type: 'COMPANY', name: 'İKİNCİ Taslak Borçlu', role: 'CIRANTA', address: 'Sok 2' }], claimItems: [{ type: 'PRINCIPAL', description: 'Asıl', amount: 10000, currency: 'TRY' }], totals: { principal: 10000, interest: 0, fees: 0, total: 10000, currency: 'TRY' }, interestInfo: { type: 'NO_INTEREST', demanded: false }, ...o,
    });
    const iste = async (uc: string, govde: object) => ({ uc, ...(await oku(post(`${T}/takip-talebi${uc}`, govde))) });
    const metinler = ['', '/pdf', '/word']; const uyap = ['/xml', '/udf'];

    it('çek tazminatının kimden istendiği yazılır; UYAP biçimi durur', async () => {
      const govde = taslak({ subCategory: 'CEK', caseType: 'CHECK', cekFormationPreview: { instruments: [{ amount: 10000, currency: 'TRY', isBounced: true, bounceDate: '2026-01-20' }], debtors: [{ tempId: 'd-1', role: 'KESIDECI' }, { tempId: 'd-2', role: 'CIRANTA' }] } });
      for (const uc of metinler) { const { status, metin } = await iste(uc, govde); expect({ uc, ok: status < 300, eksik: icerir(metin, 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir') }).toEqual({ uc, ok: true, eksik: [] }); }
      for (const uc of uyap) expect((await iste(uc, govde)).code).toBe('CEK_TAZMINATI_UYAP_BICIMI_YOK');
    });

    it('hesaplanamayan çek tazminatının nedenini XML ve UDF de PDF ve Word ile aynı cümleyle yazar (KAPANIS)', async () => {
      const cekli = (o: object) => taslak({ subCategory: 'CEK', caseType: 'KAMBIYO', ...o });
      const roller = (...r: string[]) => ({
        debtors: r.map((role, i) => ({ type: 'INDIVIDUAL', name: `Taslak Borçlu ${i}`, role, address: 'Sok 1' })),
        cekFormationPreview: { instruments: [{ amount: 10000, currency: 'TRY', isBounced: true, bounceDate: '2026-01-20' }], debtors: r.map((role, i) => ({ tempId: `d-${i}`, role })) },
      });
      const eksik = 'Çek tazminatı bu taslakta yer almaz: Hesaplanamadı — veri eksik: Çek alacağında borçlunun rolü keşideci, ciranta veya aval veren olmalıdır.';
      const istemciSatiri = { claimItems: [{ type: 'PRINCIPAL', description: 'Asıl', amount: 10000, currency: 'TRY' }, { type: 'COMPENSATION', description: '', amount: 777.43, currency: 'TRY' }] };
      for (const [ad, govde, neden] of [
        ['yalnız mirasçı', cekli(roller('MIRASCI')), eksik],
        ['keşideci ve mirasçı', cekli(roller('KESIDECI', 'MIRASCI')), eksik],
        ['istemcinin tazminat satırı', cekli(istemciSatiri), 'Çek tazminatı bu taslakta yer almaz: kayıtlı alacak kalemi değildir'],
        ['sunucu hesabı', cekli(roller('KESIDECI')), 'Çek tazminatı sunucu hesabıyla TASLAK olarak gösterilmiştir'],
      ] as const) {
        for (const uc of ['/pdf', '/word', ...uyap]) { const { status, metin } = await iste(uc, govde); expect({ ad, uc, status, eksik: icerir(metin, neden), kac: duz(metin).split(duz(neden)).length - 1 }).toEqual({ ad, uc, status: 201, eksik: [], kac: 1 }); }
      }
      for (const uc of uyap) expect((await iste(uc, cekli({}))).metin).not.toMatch(/tazminat/i);
    });

    it('terekeye karşı taslak, mirasçı bilgisi taşımadığı için hiçbir biçimde çıkmaz', async () => {
      const govde = taslak({ debtors: [{ type: 'ESTATE', name: 'Sentetik Tereke', role: 'ASIL_BORCLU', address: 'Sok 1' }] });
      for (const uc of metinler) expect(await iste(uc, govde)).toMatchObject({ uc, code: 'MIRASCI_BILGISI_EKSIK' });
      for (const uc of uyap) expect(await iste(uc, govde)).toMatchObject({ uc, code: 'TEREKE_UYAP_BICIMI_YOK' });
    });
  });

  it('eski ödeme emri çıktısında imza yeri ihtar metniyle aynı sayfadadır (D04-Y10)', async () => {
    const senet = { instrumentType: 'CEK' };
    const dosyalar = [
      await dosya({}, [{ amount: 777.43 }], { alacakli: ['a1', 'a2'], borclu: ['b1', 'b2'] }),
      await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }], { borclu: [{ b: 'b1', role: 'KESIDECI' }, { b: 'b2', role: 'CIRANTA' }], senet }),
    ];
    for (const { id } of dosyalar) {
      const { pages } = extractPdfText((await get(`/documents/case/${id}/payment-order`).responseType('blob')).body as Buffer);
      const son = pages.findIndex((sayfa) => sayfa.includes('İmza-Mühür'));
      expect({ son, ihtar: pages.map((sayfa) => sayfa.includes('ihtarolunur')) }).toEqual({ son: pages.length - 1, ihtar: pages.map((_, sayfa) => sayfa === pages.length - 1) });
    }
  });

  it('takip talebinin Word ve PDF çıktısı aynı metni taşır: kalem sırası, günler, çek şubesi, senedin düzenleme günü, borçlular', async () => {
    const senetler = [{ instrumentType: 'CEK', bankName: 'Sentetik Banka', bankBranch: 'Çiğli Şubesi' }, { instrumentType: 'SENET', maturityDate: day('2026-01-05') }];
    for (const senet of senetler) {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 1000.43 }, { itemType: 'EXPENSE', amount: 61.17, ad: 'Protesto masrafı' }, { itemType: 'PRINCIPAL', amount: 200.05, ad: 'İkinci alacak' }], { borclu: ['b1', 'b2'], senet });
      const { pdf, word } = await bicimler(id, 'takip-talebi');
      expect([pdf.status, word.status]).toEqual([200, 200]);
      expect(duz(word.metin)).toBe(duz(pdf.metin));
      expect(icerir(word.metin, '61,17 TL Protesto masrafı (05.01.2026)', senet.instrumentType === 'CEK' ? 'Sentetik Banka Çiğli Şubesi' : 'Düzenleme Tarihi: 05.12.2025')).toEqual([]);
    }
  });

  it('nafaka icra emrindeki istek, takip talebindeki gibi devam eden ayları da anar; faiz istenmese de yazılır', async () => {
    const { id } = await dosya({ proceedingType: 'JUDGMENT_ENFORCEMENT', judgmentExecutionType: 'MONEY_OR_SECURITY', subCategory: 'NAFAKA' }, [{ amount: 777.43, ad: 'Birikmiş nafaka' }], { ilam: {} });
    for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, 'icra-emri'))) {
      expect({ bicim, status, eksik: icerir(metin, 'Alacaklının takip talebindeki isteği: 777,43 TL tutarındaki birikmiş nafaka alacağının', 'devam eden aylık nafaka bedellerinin tahsili') }).toEqual({ bicim, status: 200, eksik: [] });
    }
  });

  it('kambiyo ödeme emrinde numarası kayıtlı olmayan borçlu için boş numara satırı basılmaz', async () => {
    const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 1000.43 }], { borclu: ['b1', 'kisi'], senet: { instrumentType: 'SENET', maturityDate: day('2026-01-05') } });
    for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, 'odeme-emri'))) {
      expect({ bicim, status, numara: duz(metin).match(/T\.C\.\/VergiNo:\d*/g) }).toEqual({ bicim, status: 200, numara: ['T.C./VergiNo:1112223334'] });
    }
  });

  it('kambiyo iflas yolunda takip talebinin 8. maddesi senedi vade ve düzenleme günüyle yazar', async () => {
    const { id } = await dosya({ proceedingType: 'BANKRUPTCY', bankruptcyType: 'CAMBIO' }, [{ amount: 1000.43 }], { senet: { instrumentType: 'SENET', maturityDate: day('2026-01-05') } });
    const { pdf, word } = await bicimler(id, 'takip-talebi');
    for (const { status, metin } of [pdf, word]) expect([status, icerir(metin, 'SENET/BONO ALACAĞI', 'Vade Tarihi: 05.01.2026', 'Düzenleme Tarihi: 05.12.2025')]).toEqual([200, []]);
  });

  it('alacak haczi talebinde paranın gönderileceği hesapta icra dosya numarası yazılır, büro numarası yazılmaz; imza dilekçenin sonundan ayrılmaz', async () => {
    const { id: executionOfficeId } = await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 4. İcra Müdürlüğü', city: 'İzmir', bankName: 'Sentetik Kamu Bankası', iban: 'TR00 0000 0000 0000 0000 0000 00' } as never });
    const { id } = await dosya({ executionOfficeId }, [{ amount: 777.43 }]);
    const res = await post(`/documents/case/${id}/alacak-haczi-talebi`, { externalOffice: 'Sentetik 9. İcra Müdürlüğü', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Lojistik A.Ş.', claimAmount: 88777.43 }).responseType('blob');
    const metin = readableDocumentText(res.body as Buffer);
    const { executionFileNumber } = await db.case.findUniqueOrThrow({ where: { id } });
    expect({ buro: metin.includes('BURO-'), eksik: icerir(metin, 'PARANIN GÖNDERİLECEĞİ HESAP:'), kez: duz(metin).split(`DosyaNo:${executionFileNumber}`).length - 1 }).toEqual({ buro: false, eksik: [], kez: 2 });
    const { pages } = extractPdfText(res.body as Buffer);
    expect(pages.findIndex((sayfa) => sayfa.includes('BaroSicilNo'))).toBe(pages.findIndex((sayfa) => sayfa.includes('arzederim')));
  });

  it('haciz, satış ve alacak haczi belgelerinde borçlunun adına ek getirilmez (şirket unvanında kesme eki yanlış okunur)', async () => {
    const { id } = await dosya({}, [{ amount: 777.43 }]);
    const uclar: Array<[string, object]> = [
      ['seizure-notice', { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }], ['seizure-notice', { targetType: 'SALARY', targetDetails: { employer: 'Sentetik İşveren' } }], ['sale-request', { assetDetails: { items: ['Sentetik mal'], assetKind: 'DIGER' } }],
      ['alacak-haczi-talebi', { externalOffice: 'Sentetik 9. İcra', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Lojistik A.Ş.', claimAmount: 10 }],
    ];
    for (const [uc, govde] of uclar) {
      const { status, metin } = await oku(post(`/documents/case/${id}/${uc}`, govde));
      expect({ uc, status, ad: duz(metin).includes(duz('BİRİNCİ Borçlu Ltd. Şti.')), ek: duz(metin).match(/Şti?\.'[^\s,]{0,8}/g) }).toEqual({ uc, status: 201, ad: true, ek: null });
    }
  });

  it('ödeme emrinin son sayfasında imza yeri ihtar metniyle birliktedir', async () => {
    const ayri: number[] = [];
    for (let kalem = 1; kalem <= 12; kalem += 1) {
      const { id } = await dosya({}, Array.from({ length: kalem }, (_, i) => ({ amount: 100.01 + i, ad: `Fatura No SNT2026${i}` })), { borclu: ['b1', 'b2'] });
      const { pages } = extractPdfText((await get(`${T}/case/${id}/pdf?type=odeme-emri`).responseType('blob')).body as Buffer);
      if (!pages[pages.length - 1].includes('ihtarolunur') || !pages[pages.length - 1].includes('İmza-Mühür')) ayri.push(kalem);
    }
    expect(ayri).toEqual([]);
  });

  describe('bağımsız denetimde bulunan eksikler (01.01.2027)', () => {
    const HESAP = { name: 'Sentetik 5. İcra Müdürlüğü', city: 'İzmir', bankName: 'Sentetik Kamu Bankası', branchName: 'Adliye Şubesi', iban: 'TR00 0000 0000 0000 0000 0000 77' };
    let hesapli: string;
    beforeAll(async () => { hesapli = (await db.executionOffice.create({ data: { tenantId, ...HESAP } as never })).id; });
    const KAMBIYO = { proceedingType: 'CAMBIO' };
    const SENET = { instrumentType: 'SENET', serialNo: 'SNT-777/43', maturityDate: day('2026-01-05') };
    const ILAMLI = { proceedingType: 'JUDGMENT_ENFORCEMENT', judgmentExecutionType: 'MONEY_OR_SECURITY' };

    it('ödeme ve icra emri, paranın yatırılacağı icra dairesi hesabını yazar (İİK m. 32, 60/2, 168/2)', async () => {
      const dosyalar: Array<[string, Record<string, unknown>, Parameters<typeof dosya>[2]]> = [['odeme-emri', {}, {}], ['odeme-emri', KAMBIYO, { senet: SENET }], ['icra-emri', ILAMLI, { ilam: {} }], ['icra-emri', { ...ILAMLI, subCategory: 'NAFAKA' }, { ilam: {} }]];
      for (const [tur, extra, ek] of dosyalar) {
        const { id } = await dosya({ ...extra, executionOfficeId: hesapli }, [{ amount: 777.43 }], ek);
        for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, tur))) {
          expect({ tur, extra, bicim, status, eksik: icerir(metin, 'Sentetik Kamu Bankası - Adliye Şubesi', HESAP.iban) }).toEqual({ tur, extra, bicim, status: 200, eksik: [] });
        }
      }
    });

    it('dairenin hesabı kayıtlı değilse ödeme emrinde yeri görünür biçimde boş kalır, sessizce atlanmaz', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }]);
      for (const { status, metin } of [...Object.values(await bicimler(id, 'odeme-emri')), await eski(id)]) expect([status, icerir(metin, 'IBAN: TR....')]).toEqual([200, []]);
    });

    it('takip talebinin 9. maddesi kambiyo yolunu adıyla yazar; iflasta dayanak maddeler m. 167 yi içerir', async () => {
      const beklenen: Array<[Record<string, unknown>, string, string]> = [
        [KAMBIYO, 'KAMBİYO SENETLERİNE MAHSUS HACİZ YOLU', '(İİK m.8, 58, 167 vd.)'],
        [{ proceedingType: 'BANKRUPTCY', bankruptcyType: 'CAMBIO' }, 'KAMBİYO SENETLERİNE MAHSUS İFLAS YOLU', '(İİK m.8, 58, 167 vd.)'],
        [{ proceedingType: 'BANKRUPTCY', bankruptcyType: 'ORDINARY' }, 'İFLAS', '(İİK m.8, 58)'],
        [{}, 'HACİZ', '(İİK m.8, 58)'],
      ];
      for (const [extra, yol, madde] of beklenen) {
        const { id } = await dosya(extra, [{ amount: 777.43 }], extra.proceedingType === 'CAMBIO' || extra.bankruptcyType === 'CAMBIO' ? { senet: SENET } : {});
        const { pdf, word } = await bicimler(id, 'takip-talebi');
        for (const { status, metin } of [pdf, word]) expect({ extra, status, eksik: icerir(metin, yol, madde), ikiNokta: duz(metin).includes('seçtiği::') }).toEqual({ extra, status: 200, eksik: [], ikiNokta: false });
      }
    });

    it('8. madde senedin numarasını, çekin düzenleme gününü yazar', async () => {
      const senet = await dosya(KAMBIYO, [{ amount: 777.43 }, { itemType: 'EXPENSE', amount: 61.17, ad: 'Protesto masrafı' }], { senet: SENET });
      for (const { status, metin } of Object.values(await bicimler(senet.id, 'takip-talebi'))) expect([status, icerir(metin, 'Senet No: SNT-777/43', 'Vade Tarihi: 05.01.2026', 'Düzenleme Tarihi: 05.12.2025'), duz(metin).includes(duz('61,17 TL BONO/SENET'))]).toEqual([200, [], false]);
      const cek = await dosya(KAMBIYO, [{ amount: 777.43 }], { senet: { instrumentType: 'CEK', bankName: 'Sentetik Banka', presentmentDate: day('2025-12-08'), presentmentDateSource: 'Sentetik şerh', isBounced: true, bounceDate: day('2025-12-08') } });
      for (const { status, metin } of Object.values(await bicimler(cek.id, 'takip-talebi'))) expect([status, icerir(metin, 'Çek No: SNT-1', 'Düzenleme Tarihi: 05.12.2025', 'İbraz Tarihi: 08.12.2025')]).toEqual([200, []]);
    });

    it('89/2 ve 89/3 alacaklıyı ve daire hesabını; satış talebi alacaklıyı ve avukat unvanını yazar', async () => {
      const { id, cds } = await dosya({ executionOfficeId: hesapli }, [{ amount: 777.43 }]);
      const { id: thirdPartyId } = await ucuncu(cds[0]);
      const govde = { name: 'Sentetik Banka', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026', thirdPartyId };
      for (const n of [2, 3]) {
        const { status, metin } = await oku(post(`/documents/case/${id}/ihbarname-89-${n}`, govde));
        expect({ n, status, eksik: icerir(metin, 'alacaklı BİRİNCİ Alacaklı A.Ş.', 'İzmir Sentetik 5. İcra Müdürlüğü', HESAP.bankName, HESAP.iban, n === 2 ? '04.03.2026' : '03.04.2026') }).toEqual({ n, status: 201, eksik: [] });
      }
      const satis = await oku(post(`/documents/case/${id}/sale-request`, { assetDetails: { items: ['Sentetik mal'], assetKind: 'DIGER' } }));
      expect([satis.status, icerir(satis.metin, 'alacaklı BİRİNCİ Alacaklı A.Ş. vekili olarak', 'Av. Çiğdem Örnekoğlu')]).toEqual([201, []]);
    });

    it('maaş haczi işverenin kanuni ödevlerini yazar; numarası olmayan borçluya boş satır, taşınmaza bilgisiz müzekkere basılmaz', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { borclu: ['kisi'] });
      const maas = await oku(post(`/documents/case/${id}/seizure-notice`, { targetType: 'SALARY', targetDetails: { employer: 'Sentetik İşveren' } }));
      expect({ status: maas.status, eksik: icerir(maas.metin, 'm. 355', 'bir hafta içinde', 'm. 356'), bosNumara: duz(maas.metin).includes('Vergi No:-'.replace(' ', '')), yineleme: (duz(maas.metin).match(/Borçlu(?:nun)?SentetikGerçekKişiadına/g) ?? []).length }).toEqual({ status: 201, eksik: [], bosNumara: false, yineleme: 0 });
      const tasinmaz = await oku(post(`/documents/case/${id}/seizure-notice`, { targetType: 'PROPERTY', targetDetails: { description: 'Sentetik ilçe 7774 ada 3 parsel' } }));
      expect([tasinmaz.status, icerir(tasinmaz.metin, 'Sentetik ilçe 7774 ada 3 parsel')]).toEqual([201, []]);
    });

    it('işverenin ödevleri metni onaylı değilse maaş haczi müzekkeresi çıkmaz; banka haczi bu onaya bağlı değildir (S44)', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { borclu: ['kisi'] });
      const maas = () => oku(post(`/documents/case/${id}/seizure-notice`, { targetType: 'SALARY', targetDetails: { employer: 'Sentetik İşveren' } }));
      await metinOnayiniGeriAl(db, tenantId, admin, 'MAAS_HACZI');
      try {
        const kapali = await maas();
        expect([kapali.status, kapali.code, kapali.message.includes('işverenin ödevleri')]).toEqual([400, 'RESMI_METIN_ONAY_BEKLIYOR', true]);
        expect((await oku(post(`/documents/case/${id}/seizure-notice`, { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }))).status).toBe(201);
      } finally { await metinOnayla(db, tenantId, admin, 'MAAS_HACZI'); }
      expect((await maas()).status).toBe(201);
    });
  });
});
