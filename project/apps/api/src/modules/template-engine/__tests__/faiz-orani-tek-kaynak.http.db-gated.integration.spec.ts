// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

/**
 * Bu dosya ORANIN tek kaynaktan geldiğini ölçer. Belgeyi oran dışında bir nedenle durduran iki kapı burada açık sayılır:
 * doğrulanmamış UYAP kodu (soru 22-A) ve takip talebi / UYAP farkı (soru 23-A). İkisinin durdurduğu `interest-code-unverified`,
 * `takip-uyap-dispute` ve `uyap-export-interest-guards` testlerinde taklitsiz ölçülür. Bugün oranı kaleme yazılmamış kanuni faizli
 * dosya fark kapısında durur; buradaki "belge çıkar" beklentisi o kapının açık olduğu anlamına gelmez.
 */
jest.mock('../interest-code-gate', () => ({ ...jest.requireActual('../interest-code-gate'), unverifiedInterestCodes: () => [] }));
jest.mock('../takip-talebi-interest-parity', () => ({ ...jest.requireActual('../takip-talebi-interest-parity'), compareInterestClaims: () => [] }));

import { aktarimMetni, eTakipXml, faizBaslangiclari, KAPI, KAPI_ILETISI, kendiNedenleri } from '../../uyap/__tests__/uyap-ic-veri';
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as request from 'supertest';
import { DEGISKEN_METINLER, SABIT_METINLER, metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { tebligliUcuncuKisi, ucuncuKisiNo } from '../../../../test/tebligli-ucuncu-kisi';
import type { DocumentTextKey } from '../document-text-registry';
import { paymentOrderNoticeText } from '../payment-order-notice';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { PREVIEW_NOTICE } from '../approval-preview';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { PdfModule } from '../../pdf/pdf.module';
import { ReportModule } from '../../report/report.module';
import { UyapModule } from '../../uyap/uyap.module';
import { RATE_NOT_WRITTEN_NOTE } from '../../uyap-export/uyap-export-claim-rows';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText, readableDocumentText, stripWhitespace } from './pdf-text-extract';

/**
 * FAİZ ORANI TEK KAYNAK — kabul testi (owner 25.12.2026, faiz-oranı kararı). Gerçek HTTP + tek kullanımlık PostgreSQL.
 *
 * Aynı dosya için Word, PDF, XML, UDF, metin, taslak belge, ön izleme ucu ve `computeCaseBalance` AYNI `rate_schedule`
 * satırını kullanır. Oran bulunamazsa bütün belge biçimleri aynı Türkçe hatayla durur; kayıt ve denetim izi kalmaz.
 *
 * Bütün dosyalar, kişiler ve tutarlar sentetiktir. Oran satırları kaynak tablodaki dönemlerle aynıdır (kanuni 31.07.2026,
 * avans 01.07.2025 / 01.01.2026); 2027 satırı BİLEREK yoktur.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('FAIZ-ORANI-TEK-KAYNAK DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const REJECTION_CODE = 'INTEREST_RATE_UNAVAILABLE';
/** Web ekranının üç düğmesinin gönderdiği gövdeler; web testi (taslak-belge-tek-govde) ekranı bu dosyayla karşılaştırır. */
const webDraftBodies = JSON.parse(readFileSync(join(__dirname, 'fixtures/web-taslak-govdeleri.json'), 'utf8')) as Record<string, { word: any; pdf: any; xml: any }>;
/** Faiz yazamayan eski UYAP XML ucu, faiz istenen dosyada hiç üretmez. */
const NO_INTEREST_XML = 'UYAP_TAKIP_TALEBI_FAIZ_FARKI';
const STORED_TEMPLATE = 'SABLON_FAIZ_BOLUMU_YAZILAMIYOR';
const SPLIT_PENDING = 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR';
const KINDS = ['takip-talebi', 'odeme-emri', 'icra-emri'] as const;

type RateKey = 'legal24' | 'legal31' | 'avans4425' | 'avans3975';

describeDb('Faiz oranı tek kaynak — belge = ekran = hesap motoru (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(600_000);
  let db: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  /** a: oranlı büro; b: oranı yüklenmemiş büro; c: büro kaydı olmayan kiracı. */
  const t = { a: `test-foran-a-${suffix}`, b: `test-foran-b-${suffix}`, c: `test-foran-c-${suffix}` };
  type T = keyof typeof t;
  const admin = {} as Record<T, string>;
  const office = {} as Record<T, string>;
  const parties = {} as Record<T, { debtorId: string; clientId: string; lawyerId: string; daireId: string }>;
  const rateIds = {} as Record<RateKey, string>;

  const http = () => request(app.getHttpServer());
  const get = (path: string, k: T = 'a') => http().get(path).set('x-test-user-id', admin[k]);
  const post = (path: string, body: object, k: T = 'a') => http().post(path).set('x-test-user-id', admin[k]).send(body);
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const jsonOf = (res: { body: unknown }): Record<string, any> =>
    Buffer.isBuffer(res.body) ? JSON.parse(res.body.toString('utf8')) : (res.body as Record<string, any>);

  const mkRate = async (interestType: string, annualRate: number, validFrom: string, validTo: string | null) =>
    (
      await sentetikOranYaz(db, {
        data: {
          ...SENTETIK_DOGRULAMA,
          tenantId: office.a, interestType, annualRate, validFrom: day(validFrom), validTo: validTo ? day(validTo) : SENTETIK_ORAN_SONU,
          source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: `foran-${suffix}-${interestType}-${validFrom}`,
        },
      })
    ).id;

  interface ItemInput {
    amount?: number;
    code?: string;
    ttk1530?: Record<string, unknown>;
    type?: string;
    rate?: number;
    /** Kaynağı yazılı oran çizelgesi (döviz alacağında zorunlu). */
    schedule?: Array<Record<string, unknown>>;
    start?: string;
    /** Kalemin vadesi. */
    due?: string;
    noInterest?: boolean;
    /** Başlangıç günü kayıtlı değil: dayanağı takip tarihi ('TAKIP') ya da hiç yok ('YOK'). */
    undated?: 'TAKIP' | 'YOK';
    itemType?: string;
    status?: string;
  }
  /** Kartın faiz türü ilk asıl alacağın türüyle uyumludur; çelişen kart belgeyi durdurur (soru 28-A). */
  const KART: Record<string, string> = { TICARI: 'TICARI', SABIT: 'SABIT', COMMERCIAL_AVANS_3095_2_2: 'TICARI', TTK_1530: 'TICARI', COMMERCIAL_FIXED: 'SABIT', CONTRACTUAL: 'SABIT', OZEL: 'SABIT' };
  let seq = 0;
  const mkCase = async (
    k: T,
    caseDate: string,
    items: ItemInput[],
    extra: Record<string, unknown> = {},
  ): Promise<string> => {
    seq += 1;
    const created = await db.case.create({
      data: {
        tenantId: t[k], fileNumber: `FORAN-${seq}-${suffix}`, executionOfficeId: parties[k].daireId, type: 'GENERAL_EXECUTION', currency: 'TRY',
        interestType: (extra.currency ? undefined : KART[String(items[0]?.code ?? items[0]?.type)]) ?? 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' },
        // Açılışın bugün yazdığı yüzdesiz açıklama: belgeleri birbirinden ayrıştırmamalı
        interestDescription: 'değişen oranlarda yasal faizi ile birlikte tahsili talebidir.',
        caseDate: day(caseDate), startDate: day(caseDate), ...extra,
      } as never,
    });
    if (extra.proceedingType === 'JUDGMENT_ENFORCEMENT') {
      await db.caseJudgment.create({ data: { tenantId: t[k], caseId: created.id, courtName: 'Sentetik 1. Asliye Hukuk Mahkemesi', caseNo: '2025/101', decisionNo: '2026/202', decisionDate: day('2026-01-20'), judgmentSummary: 'Sentetik hüküm özeti' } as never });
    }
    await db.caseClient.create({ data: { caseId: created.id, clientId: parties[k].clientId } as never });
    await db.caseLawyer.create({ data: { caseId: created.id, lawyerId: parties[k].lawyerId } as never });
    const { id: caseDebtorId } = await db.caseDebtor.create({ data: { caseId: created.id, debtorId: parties[k].debtorId, role: 'ASIL_BORCLU' } as never });
    await tebligliUcuncuKisi(db, t[k], created.id, caseDebtorId);
    for (const item of items) {
      const amount = item.amount ?? 36_500;
      await db.claimItem.create({
        data: {
          tenantId: t[k], caseId: created.id, itemType: item.itemType ?? 'PRINCIPAL', status: item.status ?? 'ACTIVE', originalAmount: amount, demandedAmount: amount, amount,
          currency: (extra.currency as string) ?? 'TRY', description: item.itemType ?? 'Asıl alacak', dueDate: item.due ? day(item.due) : undefined,
          ...(item.noInterest
            ? { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin[k], noInterestConfirmedAt: new Date() }
            : {
                interestType: item.type, interestTypeCode: item.code, interestRate: item.rate, interestRateSchedule: item.schedule, ttk1530Terms: item.ttk1530,
                interestStartDate: item.undated ? null : day(item.start ?? caseDate),
                interestStartDateProvenance: item.undated ? (item.undated === 'TAKIP' ? 'ENFORCEMENT_PROCEEDING_DATE' : null) : 'MANUAL_LAWYER_CONFIRMED',
                interestAccrualStatus: 'ACCRUES',
              }),
        } as never,
      });
    }
    return created.id;
  };

  const legal = (extra: ItemInput = {}): ItemInput => ({ type: 'YASAL', code: 'LEGAL_3095', ...extra });
  const avans = (extra: ItemInput = {}): ItemInput => ({ type: 'TICARI', code: 'COMMERCIAL_AVANS_3095_2_2', ...extra });

  /** Döviz alacağının oranı yazılı kaynağıyla kayıtlıdır; belge kur bilgisi olmadan üretilmez (H-05). Sentetik kur 40. */
  const USD_FAIZ: ItemInput = { code: 'CONTRACTUAL', rate: 9, schedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-08-15', validTo: null, annualRatePercent: 9, sourceReference: 'Sentetik sözleşme m.1' }] };
  const KUR = { fxRateType: 'EFEKTIF_SATIS', fxRate: 40, exchangeDate: day('2026-08-15'), fxRateSource: 'Sentetik kur listesi', fxTlEquivalent: 1_460_000 };

  const wordText = (buffer: Buffer): string =>
    new AdmZip(buffer).readAsText('word/document.xml').split(/<[^>]*>/).join('');
  const binary = (path: string, k: T = 'a') => get(path, k).responseType('blob');

  /** Bir dosyanın bütün takip talebi çıktıları (metin, Word, PDF, XML, UDF). */
  const outputs = async (caseId: string, k: T = 'a') => {
    const text = await get(`/template-engine/takip-talebi/case/${caseId}`, k);
    const word = await binary(`/template-engine/case/${caseId}/word?type=takip-talebi`, k);
    const pdf = await binary(`/template-engine/case/${caseId}/pdf?type=takip-talebi`, k);
    const xml = await binary(`/template-engine/case/${caseId}/xml?type=takip-talebi`, k);
    const udf = await get(`/template-engine/case/${caseId}/udf?type=takip-talebi`, k);
    // Belge durduysa durduran kod görünsün
    expect([text, word, pdf, xml, udf].map((res) => (res.status === 200 ? 200 : (jsonOf(res).code ?? jsonOf(res).message)))).toEqual([200, 200, 200, 200, 200]);
    const sections = udf.body.content.sections as Array<{ type: string; data: any }>;
    return {
      text: String(text.body.content),
      word: wordText(word.body as Buffer),
      pdf: extractPdfText(pdf.body as Buffer).text,
      xml: (xml.body as Buffer).toString('utf8'),
      udf: sections.find((s) => s.type === 'INTEREST')?.data.interestInfo as Record<string, any>,
    };
  };

  /** Sözleşme faizli kalem e-Takip yolunda, karşılaştırmadan önce kendi nedeniyle durur (UYAP kodu doğrulanmadı). */
  const YAZILAMAYAN_KALEM = 'UYAP_NUMERIC_INTEREST_PROJECTION_FAILED';

  /** Kalemlerin türü, oranı ya da başlangıcı farklı: takip talebi her tutarı kendi günü ve oranıyla yazar; UYAP uçları kendi nedeniyle kapalıdır (dışa aktarım nedenleri kodsuz listeler; GO-06H, 2). */
  const expectPerItem = async (caseId: string, bekleyen: DocumentTextKey | null, clause: string | string[], uyap: { xml: string; aktarim: string | undefined } = { xml: KAPI, aktarim: KAPI }) => {
    if (bekleyen) {
      const waiting = await get(`/template-engine/takip-talebi/case/${caseId}`);
      expect({ status: waiting.status, code: waiting.body.code, bekleyen: waiting.body.onayBekleyenMetinler?.map((row: { anahtar: string }) => row.anahtar) }).toEqual({ status: 400, code: 'FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: [bekleyen] });
      await metinOnayla(db, t.a, admin.a, bekleyen);
    }
    const claim = await get(`/template-engine/takip-talebi/case/${caseId}`);
    const uyapKodlari = () => Promise.all([`/uyap/xml/case/${caseId}`, `/uyap-export/download/${caseId}`].map(async (path) => { const res = await get(path); return [res.status, res.body.code ?? res.body.error]; }));
    const codes = await uyapKodlari();
    await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
    if (bekleyen) expect((await uyapKodlari())[0]).toEqual([400, uyap.xml === KAPI ? 'FAIZ_METNI_ONAY_BEKLIYOR' : uyap.xml]); // onaysız metin UYAP dosyasını da durdurur (S43)
    expect({ status: claim.status, code: claim.body.code }).toEqual({ status: 200, code: undefined });
    for (const part of [clause].flat()) expect(claim.body.content).toContain(part);
    expect(codes).toEqual([[400, uyap.xml], [400, uyap.aktarim]]);
  };

  /** Hesap motorunun, dosya için `onDate` gününde kullandığı oran satırı. */
  const engineRate = async (caseId: string, onDate: string, asOf: string, k: T = 'a'): Promise<{ rate: number; rateId: string }> => {
    const res = await get(`/interest-engine/case/${caseId}/balance?asOfDate=${asOf}`, k);
    expect(res.status).toBe(200);
    const segments = res.body.currencyResults[0].result.segments as Array<{ periodStart: string; periodEnd: string; rate: number; rateId: string }>;
    const hit = segments.find((s) => s.periodStart <= onDate && onDate < s.periodEnd);
    expect(hit).toBeDefined();
    return { rate: hit!.rate, rateId: hit!.rateId };
  };

  const counts = async (k: T) => ({
    audits: await db.auditLog.count({ where: { tenantId: t[k] } }),
    artifacts: await db.documentArtifact.count({ where: { tenantId: t[k] } }),
    claimItems: await db.claimItem.count({ where: { tenantId: t[k] } }),
    rates: await db.rateSchedule.count({ where: { tenantId: office[k] ?? '-' } }),
  });

  /** Dosya kaydından belge üreten bütün yollar (dilekçeler hariç: faiz oranı basmazlar). */
  const officialPaths = (caseId: string): Array<['GET' | 'POST', string]> => [
    ...KINDS.flatMap((kind): Array<['GET' | 'POST', string]> => [
      ['GET', `/template-engine/${kind}/case/${caseId}`],
      ...(['pdf', 'word', 'xml', 'udf'] as const).map((f): ['GET', string] => ['GET', `/template-engine/case/${caseId}/${f}?type=${kind}`]),
      ['GET', `/template-engine/case/${caseId}/udf/download?type=${kind}`],
      ...(['docx', 'pdf', 'xml'] as const).map((f): ['POST', string] => ['POST', `/template-engine/cases/${caseId}/documents/${f}?type=${kind}`]),
    ]),
    ['GET', `/pdf/takip-talebi/${caseId}`],
  ];

  async function expectEveryPathStops(caseId: string, k: T, reason: string, messagePart: string, onlyDue = false) {
    const before = await counts(k);
    const messages = new Set<string>();
    const paths = officialPaths(caseId);
    expect(paths).toHaveLength(28);
    for (const [method, path] of paths) {
      const res = await (method === 'GET' ? get(path, k) : post(path, {}, k)).responseType('blob');
      const body = jsonOf(res);
      // İlamsız dosyada icra emri, oran aranmadan önce ilam bilgisi eksik diye durur
      const beklenen = path.includes('icra-emri') ? { code: 'ILAM_BILGISI_EKSIK', reason: undefined } : { code: REJECTION_CODE, reason };
      expect({ path, status: res.status, code: body.code, reason: body.reason }).toEqual({ path, status: 400, ...beklenen });
      expect(res.headers['content-type']).toMatch(/application\/json/);
      if (path.includes('icra-emri')) continue;
      messages.add(body.message);
    }
    expect(messages.size).toBe(1); // biçimden bağımsız TEK metin
    const [message] = [...messages];
    expect(message).toContain('Belge üretilmedi');
    expect(message).toContain(messagePart);

    // İki UYAP çıktısı da aynı kod, neden ve iletiyle durur (owner 25.12.2026, 4. madde)
    for (const path of [`/uyap/xml/case/${caseId}`, `/uyap/xml/case/${caseId}/download`]) {
      const res = await get(path, k);
      // Alacak kalemi kaydı olmayan eski dosyada e-Takip XML, oran aranmadan "alacak yok" diye durur
      const body = onlyDue ? { code: 'ALACAK_KALEMI_YOK' } : { code: REJECTION_CODE, reason, message };
      expect({ path, status: res.status, body: res.body }).toMatchObject({ path, status: 400, body });
    }
    const stopped = { code: REJECTION_CODE, reason, errors: expect.arrayContaining([message, KAPI_ILETISI]) }; // yalnız eski kayıtlı dosyada kalemin eksik günü de ayrıca söylenir
    expect((await get(`/uyap-export/validate/${caseId}`, k)).body).toMatchObject({ isValid: false, ...stopped });
    const single = await post('/uyap-export/single', { caseId }, k);
    expect(single.body).toMatchObject({ success: false, ...stopped });
    expect(single.body.xml).toBeUndefined();
    const download = await get(`/uyap-export/download/${caseId}`, k);
    expect({ status: download.status, body: download.body }).toMatchObject({ status: 400, body: { ...stopped, message: expect.stringContaining(message) } });
    const batch = await post('/uyap-export/batch/download', { caseIds: [caseId] }, k);
    expect({ status: batch.status, body: batch.body }).toMatchObject({ status: 400, body: { code: REJECTION_CODE, reason, message: expect.stringContaining(message) } });
    expect(await counts(k)).toEqual(before); // denetim izi, artefakt, kayıt yan etkisi yok
  }

  const draft = (interestInfo: Record<string, unknown>, filingDate: string, currency = 'TRY') => ({
    fileNumber: '2026/TASLAK', filingDate, executionOffice: { name: 'Sentetik İcra Dairesi', city: 'Ankara' },
    creditors: [{ clientId: parties.a.clientId, type: 'INDIVIDUAL', name: 'Sentetik Alacaklı' }],
    lawyers: [{ name: 'Sentetik Vekil', barNumber: '1', barCity: 'Ankara' }],
    debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu' }],
    claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 1000, currency }],
    totals: { principal: 1000, interest: 0, fees: 0, total: 1000, currency },
    interestInfo, caseType: 'ILAMSIZ', subCategory: 'GENEL', executionPath: 'HACIZ',
  });
  const DRAFT_PATHS = ['takip-talebi', 'takip-talebi/preview', 'takip-talebi/download', 'odeme-emri', 'icra-emri', 'takip-talebi/udf', 'takip-talebi/pdf', 'takip-talebi/word', 'takip-talebi/xml'];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, InterestEngineModule, TemplateEngineModule, PdfModule, ReportModule, DocumentModule, UyapModule, UyapExportModule]);
    for (const k of ['a', 'b', 'c'] as const) {
      const tenantId = t[k];
      await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
      if (k !== 'c') office[k] = (await db.office.create({ data: { tenantId, name: `FORAN ofis ${k}` } })).id;
      admin[k] = (await db.user.create({ data: { tenantId, email: `foran-${k}-${suffix}@example.test`, name: 'FORAN', surname: k, role: 'ADMIN' } })).id;
      await metinOnayla(db, tenantId, admin[k], ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
      parties[k] = {
        debtorId: (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu A.Ş.' } as never })).id,
        clientId: (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik Alacaklı', firstName: 'Sentetik', lastName: 'Alacaklı', address: 'Sentetik Cadde No:7', city: 'İzmir' } as never })).id,
        lawyerId: (await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: 'Vekil', barNumber: '1', barCity: 'Ankara', address: 'Büro Adresi 1' } as never })).id,
        daireId: (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' } as never })).id, // alacak haczi talebinin muhatabı
      };
      await db.debtorAddress.create({ data: { debtorId: parties[k].debtorId, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
      await grantClientFinance(db, tenantId, admin[k], parties[k].clientId);
    }
    rateIds.legal24 = await mkRate('LEGAL_3095', 0.24, '2024-06-01', '2026-07-30');
    rateIds.legal31 = await mkRate('LEGAL_3095', 0.31, '2026-07-31', '2026-12-31');
    rateIds.avans4425 = await mkRate('COMMERCIAL_AVANS_3095_2_2', 0.4425, '2025-07-01', '2025-12-31');
    rateIds.avans3975 = await mkRate('COMMERCIAL_AVANS_3095_2_2', 0.3975, '2026-01-01', '2026-12-31');
  });

  afterAll(async () => {
    await app?.close();
    if (db) {
      const tenantIds = Object.values(t);
      await db.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
      await db.rateSchedule.deleteMany({ where: { tenantId: { in: Object.values(office) } } }).catch(() => undefined);
      await db.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(() => undefined);
      await db.$disconnect();
    }
  });

  describe('aynı dosya: belge oranı ve kaynağı hesap motoruyla birebir aynı', () => {
    it.each<[string, () => ItemInput, string, string, RateKey, number, string, string]>([
      ['7589 öncesi son gün — kanuni', legal, '2026-07-30', '2026-09-30', 'legal24', 24, '%24,00', 'YASAL'],
      ['7589 yürürlük günü — kanuni', legal, '2026-07-31', '2026-09-30', 'legal31', 31, '%31,00', 'YASAL'],
      ['yıl sonu — avans', avans, '2025-12-31', '2026-02-28', 'avans4425', 44.25, '%44,25', 'TİCARİ'],
      ['yıl başı — avans', avans, '2026-01-01', '2026-02-28', 'avans3975', 39.75, '%39,75', 'TİCARİ'],
    ])('%s', async (_name, item, caseDate, asOf, rateKey, percent, printed, label) => {
      const caseId = await mkCase('a', caseDate, [item()]);
      const doc = await outputs(caseId);
      const engine = await engineRate(caseId, caseDate, asOf);

      // Hesap motoru
      expect(engine.rateId).toBe(rateIds[rateKey]);
      expect(engine.rate * 100).toBeCloseTo(percent, 8);
      // Yapısal çıktılar: oran + kaynak satır
      expect(doc.udf).toMatchObject({ rate: percent, rateId: engine.rateId, rateDate: caseDate, variableRate: true });
      expect(doc.xml).toContain(`<Rate>${percent}</Rate>`);
      expect(doc.xml).toContain(`<RateId>${engine.rateId}</RateId>`);
      // Metin çıktıları: aynı cümle
      const phrase = `(YILLIK ${printed} (${label}) değişen oranlarda) faizi ile`;
      expect(doc.text).toContain(phrase);
      expect(doc.word).toContain(phrase);
      expect(doc.pdf).toContain(stripWhitespace(phrase));
      // Ekran (form ön izlemesi): aynı günün oranı
      const next = new Date(day(caseDate).getTime() + 86_400_000).toISOString().slice(0, 10);
      const interestType = label === 'YASAL' ? 'LEGAL_3095' : 'COMMERCIAL_AVANS_3095_2_2';
      const preview = await post('/interest-engine/preview', { principalAmount: 36_500, interestType, startDate: caseDate, endDate: next });
      expect(preview.body).toMatchObject({ success: true, data: { currentRate: percent } });
      expect(preview.body.data.estimatedInterest).toBeCloseTo(percent, 2); // 36.500 × oran × 1/365
    });

    it('dönem ortasında değişen oran: belge takip gününün oranını, motor ve ekran iki dönemi ayrı kullanır', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal()]);
      const doc = await outputs(caseId);
      expect(doc.udf).toMatchObject({ rate: 24, rateId: rateIds.legal24 });
      expect(await engineRate(caseId, '2026-07-30', '2026-09-30')).toEqual({ rate: 0.24, rateId: rateIds.legal24 });
      expect(await engineRate(caseId, '2026-07-31', '2026-09-30')).toEqual({ rate: 0.31, rateId: rateIds.legal31 });

      const balance = await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-30`);
      const preview = await post('/interest-engine/preview', { principalAmount: 36_500, interestType: 'LEGAL_3095', startDate: '2026-07-01', endDate: '2026-09-30' });
      expect(preview.body.success).toBe(true);
      // 30 gün × %24 + 61 gün × %31, matrah 36.500 → 720 + 1.891
      expect(preview.body.data.estimatedInterest).toBeCloseTo(2_611, 2);
      expect(preview.body.data.estimatedInterest).toBeCloseTo(balance.body.currencyResults[0].result.totalInterest, 2);
    });

    it('açıkça yazılmış sözleşme oranı korunur: merkezî oranla ezilmez, "değişen oranlarda" denmez', async () => {
      const caseId = await mkCase('a', '2026-08-15', [{ code: 'CONTRACTUAL', rate: 36.5 }]);
      const doc = await outputs(caseId);
      expect(doc.udf).toMatchObject({ rate: 36.5, variableRate: false });
      expect(doc.udf.rateId).toBeUndefined();
      expect(doc.xml).toContain('<Rate>36.5</Rate>');
      const phrase = '(YILLIK %36,50 (SÖZLEŞME) sabit oranda) faizi ile';
      expect(doc.text).toContain(phrase);
      expect(doc.word).toContain(phrase);
      expect(doc.pdf).toContain(stripWhitespace(phrase));
      expect((await engineRate(caseId, '2026-08-15', '2026-09-30')).rate).toBeCloseTo(0.365, 10);
    });

    it('oranı farklı iki asıl alacak: tek oran uydurulmaz, her tutar kendi oranıyla yazılır', async () => {
      const caseId = await mkCase('a', '2026-08-15', [legal({ amount: 10_000 }), { amount: 5_000, code: 'CONTRACTUAL', rate: 36.5 }]);
      await expectPerItem(caseId, 'FAIZ_KALEM_KALEM', ['1) 10.000,00 TL (Asıl alacak) için takip tarihinden itibaren YILLIK %31,00 (YASAL) değişen oranlarda faiz; 2) 5.000,00 TL (Asıl alacak) için takip tarihinden itibaren YILLIK %36,50 (SÖZLEŞME) sabit oranda faiz.'], { xml: YAZILAMAYAN_KALEM, aktarim: undefined });
    });

    it('oranı da günü de farklı, tutarları eşit kalemler: aynı cümleyi yazan ödeme ve icra emri de takip talebi gibi durur', async () => {
      const items = [legal({ amount: 10_000 }), { amount: 10_000, code: 'CONTRACTUAL', rate: 36.5, start: '2026-09-01' }];
      const [ilamsiz, ilamli] = [await mkCase('a', '2026-08-15', items), await mkCase('a', '2026-08-15', items, { proceedingType: 'JUDGMENT_ENFORCEMENT' })];
      const paths = [
        `/template-engine/takip-talebi/case/${ilamsiz}`, `/template-engine/odeme-emri/case/${ilamsiz}`, `/template-engine/case/${ilamsiz}/pdf?type=odeme-emri`, `/documents/case/${ilamsiz}/payment-order`,
        `/template-engine/takip-talebi/case/${ilamli}`, `/template-engine/icra-emri/case/${ilamli}`, `/template-engine/case/${ilamli}/word?type=icra-emri`,
      ];
      const results = [];
      for (const path of paths) {
        const res = await get(path).responseType('blob');
        results.push([path, res.status, res.status === 200 ? null : jsonOf(res).code]);
      }
      expect(results).toEqual(paths.map((path) => [path, 400, 'FARKLI_FAIZLER_KARSILASTIRILAMIYOR']));
    });

    it.each([
      ['başlangıç tarihi takip tarihinden farklı', { startDate: day('2026-08-15') }],
      ['başlangıç tarihi boş (önceden bugünün oranına düşüyordu)', { startDate: null }],
    ])('takip tarihi hesap motoruyla aynı alandan (caseDate) okunur — %s', async (_name, extra) => {
      const caseId = await mkCase('a', '2026-07-30', [legal()], extra);
      const doc = await outputs(caseId);
      const engine = await engineRate(caseId, '2026-07-30', '2026-09-30');
      expect(engine).toEqual({ rate: 0.24, rateId: rateIds.legal24 });
      expect(doc.udf).toMatchObject({ rate: 24, rateId: engine.rateId, rateDate: '2026-07-30' });
      expect(doc.xml).toContain('<FilingDate>2026-07-30</FilingDate>');
      expect(doc.text).toContain('30.07.2026');
      expect(doc.text).not.toContain('15.08.2026');
    });

    it('takip tarihi saatli yazılmışsa Türkiye günü geçerlidir: 7589 yürürlük günü 01:00 açılan dosya %31', async () => {
      const caseId = await mkCase('a', '2026-07-31', [legal()], { caseDate: new Date('2026-07-30T22:00:00.000Z') });
      const doc = await outputs(caseId);
      expect(doc.udf).toMatchObject({ rate: 31, rateId: rateIds.legal31, rateDate: '2026-07-31' });
      expect(doc.xml).toContain('<FilingDate>2026-07-31</FilingDate>');
      expect(doc.text).toContain('31.07.2026');
      // Hesap motoru takip öncesi / sonrası ayrımını aynı günden yapar
      const balance = await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-30`);
      expect(balance.body.currencyResults[0].result.preEnforcementInterest).toBe(0);
      expect((await get(`/cases/${caseId}/calculation-summary?date=2026-09-30`)).body.takipTarihi).toBe('2026-07-31');
    });

    it('yılbaşı gecesi açılan dosya yeni yılın dosyasıdır: oran yoksa belge durur', async () => {
      const caseId = await mkCase('a', '2027-01-01', [legal()], { caseDate: new Date('2026-12-31T22:00:00.000Z') });
      await expectEveryPathStops(caseId, 'a', 'RATE_NOT_FOUND', '01.01.2027');
    });

    it('döviz alacağının ödeme talebi cümlesi XML çıktısında da yer alır', async () => {
      const statement = "Alacağın fiili ödeme günündeki TCMB efektif satış kuru üzerinden TL karşılığının tahsili & faizi talep edilir.";
      const caseId = await mkCase('a', '2026-08-15', [USD_FAIZ], { currency: 'USD', interestDescription: statement, fxClaimForm: 'FIILI_ODEME_KURU', ...KUR });
      const doc = await outputs(caseId);
      for (const body of [doc.text, doc.word.replace(/&amp;/g, '&')]) expect(body).toContain(statement);
      // PDF metin çıkarıcısı "fi" bitişik harfini ve & işaretini çözemez; cümlenin geri kalanı aranır
      expect(doc.pdf).toContain(stripWhitespace('TCMB efektif satış kuru üzerinden TL karşılığının tahsili'));
      expect(doc.xml).toContain(`<Statement>${statement.replace(/&/g, '&amp;')}</Statement>`);
      expect((await outputs(await mkCase('a', '2026-08-15', [legal()]))).xml).not.toContain('<Statement>');
    });

    it('oran satırı sonradan eklenince belge ve hesap motoru aynı anda aynı satırı görür (süreç içi eski sonuç yok)', async () => {
      const caseId = await mkCase('a', '2026-08-15', [{ code: 'TTK_1530', ttk1530: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2026-08-14', sourceReference: 'Sentetik sözleşme m.3' } }]);
      const before = await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-30`);
      expect(before.body.currencyResults[0].result).toBeNull(); // oran yok: hesap durur
      const rateId = await mkRate('TTK_1530', 0.43, '2026-01-01', '2026-12-31');
      try {
        expect((await outputs(caseId)).udf).toMatchObject({ rate: 43, rateId });
        expect(await engineRate(caseId, '2026-08-15', '2026-09-30')).toEqual({ rate: 0.43, rateId });
      } finally {
        await db.rateSchedule.delete({ where: { id: rateId } });
      }
    });
  });

  describe('alacak kalemi kaydı olmayan eski dosya (yalnız dosya kalemi / Due)', () => {
    const mkDueCase = async (caseDate: string, dues: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
      const caseId = await mkCase('a', caseDate, [], { interestType: KART[String(dues[0]?.interestTypeCode ?? dues[0]?.interestType)] ?? 'YASAL', ...extra });
      for (const due of dues) {
        await db.due.create({ data: { caseId, type: 'PRINCIPAL', amount: 36_500, dueDate: day(caseDate), ...due } as never });
      }
      return caseId;
    };

    it.each([
      ['zengin faiz kodu', { interestTypeCode: 'CONTRACTUAL', interestRate: 36.5 }],
      ['eski ad (OZEL)', { interestType: 'OZEL', interestRate: 36.5 }],
    ])('yazılı sözleşme oranı belgeye basılır, dosya düzeyi yasal faize düşülmez — %s', async (_name, due) => {
      const doc = await outputs(await mkDueCase('2026-08-15', [due]));
      expect(doc.udf).toMatchObject({ rate: 36.5, variableRate: false });
      const phrase = '(YILLIK %36,50 (SÖZLEŞME) sabit oranda) faizi ile';
      expect(doc.text).toContain(phrase);
      expect(doc.word).toContain(phrase);
      expect(doc.pdf).toContain(stripWhitespace(phrase));
    });

    // Soru 13-A: işlemiş faiz ayrı kalemdir. Kalem kaydı olmayan dosyada tutarı motor hesaplamaz: kalem girilene kadar belge durur (B)
    it.each<[string, Record<string, unknown>]>([
      ['faiz başlangıcı vadeden farklı', { interestStartDate: day('2026-02-10') }],
      ['faiz başlangıcı vadeyle aynı', { interestStartDate: day('2026-01-15') }],
      ['faiz başlangıcı yazılmamış', {}],
    ])('kambiyo senet dosyasında takip öncesi faizin tutarı yazılı değilse belge durur, işlemiş faiz girilince takip gününden ister — %s', async (_name, due) => {
      const caseId = await mkDueCase('2026-07-01', [{ interestTypeCode: 'CONTRACTUAL', interestRate: 36.5, dueDate: day('2026-01-15'), ...due }], { type: 'BOND', proceedingType: 'CAMBIO' });
      const yollar = [`/template-engine/takip-talebi/case/${caseId}`, ...['word', 'pdf', 'xml', 'udf'].map((format) => `/template-engine/case/${caseId}/${format}?type=takip-talebi`), `/template-engine/odeme-emri/case/${caseId}`, `/documents/case/${caseId}/payment-order`];
      for (const yol of yollar) expect({ yol, code: jsonOf(await binary(yol)).code }).toEqual({ yol, code: 'ISLEMIS_FAIZ_KALEMI_GEREKLI' });
      await db.due.create({ data: { caseId, type: 'INTEREST', amount: 777.43, currency: 'TRY', description: 'İşlemiş faiz', dueDate: day('2026-07-01') } as never });
      const doc = await outputs(caseId);
      const phrase = ' ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK';
      for (const body of [doc.text, doc.word]) for (const part of [phrase, '777,43 TL']) expect(body).toContain(part);
      expect(doc.pdf).toContain(stripWhitespace(phrase));
      expect(doc.xml).not.toContain('<StartsFrom>');
    });

    it('kalem türü yazılı değilse dosya düzeyi faiz türü kullanılır; türleri farklı kalemler karşılaştırılamaz, belge durur', async () => {
      expect((await outputs(await mkDueCase('2026-08-15', [{ amount: 10_000 }]))).udf).toMatchObject({ rate: 31, rateId: rateIds.legal31 });
      const caseId = await mkDueCase('2026-08-15', [{ amount: 10_000 }, { amount: 5_000, interestTypeCode: 'CONTRACTUAL', interestRate: 36.5 }]);
      const bekleyen = await get(`/template-engine/takip-talebi/case/${caseId}`);
      expect([bekleyen.status, bekleyen.body.code]).toEqual([400, 'FAIZ_METNI_ONAY_BEKLIYOR']);
      await metinOnayla(db, t.a, admin.a, 'FAIZ_KALEM_KALEM');
      const res = await get(`/template-engine/takip-talebi/case/${caseId}`);
      await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
      expect(res.status).toBe(200); // her tutar kendi oranıyla (GO-06H, 2; soru 19-A)
      for (const part of ['1) 10.000,00 TL (', 'YILLIK %31,00 (YASAL) değişen oranlarda faiz; 2) 5.000,00 TL (', 'YILLIK %36,50 (SÖZLEŞME) sabit oranda faiz.']) expect(res.body.content).toContain(part);
    });

    it('sözleşme faizi seçilmiş ama oran yazılmamışsa ya da tür desteklenmiyorsa belge durur', async () => {
      await expectEveryPathStops(await mkDueCase('2026-08-15', [{ interestType: 'OZEL' }]), 'a', 'FIXED_RATE_REQUIRED', 'oran yazılmamış', true);
      await expectEveryPathStops(await mkDueCase('2026-08-15', [{ interestType: 'YOKSUN' }]), 'a', 'UNSUPPORTED_INTEREST_TYPE', 'YOKSUN', true);
    });

    it('üzerinde faiz işlemeyen kalem için faiz istenmez', async () => {
      const doc = await outputs(await mkDueCase('2026-08-15', [{ accruesInterest: false }]));
      expect(doc.udf).toBeUndefined(); // faiz bölümü hiç yazılmaz
      expect(doc.text).not.toMatch(/YILLIK/);
    });
  });

  describe('dosya borç raporu ve faiz raporu', () => {
    it('faiz hesap motorunun sonucudur; dosyadaki eski oran alanı kullanılmaz', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal()], { principalAmount: 36_500, interestRate: 9, interestStartDate: day('2026-07-01') });
      const balance = await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-30`);
      const total = balance.body.currencyResults[0].result.totalInterest;
      expect(total).toBeCloseTo(2_611, 2); // 30 gün × %24 + 61 gün × %31

      const debt = await get(`/reports/case-debt/${caseId}?calculationDate=2026-09-30`);
      expect(debt.body.data.claimDetails).toMatchObject({ interestAmount: total, interestType: 'LEGAL_3095', totalClaim: 39_111 });
      expect(debt.body.data.balance).toMatchObject({ remainingDebt: 39_111, remainingInterest: total });
      const interest = await get(`/reports/interest/${caseId}?endDate=2026-09-30`);
      expect(interest.body.data.summary).toMatchObject({ totalDays: 91, totalInterest: total });
      expect(interest.body.data.periods.map((p: any) => [p.startDate, p.rate])).toEqual([['2026-07-01', 24], ['2026-07-31', 31]]);
    });

    it.each([
      ['takip tarihinden önce', '2026-06-15'],
      ['takip günü', '2026-07-01'],
    ])('hesap günü faiz başlangıcından sonra değilse faiz bilinen sıfırdır, toplam anaparadır — %s', async (_name, asOf) => {
      const caseId = await mkCase('a', '2026-07-01', [legal(), { amount: 1_000, code: 'CONTRACTUAL', rate: 36.5, start: '2026-07-01' }], { principalAmount: 37_500 });
      const balance = await get(`/interest-engine/case/${caseId}/balance?asOfDate=${asOf}`);
      expect(balance.status).toBe(200);
      const debt = await get(`/reports/case-debt/${caseId}?calculationDate=${asOf}`);
      expect(debt.body.data.claimDetails).toMatchObject({ interestAmount: 0, totalClaim: 37_500 });
      expect(debt.body.data.claimDetails.interestUnavailableReason).toBeUndefined();
      expect(debt.body.data.balance.remainingDebt).toBe(37_500);
    });

    it('faizi henüz başlamamış alacakta gerçek faiz türü yazılır, "faiz yok" denmez; tutar 0 kalır', async () => {
      const interestOf = async (caseId: string) => (await get(`/reports/interest/${caseId}?endDate=2026-06-15`)).body.data.interestDetails;
      expect(await interestOf(await mkCase('a', '2026-07-01', [legal()]))).toMatchObject({ type: 'LEGAL_3095', calculatedAmount: 0 });
      expect(await interestOf(await mkCase('a', '2026-07-01', [legal(), avans()]))).toMatchObject({ type: 'KARMA', calculatedAmount: 0 });
      expect(await interestOf(await mkCase('a', '2026-07-01', [{ noInterest: true }]))).toMatchObject({ type: 'NO_INTEREST', calculatedAmount: 0 });
    });

    it('kalemlerden yalnız birinin faizi başlamışsa yalnız o kalemin faizi yazılır', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal(), { amount: 1_000, code: 'CONTRACTUAL', rate: 36.5, start: '2026-08-01' }]);
      const debt = await get(`/reports/case-debt/${caseId}?calculationDate=2026-07-15`);
      expect(debt.body.data.claimDetails).toMatchObject({ interestAmount: 336 }); // 14 gün × 24 TL; başlamamış kalem 0 gün
    });

    it('faiz işleyen ve faiz istenmeyen asıl alacak birlikteyse faiz yalnız işleyen kalemden yazılır', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal(), { amount: 1_000, noInterest: true }]);
      const debt = await get(`/reports/case-debt/${caseId}?calculationDate=2026-09-30`);
      expect(debt.body.data.claimDetails).toMatchObject({ interestAmount: 2_611 }); // 30 gün × 24 TL + 61 gün × 31 TL
    });

    it('oran yoksa faiz ve ona dayanan toplam yazılmaz (0 değil null)', async () => {
      const caseId = await mkCase('a', '2026-12-01', [legal()], { principalAmount: 36_500, interestRate: 9, interestStartDate: day('2026-12-01') });
      const debt = await get(`/reports/case-debt/${caseId}?calculationDate=2027-01-15`);
      expect(debt.status).toBe(200);
      expect(debt.body.data.claimDetails).toMatchObject({ interestAmount: null, totalClaim: null, interestUnavailableReason: expect.stringContaining('oran tablosunda oran yok') });
      expect(debt.body.data.balance.remainingDebt).toBeNull();
      const interest = await get(`/reports/interest/${caseId}?endDate=2027-01-15`);
      expect(interest.body.data.interestDetails).toMatchObject({ calculatedAmount: null, rate: null });
    });
  });

  describe('dosya belgeleri (/documents): işlemiş faiz ve toplam', () => {
    const LETTERS = ['seizure-notice', 'sale-request', 'ihbarname-89-1', 'ihbarname-89-2', 'ihbarname-89-3', 'alacak-haczi-talebi'];
    const letter = (caseId: string, name: string, k: T = 'a', extra: object = {}) => post(`/documents/case/${caseId}/${name}`, {
      targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' }, assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' }, name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres', firstIhbarnameDate: '2026-01-01', secondIhbarnameDate: '2026-01-15',
      externalOffice: 'Sentetik Daire', externalCaseNo: '2026/1', counterpartyName: 'Sentetik', claimAmount: 1, thirdPartyId: ucuncuKisiNo(caseId), ...extra,
    }, k);

    /** Kendisine faiz işlemeyen kayıtlı kalem (işlemiş faiz, masraf). */
    const recorded = (itemType: string, amount: number, extra: ItemInput = {}): ItemInput => ({ itemType, amount, noInterest: true, ...extra });
    const documentText = (res: { text?: string; body: unknown }): string => (Buffer.isBuffer(res.body) ? readableDocumentText(res.body) : String(res.text));
    const tl = (n: number) => n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const daysFrom = (from: string) => (Date.parse(turkeyToday()) - Date.parse(from)) / 86_400_000;
    const tag = (xml: string, name: string) => Number(new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]);

    it('aynı dosya: takip talebi, iki ödeme emri ve iki UYAP XML aynı işlemiş faizi ve toplamı taşır (İİK 60/1)', async () => {
      // Takip 01.07.2026; belgeler bugün üretilir. Takipten sonra işleyen faiz hiçbirine girmez. İptal edilen kalem de girmez.
      const caseId = await mkCase('a', '2026-07-01', [
        legal(), recorded('INTEREST', 5_000), recorded('INTEREST', 900, { status: 'CANCELLED' }),
      ], { principalAmount: 36_500 });
      const expected = { principal: 36_500, interest: 5_000, expenses: 0, total: 41_500 };

      const claim = (await binary(`/template-engine/case/${caseId}/xml?type=takip-talebi`)).body.toString('utf8') as string;
      expect({ principal: tag(claim, 'Principal'), interest: tag(claim, 'Interest'), expenses: tag(claim, 'Fees'), total: tag(claim, 'Total') }).toEqual(expected);
      const order = String((await get(`/template-engine/odeme-emri/case/${caseId}`)).body.content);
      expect(order).toMatch(new RegExp(`TOPLAM\\s*: ${tl(41_500).replace(/[\\.]/g, '\\$&')}`));

      const pdf = documentText(await binary(`/documents/case/${caseId}/payment-order`));
      for (const amount of [36_500, 5_000, 41_500]) expect(pdf).toContain(tl(amount));
      expect((await get(`/documents/case/${caseId}/uyap-xml`)).body).toMatchObject({ code: NO_INTEREST_XML });

      const eTakip = await eTakipXml(app, caseId, t.a, admin.a);
      const items = [...eTakip.matchAll(/alacakKalemTutar="([^"]*)"[^>]* aciklama="([^"]*)"/g)].map((m) => [m[2], Number(m[1])] as [string, number]);
      expect(items.filter(([name]) => name === 'INTEREST').map(([, amount]) => amount)).toEqual([5_000]);
      expect(items.reduce((sum, [, amount]) => sum + amount, 0)).toBe(41_500);

      expect((await get(`/documents/case/${caseId}/preview-data`)).body.amounts).toMatchObject({ ...expected, interestUntil: '2026-07-01' });

      // Faizsiz masraf kalemi eklenince ayrı talep cümlesi onay bekler; belge de UYAP dosyası da durur (soru 53-A)
      const mixed = await mkCase('a', '2026-07-01', [legal(), recorded('EXPENSE', 250)]);
      expect((await get(`/template-engine/takip-talebi/case/${mixed}`)).body).toMatchObject({ code: SPLIT_PENDING });
      expect((await get(`/uyap-export/validate/${mixed}`)).body).toMatchObject({ isValid: false, errors: [expect.stringContaining('henüz onaylanmadığı'), KAPI_ILETISI] });
    });

    it('işlemiş faiz talep edilmemişse ödeme emri takipten sonraki faizi yazmaz; kayıtlı dosya kalemi değil alacak kalemi okunur', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal()], { principalAmount: 36_500, interestRate: 9 });
      await db.due.create({ data: { caseId, type: 'INTEREST', amount: 250, currency: 'TRY', dueDate: day('2026-07-01') } as never });
      // Kalemi olmayan kayıtlı faiz satırı belgeden söylenmeden düşmez: belge durur, ön izleme eksiği yazar
      expect((await get(`/template-engine/case/${caseId}/xml?type=takip-talebi`)).body).toMatchObject({ code: 'ALACAK_SATIRI_BELGEYE_GIRMIYOR' });
      expect((await get(`/documents/case/${caseId}/preview-data`)).body).toMatchObject({
        amounts: { principal: 36_500, interest: 0, total: 36_500 }, amountsWarning: expect.stringContaining('(1 satır)'),
      });
      await db.due.deleteMany({ where: { caseId } });
      const claim = (await binary(`/template-engine/case/${caseId}/xml?type=takip-talebi`)).body.toString('utf8') as string;
      expect([tag(claim, 'Interest'), tag(claim, 'Total')]).toEqual([0, 36_500]);
    });

    it('haciz müzekkeresi ve 89 ihbarnameleri belge gününe kadar: talep edilen işlemiş faiz + takipten sonra işleyen', async () => {
      // 36.500 TL × %36,5: günde 36,50 TL. Faiz takipten 10 gün önce başlar; o 10 günün karşılığı talepteki 400 TL'dir
      const item = { code: 'CONTRACTUAL', rate: 36.5, start: '2024-12-22' };
      const claimed = await mkCase('a', '2025-01-01', [item, recorded('INTEREST', 400), recorded('POST_INTEREST', 70)], { principalAmount: 36_500 });
      const order = await mkCase('a', '2025-01-01', [item, recorded('INTEREST', 400)], { principalAmount: 36_500 });
      const plain = await mkCase('a', '2025-01-01', [item], { principalAmount: 36_500 });
      const waived = await mkCase('a', '2025-01-01', [item, recorded('INTEREST', 365, { status: 'WAIVED' })], { principalAmount: 36_500 });
      const cancelled = await mkCase('a', '2025-01-01', [item, recorded('INTEREST', 365, { status: 'CANCELLED' })], { principalAmount: 36_500 });
      for (const name of LETTERS) {
        const withClaim = documentText(await letter(claimed, name));
        expect({ name, found: withClaim.includes(tl(36_500 + 400 + 36.5 * daysFrom('2025-01-01'))) }).toEqual({ name, found: true });
        // İşlemiş faiz kaydı yoksa faiz avukatın onayladığı başlangıç gününden yazılır (faiz talimatı §3B)
        expect({ name, found: documentText(await letter(plain, name)).includes(tl(36_500 + 36.5 * daysFrom('2024-12-22'))) }).toEqual({ name, found: true });
        // Kayıtlı takip sonrası faiz (70 TL) motorun faizine eklenmez. Vazgeçilmiş takip öncesi faiz belgeye girmez
        for (const caseId of [waived, cancelled]) {
          expect({ name, found: documentText(await letter(caseId, name)).includes(tl(36_500 + 36.5 * daysFrom('2025-01-01'))) }).toEqual({ name, found: true });
        }
      }
      // Ödeme emri takip gününde kalır; takip sonrası faiz kalemi varsa aynı dönem iki kez istenmesin diye durur
      expect(documentText(await binary(`/documents/case/${order}/payment-order`))).toContain(tl(36_900));
      expect((await get(`/documents/case/${claimed}/payment-order`)).body).toMatchObject({ code: 'TAKIP_SONRASI_FAIZ_KAYDI' });
    });

    describe('kambiyo senet takibi: faizin istendiği başlangıç takip talebinde de belgelerde de aynıdır', () => {
      const SENET = { type: 'BOND', proceedingType: 'CAMBIO', principalAmount: 36_500 };
      const note = (extra: ItemInput = {}): ItemInput => ({ code: 'CONTRACTUAL', rate: 36.5, start: '2024-12-22', due: '2024-12-22', ...extra });
      const expectLetters = async (caseId: string, total: number) => {
        for (const name of LETTERS) expect({ name, found: documentText(await letter(caseId, name)).includes(tl(total)) }).toEqual({ name, found: true });
      };
      /** Soru 13-A: vadeden takibe kadarki faiz ayrı tutardır (`accrued`), işleyecek faiz takip gününden istenir. */
      const expectClause = async (caseId: string, accrued?: string) => {
        const doc = await outputs(caseId);
        for (const body of [doc.text, doc.word, doc.pdf]) {
          expect(stripWhitespace(body)).toContain(stripWhitespace('ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK'));
          if (accrued) expect(stripWhitespace(body)).toContain(stripWhitespace(accrued));
          else expect(body).not.toMatch(/İşlemiş faiz \(/i);
        }
        expect(doc.text).not.toMatch(/TL BONO\/SENET ALACAĞI\s*$/m); // işlemiş faiz "senet alacağı" diye yazılmaz
        return doc;
      };

      it('vadeden istenen faiz: metin, Word ve PDF takibe kadarki tutarı ayrı satır yazar; müzekkere, satış talebi ve ihbarnameler vadeden belge gününe kadar yazar', async () => {
        const caseId = await mkCase('a', '2025-01-01', [note()], SENET);
        const doc = await expectClause(caseId, '365,00 TL İşlemiş faiz (22.12.2024 - 01.01.2025)');
        expect(doc.udf.startsFrom).toBeUndefined();
        expect(doc.xml).not.toContain('<StartsFrom>');
        expect(doc.xml).toContain('<Total>36865</Total>');
        await expectLetters(caseId, 36_500 + 36.5 * daysFrom('2024-12-22'));
        const engine = (await get(`/interest-engine/case/${caseId}/balance?asOfDate=${turkeyToday()}`)).body.currencyResults[0].result;
        expect(engine).toMatchObject({ preEnforcementInterest: 365, totalInterest: 36.5 * daysFrom('2024-12-22') });
        // Ödeme emri takip talebindeki tutarı taşır (İİK 60/1)
        expect(documentText(await binary(`/documents/case/${caseId}/payment-order`))).toContain(tl(36_865));
      });

      it('değişken oranda vadeden takibe kadarki dönem kendi oranıyla yazılır', async () => {
        const early = await mkRate('TTK_1530', 0.24, '2026-01-01', '2026-07-30');
        const late = await mkRate('TTK_1530', 0.31, '2026-07-31', '2099-12-31');
        try {
          const caseId = await mkCase('a', '2026-07-01', [{ code: 'TTK_1530', start: '2026-01-15', due: '2026-01-15', ttk1530: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2026-01-14', sourceReference: 'Sentetik sözleşme m.3' } }], SENET);
          await expectClause(caseId, '4.008,00 TL İşlemiş faiz (15.01.2026 - 01.07.2026)'); // 167 gün × 24 TL
          await expectLetters(caseId, 36_500 + 24 * 197 + 31 * daysFrom('2026-07-31')); // 15.01 – 30.07.2026: 197 gün
        } finally {
          await db.rateSchedule.deleteMany({ where: { id: { in: [early, late] } } });
        }
      });

      it.each<[string, ItemInput, number]>([
        ['kayıtlı işlemiş faiz: tutarı takibe kadarki dönemdir, dönem ikinci kez istenmez', recorded('INTEREST', 400), 400],
        ['kayıtlı takip öncesi faiz', recorded('PRE_INTEREST', 300), 300],
        ['feragat edilmiş işlemiş faiz geri alınmaz', recorded('INTEREST', 365, { status: 'WAIVED' }), 0],
        ['iptal edilmiş işlemiş faiz geri alınmaz', recorded('INTEREST', 365, { status: 'CANCELLED' }), 0],
      ])('takip öncesi faizi kayıtlı senet dosyasında faiz takip tarihinden istenir — %s', async (_name, interest, demanded) => {
        const caseId = await mkCase('a', '2025-01-01', [note(), interest], SENET);
        const doc = await expectClause(caseId, 'takip tarihinden');
        expect(doc.xml).not.toContain('<StartsFrom>');
        await expectLetters(caseId, 36_500 + demanded + 36.5 * daysFrom('2025-01-01'));
      });

      it('kayıtlı takip sonrası faiz ikinci kez yazılmaz: takip talebi nedeniyle durur, müzekkereler motorun faizini vadeden yazar', async () => {
        const caseId = await mkCase('a', '2025-01-01', [note(), recorded('POST_INTEREST', 70)], SENET);
        for (const path of [`/template-engine/takip-talebi/case/${caseId}`, `/template-engine/odeme-emri/case/${caseId}`, `/template-engine/case/${caseId}/xml?type=takip-talebi`]) {
          expect({ path, res: await get(path) }).toMatchObject({ path, res: { status: 400, body: { code: 'TAKIP_SONRASI_FAIZ_KAYDI' } } });
        }
        await expectLetters(caseId, 36_500 + 36.5 * daysFrom('2024-12-22'));
      });

      it('faiz başlangıcı vadeden farklıysa işlemiş faiz kayıtlı günden hesaplanır; birden çok senette her senedin faizi ayrı satırdır', async () => {
        const single = await mkCase('a', '2025-01-01', [note({ start: '2024-12-27' })], SENET);
        await expectClause(single, '182,50 TL İşlemiş faiz (27.12.2024 - 01.01.2025)');
        await expectLetters(single, 36_500 + 36.5 * daysFrom('2024-12-27'));
        const two = await mkCase('a', '2025-01-01', [note({ start: '2024-12-27' }), note({ amount: 3_650 })], { ...SENET, principalAmount: 40_150 });
        await expectPerItem(two, null, ['182,50 TL İşlemiş faiz (27.12.2024 - 01.01.2025)', '36,50 TL İşlemiş faiz (22.12.2024 - 01.01.2025)', ' ve takip tarihinden itibaren'], { xml: YAZILAMAYAN_KALEM, aktarim: 'LEGACY_UYAP_INSTRUMENT_DATA_UNAVAILABLE' });
        await expectLetters(two, 40_150 + 36.5 * daysFrom('2024-12-27') + 3.65 * daysFrom('2024-12-22'));
        const filing = await mkCase('a', '2025-01-01', [note({ start: '2025-01-01' })], SENET);
        await expectClause(filing);
        await expectLetters(filing, 36_500 + 36.5 * daysFrom('2025-01-01'));
      });

      it('senet türü dosya türünden değil takip yolundan ve senet kaydından okunur; çek takibinde ve yol seçilmemiş dosyada faiz kalemin onaylı gününden istenir', async () => {
        const byLabel = await mkCase('a', '2025-01-01', [note()], { subType: 'KAMBIYO_SENET', principalAmount: 36_500 });
        const byInstrument = await mkCase('a', '2025-01-01', [note()], { proceedingType: 'CAMBIO', principalAmount: 36_500 });
        await db.caseInstrument.create({ data: { tenantId: t.a, caseId: byInstrument, instrumentType: 'SENET', serialNo: 'S1', amount: 36_500, issueDate: day('2024-11-22'), maturityDate: day('2024-12-22') } as never });
        for (const caseId of [byLabel, byInstrument]) {
          await expectClause(caseId, '365,00 TL İşlemiş faiz (22.12.2024 - 01.01.2025)');
          await expectLetters(caseId, 36_500 + 36.5 * daysFrom('2024-12-22'));
        }
        for (const extra of [{ type: 'CHECK', proceedingType: 'CAMBIO' }, { type: 'BOND' }]) {
          const cek = extra.type === 'CHECK';
          const caseId = await mkCase('a', '2025-01-01', [note(), ...(cek ? [recorded('CHECK_PENALTY', 3_650)] : [])], { ...extra, principalAmount: 36_500 });
          if (cek) {
            expect((await get(`/template-engine/takip-talebi/case/${caseId}`)).body.code).toBe(SPLIT_PENDING); // tazminata faiz istenmez: ayrı cümle onay bekler
            await db.claimItem.deleteMany({ where: { caseId, itemType: 'CHECK_PENALTY' } });
            expect(String((await get(`/template-engine/takip-talebi/case/${caseId}`)).body.content)).not.toContain('tazminat'); // istenmeyen tazminat anılmaz
            const word = wordText((await binary(`/template-engine/case/${caseId}/word?type=takip-talebi`)).body as Buffer);
            expect(word).toContain(' ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK');
            expect(stripWhitespace(word)).toContain(stripWhitespace('365,00 TL İşlemiş faiz (22.12.2024 - 01.01.2025)'));
          } else {
            await expectClause(caseId, '365,00 TL İşlemiş faiz (22.12.2024 - 01.01.2025)'); // gün hesap motorununkidir (§3B)
          }
          await expectLetters(caseId, 36_500 + 36.5 * daysFrom('2024-12-22'));
        }
      });

      it('kambiyo takibinde çek mi senet mi olduğu belli değilse takip öncesi faiz sessizce düşmez, belge durur', async () => {
        const caseId = await mkCase('a', '2025-01-01', [note()], { proceedingType: 'CAMBIO', principalAmount: 36_500 });
        expect((await get(`/template-engine/takip-talebi/case/${caseId}`)).body).toMatchObject({ code: 'BELGE_TURU_BELIRSIZ' });
        for (const name of LETTERS) {
          expect({ name, res: await letter(caseId, name) }).toMatchObject({ name, res: { status: 400, body: { code: REJECTION_CODE, message: expect.stringContaining('çek / senet') } } });
        }
      });

      it('asıl alacağı olmayan senet dosyasında "asıl alacağa işleyecek" cümlesi yazılmaz, onay bekler; öteki belgeler vadeden faizi taşır', async () => {
        const caseId = await mkCase('a', '2025-01-01', [note({ itemType: 'ATTORNEY_FEE' })], { type: 'BOND', proceedingType: 'CAMBIO' });
        expect((await get(`/template-engine/takip-talebi/case/${caseId}`)).body).toMatchObject({ code: SPLIT_PENDING });
        await expectLetters(caseId, 36_500 + 36.5 * daysFrom('2024-12-22'));
      });
    });

    it('asıl alacağı olmayan dosya (ör. ilam vekâlet ücreti): oran yoksa takip talebiyle birlikte her tutar belgesi durur', async () => {
      const caseId = await mkCase('b', '2026-08-15', [legal({ itemType: 'ATTORNEY_FEE', amount: 10_000 })]);
      const before = await counts('b');
      for (const path of [`/template-engine/takip-talebi/case/${caseId}`, `/documents/case/${caseId}/payment-order`]) {
        const res = await get(path, 'b');
        expect({ path, status: res.status, code: res.body.code, message: res.body.message }).toEqual({
          path, status: 400, code: REJECTION_CODE, message: expect.stringContaining('15.08.2026'),
        });
      }
      for (const name of LETTERS) {
        const res = await letter(caseId, name, 'b');
        expect({ name, status: res.status, code: res.body.code }).toEqual({ name, status: 400, code: REJECTION_CODE });
      }
      expect(await counts('b')).toEqual(before);
      expect((await get(`/documents/case/${caseId}/preview-data`, 'b')).body.amounts).toMatchObject({ interest: null, total: null });
    });

    it('asıl alacağı olmayan dosya: belge gününe kadar hesap motorunun takip sonrası faizi yazılır; faizsiz kalem sıfırdır', async () => {
      const fee = { itemType: 'ATTORNEY_FEE', code: 'CONTRACTUAL', rate: 36.5 };
      const caseId = await mkCase('a', '2025-01-01', [{ ...fee, start: '2024-12-22' }, recorded('YARGILAMA_GIDERI', 250), recorded('INTEREST', 40)]);
      const balance = (await get(`/interest-engine/case/${caseId}/balance?asOfDate=${turkeyToday()}`)).body;
      const engine = balance.principalFreeBasis[0].items.find((x: { itemType: string }) => x.itemType === 'ATTORNEY_FEE').interest;
      expect(engine).toMatchObject({ status: 'COMPUTED', postEnforcementInterest: 36.5 * daysFrom('2025-01-01') });
      const notStarted = await mkCase('a', '2025-01-01', [{ ...fee, start: '2099-01-01' }]);
      const none = await mkCase('b', '2025-01-01', [recorded('ATTORNEY_FEE', 36_500)]); // oransız büro: faiz istenmiyor, oran aranmaz
      for (const name of LETTERS) {
        expect({ name, found: documentText(await letter(caseId, name)).includes(tl(36_500 + 250 + 40 + engine.postEnforcementInterest)) }).toEqual({ name, found: true });
        expect({ name, found: documentText(await letter(notStarted, name)).includes(tl(36_500)) }).toEqual({ name, found: true });
        expect({ name, found: documentText(await letter(none, name, 'b')).includes(tl(36_500)) }).toEqual({ name, found: true });
      }
      // Ödeme emri takip talebindeki tutarda kalır
      // Asıl alacağı olmayan, faizi yan kaleme istenen dosyada cümle onay bekler; ödeme emri de takip talebi gibi durur
      for (const path of [`/template-engine/takip-talebi/case/${caseId}`, `/documents/case/${caseId}/payment-order`]) expect((await get(path)).body).toMatchObject({ code: SPLIT_PENDING });
      expect((await get(`/documents/case/${caseId}/preview-data`)).body.amounts.total).toBe(36_790);
    });

    it('asıl alacağı olmayan dosyada hesap motoru istenen faizi hesaplayamıyorsa belge 0 yazmaz, nedeniyle durur', async () => {
      const caseId = await mkCase('a', '2026-08-15', [legal({ itemType: 'ATTORNEY_FEE' })]);
      await db.claimItem.updateMany({ where: { caseId }, data: { interestAccrualStatus: 'UNKNOWN' } });
      expect((await get(`/documents/case/${caseId}/payment-order`)).body).toMatchObject({ code: SPLIT_PENDING }); // takip talebi de aynı nedenle bekler
      for (const name of LETTERS) {
        const res = await letter(caseId, name);
        expect({ name, status: res.status, body: res.body }).toMatchObject({ name, status: 400, body: { code: REJECTION_CODE, message: expect.stringContaining('faiz işleyip işlemediği') } });
      }
    });

    it('döviz dosyasında tutarlar kendi para birimiyle basılır, ₺ yazılmaz; TL dosyanın çıktısı değişmez', async () => {
      const usd = await mkCase('a', '2026-08-15', [USD_FAIZ], { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', principalAmount: 36_500, ...KUR });
      const order = documentText(await binary(`/documents/case/${usd}/payment-order`));
      expect(order).toContain(`$${tl(36_500)}`);
      expect(order).not.toContain('₺');
      expect((await get(`/documents/case/${usd}/uyap-xml`)).body).toMatchObject({ code: NO_INTEREST_XML });
      expect((await get(`/documents/case/${usd}/preview-data`)).body.amounts).toMatchObject({ currency: 'USD', total: 36_500 });
      const total = tl(36_500 + 9 * daysFrom('2026-08-15'));
      for (const name of LETTERS) {
        const text = documentText(await letter(usd, name, 'a', { claimAmount: 777, claimCurrency: 'EUR' }));
        expect({ name, total: text.includes(`$${total}`), lira: text.includes('₺') }).toEqual({ name, total: true, lira: false });
        if (name === 'alacak-haczi-talebi') expect(text).toContain(`€${tl(777)}`); // öteki dosyanın alacağı kendi para birimiyle
      }
      const lira = await mkCase('a', '2026-08-15', [{ noInterest: true }], { principalAmount: 36_500 });
      expect(documentText(await binary(`/documents/case/${lira}/payment-order`))).toContain(`₺${tl(36_500)}`);
      expect(documentText(await letter(lira, 'alacak-haczi-talebi', 'a', { claimAmount: 777 }))).toContain(`₺${tl(777)}`);
      expect((await letter(lira, 'alacak-haczi-talebi', 'a', { claimCurrency: 'XYZ' })).status).toBe(400);
      for (const claimCurrency of ['', null]) { // para birimi boş kayıt: TL
        const res = await letter(lira, 'alacak-haczi-talebi', 'a', { claimAmount: 777, claimCurrency });
        expect({ claimCurrency, status: res.status, lira: documentText(res).includes(`₺${tl(777)}`) }).toEqual({ claimCurrency, status: 201, lira: true });
      }
    });

    describe('dosya ekranındaki UYAP dışa aktarımı', () => {
      /** Kaydın faizine ilişkin uyarılar. Faizli her dosyada çıkan "oran yazılmaz" bilgisi (B-4) kayıt uyarısı değildir; varlığı burada ayrıca aranır. */
      const faizUyarilari = (warnings: string[]) => {
        expect(warnings).toContain(RATE_NOT_WRITTEN_NOTE);
        return warnings.filter((w) => w.includes('faiz') && w !== RATE_NOT_WRITTEN_NOTE);
      };
      /** Dosyanın kendi engeli yok (uç yalnız genel kapıda durur); yazılacak satırlar iç veriden okunur. */
      const claimText = async (caseId: string, beklenen: { code?: string; engeller: unknown[] } = { code: KAPI, engeller: [] }) => {
        const res = await get(`/uyap-export/download/${caseId}`);
        expect({ status: res.status, code: res.body.code, engeller: kendiNedenleri(res.body.errors ?? []) }).toEqual({ status: 400, code: beklenen.code, engeller: beklenen.engeller });
        return aktarimMetni(app, caseId, t.a, admin.a);
      };
      /** Çek / senet dosyası, senet bilgisi yazılamadığından genel kapıdan önce kendi nedeniyle durur. */
      const SENET_ENGELI = { code: 'LEGACY_UYAP_INSTRUMENT_DATA_UNAVAILABLE', engeller: [expect.stringContaining('çek / senet bilgilerini yazamadığı')] };
      const eTakipStarts = async (caseId: string, code = KAPI) => {
        const res = await get(`/uyap/xml/case/${caseId}`);
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code });
        return faizBaslangiclari(await eTakipXml(app, caseId, t.a, admin.a));
      };
      const mkDue = (caseId: string, amount: number, type = 'PRINCIPAL', extra: Record<string, unknown> = {}) =>
        db.due.create({ data: { ...extra, caseId, type, amount, currency: 'TRY', dueDate: day('2026-07-01'), description: `Kayıt ${type}` } as never });
      const bind = async (caseId: string, itemType: string, dueId: string) =>
        db.claimItem.updateMany({ where: { caseId, itemType: itemType as never }, data: { metadata: { dueSync: { sourceDueId: dueId } } } });

      it('kalem ekranından eklenen (Due satırı olmayan) kalem de yazılır; vazgeçilen yazılmaz', async () => {
        const caseId = await mkCase('a', '2026-07-01', [legal(), recorded('INTEREST', 5_000), recorded('EXPENSE', 90, { status: 'WAIVED' })]);
        await bind(caseId, 'PRINCIPAL', (await mkDue(caseId, 36_500)).id);
        await mkDue(caseId, 700, 'NAFAKA', { accruesInterest: false }); // kanonik kalemi olmayan tür: Due'dan okunur
        const text = await claimText(caseId, { engeller: [expect.stringContaining('Nafaka (1 satır)')] }); // kalemi olmayan satır takip talebine girmez: çıktı durur
        for (const part of [`Asıl alacak: ${tl(36_500)} TRY`, `INTEREST: ${tl(5_000)} TRY`, `Kayıt NAFAKA: ${tl(700)} TRY`]) expect(text).toContain(part);
        expect(text).not.toContain('EXPENSE');
        expect(text.match(/ TRY/g)).toHaveLength(3);
      });

      it('hiç Due satırı yoksa bütün kalemler yazılır', async () => {
        const caseId = await mkCase('a', '2026-07-01', [legal(), recorded('INTEREST', 1_250)]);
        const text = await claimText(caseId);
        expect(text).toContain(`Asıl alacak: ${tl(36_500)} TRY (2026-07-01 tarihinden itibaren Adi Kanuni Faiz`);
        expect(text).toContain(`INTEREST: ${tl(1_250)} TRY`);
        expect((await get(`/uyap-export/validate/${caseId}`)).body.warnings).not.toContain('Dosyada alacak kalemi tanımlı değil');
      });

      /** İlam bölümü bu iki çıktıya yazılamaz; ilamlı dosyada üretilmez. */
      const expectJudgmentExportStops = async (caseId: string) => {
        for (const path of [`/uyap-export/download/${caseId}`, `/uyap/xml/case/${caseId}`]) {
          const res = await get(path);
          expect({ path, status: res.status, ilam: JSON.stringify(res.body).includes('ilam bölümü yazılamadığından') }).toEqual({ path, status: 400, ilam: true });
        }
      };
      const exportStarts = (text: string) => [...text.matchAll(/\((\d{4}-\d{2}-\d{2}) tarihinden itibaren/g)].map((m) => m[1]);

      it.each<[string, ItemInput[], number]>([
        ['kayıtlı işlemiş faiz: dönem tutar olarak yazılır, ikinci kez istenmez', [recorded('INTEREST', 240)], 240],
        ['feragat edilmiş işlemiş faiz geri gelmez', [recorded('INTEREST', 240, { status: 'WAIVED' })], 0],
        ['iptal edilmiş işlemiş faiz geri gelmez', [recorded('INTEREST', 240, { status: 'CANCELLED' })], 0],
      ])('takip öncesi faizi kayıtlı dosyada iki UYAP XML faizi takip talebi gibi takip gününden ister — %s', async (_name, interest, amount) => {
        // Kalemin faiz başlangıcı takipten 10 gün önce: 36.500 × %24 × 10/365 = 240 TL
        const caseId = await mkCase('a', '2026-07-01', [legal({ start: '2026-06-21' }), ...interest]);
        expect((await outputs(caseId)).text).toContain(' ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK');
        const text = await claimText(caseId);
        expect(text).toContain(`Asıl alacak: ${tl(36_500)} TRY (2026-07-01 tarihinden itibaren Adi Kanuni Faiz`);
        expect(text.includes(`INTEREST: ${tl(240)} TRY`)).toBe(amount > 0);
        expect(await eTakipStarts(caseId)).toEqual(['2026-07-01']);
        for (const out of [text, await eTakipXml(app, caseId, t.a, admin.a)]) expect(out).not.toMatch(/2026-06-21|21\/06\/2026/);
      });

      it('takip öncesi faiz ayrıca kayıtlı değilse iki UYAP XML onaylı faiz başlangıcını yazar (owner 19.11.2026)', async () => {
        const caseId = await mkCase('a', '2026-07-01', [legal({ start: '2026-06-21' })]);
        expect(exportStarts((await claimText(caseId)))).toEqual(['2026-06-21']);
        expect(await eTakipStarts(caseId)).toEqual(['2026-06-21']);
      });

      it.each<[string, Record<string, unknown>, ItemInput[]]>([
        ['ilamsız', {}, []],
        ['ilamlı', { proceedingType: 'JUDGMENT_ENFORCEMENT' }, []],
        ['ilamsız, işlemiş faizi kayıtlı', {}, [recorded('INTEREST', 240)]],
      ])('faizi takipten sonra başlayan kalemde bütün çıktılar kalemin kendi gününü yazar — %s', async (_name, extra, more) => {
        const caseId = await mkCase('a', '2026-07-01', [legal({ start: '2026-09-01', due: '2026-09-01' }), ...more], extra);
        const doc = await outputs(caseId);
        for (const body of [doc.text, doc.word]) expect(body).toContain(' ve 01.09.2026 tarihinden itibaren asıl alacağa işleyecek (YILLIK');
        expect(doc.pdf).toContain(stripWhitespace('ve 01.09.2026 tarihinden itibaren asıl alacağa'));
        expect(doc.xml).toMatch(/<StartsFrom>DATES<\/StartsFrom>\s*<StartDate>2026-09-01</);
        expect(doc.udf).toMatchObject({ startsFrom: 'DATES', startDates: [{ date: '2026-09-01' }] });
        if (extra.proceedingType === 'JUDGMENT_ENFORCEMENT') {
          await expectJudgmentExportStops(caseId);
        } else {
          expect(exportStarts((await claimText(caseId)))).toEqual(['2026-09-01']);
          expect(await eTakipStarts(caseId)).toEqual(['2026-09-01']);
        }
        const engine = (await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-12-25`)).body.currencyResults[0].result;
        expect(engine.segments[0].periodStart).toBe('2026-09-01');
        expect(engine.totalInterest).toBeCloseTo(3_565 + more.length * 240, 2); // 115 gün × 31 TL; kayıtlı takip öncesi faiz bakiyede bir kez
      });

      it('biri takipten sonra başlayan iki taksitte tek gün uydurulmaz: her tutar kendi günüyle yazılır', async () => {
        await expectPerItem(await mkCase('a', '2026-07-01', [legal(), legal({ amount: 3_650, start: '2026-09-01' })]), 'FAIZ_VADELERI_FARKLI', '36.500,00 TL için 01.07.2026, 3.650,00 TL için 01.09.2026 tarihinden itibaren');
      });

      it('eski dosyada (yalnız Due) da dışa aktarım faizi takip gününden ister', async () => {
        const caseId = await mkCase('a', '2026-07-01', []);
        await db.due.create({ data: { caseId, type: 'PRINCIPAL', amount: 36_500, currency: 'TRY', dueDate: day('2026-06-21'), interestType: 'YASAL', interestStartDate: day('2026-06-21') } as never });
        await db.due.create({ data: { caseId, type: 'INTEREST', amount: 240, currency: 'TRY', dueDate: day('2026-07-01') } as never });
        expect((await claimText(caseId))).toContain(`${tl(36_500)} TRY (2026-07-01 tarihinden itibaren`);
      });

      it.each<[string, ItemInput[], string, string]>([
        ['kayıtlı faiz yok: XML kaydın kendi gününü, takip talebi işlemiş faizi ayrı satır yazar', [], '2026-02-10', '3.384,00 TL İşlemiş faiz (10.02.2026 - 01.07.2026)'],
        ['kayıtlı işlemiş faiz', [recorded('INTEREST', 240)], '2026-07-01', '240,00 TL'],
        ['feragat edilmiş işlemiş faiz', [recorded('INTEREST', 240, { status: 'WAIVED' })], '2026-07-01', '36.500,00 TL tutarındaki'],
      ])('kambiyo senet dosyasında e-Takip XML başlangıcı ile takip talebi aynı dönemi iki kez istemez — %s', async (_name, interest, start, printed) => {
        const caseId = await mkCase('a', '2026-07-01', [legal({ start: '2026-02-10', due: '2026-01-15' }), ...interest], { type: 'BOND', proceedingType: 'CAMBIO' });
        const { text } = await outputs(caseId);
        for (const part of [printed, ' ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK']) expect(text).toContain(part);
        expect(await eTakipStarts(caseId, SENET_ENGELI.code)).toEqual([start]);
      });

      it('belge türü belirsiz kambiyo dosyasında UYAP çıktıları da takip talebiyle birlikte durur; tür belliyse kalemin onaylı günü yazılır', async () => {
        const BELIRSIZ = expect.stringContaining('belge türü (çek / senet) belirlenemedi');
        const unclear = await mkCase('a', '2026-07-01', [legal({ start: '2026-02-10' })], { proceedingType: 'CAMBIO' });
        expect((await get(`/uyap-export/validate/${unclear}`)).body).toMatchObject({ isValid: false, errors: [BELIRSIZ, ...SENET_ENGELI.engeller, KAPI_ILETISI] });
        expect((await get(`/uyap-export/download/${unclear}`)).status).toBe(400);
        const good = await mkCase('a', '2026-07-01', [legal()]);
        expect((await post('/uyap-export/batch', { caseIds: [good, unclear] })).body).toMatchObject({ success: false, caseCount: 0, errors: [BELIRSIZ, KAPI_ILETISI] }); // bir ret toplu çıktıyı durdurur
        // Senet kaydı yok / çek + senet birlikte: durur. Yalnız çek / yalnız senet: aynı onaylı gün
        for (const [kinds, clear] of [[[], false], [['CEK', 'SENET'], false], [['CEK'], true], [['SENET'], true]] as Array<[string[], boolean]>) {
          const caseId = await mkCase('a', '2026-07-01', [legal({ start: '2026-02-10', due: '2026-02-10' })], { proceedingType: 'CAMBIO' });
          for (const instrumentType of kinds) {
            await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType, serialNo: instrumentType, amount: 36_500, issueDate: day('2026-01-10') } as never });
          }
          const res = await get(`/uyap/xml/case/${caseId}`);
          expect({ kinds, status: res.status, code: res.body.code }).toEqual({ kinds, status: 400, code: clear ? SENET_ENGELI.code : 'BELGE_TURU_BELIRSIZ' });
          if (clear) expect(await eTakipStarts(caseId, SENET_ENGELI.code)).toEqual(['2026-02-10']);
        }
      });

      it.each<[string, Record<string, unknown>, ItemInput[], boolean]>([
        ['ilamsız, dosya kalemine bağlı', {}, [], true],
        ['ilamsız, yalnız alacak kalemi', {}, [], false],
        ['ilamlı', { proceedingType: 'JUDGMENT_ENFORCEMENT' }, [], true],
        ['kambiyo senet (vade takipten önce)', { type: 'BOND', proceedingType: 'CAMBIO' }, [], true],
        ['feragat edilmiş işlemiş faiz', {}, [recorded('INTEREST', 240, { status: 'WAIVED' })], false],
      ])('başlangıç dayanağı takip tarihi olan kalemde iki UYAP çıktısı da takip gününü yazar; faiz düşmez — %s', async (_name, extra, more, viaDue) => {
        const caseId = await mkCase('a', '2026-07-01', [legal({ undated: 'TAKIP', due: '2026-01-15' }), ...more], extra);
        if (viaDue) await bind(caseId, 'PRINCIPAL', (await mkDue(caseId, 36_500)).id);
        expect((await outputs(caseId)).text).toContain(' ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK %24,00 (YASAL)');
        if (extra.proceedingType === 'JUDGMENT_ENFORCEMENT') return expectJudgmentExportStops(caseId);
        const senet = extra.proceedingType === 'CAMBIO';
        // Senet dosyasında dışa aktarım içeriği hiç kurulmaz; başlangıç günü e-Takip hazırlığından ölçülür
        if (senet) expect((await get(`/uyap-export/download/${caseId}`)).body).toMatchObject({ code: SENET_ENGELI.code });
        else expect(await claimText(caseId)).toContain(`Asıl alacak: ${tl(36_500)} TRY (2026-07-01 tarihinden itibaren Adi Kanuni Faiz`);
        expect(await eTakipStarts(caseId, senet ? SENET_ENGELI.code : undefined)).toEqual(['2026-07-01']);
        const { errors, warnings } = (await get(`/uyap-export/validate/${caseId}`)).body;
        expect({ errors, faiz: faizUyarilari(warnings) }).toEqual({ errors: [...(senet ? SENET_ENGELI.engeller : []), KAPI_ILETISI], faiz: [] });
        const engine = (await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-12-25`)).body.currencyResults[0].result;
        expect({ start: engine.segments[0].periodStart, interest: engine.totalInterest }).toEqual({ start: '2026-07-01', interest: 5_277 });
      });

      it('takip gününü Türkiye takviminden yazar: gece yarısından sonra açılan dosyada bir önceki güne düşmez', async () => {
        const caseId = await mkCase('a', '2026-07-31', [legal({ undated: 'TAKIP' })], { caseDate: new Date('2026-07-30T22:30:00.000Z') });
        expect(exportStarts((await claimText(caseId)))).toEqual(['2026-07-31']);
        expect(await eTakipStarts(caseId)).toEqual(['2026-07-31']);
      });

      it('başlangıç günü de dayanağı da olmayan kalemde faiz sessizce düşmez: ön doğrulama ve dışa aktarım kalemi adıyla bildirir', async () => {
        const engel = expect.stringMatching(/"Asıl alacak": faiz başlangıç günü kayıtlı değil/);
        const items = await mkCase('a', '2026-07-01', [legal({ undated: 'YOK' })]);
        const dues = await mkCase('a', '2026-07-01', []);
        await db.due.create({ data: { caseId: dues, type: 'PRINCIPAL', amount: 36_500, currency: 'TRY', dueDate: day('2026-06-21'), description: 'Asıl alacak', interestType: 'YASAL' } as never });
        for (const caseId of [items, dues]) {
          expect((await get(`/uyap-export/validate/${caseId}`)).body).toMatchObject({ isValid: false, errors: expect.arrayContaining([engel, KAPI_ILETISI]) }); // uyarı değil engel
          // Faiz isteği düşmüş dosya çıkmaz: yazım, eksik bilgiyi kalemiyle söyleyip durur
          expect((await post('/uyap-export/single', { caseId })).body).toMatchObject({ success: false, errors: expect.arrayContaining([engel, KAPI_ILETISI]) });
          const res = await get(`/uyap-export/download/${caseId}`);
          expect({ status: res.status, message: res.body.message }).toEqual({ status: 400, message: expect.stringMatching(/"Asıl alacak": faiz başlangıç günü kayıtlı değil/) });
        }
        // Faiz istenmeyen kalem ve faizi yazılan kalem uyarı üretmez
        const quiet = await mkCase('a', '2026-07-01', [legal(), recorded('INTEREST', 240)]);
        expect(faizUyarilari((await get(`/uyap-export/validate/${quiet}`)).body.warnings)).toEqual([]);
        // Türü yazılı ama "faiz işlemez" işaretli eski kayıt çelişkilidir: takip talebi de dışa aktarım da durur, faizsiz sayılmaz
        const off = await mkCase('a', '2026-07-01', []);
        await db.due.create({ data: { caseId: off, type: 'PRINCIPAL', amount: 36_500, currency: 'TRY', dueDate: day('2026-06-21'), description: 'Asıl alacak', interestType: 'YASAL', interestStartDate: day('2026-07-01'), accruesInterest: false } as never });
        expect((await get(`/template-engine/takip-talebi/case/${off}`)).body).toMatchObject({ code: 'FAIZ_KAYDI_CELISKILI' });
        const celiski = expect.stringContaining('"faiz işlemez" kayıtlı ama faiz türü ve faiz başlangıç günü da yazılı');
        expect((await get(`/uyap-export/validate/${off}`)).body).toMatchObject({ isValid: false, errors: expect.arrayContaining([celiski, KAPI_ILETISI]) });
        await expect(aktarimMetni(app, off, t.a, admin.a)).rejects.toMatchObject({ response: { code: 'FAIZ_KAYDI_CELISKILI', message: celiski } });
      });

      it('aralarında bağ işareti olmayan eski kayıtta aynı alacak iki kez yazılmaz; toplamlar ayrışıyorsa dışa aktarım durur', async () => {
        const same = await mkCase('a', '2026-07-01', [legal({ due: '2026-07-01' })]);
        await mkDue(same, 36_500);
        expect((await claimText(same)).match(/36\.500,00 TRY/g)).toHaveLength(1);
        const differs = await mkCase('a', '2026-07-01', [legal({ due: '2026-07-01' }), recorded('INTEREST', 5_000)]);
        await mkDue(differs, 36_500);
        const res = await get(`/uyap-export/download/${differs}`);
        expect({ status: res.status, body: res.body }).toMatchObject({ status: 400, body: { success: false, message: expect.stringContaining('takip talebi') } });
      });

      describe('bağ işareti olmayan eski kayıtta tutar aynı, faiz bilgisi farklıysa alacak kalemi esas alınır', () => {
        const oldDue = (caseId: string, amount: number, extra: Record<string, unknown> = {}) =>
          db.due.create({ data: { caseId, type: 'PRINCIPAL', amount, currency: 'TRY', dueDate: day('2026-02-10'), description: 'Eski kayıt', interestType: 'YASAL', interestStartDate: day('2026-02-10'), ...extra } as never });
        const DIFFERS = expect.stringContaining('alacak kalemleri esas alındı');

        it.each<[string, ItemInput, Record<string, unknown>, string | null]>([
          ['başlangıç günü farklı', legal(), {}, '2026-07-01 tarihinden itibaren Adi Kanuni Faiz'],
          ['başlangıç dayanağı takip tarihi', legal({ undated: 'TAKIP' }), { interestStartDate: null }, '2026-07-01 tarihinden itibaren Adi Kanuni Faiz'],
          ['kalemde faiz istenmiyor', { noInterest: true }, {}, null],
          ['faiz türü farklı', legal(), { interestType: 'TICARI', interestStartDate: day('2026-07-01') }, '2026-07-01 tarihinden itibaren Adi Kanuni Faiz'],
          ['eski kayıtta faiz işlemez, kalemde işler', legal(), { accruesInterest: false }, '2026-07-01 tarihinden itibaren Adi Kanuni Faiz'],
        ])('%s', async (_name, item, due, claimed) => {
          const caseId = await mkCase('a', '2026-07-01', [{ ...item, due: '2026-02-10' }]); // satır, vadesi de aynı olan kalemle eşleşir
          await oldDue(caseId, 36_500, due);
          expect((await outputs(caseId)).text.includes('YILLIK %24,00 (YASAL)')).toBe(claimed !== null);
          const text = await claimText(caseId);
          expect(text).toContain(`Asıl alacak: ${tl(36_500)} TRY${claimed ? ` (${claimed}` : ''}`);
          expect({ rows: text.match(/ TRY/g)?.length, starts: exportStarts(text) }).toEqual({ rows: 1, starts: claimed ? ['2026-07-01'] : [] });
          expect((await get(`/uyap-export/validate/${caseId}`)).body).toMatchObject({ errors: [KAPI_ILETISI], warnings: expect.arrayContaining([DIFFERS]) });
        });

        it('eski kayıtlar başka tutarlara bölünmüş, kalemlerin faizi de farklıysa tutar eşlenmez: çıktılar durur', async () => {
          const caseId = await mkCase('a', '2026-07-01', [legal({ amount: 10_000 }), avans({ amount: 26_500, start: '2026-09-01' })]);
          await oldDue(caseId, 20_000);
          await oldDue(caseId, 16_500, { type: 'KIRA', interestType: 'TICARI' });
          await mkDue(caseId, 700, 'NAFAKA'); // kanonik kalemi olmayan tür yine Due'dan yazılır
          // Bağlı kalemi olmayan nafaka satırı belgeye giremediğinden takip talebi, eşlenemeyen satırlar yüzünden UYAP çıktısı durur
          const codes = await Promise.all([`/template-engine/takip-talebi/case/${caseId}`, `/uyap/xml/case/${caseId}`, `/uyap-export/download/${caseId}`].map(async (path) => { const res = await get(path); return [res.status, res.body.code]; }));
          expect(codes).toEqual([[400, 'ALACAK_SATIRI_BELGEYE_GIRMIYOR'], [400, 'FAIZ_METNI_ONAY_BEKLIYOR'], [400, undefined]]); // dışa aktarım nedenleri kodsuz listeler
        });

        it.each<[string, string, string, string, Record<string, unknown>]>([
          ['yasal', 'YASAL', 'Adi Kanuni Faiz', 'YILLIK %24,00 (YASAL)', {}],
          ['kalemde yalnız tür yazılı', 'YASAL', 'Adi Kanuni Faiz', 'YILLIK %24,00 (YASAL)', { interestType: 'YASAL' }],
        ])('eski köprünün faiz alanı yazılmamış kalemi fark sayılmaz, istenen faiz dosyadan düşmez — %s', async (_name, interestType, written, claimed, recordedOnItem) => {
          const caseId = await mkCase('a', '2026-06-18', [], { interestType });
          await oldDue(caseId, 36_500, { interestType, interestStartDate: day('2026-06-18') });
          // 14-20.06.2026 köprüsünün yazdığı biçim: bağ işareti ve faiz alanı yok
          await db.claimItem.create({ data: { tenantId: t.a, caseId, itemType: 'PRINCIPAL', originalAmount: 36_500, demandedAmount: 36_500, amount: 36_500, currency: 'TRY', description: 'Asıl alacak', dueDate: day('2026-02-10'), ...recordedOnItem } as never });
          // Kalemde gün yoksa hesap motoru da belge de tahmin etmez; gün yazılınca faiz belgede yer alır
          expect((await get(`/template-engine/takip-talebi/case/${caseId}`)).body).toMatchObject({ code: REJECTION_CODE, message: expect.stringContaining('faiz başlangıç günü yok') });
          expect((await get(`/uyap-export/validate/${caseId}`)).body.errors).toContainEqual(expect.stringContaining('faiz başlangıç günü yok'));
          await db.claimItem.updateMany({ where: { caseId }, data: { interestStartDate: day('2026-06-18') } });
          expect((await outputs(caseId)).text).toContain(claimed);
          expect((await claimText(caseId))).toContain(`${tl(36_500)} TRY (2026-06-18 tarihinden itibaren ${written} işletilecektir)`);
          const { errors, warnings } = (await get(`/uyap-export/validate/${caseId}`)).body;
          // Tür de gün de kalemde yazılıysa eski kayda başvurulmaz; uyarı da çıkmaz
          const faiz = 'interestType' in recordedOnItem ? [] : [expect.stringContaining('eski alacak kaydındaki faiz esas alındı')];
          expect({ errors, faiz: faizUyarilari(warnings) }).toEqual({ errors: [KAPI_ILETISI], faiz });
        });

        it('bir kalemin faizi eski kayıttan farklı, ötekininki hiç yazılmamışsa kayıtlı faiz düşürülmez: çıktı nedeniyle durur', async () => {
          const caseId = await mkCase('a', '2026-07-01', [legal({ amount: 20_000 })]);
          await db.claimItem.create({ data: { tenantId: t.a, caseId, itemType: 'PRINCIPAL', originalAmount: 16_500, demandedAmount: 16_500, amount: 16_500, currency: 'TRY', description: 'Asıl alacak' } as never });
          await oldDue(caseId, 20_000);
          await oldDue(caseId, 16_500);
          const reason = expect.stringContaining('faiz bilgisini tamamlayın');
          expect((await get(`/uyap-export/validate/${caseId}`)).body).toMatchObject({ isValid: false, errors: [reason, KAPI_ILETISI] });
          const res = await get(`/uyap-export/download/${caseId}`);
          expect({ status: res.status, body: res.body }).toMatchObject({ status: 400, body: { success: false, message: reason } });
        });

        it('faiz bilgisi de aynıysa eski kayıt yazılmaya devam eder, uyarı çıkmaz', async () => {
          const caseId = await mkCase('a', '2026-07-01', [legal()]);
          await oldDue(caseId, 20_000, { interestStartDate: day('2026-07-01') });
          await oldDue(caseId, 16_500, { interestStartDate: day('2026-07-01') });
          // Tutarı bölünmüş satırlar kalemle birebir eşleşmez: yazılacak içerik aynıdır, çıktı ise satırlar kaleme bağlanana dek durur
          const text = await claimText(caseId, { engeller: [expect.stringContaining('Asıl Alacak (2 satır)')] });
          expect(text.match(/Eski kayıt: /g)).toHaveLength(2);
          expect(exportStarts(text)).toEqual(['2026-07-01', '2026-07-01']);
          expect(faizUyarilari((await get(`/uyap-export/validate/${caseId}`)).body.warnings)).toEqual([]);
        });
      });

      it('türü kayıtlı ama bu çıktıya yazılamayan faiz (sözleşme): "kayıtlı değil" denmez, dosya türün adıyla durur', async () => {
        const caseId = await mkCase('a', '2026-07-01', [{ code: 'CONTRACTUAL', rate: 36.5 }]);
        const { errors } = (await get(`/uyap-export/validate/${caseId}`)).body; // faiz isteği uyarıyla düşmez, dosyayı durdurur
        expect(errors).toEqual([expect.stringMatching(/"Asıl alacak".*sözleşme faizi kayıtlı.*UYAP dosyasına nasıl yazılacağı doğrulanmadı/), KAPI_ILETISI]);
        expect(errors[0]).not.toMatch(/kayıtlı değil|tamamlayın/);
      });

      it('süresi sınırlı istenen faiz süresiz yazılmaz: takip talebi de UYAP uçları da aynı nedenle durur (T-08)', async () => {
        const caseId = await mkCase('a', '2026-07-01', [legal()]);
        await db.claimItem.updateMany({ where: { caseId }, data: { interestEndDate: day('2026-10-01') } });
        const { code } = (await get(`/template-engine/takip-talebi/case/${caseId}`)).body;
        const xml = await get(`/uyap/xml/case/${caseId}`);
        expect({ status: xml.status, code: xml.body.code, gun: String(xml.body.message).includes('01.10.2026') }).toEqual({ status: 400, code, gun: true });
        expect((await get(`/uyap-export/validate/${caseId}`)).body.errors).toEqual([expect.stringContaining('01.10.2026'), KAPI_ILETISI]);
      });

      it('dönemlere göre değişen sözleşme oranı tek orana indirilmez; iki UYAP ucu da nedeniyle durur (T-02)', async () => {
        const schedule = [['2026-07-01', '2026-08-31', 20], ['2026-09-01', null, 30]].map(([validFrom, validTo, annualRatePercent]) => ({ kind: 'AKDI', currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik sözleşme m.1' }));
        const caseId = await mkCase('a', '2026-07-01', [{ code: 'CONTRACTUAL', rate: 20, schedule }]);
        expect((await get(`/uyap/xml/case/${caseId}`)).body).toMatchObject({ error: YAZILAMAYAN_KALEM });
        const { errors } = (await get(`/uyap-export/validate/${caseId}`)).body;
        expect(errors).toEqual(expect.arrayContaining([expect.stringMatching(/faiz/i), KAPI_ILETISI]));
        expect(errors.length).toBeGreaterThan(1);
      });

      it('UYAP listesinde kodu bulunmayan para birimi Türk lirası yazılmaz; iki uç da nedeniyle durur (K-11)', async () => {
        const caseId = await mkCase('a', '2026-07-01', [{ noInterest: true }], { currency: 'GBP' });
        expect((await get(`/uyap-export/validate/${caseId}`)).body.errors).toEqual(expect.arrayContaining([expect.stringMatching(/GBP.*Başka para birimi yazılmaz/), KAPI_ILETISI]));
        const xml = await get(`/uyap/xml/case/${caseId}`);
        expect({ status: xml.status, code: xml.body.code }).toEqual({ status: 400, code: 'UYAP_PARA_BIRIMI_KODU_YOK' });
      });

      it('kodu doğrulanmamış sabit oranlı faiz "Diğer" diye yazılmaz, dışa aktarım durur (soru 22-A)', async () => {
        const res = await get(`/uyap-export/download/${await mkCase('a', '2026-07-01', [{ type: 'SABIT', code: 'COMMERCIAL_FIXED', rate: 40 }])}`);
        expect({ status: res.status, message: res.body.message }).toEqual({ status: 400, message: expect.stringMatching(/faiz.*(UYAP kodu doğrulanmadığı|nasıl yazılacağı doğrulanmadı)/) });
      });

      it('toplu aktarımda uyuşmayan dosya numarasıyla bildirilir; hiçbir dosyanın kimlik erişim izi yazılmaz', async () => {
        const client = await db.client.create({ data: { tenantId: t.a, type: 'INDIVIDUAL', name: 'Sentetik Numaralı', displayName: 'Sentetik Numaralı', firstName: 'Sentetik', lastName: 'Numaralı', tckn: '11111111110' } as never });
        const good = await mkCase('a', '2026-07-01', [legal()]);
        const differs = await mkCase('a', '2026-07-01', [legal()]);
        await mkDue(differs, 40_000);
        const mismatch = await mkCase('a', '2026-07-01', [legal()]); // bağlı Due'nun para birimi farklı
        await bind(mismatch, 'PRINCIPAL', (await db.due.create({ data: { caseId: mismatch, type: 'PRINCIPAL', amount: 36_500, currency: 'USD', dueDate: day('2026-07-01') } as never })).id);
        const instrument = await mkCase('a', '2026-07-01', [legal()], { type: 'BOND', proceedingType: 'CAMBIO' }); // kambiyo: bu yol üretmez
        await db.caseInstrument.create({ data: { tenantId: t.a, caseId: instrument, instrumentType: 'SENET', serialNo: 'S2', amount: 36_500, issueDate: day('2026-06-01') } as never });
        const ids = [good, differs, mismatch, instrument];
        await db.caseClient.updateMany({ where: { caseId: { in: ids } }, data: { clientId: client.id } });
        const numberOf = async (id: string) => (await db.case.findUniqueOrThrow({ where: { id } })).fileNumber;
        const audits = () => db.auditLog.count({ where: { tenantId: t.a } });
        const before = await audits();

        for (const bad of [differs, mismatch]) {
          expect((await get(`/uyap-export/validate/${bad}`)).body).toMatchObject({ isValid: false, errors: [expect.stringContaining('alacak kalem'), KAPI_ILETISI] });
          const res = await post('/uyap-export/batch/download', { caseIds: [good, bad] });
          expect({ status: res.status, body: res.body }).toMatchObject({ status: 400, body: { message: expect.stringContaining(`${await numberOf(bad)}: `) } });
          expect(await audits()).toBe(before);
          // XML üretmeyen toplu denemede de hata dosya numarasıyla döner
          const only = await post('/uyap-export/batch', { caseIds: [bad] });
          expect(only.body).toMatchObject({ success: false, caseCount: 0, errors: [expect.stringContaining(`${await numberOf(bad)}: `), KAPI_ILETISI] });
        }
        // Eşleyicinin kendi durdurmaları da ilk dosyanın izini bırakmaz
        expect((await post('/uyap-export/batch/download', { caseIds: [good, instrument] })).status).toBe(400);
        expect(await audits()).toBe(before);
        expect((await get(`/uyap-export/validate/${good}`)).body).toMatchObject({ errors: [KAPI_ILETISI] });
        expect((await post('/uyap-export/batch/download', { caseIds: [good] })).body).toMatchObject({ code: KAPI });
        expect(await audits()).toBe(before); // dosya verilmediğinden numara okunmaz, iz de yazılmaz
        // Toplu aktarımda bir ret bütün çıktıyı durdurur: eksik dosya kümesi tamam gibi görünmez
        const batch = await post('/uyap-export/batch', { caseIds: [good, differs] });
        expect({ status: batch.status, body: batch.body }).toMatchObject({ status: 201, body: { success: false, caseCount: 0, errors: [expect.stringContaining(`${await numberOf(differs)}: `), KAPI_ILETISI] } });
      });
    });

    it('kesim günü her belge türünde yazılıdır', async () => {
      const types = (await get('/documents/types')).body as Array<{ code: string; interestCutoff: string }>;
      const filing = types.filter((x) => x.interestCutoff === 'TAKIP_GUNU').map((x) => x.code).sort();
      expect(filing).toEqual(['PAYMENT_ORDER', 'UYAP_XML']);
      expect(types.filter((x) => x.interestCutoff === 'BELGE_GUNU')).toHaveLength(types.length - 2);
    });

    it('yılbaşı gecesi açılan dosyada takip günü Türkiye takvimindendir; UYAP verisine bir önceki gün yazılmaz', async () => {
      const caseId = await mkCase('a', '2027-01-01', [{ noInterest: true }], { caseDate: new Date('2026-12-31T22:00:00.000Z') });
      const text = String((await get(`/template-engine/takip-talebi/case/${caseId}`)).body.content);
      expect({ gun: text.includes('01.01.2027'), onceki: text.includes('31.12.2026') }).toEqual({ gun: true, onceki: false });
      expect(await eTakipXml(app, caseId, t.a, admin.a)).not.toMatch(/31\/12\/2026|2026-12-31/); // resmî yapıda takip tarihi alanı yok
    });

    it('kaynağı belirsiz YASAL kayıtlı eski çek dosyası: belge de hesap motoru da tahmin etmez, tür seçilene kadar durur', async () => {
      const caseId = await mkCase('a', '2026-08-15', [], { type: 'CHECK', metadata: {}, principalAmount: 36_500, interestStartDate: day('2026-08-15') });
      await db.claimItem.create({ data: { tenantId: t.a, caseId, itemType: 'PRINCIPAL', originalAmount: 36_500, demandedAmount: 36_500, amount: 36_500, currency: 'TRY', description: 'Çek' } as never });
      expect((await get(`/template-engine/takip-talebi/case/${caseId}`)).status).toBe(400);
      const balance = (await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-30`)).body;
      expect(balance.currencyResults[0]).toMatchObject({ result: null, skippedReason: 'INTEREST_UNRESOLVED' });
      expect(balance.diagnostics.assembler.map((d: { code: string }) => d.code)).toContain('INTEREST_TYPE_CHOICE_REQUIRED');

      // Avukat türü açıkça seçince belge ve motor aynı oranı kullanır
      await db.case.update({ where: { id: caseId }, data: { interestType: 'TICARI' } });
      expect((await outputs(caseId)).udf).toMatchObject({ rate: 39.75, interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' });
      const chosen = (await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-30`)).body.currencyResults[0].result;
      expect(chosen).toMatchObject({ interestType: 'COMMERCIAL_AVANS_3095_2_2' });
      expect(chosen.segments[0].rate).toBeCloseTo(0.3975, 10);
    });

    it('para birimi karışık dosyada tek toplam basılmaz: her tutar belgesi durur', async () => {
      const caseId = await mkCase('a', '2026-08-15', [legal()], { principalAmount: 36_500 });
      await db.claimItem.create({ data: { tenantId: t.a, caseId, itemType: 'PRINCIPAL', originalAmount: 10, demandedAmount: 10, amount: 10, currency: 'EUR', interestTypeCode: 'CONTRACTUAL', interestRate: 5, interestStartDate: day('2026-08-15'), interestAccrualStatus: 'ACCRUES' } as never });
      for (const res of [await get(`/documents/case/${caseId}/payment-order`), await letter(caseId, 'ihbarname-89-1')]) {
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('BELGE_TOPLAMI_PARA_BIRIMI_GECERSIZ');
      }
      expect((await get(`/documents/case/${caseId}/preview-data`)).body.amounts).toMatchObject({ interest: null, total: null });
    });

    it('faiz hesaplanamıyorsa tutar basan her belge durur; ön izleme 0 değil boş ve nedenli döner; şablon listesi açık kalır', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal()], { currency: 'USD', principalAmount: 36_500, interestRate: 9 });
      // Numaralı müvekkil: üretilmeyen belge kimlik erişim izi de bırakmaz
      const client = await db.client.create({ data: { tenantId: t.a, type: 'INDIVIDUAL', name: 'Sentetik', displayName: 'Sentetik', tckn: '10000000146' } as never });
      await db.case.update({ where: { id: caseId }, data: { clientId: client.id } });
      await grantClientFinance(db, t.a, admin.a, client.id); // kalan borç yazan belge bütün müvekkillerin mali iznini ister (soru 61-A)
      const before = await counts('a');
      expect((await get(`/documents/case/${caseId}/uyap-xml`)).body).toMatchObject({ code: NO_INTEREST_XML });
      for (const path of ['payment-order']) {
        const res = await get(`/documents/case/${caseId}/${path}`);
        expect({ path, status: res.status, body: res.body }).toMatchObject({ path, status: 400, body: { code: REJECTION_CODE, message: expect.stringContaining('TL oranı dövize uygulanmaz') } });
      }
      for (const name of LETTERS) {
        const res = await letter(caseId, name);
        expect({ name, status: res.status, code: res.body.code }).toEqual({ name, status: 400, code: REJECTION_CODE });
      }
      expect(await counts('a')).toEqual(before);
      const preview = await get(`/documents/case/${caseId}/preview-data`);
      expect(preview.body.amounts).toMatchObject({ principal: 36_500, interest: null, total: null, interestUnavailableReason: expect.stringContaining('TL oranı dövize uygulanmaz') });
      expect((await get(`/documents/case/${caseId}/available-templates`)).status).toBe(200);
    });

    it('faiz istenmeyen dosyada işlemiş faiz bilinen sıfırdır', async () => {
      const caseId = await mkCase('a', '2026-07-01', [{ noInterest: true }], { principalAmount: 36_500 });
      for (const name of LETTERS) expect((await letter(caseId, name)).status).toBe(201);
      expect((await get(`/documents/case/${caseId}/preview-data`)).body.amounts).toMatchObject({ interest: 0, total: 36_500 });
    });
  });

  describe('eski şablon ucu (/documents/case/:id/generate/:kod)', () => {
    const codes = {} as Record<'order' | 'claim' | 'bank' | 'plain', string>;
    const generate = (caseId: string, key: keyof typeof codes) => get(`/documents/case/${caseId}/generate/${codes[key]}`);

    beforeAll(async () => {
      const mk = async (key: keyof typeof codes, category: string, templateContent: string) => {
        codes[key] = `FORAN_${key}_${suffix}`;
        await db.documentTemplate.create({ data: { code: codes[key], name: key, title: key, category, templateContent, currency: 'TRY' } as never });
      };
      await mk('order', 'ODEME_EMRI', 'Asıl {{principal}} TL Faiz {{interest}} TL Masraf {{expenses}} TL TOPLAM {{total}} TL {{paymentOrderNotice}}');
      await mk('claim', 'TAKIP_TALEBI', "Faiz Türü: Değişen oranlarda yasal faiz. {{principal}} TL'nin {{interestStartDate}} tarihinden itibaren işleyecek değişen oranlarda yasal faizi ile tahsili");
      await mk('bank', 'HACIZ_MUZEKKERESI', 'ALACAK MİKTARI: {{total}} TL');
      await mk('plain', 'DIGER', 'Borçlu {{debtor.name}}');
    });
    afterAll(async () => {
      await db.documentTemplate.deleteMany({ where: { code: { in: Object.values(codes) } } });
    });

    it('kambiyo senet dosyasında haciz müzekkeresi vadeden istenen faizi de taşır', async () => {
      const caseId = await mkCase('a', '2025-01-01', [{ code: 'CONTRACTUAL', rate: 36.5, start: '2024-12-22', due: '2024-12-22' }], { type: 'BOND', proceedingType: 'CAMBIO', principalAmount: 36_500 });
      const total = 36_500 + 36.5 * ((Date.parse(turkeyToday()) - Date.parse('2024-12-22')) / 86_400_000);
      expect((await generate(caseId, 'bank')).body.content).toBe(`${PREVIEW_NOTICE}\n\nALACAK MİKTARI: ${total.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} TL`);
    });

    it('ödeme emri takip talebinin tutarını, haciz müzekkeresi belge gününün tutarını taşır', async () => {
      const caseId = await mkCase('a', '2025-01-01', [{ code: 'CONTRACTUAL', rate: 36.5 }, { itemType: 'INTEREST', amount: 400, noInterest: true }], { principalAmount: 36_500 });
      // Kayıtlı ödeme emri şablonu istenen faizi yazamaz (55-A, İİK m.60/2-1); faiz istenmeyen dosyada takip talebinin tutarını taşır
      expect((await generate(caseId, 'order')).body).toMatchObject({ code: STORED_TEMPLATE });
      const faizsiz = await mkCase('a', '2025-01-01', [{ noInterest: true }, { itemType: 'INTEREST', amount: 400, noInterest: true }], { principalAmount: 36_500 });
      expect((await generate(faizsiz, 'order')).body.content).toBe(`Asıl 36.500,00 TL Faiz 400,00 TL Masraf 0,00 TL TOPLAM 36.900,00 TL ${paymentOrderNoticeText('ILAMSIZ')}`);
      const today = 36_900 + 36.5 * ((Date.parse(turkeyToday()) - Date.parse('2025-01-01')) / 86_400_000);
      expect((await generate(caseId, 'bank')).body.content).toBe(`${PREVIEW_NOTICE}\n\nALACAK MİKTARI: ${today.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} TL`);
    });

    it.each<[string, () => ItemInput[]]>([
      ['yasal', () => [legal()]], ['sözleşme', () => [{ code: 'CONTRACTUAL', rate: 36.5 }]], ['avans', () => [avans()]],
      ['yalnız vekâlet ücreti', () => [legal({ itemType: 'ATTORNEY_FEE' })]], ['başlangıcı farklı iki kalem', () => [legal(), legal({ start: '2026-07-20' })]],
    ])('faiz istenen dosyada sabit faiz cümleli kayıtlı takip talebi şablonu basılmaz (soru 55-A) — %s', async (_name, items) => {
      const res = await generate(await mkCase('a', '2026-08-15', items()), 'claim');
      expect({ status: res.status, code: res.body.code, content: res.body.content }).toEqual({ status: 400, code: STORED_TEMPLATE, content: undefined });
    });

    it.each<[string, ItemInput[], Record<string, unknown>]>([
      ['feragat edilmiş işlemiş faiz: takip günü', [legal({ start: '2026-06-21' }), { itemType: 'INTEREST', amount: 240, noInterest: true, status: 'WAIVED' }], {}],
      ['iptal edilmiş işlemiş faiz: takip günü', [legal({ start: '2026-06-21' }), { itemType: 'INTEREST', amount: 240, noInterest: true, status: 'CANCELLED' }], {}],
      ['takipten sonra başlayan faiz: kalemin günü', [legal({ start: '2026-09-01' })], {}],
      ['kambiyo senet: kalemin günü', [legal({ start: '2026-02-10', due: '2026-01-15' })], { type: 'BOND', proceedingType: 'CAMBIO' }],
      ['kambiyo senet, dayanak takip tarihi: takip günü', [legal({ undated: 'TAKIP', due: '2026-01-15' })], { type: 'BOND', proceedingType: 'CAMBIO' }],
      ['kambiyo senet, gün de dayanak da yok: takip talebindeki gibi vade', [legal({ undated: 'YOK', due: '2026-01-15' })], { type: 'BOND', proceedingType: 'CAMBIO' }],
      ['dayanak takip tarihi, dosya düzeyi gün başka: takip günü', [legal({ undated: 'TAKIP' })], { interestStartDate: day('2026-09-01') }],
      ['türü de günü de yazılı olmayan kalem: dosya düzeyi gün (takip talebi ve motor gibi)', [{ undated: 'YOK' }], { interestStartDate: day('2026-09-01') }],
    ])('kayıtlı şablon faiz başlangıcını dosyadan yazamaz; başlangıç nasıl yazılmış olursa olsun belge durur (soru 55-A) — %s', async (_name, items, extra) => {
      const res = await generate(await mkCase('a', '2026-07-01', items, extra), 'claim');
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code: STORED_TEMPLATE });
    });

    it('belge türü yalnız sonucu değiştirdiğinde (gün ve dayanak yok: senette vade, çekte takip günü) şablon durur; gün basmayan açık kalır', async () => {
      const caseId = await mkCase('a', '2026-07-01', [legal({ undated: 'YOK', due: '2026-01-15' })], { proceedingType: 'CAMBIO' });
      const res = await generate(caseId, 'claim');
      expect({ status: res.status, body: res.body }).toMatchObject({ status: 400, body: { code: 'BELGE_TURU_BELIRSIZ' } });
      expect((await generate(caseId, 'order')).body).toMatchObject({ code: 'BELGE_TURU_BELIRSIZ' }); // tutarı hesaplanamaz
      expect((await generate(caseId, 'plain')).status).toBe(200);
    });

    it('oran yoksa ve döviz dosyasında "TL" basan şablonda belge durur; tutar basmayan şablon açık kalır', async () => {
      const noRate = await mkCase('b', '2026-08-15', [legal()]);
      for (const key of ['order', 'claim', 'bank'] as const) {
        const res = await get(`/documents/case/${noRate}/generate/${codes[key]}`, 'b');
        expect({ key, status: res.status, code: res.body.code }).toEqual({ key, status: 400, code: key === 'bank' ? REJECTION_CODE : STORED_TEMPLATE });
      }
      expect((await get(`/documents/case/${noRate}/generate/${codes.plain}`, 'b')).status).toBe(200);
      const usd = await mkCase('a', '2026-08-15', [{ ...USD_FAIZ, code: undefined, rate: undefined, noInterest: true }], { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', ...KUR });
      const before = await counts('a');
      expect((await generate(usd, 'order')).body).toMatchObject({ code: 'DOCUMENT_TEMPLATE_NOT_SUITABLE', message: expect.stringContaining('USD') });
      expect(await counts('a')).toEqual(before);
    });
  });

  describe('oran yok → bütün biçimler aynı hatayla durur', () => {
    it('satırı olmayan yıl (01.01.2027): son oran sessizce uzatılmaz', async () => {
      const caseId = await mkCase('a', '2027-01-01', [legal()]);
      await expectEveryPathStops(caseId, 'a', 'RATE_NOT_FOUND', '01.01.2027');
    });

    it('oranı yüklenmemiş büro', async () => {
      const caseId = await mkCase('b', '2026-08-15', [legal()]);
      await expectEveryPathStops(caseId, 'b', 'RATE_NOT_FOUND', '15.08.2026');
    });

    it('büro kaydı olmayan kiracı', async () => {
      const caseId = await mkCase('c', '2026-08-15', [legal()]);
      await expectEveryPathStops(caseId, 'c', 'OFFICE_NOT_FOUND', 'büro');
    });

    it('oranı tanımlı olmayan döviz', async () => {
      const caseId = await mkCase('a', '2026-08-15', [legal()], { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU' });
      await expectEveryPathStops(caseId, 'a', 'UNSUPPORTED_CURRENCY', 'USD');

      // Hesap motoru ve raporlar da aynı nedenle durur: TL oranıyla 930 USD faiz üretilmez
      const balance = await get(`/interest-engine/case/${caseId}/balance?asOfDate=2026-09-14`);
      expect(balance.body.currencyResults).toMatchObject([{ currency: 'USD', result: null, skippedReason: 'INTEREST_UNRESOLVED' }]);
      const debt = await get(`/reports/case-debt/${caseId}?calculationDate=2026-09-14`);
      expect(debt.body.data.claimDetails).toMatchObject({ interestAmount: null, totalClaim: null, interestUnavailableReason: expect.stringContaining('TL oranı dövize uygulanmaz') });
      expect(debt.body.data.balance.remainingDebt).toBeNull();
      const interest = await get(`/reports/interest/${caseId}?endDate=2026-09-14`);
      expect(interest.body.data.interestDetails).toMatchObject({ calculatedAmount: null, rate: null });
    });

    it('desteklenmeyen faiz türü', async () => {
      const caseId = await mkCase('a', '2026-08-15', [{ type: 'YOKSUN' }]);
      await expectEveryPathStops(caseId, 'a', 'UNSUPPORTED_INTEREST_TYPE', 'faiz türü');
    });

    it('ön izleme ucu da tahmin üretmez: oran yoksa RATE_NOT_FOUND, desteklenmeyen türde UNSUPPORTED_INTEREST_TYPE', async () => {
      const noRow = await post('/interest-engine/preview', { principalAmount: 1000, interestType: 'LEGAL_3095', startDate: '2026-12-01', endDate: '2027-02-01' });
      expect(noRow.body).toMatchObject({ success: false, error: { code: 'RATE_NOT_FOUND' } });
      const otherOffice = await post('/interest-engine/preview', { principalAmount: 1000, interestType: 'LEGAL_3095', startDate: '2026-08-01', endDate: '2026-08-15' }, 'b');
      expect(otherOffice.body).toMatchObject({ success: false, error: { code: 'RATE_NOT_FOUND' } });
      // Mevduat türleri katalogda desteklenmiyor: oran aranmadan, türün kendi nedeniyle durur
      for (const [interestType, code] of [['TTK_1530', 'RATE_NOT_FOUND'], ['MEVDUAT_TL_BANKALARCA', 'UNSUPPORTED_INTEREST_TYPE'], ['MEVDUAT_TL_KAMU', 'UNSUPPORTED_INTEREST_TYPE']]) {
        const res = await post('/interest-engine/preview', { principalAmount: 1000, interestType, startDate: '2026-08-01', endDate: '2026-08-15' });
        expect(res.body).toMatchObject({ success: false, error: { code } });
      }
    });

    it.each<[string, ItemInput[], Record<string, unknown>, Record<string, unknown>]>([
      ['faiz istenmeyen kalem', [{ noInterest: true }], { code: KAPI }, { status: 400, neden: null }],
      ['elle yazılmış sözleşme oranı', [{ code: 'CONTRACTUAL', rate: 36.5 }], { error: 'UYAP_NUMERIC_INTEREST_PROJECTION_FAILED' }, { status: 400, neden: 'doğrulanmadı' }], // sözleşme faizinin UYAP kodu doğrulanmadı
      // /uyap/xml bu türün UYAP kodu onaylı olmadığı için eskiden beri durur; neden oran değildir
      ['elle yazılmış sabit ticari oran', [{ type: 'SABIT', code: 'COMMERCIAL_FIXED', rate: 40 }], { error: 'UYAP_NUMERIC_INTEREST_PROJECTION_FAILED' }, { status: 400, neden: 'doğrulanmadı' }],
    ])('oransız büroda oran gerektirmeyen dosyanın UYAP çıktıları oran yüzünden durmaz — %s', async (_name, items, eTakip, indirme) => {
      const caseId = await mkCase('b', '2026-08-15', items);
      const xml = await get(`/uyap/xml/case/${caseId}`, 'b');
      expect({ status: xml.status, error: xml.body.error, code: xml.body.code }).toEqual({ status: 400, ...eTakip });
      expect(JSON.stringify((await get(`/uyap-export/validate/${caseId}`, 'b')).body.errors)).not.toMatch(/oran tablosunda|doğrulanmış olarak yok/);
      const file = await get(`/uyap-export/download/${caseId}`, 'b');
      expect({ status: file.status, neden: String(file.body.message ?? '').match(/doğrulanmadı/)?.[0] ?? null }).toEqual(indirme);
    });

    it('oransız dosya toplu indirmeyi de toplu aktarımı da numarasıyla durdurur; eksik küme tamam gibi görünmez', async () => {
      const good = await mkCase('a', '2026-08-15', [legal()]);
      const noRate = await mkCase('a', '2027-01-01', [legal()]);
      const { fileNumber } = await db.case.findUniqueOrThrow({ where: { id: noRate } });
      const before = await counts('a');
      const download = await post('/uyap-export/batch/download', { caseIds: [good, noRate] });
      expect({ status: download.status, body: download.body }).toMatchObject({ status: 400, body: { code: REJECTION_CODE, reason: 'RATE_NOT_FOUND', message: expect.stringContaining(`${fileNumber}: `) } });
      expect(await counts('a')).toEqual(before);
      const batch = await post('/uyap-export/batch', { caseIds: [good, noRate] });
      expect(batch.body.errors).toEqual([expect.stringContaining(`${fileNumber}: `), KAPI_ILETISI]);
      expect(batch.body).toMatchObject({ success: false, caseCount: 0 });
    });

    it('oranı eksik eski dosyada (yalnız Due) da UYAP çıktıları takip talebiyle birlikte durur', async () => {
      const caseId = await mkCase('a', '2027-01-01', []);
      await db.due.create({ data: { caseId, type: 'PRINCIPAL', amount: 36_500, currency: 'TRY', dueDate: day('2027-01-01'), interestType: 'YASAL', interestStartDate: day('2027-01-01') } as never });
      await expectEveryPathStops(caseId, 'a', 'RATE_NOT_FOUND', '01.01.2027', true);
    });

    it('faizsiz takip talebi oran aranmadan üretilir (oransız büroda da)', async () => {
      const caseId = await mkCase('b', '2026-08-15', [{ noInterest: true }]);
      const doc = await outputs(caseId, 'b');
      expect(doc.udf).toBeUndefined(); // faiz bölümü hiç yazılmaz
      expect(doc.xml).not.toContain('<Rate>');
      for (const body of [doc.text, doc.word, doc.pdf]) {
        expect(body).not.toMatch(/YILLIK/);
        expect(body).not.toMatch(/asılalacağaişleyecek|asıl alacağa işleyecek/);
      }
    });
  });

  describe('taslak belge (kayıt öncesi)', () => {
    it('istemcinin gönderdiği oran kullanılmaz: sunucu tür + takip tarihi + büro ile okur', async () => {
      const body = draft({ type: 'YASAL', rate: 99, description: 'YILLIK %99,00 (YASAL)', variableRate: true }, '2026-08-15');
      const udf = await post('/template-engine/takip-talebi/udf', body);
      expect(udf.status).toBe(201);
      expect((udf.body.content.sections as any[]).find((s) => s.type === 'INTEREST').data.interestInfo).toMatchObject({ rate: 31, rateId: rateIds.legal31 });
      const phrase = '(YILLIK %31,00 (YASAL) değişen oranlarda) faizi ile';
      const word = await post('/template-engine/takip-talebi/word', body).responseType('blob');
      expect(wordText(word.body as Buffer)).toContain(phrase);
      const pdf = await post('/template-engine/takip-talebi/pdf', body).responseType('blob');
      expect(extractPdfText(pdf.body as Buffer).text).toContain(stripWhitespace(phrase));
      const xml = await post('/template-engine/takip-talebi/xml', body).responseType('blob');
      expect((xml.body as Buffer).toString('utf8')).toContain('<Rate>31</Rate>');
      expect((await post('/template-engine/takip-talebi', body)).body.content).toContain(phrase);
    });

    it('senet taslağında faiz vadeden, işlemiş faiz tutarı girilmişse takipten istenir; bütün biçimler aynı', async () => {
      const base = { ...draft({ type: 'CONTRACTUAL', rate: 36.5, description: '', variableRate: false }, '2026-08-15'), caseType: 'KAMBIYO_SENET', subCategory: 'SENET' };
      const withInterest = { ...base, claimItems: [...base.claimItems, { type: 'INTEREST', description: 'İşlemiş faiz', amount: 50, currency: 'TRY' }] };
      for (const [body, start] of [[base, 'vade'], [withInterest, 'takip']] as const) {
        const phrase = ` ve ${start} tarihinden itibaren asıl alacağa işleyecek (YILLIK %36,50`;
        expect((await post('/template-engine/takip-talebi', body)).body.content).toContain(phrase);
        expect(wordText((await post('/template-engine/takip-talebi/word', body).responseType('blob')).body as Buffer)).toContain(phrase);
        expect(extractPdfText((await post('/template-engine/takip-talebi/pdf', body).responseType('blob')).body as Buffer).text).toContain(stripWhitespace(phrase));
      }
    });

    describe('bütün biçimler aynı normalize edilmiş talebi basar', () => {
      const money = (n: number) => n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      /** Her biçimin bastığı toplam ve faiz başlangıcı; biçim kendi gövdesini alır. */
      const expectSame = async (bodies: { word: any; pdf: any; xml: any }, start: 'takip' | 'vade', commission = 0) => {
        const total = 1010 + commission;
        const send = async (format: string, body: any) => {
          const res = await post(`/template-engine/takip-talebi/${format}`, body).responseType('blob');
          expect({ format, status: res.status }).toEqual({ format, status: 201 });
          return res.body as Buffer;
        };
        const phrase = ` ve ${start} tarihinden itibaren asıl alacağa işleyecek (YILLIK`;
        const word = wordText(await send('word', bodies.word));
        const pdf = extractPdfText(await send('pdf', bodies.pdf)).text;
        for (const [name, text, clean] of [['word', word, (x: string) => x], ['pdf', pdf, stripWhitespace]] as const) {
          expect({ name, start: text.includes(clean(phrase)), interest: text.includes(money(10)), total: text.includes(money(total)) }).toEqual({ name, start: true, interest: true, total: true });
        }
        const xml = (await send('xml', bodies.xml)).toString('utf8');
        const value = (tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => m[1]);
        expect({ principal: value('Principal'), interest: value('Interest'), fees: value('Fees'), total: value('Total'), rows: value('Amount'), startsFrom: value('StartsFrom') })
          .toEqual({ principal: ['1000'], interest: ['10'], fees: [String(commission)], total: [String(total)], rows: ['1000', '10', ...(commission ? [String(commission)] : [])], startsFrom: start === 'vade' ? ['VADE'] : [] });
        for (const body of Object.values(bodies)) {
          const udf = (await post('/template-engine/takip-talebi/udf', body)).body.content.sections as any[];
          const claims = udf.find((s) => s.type === 'CLAIMS').data;
          expect(claims.totals).toMatchObject({ principal: 1000, interest: 10, fees: commission, total });
          expect(claims.claimItems.map((c: any) => [c.type, c.amount])).toEqual([['PRINCIPAL', 1000], ['INTEREST', 10], ...(commission ? [['OTHER', commission]] : [])]);
          expect(udf.find((s) => s.type === 'INTEREST').data.interestInfo.startsFrom).toBe(start === 'vade' ? 'VADE' : undefined);
        }
      };

      it.each([['SENET', 3], ['KREDI', 0]])('web ekranının üç düğmesinin gerçek gövdesi — %s', async (kalem, commission) => {
        await expectSame(webDraftBodies[kalem], 'takip', commission);
      });

      it('eski web sürümünün gövdesi: işlemiş faiz yalnız toplamda; kaybolmaz ve ikinci kez istenmez', async () => {
        const word = { ...draft({ type: 'YASAL' }, '2026-08-15'), caseType: 'KAMBIYO_SENET', subCategory: 'SENET' };
        const total = { principal: 1000, interest: 10, fees: 1431.1, total: 2441.1, currency: 'TRY' }; // fees: icra masrafı tahmini
        const single = { ...word, claimItems: [{ type: 'SENET', description: 'Senet', amount: 1000, currency: 'TRY', dueDate: '2026-01-15' }], totals: total };
        await expectSame({ word: single, pdf: single, xml: single }, 'takip');
      });

      it('istemcinin çek tazminatı satırı ve toplamı hiçbir biçimde kullanılmaz; sunucu hesabı bir kez girer', async () => {
        const body = {
          ...draft({ type: 'YASAL' }, '2026-08-15'), caseType: 'KAMBIYO_CEK', subCategory: 'CEK',
          claimItems: [{ type: 'PRINCIPAL', description: 'Çek alacağı', amount: 1000, currency: 'TRY' }, { type: 'COMPENSATION', description: 'Tazminat', amount: 777, currency: 'TRY' }],
          totals: { principal: 1000, interest: 0, fees: 777, total: 1777, currency: 'TRY' },
        };
        const xml = ((await post('/template-engine/takip-talebi/xml', body).responseType('blob')).body as Buffer).toString('utf8');
        expect(xml).toContain('<Total>1000</Total>');
        expect(xml).not.toContain('777');
        const udf = (await post('/template-engine/takip-talebi/udf', body)).body.content.sections as any[];
        expect(udf.find((s) => s.type === 'CLAIMS').data.totals.total).toBe(1000);

        // Karşılıksız çek kaydı ve keşideci verilince sunucunun hesapladığı %10 her biçimde bir kez yer alır
        const withPreview = { ...body, cekFormationPreview: { instruments: [{ amount: 1000, currency: 'TRY', isBounced: true, bounceDate: '2026-08-10' }], debtors: [{ tempId: 'd-1', role: 'KESIDECI' }] } };
        const send = async (format: string) => (await post(`/template-engine/takip-talebi/${format}`, withPreview).responseType('blob')).body as Buffer;
        expect(wordText(await send('word'))).toContain('1.100,00');
        expect(extractPdfText(await send('pdf')).text).toContain('1.100,00');
        const penaltyXml = (await send('xml')).toString('utf8');
        expect(penaltyXml).toContain('<Total>1100</Total>');
        expect(penaltyXml.match(/<Type>CHECK_PENALTY</g)).toHaveLength(1);
        const penaltyUdf = (await post('/template-engine/takip-talebi/udf', withPreview)).body.content.sections as any[];
        expect(penaltyUdf.find((s) => s.type === 'CLAIMS').data.totals).toMatchObject({ fees: 100, total: 1100 });
      });
    });

    it('kullanıcının yazdığı sabit / sözleşme oranı korunur', async () => {
      const body = draft({ type: 'CONTRACTUAL', rate: 36.5, description: '', variableRate: false }, '2027-01-01');
      expect((await post('/template-engine/takip-talebi', body)).body.content).toContain('(YILLIK %36,50 (SÖZLEŞME) sabit oranda) faizi ile');
    });

    it('oran yoksa bütün taslak yolları aynı hatayla durur; müvekkil numarası erişim izi yazılmaz', async () => {
      const before = await counts('a');
      const messages = new Set<string>();
      for (const path of DRAFT_PATHS) {
        const res = await post(`/template-engine/${path}`, draft({ type: 'TICARI', rate: 39.75, description: 'x', variableRate: true }, '2027-01-01')).responseType('blob');
        const body = jsonOf(res);
        // İlamsız taslakta icra emri oran aranmadan önce ilam bilgisi eksik diye durur
        const stopped = path === 'icra-emri' ? { code: 'ILAM_BILGISI_EKSIK', reason: undefined } : { code: REJECTION_CODE, reason: 'RATE_NOT_FOUND' };
        expect({ path, status: res.status, code: body.code, reason: body.reason }).toEqual({ path, status: 400, ...stopped });
        if (path !== 'icra-emri') messages.add(body.message);
      }
      expect(messages.size).toBe(1);
      expect(await counts('a')).toEqual(before);
    });
  });
});
