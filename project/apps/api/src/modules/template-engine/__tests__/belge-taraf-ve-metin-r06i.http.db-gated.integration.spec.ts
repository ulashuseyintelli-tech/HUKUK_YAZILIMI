jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU } from '../../../../test/sentetik-oran-satirlari';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { extractPdfText, readableDocumentText } from './pdf-text-extract';
import { CaseModule } from '../../case/case.module';
import { DebtorModule } from '../../debtor/debtor.module';
import { DocumentModule } from '../../document/document.module';
import { TemplateEngineModule } from '../template-engine.module';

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
    if (head.startsWith('PK')) return { status: res.status, message: '', metin: new AdmZip(raw).readAsText('word/document.xml').replace(/<\/w:p>|<w:br\/>/g, '\n').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"') };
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
    await db.rateSchedule.create({ data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', annualRate: 0.24, validFrom: day('2020-01-01'), validTo: SENTETIK_ORAN_SONU, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: s } as never });
    const mk = async (k: string, ad: string, ek: object) => { P[k] = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: ad, displayName: ad, address: 'Çınarlı Mah. No:7', city: 'İzmir', district: 'Ödemiş', ...ek } as never })).id; await grantClientFinance(db, tenantId, admin, P[k]); };
    await mk('a1', 'BİRİNCİ Alacaklı A.Ş.', { vkn: '1234567890' });
    await mk('a2', 'İKİNCİ Alacaklı Ltd. Şti.', { vkn: '9876543210', address: 'İkinci Cadde 22' });
    const bk = async (k: string, ad: string, ek: object = {}) => { P[k] = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: ad, ...ek } as never })).id; await db.debtorAddress.create({ data: { debtorId: P[k], street: `Gülşah Sokak No:1`, city: 'İstanbul', district: 'Üsküdar', fullText: 'Gülşah Sokak No:1' } as never }); };
    await bk('b1', 'BİRİNCİ Borçlu Ltd. Şti.', { vkn: '1112223334', identityNo: '1112223334' });
    await bk('b2', 'İKİNCİ Borçlu A.Ş.');
    await bk('dolar', 'Sentetik $& Ortakları $1 $$ Ltd.');
    await bk('tereke', 'Müteveffa Sentetik Kişi Terekesi', { type: 'ESTATE', deceasedName: 'Müteveffa Sentetik Kişi' });
    await db.estateHeir.create({ data: { debtorId: P.tereke, name: 'Mirasçı Şükriye Sentetik', address: 'Mirasçı Adresi 5', district: 'Bornova', city: 'İzmir' } as never });
    await bk('mirascisiz', 'Mirasçısız Sentetik Tereke', { type: 'ESTATE' });
    P.vekil = (await db.lawyer.create({ data: { tenantId, name: 'Çiğdem', surname: 'Örnekoğlu', barNumber: '12345', barCity: 'İzmir', address: 'Büro Adresi 1' } as never })).id;
    P.daire = (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' } as never })).id;
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, DocumentModule, DebtorModule]);
    app.useLogger(false);
  });
  afterAll(async () => { await app?.close(); await db?.$disconnect(); });

  describe('borçlusu belirli belgeler (D04-01, 07, 09)', () => {
    it('89/2 ve 89/3 borçluyu üçüncü kişi kaydından alır', async () => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }], { borclu: ['b1', 'b2'] });
      const { id: thirdPartyId } = await ucuncu(cds[1]);
      const { id: ilk } = await ucuncu(cds[1], { ihbarname89_1_date: null, ihbarname89_1_served_on: null, ihbarname89_2_date: null, ihbarname89_2_served_on: null });
      const govde = { name: 'Sentetik Banka', type: 'BANKA', firstIhbarnameDate: '02.03.2026', secondIhbarnameDate: '01.04.2026' };
      for (const [asama, kisi] of [['89-1', ilk], ['89-2', thirdPartyId], ['89-3', thirdPartyId]]) {
        const { status, metin } = await oku(post(`/documents/case/${id}/ihbarname-${asama}`, { ...govde, thirdPartyId: kisi }));
        expect({ asama, status, eksik: icerir(metin, 'İKİNCİ Borçlu A.Ş.', '2026/43'), yanlis: duz(metin).includes(duz('BİRİNCİ Borçlu')), buro: metin.includes('BURO-') }).toEqual({ asama, status: 201, eksik: [], yanlis: false, buro: false });
      }
    });

    it('borçlu seçilmemişse haciz, satış, alacak haczi ve 89/1 durur; seçilince o borçluya yazılır', async () => {
      const { id, cds } = await dosya({}, [{ amount: 777.43 }], { borclu: ['b1', 'b2'] });
      const baska = await dosya({}, [{ amount: 5 }]);
      const uclar: Array<[string, object]> = [
        ['seizure-notice', { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }], ['sale-request', { assetDetails: { items: ['Sentetik mal'] } }],
        ['alacak-haczi-talebi', { externalOffice: 'Sentetik 9. İcra', externalCaseNo: '2025/9', counterpartyName: 'Sentetik Kişi', claimAmount: 10 }], ['ihbarname-89-1', { name: 'Sentetik Banka', type: 'BANKA' }],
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

    it('terekede mirasçılar adresiyle yazılır; mirasçı kaydı yoksa takip talebi nedeniyle durur', async () => {
      const { id } = await dosya({}, [{ amount: 777.43 }], { borclu: ['tereke'] });
      for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, 'takip-talebi'))) expect({ bicim, status, eksik: icerir(metin, 'Mirasçı Şükriye Sentetik', 'Mirasçı Adresi 5 / Bornova / İzmir') }).toEqual({ bicim, status: 200, eksik: [] });
      const yok = await dosya({}, [{ amount: 777.43 }], { borclu: ['mirascisiz'] });
      for (const { code } of Object.values(await bicimler(yok.id, 'takip-talebi'))) expect(code).toBe('MIRASCI_BILGISI_EKSIK');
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

    it('dilekçede tutar iki kuruş hanesiyle', async () => {
      const { id } = await dosya({}, [{ amount: 1234.5 }]);
      for (const yol of ['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik']) expect({ yol, tutar: (await oku(get(`${T}/${yol}/case/${id}`))).metin.match(/1\.234,\d+ TL/)?.[0] }).toEqual({ yol, tutar: '1.234,50 TL' });
    });

    it('çek tazminatı istenen dosyada cirantanın tazminattan sorumlu tutulmadığı yazılır; metin onaysızsa belge bekler', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO' }, [{ amount: 10000 }, { itemType: 'CHECK_PENALTY', amount: 1000, ad: 'Çek tazminatı' }], { borclu: [{ b: 'b1', role: 'KESIDECI' }, { b: 'b2', role: 'CIRANTA' }], senet: { instrumentType: 'CEK' } });
      const cumle = 'Çek tazminatı yalnız çeki düzenleyen (keşideci) ile onun lehine aval veren borçludan istenmektedir';
      for (const tur of ['takip-talebi', 'odeme-emri']) for (const [bicim, { status, metin }] of Object.entries(await bicimler(id, tur))) expect({ tur, bicim, status, eksik: icerir(metin, cumle) }).toEqual({ tur, bicim, status: 200, eksik: [] });
      expect(icerir((await eski(id)).metin, cumle)).toEqual([]);
      await db.documentTextApproval.create({ data: { ...(await db.documentTextApproval.findFirstOrThrow({ where: { tenantId, textKey: 'CEK_TAZMINATI_SORUMLUSU' } })), id: undefined, createdAt: undefined, decision: 'GERI_ALMA' } as never });
      for (const { code } of Object.values(await bicimler(id, 'takip-talebi'))) expect(code).toBe('FAIZ_METNI_ONAY_BEKLIYOR');
    });
  });

  describe('karşılıksız çek şikâyeti (D04-02, 03, 04)', () => {
    const cek = { instrumentType: 'CEK', bankName: 'Sentetik Bank', bankBranch: 'Şube', drawerName: 'İKİNCİ Borçlu A.Ş.', isBounced: true, bounceDate: day('2026-01-06'), presentmentDate: day('2026-01-06'), presentmentDateSource: 'Sentetik banka yazısı' };
    const sikayet = (id: string) => oku(get(`${T}/karsiliksiz-cek/case/${id}`));
    it('sanık çeki düzenleyendir; yalnız kayıtlı bilgi yazılır, tutar kendi para biriminde', async () => {
      const { id } = await dosya({ proceedingType: 'CAMBIO', currency: 'USD' }, [{ amount: 1234.5, currency: 'USD' }], { borclu: ['b1', 'b2'], senet: { ...cek, currency: 'USD' } });
      const { status, metin } = await sikayet(id);
      expect({ status, sanik: /SANIK +: (.*)/.exec(metin)?.[1], keside: metin.includes('05.12.2025 keşide tarihli'), yazi: metin.includes('BinİkiyüzOtuzDört Amerikan Doları Elli Sent'), uydurma: /TANZİM EDİLDİĞİ|0,00 TRY|TRY lik|baskı tarihli|TCKN: \)|müvekkil şirket|Yargıtay/.test(metin) })
        .toEqual({ status: 200, sanik: 'İKİNCİ Borçlu A.Ş.', keside: true, yazi: true, uydurma: false });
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
});
