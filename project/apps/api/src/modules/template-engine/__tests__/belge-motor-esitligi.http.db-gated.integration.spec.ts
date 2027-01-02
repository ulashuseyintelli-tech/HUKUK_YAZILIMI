// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

/**
 * Belgenin hesap motoruyla eşitliğini ölçer. Motor dışı iki kapı (UYAP kodu, soru 22-A; UYAP farkı, soru 23-A) burada açık
 * sayılır; taklitsiz ölçümleri `interest-code-unverified` ve `takip-uyap-dispute` testlerindedir.
 */
jest.mock('../interest-code-gate', () => ({ ...jest.requireActual('../interest-code-gate'), unverifiedInterestCodes: () => [] }));
jest.mock('../takip-talebi-interest-parity', () => ({ ...jest.requireActual('../takip-talebi-interest-parity'), compareInterestClaims: jest.fn(() => []) }));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { DEGISKEN_METINLER, SABIT_METINLER, metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { tebligliUcuncuKisi, ucuncuKisiNo } from '../../../../test/tebligli-ucuncu-kisi';
import { grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../test/sentetik-oran-satirlari';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CaseBalanceService } from '../../interest-engine/orchestration/case-balance.service';
import { reportInterestOf } from '../../report/report-interest';
import { CollectionModule } from '../../collection/collection.module';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { InterestEngineModule } from '../../interest-engine/interest-engine.module';
import { PdfModule } from '../../pdf/pdf.module';
import { ReportModule } from '../../report/report.module';
import { eTakipXml, faizBaslangiclari, KAPI_ILETISI } from '../../uyap/__tests__/uyap-ic-veri';
import { UyapModule } from '../../uyap/uyap.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { compareInterestClaims } from '../takip-talebi-interest-parity';
import { SchedulerService } from '../../scheduler/scheduler.service';
import { TemplateEngineModule } from '../template-engine.module';
import { TemplateEngineService } from '../template-engine.service';
import { filingBasisOf } from '../last-filing-request';
import { interestClause } from '../template-interest-info';
import { extractPdfText, readableDocumentText, stripWhitespace } from './pdf-text-extract';

/**
 * Belge = hesap motoru (H-05, H-06, T-01, T-04, T-05, T-07, T-08, T-11, T-14; K-20, K-23, K-36, K-37, K-45, K-47). Gerçek HTTP,
 * tek kullanımlık PostgreSQL. Kişiler, tutarlar ve kurlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('BELGE-MOTOR-ESITLIGI DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const REJECTION_CODE = 'INTEREST_RATE_UNAVAILABLE';
type RateKey = 'legal24' | 'legal31' | 'avans4425' | 'avans3975';

describeDb('Belge hesap motorunun sonucunu yazar; motor duruyorsa belge de durur (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  let db: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  /** a: oranlı büro; b: oranı yüklenmemiş büro; c: büro kaydı olmayan kiracı. */
  const t = { a: `test-bmotor-a-${suffix}`, b: `test-bmotor-b-${suffix}`, c: `test-bmotor-c-${suffix}` };
  type T = keyof typeof t;
  const admin = {} as Record<T, string>;
  const office = {} as Record<T, string>;
  const parties = {} as Record<T, { debtorId: string; clientId: string; lawyerId: string; daireId: string }>;
  const rateIds = {} as Record<RateKey, string>;

  const http = () => request(app.getHttpServer());
  const get = (path: string, k: T = 'a') => http().get(path).set('x-test-user-id', admin[k]);
  const post = (path: string, body: object, k: T = 'a') => http().post(path).set('x-test-user-id', admin[k]).send(body);
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const isPdf = (body: Buffer) => body.subarray(0, 5).toString('latin1') === '%PDF-';
  const jsonOf = (res: { body: unknown }): Record<string, any> =>
    Buffer.isBuffer(res.body) ? (isPdf(res.body) ? {} : JSON.parse(res.body.toString('utf8'))) : (res.body as Record<string, any>);

  const mkRate = async (interestType: string, annualRate: number, validFrom: string, validTo: string | null) =>
    (
      await sentetikOranYaz(db, {
        data: {
          ...SENTETIK_DOGRULAMA,
          tenantId: office.a, interestType, annualRate, validFrom: day(validFrom), validTo: validTo ? day(validTo) : SENTETIK_ORAN_SONU,
          source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: `bmotor-${suffix}-${interestType}-${validFrom}`,
        },
      })
    ).id;

  interface ItemInput {
    amount?: number;
    code?: string;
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
    /** Başlangıç günü yazılı ama dayanağı seçilmemiş. */
    unfounded?: boolean;
    end?: string;
    metadata?: Record<string, unknown>;
    itemType?: string;
    status?: string;
  }
  /** Kartın faiz türü ilk asıl alacağın türüyle uyumludur; çelişen kart belgeyi durdurur (soru 28-A). */
  const KART: Record<string, string> = { TICARI: 'TICARI', SABIT: 'SABIT', COMMERCIAL_AVANS_3095_2_2: 'TICARI', TTK_1530: 'TICARI', COMMERCIAL_FIXED: 'SABIT', CONTRACTUAL: 'SABIT' };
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
        tenantId: t[k], fileNumber: `BMOTOR-${seq}-${suffix}`, executionOfficeId: parties[k].daireId, type: 'GENERAL_EXECUTION', currency: 'TRY',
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
                interestType: item.type, interestTypeCode: item.code, interestRate: item.rate, interestRateSchedule: item.schedule,
                interestStartDate: item.undated ? null : day(item.start ?? caseDate),
                interestStartDateProvenance: item.undated ? (item.undated === 'TAKIP' ? 'ENFORCEMENT_PROCEEDING_DATE' : null) : item.unfounded ? null : 'MANUAL_LAWYER_CONFIRMED',
                interestEndDate: item.end ? day(item.end) : undefined, metadata: item.metadata as never,
                interestAccrualStatus: 'ACCRUES',
              }),
        } as never,
      });
    }
    return created.id;
  };

  const legal = (extra: ItemInput = {}): ItemInput => ({ type: 'YASAL', code: 'LEGAL_3095', ...extra });
  const avans = (extra: ItemInput = {}): ItemInput => ({ type: 'TICARI', code: 'COMMERCIAL_AVANS_3095_2_2', ...extra });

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

  const draft = (interestInfo: Record<string, unknown>, filingDate: string, currency = 'TRY') => ({
    fileNumber: '2026/TASLAK', filingDate, executionOffice: { name: 'Sentetik İcra Dairesi', city: 'Ankara' },
    creditors: [{ clientId: parties.a.clientId, type: 'INDIVIDUAL', name: 'Sentetik Alacaklı' }],
    lawyers: [{ name: 'Sentetik Vekil', barNumber: '1', barCity: 'Ankara' }],
    debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu' }],
    claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 1000, currency }],
    totals: { principal: 1000, interest: 0, fees: 0, total: 1000, currency },
    interestInfo, caseType: 'ILAMSIZ', subCategory: 'GENEL', executionPath: 'HACIZ',
  });
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule, InterestEngineModule, TemplateEngineModule, PdfModule, ReportModule, DocumentModule, UyapModule, UyapExportModule]);
    for (const k of ['a', 'b', 'c'] as const) {
      const tenantId = t[k];
      await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
      if (k !== 'c') office[k] = (await db.office.create({ data: { tenantId, name: `BMOTOR ofis ${k}` } })).id;
      admin[k] = (await db.user.create({ data: { tenantId, email: `bmotor-${k}-${suffix}@example.test`, name: 'BMOTOR', surname: k, role: 'ADMIN' } })).id;
      await metinOnayla(db, tenantId, admin[k], ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
      parties[k] = {
        debtorId: (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu A.Ş.' } as never })).id,
        clientId: (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik Alacaklı', firstName: 'Sentetik', lastName: 'Alacaklı', address: 'Sentetik Cadde No:7', city: 'İzmir' } as never })).id,
        lawyerId: (await db.lawyer.create({ data: { tenantId, userId: admin[k], name: 'Sentetik', surname: 'Vekil', barNumber: '1', barCity: 'Ankara', address: 'Büro Adresi 1' } as never })).id,
        daireId: (await db.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' } as never })).id, // alacak haczi talebinin muhatabı
      };
      await db.debtorAddress.create({ data: { debtorId: parties[k].debtorId, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
      await grantClientFinance(db, tenantId, admin[k], parties[k].clientId);
    }
    rateIds.legal24 = await mkRate('LEGAL_3095', 0.24, '2024-06-01', '2026-07-30');
    rateIds.legal31 = await mkRate('LEGAL_3095', 0.31, '2026-07-31', null);
    rateIds.avans4425 = await mkRate('COMMERCIAL_AVANS_3095_2_2', 0.4425, '2025-07-01', '2025-12-31');
    rateIds.avans3975 = await mkRate('COMMERCIAL_AVANS_3095_2_2', 0.3975, '2026-01-01', null);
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

  const TODAY = turkeyToday();
  const FILED = '2026-08-15';
  const tl = (n: number) => n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const codeOf = (res: { status: number; body: unknown }) => ({ status: res.status, code: jsonOf(res).code });
  const recorded = (itemType: string, amount: number, extra: ItemInput = {}): ItemInput => ({ itemType, amount, noInterest: true, ...extra });
  const takip = (caseId: string) => get(`/template-engine/takip-talebi/case/${caseId}`);
  const order = (caseId: string) => get(`/template-engine/odeme-emri/case/${caseId}`);
  const collect = async (caseId: string, amount: number, date: string, currency = 'TRY') => {
    const res = await post(`/cases/${caseId}/collections`, { idempotencyKey: `bm-${randomUUID()}`, amount, currency, type: 'TAHSILAT', channel: 'BANKA', date });
    expect([res.status, res.status === 201 ? null : res.body]).toEqual([201, null]);
    return res.body.id as string;
  };
  const engine = async (caseId: string, asOf = TODAY, currency = 'TRY') => {
    const interest = reportInterestOf(await app.get(CaseBalanceService, { strict: false }).computeCaseBalance(t.a, caseId, asOf), currency);
    if (!interest.available) throw new Error(interest.reason);
    return interest;
  };
  /** Tutar basan yazılar. */
  const LETTERS = ['seizure-notice', 'sale-request', 'ihbarname-89-1', 'ihbarname-89-2', 'ihbarname-89-3', 'alacak-haczi-talebi'];
  const letter = (caseId: string, name: string) => post(`/documents/case/${caseId}/${name}`, {
    targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' }, assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' }, name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres', firstIhbarnameDate: '2026-01-01', secondIhbarnameDate: '2026-01-15',
    externalOffice: 'Sentetik Daire', externalCaseNo: '2026/1', counterpartyName: 'Sentetik', claimAmount: 1, thirdPartyId: ucuncuKisiNo(caseId),
  });
  const documentText = (res: { text?: string; body: unknown }): string => (Buffer.isBuffer(res.body) ? readableDocumentText(res.body) : String(res.text));
  const records = (caseId: string) => db.interestCalculationRecord.findMany({ where: { caseId }, orderBy: { createdAt: 'asc' } });

  describe('takipten sonraki belgeler tahsilatı düşer (T-01, K-45)', () => {
    it('haciz müzekkeresi, satış talebi ve 89 ihbarnameleri motorun kalan borcunu yazar', async () => {
      const caseId = await mkCase('a', FILED, [legal(), recorded('YARGILAMA_GIDERI', 777.43, { due: FILED })]);
      const before = (await engine(caseId)).totals!.remainingDebt!;
      await collect(caseId, 2_000, FILED); // takip gününde: işlemiş faiz henüz yok, tahsilat mahsup edilir
      const { totals } = await engine(caseId);
      expect(totals!.remainingDebt!).toBeLessThan(before);
      for (const name of LETTERS) {
        const res = await letter(caseId, name);
        expect({ name, status: res.status === 201 ? 201 : jsonOf(res).message, kalan: documentText(res).includes(tl(totals!.remainingDebt!)), eski: documentText(res).includes(tl(before)) }).toEqual({ name, status: 201, kalan: true, eski: false });
      }
      expect((await get(`/documents/case/${caseId}/preview-data`)).body.amounts.total).toBe(36_500 + 777.43); // ödeme emri takip günündeki talebi taşır
      // Kullanılan hesap saklanır ve belgedeki tutarla aynıdır
      const kept = await records(caseId);
      expect(kept.length).toBeGreaterThanOrEqual(LETTERS.length);
      const last = kept[kept.length - 1];
      expect(last.calculationDate.toISOString().slice(0, 10)).toBe(TODAY);
      expect((last.result as any).paraBirimleri[0].kalanBorc).toBe(totals!.remainingDebt);
    });

    it('bekletilen tahsilat varken kalan borç yazılmaz, belge nedeniyle durur', async () => {
      const caseId = await mkCase('a', FILED, [legal()]);
      await collect(caseId, 2_000, '2026-09-10');
      expect(await db.collectionAllocationHold.count({ where: { collection: { caseId }, status: 'HELD' } as never })).toBe(1);
      for (const name of LETTERS) expect({ name, ...codeOf(await letter(caseId, name)) }).toEqual({ name, status: 400, code: REJECTION_CODE });
      expect(await records(caseId)).toHaveLength(0);
    });
  });

  describe('kalan borç yazan belge mali izne bağlıdır; ret tahsilatın varlığını söylemez (soru 61-A)', () => {
    it('izinsiz kişi tahsilatı olan ve olmayan dosyada aynı yanıtı alır; hesap saklanmaz', async () => {
      const { id } = await db.user.create({ data: { tenantId: t.a, email: `bm-izinsiz-${suffix}@example.test`, name: 'Sentetik', surname: 'İzinsiz', role: 'ADMIN' } });
      const { code: letterTemplate } = await db.documentTemplate.create({ data: { code: `BMOTOR_YAZI_${suffix}`, name: 'Sentetik', title: 'Sentetik', category: 'DIGER', templateContent: 'Kalan {{total}} {{currency}}' } as never });
      const without = await mkCase('a', FILED, [legal()]);
      const held = await mkCase('a', FILED, [legal()]);
      await collect(held, 777.43, '2026-09-10');
      const applied = await mkCase('a', FILED, [legal()]);
      await collect(applied, 777.43, FILED);
      const as = async (req: request.Test) => { const res = await req.set('x-test-user-id', id); return { status: res.status, body: jsonOf(res) }; };
      for (const caseId of [without, held, applied]) {
        for (const name of LETTERS) expect({ name, ...(await as(letter(caseId, name))) }).toMatchObject({ name, status: 403, body: { code: 'CLIENT_FINANCE_SCOPE_DENIED' } });
        expect(await as(get(`/documents/case/${caseId}/generate/${letterTemplate}`))).toMatchObject({ status: 403, body: { code: 'CLIENT_FINANCE_SCOPE_DENIED' } });
        expect(await records(caseId)).toHaveLength(0);
      }
      expect((await get(`/documents/case/${without}/generate/${letterTemplate}`)).body.content).toContain(tl((await engine(without)).totals!.remainingDebt!));
      await db.documentTemplate.delete({ where: { code: letterTemplate } });
    });

    it('takipten önceki ödeme yüzünden duran takip belgesinin iletisi ödemeyi söylemez; hesap özeti nedeni koduyla verir', async () => {
      const caseId = await mkCase('a', FILED, [legal(), recorded('INTEREST', 500)]);
      await collect(caseId, 777.43, '2026-08-01');
      for (const res of [await takip(caseId), await order(caseId), await get(`/documents/case/${caseId}/payment-order`)]) {
        expect(codeOf(res)).toEqual({ status: 400, code: REJECTION_CODE });
        expect(jsonOf(res).message).toBe('Belge üretilmedi: Dosyanın tutar hesabı tamamlanamadı. Ayrıntı için dosyanın hesap özetine bakın.');
      }
      expect(String((await get(`/documents/case/${caseId}/preview-data`)).body.amounts.interestUnavailableReason)).not.toMatch(/ödeme|tahsilat/i);
      const { motorHesabi } = (await get(`/cases/${caseId}/calculation-summary?asOfDate=${TODAY}`)).body;
      // Tahsilat mahsup edilmeden bekletildiğinden özetin nedeni odur
      expect(motorHesabi.nedenler).toEqual([{ kod: 'PAYMENT_SPLIT_UNVERIFIED', metin: motorHesabi.gerekceler[0] }]);
    });

    it('mali izni olmayan kişiye ret metni bütün nedenlerde aynıdır; izinli kişi ödeme dışındaki nedeni okur', async () => {
      const paid = await mkCase('a', FILED, [legal(), recorded('INTEREST', 500)]);
      await collect(paid, 777.43, '2026-08-01');
      const undated = await mkCase('a', FILED, [legal({ undated: 'YOK' })]);
      const outsider = (await db.user.create({ data: { tenantId: t.a, email: `bmotor-izinsiz-${suffix}@example.test`, name: 'BMOTOR', surname: 'izinsiz', role: 'ADMIN' } })).id;
      const as = (userId: string, path: string) => http().get(path).set('x-test-user-id', userId);
      const reasons = async (userId: string, caseId: string) => ({
        ...Object.fromEntries(await Promise.all(['takip-talebi', 'odeme-emri'].map(async (type) => [type, jsonOf(await as(userId, `/template-engine/${type}/case/${caseId}`)).message]))),
        belge: jsonOf(await as(userId, `/documents/case/${caseId}/payment-order`)).message,
        onizleme: (await as(userId, `/documents/case/${caseId}/preview-data`)).body.amounts.interestUnavailableReason,
        uyap: (await as(userId, `/uyap-export/validate/${caseId}`)).body.errors[0], // sonraki satırlar kalem kaydının eksiğidir, ödemeyi anlatmaz
        fark: (await as(userId, `/template-engine/cases/${caseId}/uyap-farki`)).body,
      });
      const generic = 'Belge üretilmedi: Dosyanın tutar hesabı tamamlanamadı. Ayrıntı için dosyanın hesap özetine bakın.';
      const hidden = await reasons(outsider, undated);
      expect(hidden).toMatchObject({ 'takip-talebi': generic, 'odeme-emri': generic, belge: generic });
      expect(hidden).toEqual(await reasons(outsider, paid));
      expect((await reasons(admin.a, undated))['takip-talebi']).toContain('faiz başlangıç günü yok');
    });

    it('satılacak mal ya da haciz hedefi yazılmadan belge nedeniyle durur, sunucu hatası vermez', async () => {
      const caseId = await mkCase('a', FILED, [legal()]);
      expect(codeOf(await post(`/documents/case/${caseId}/sale-request`, {}))).toEqual({ status: 400, code: 'SATILACAK_MAL_EKSIK' });
      expect(codeOf(await post(`/documents/case/${caseId}/seizure-notice`, { targetType: 'BANK' }))).toEqual({ status: 400, code: 'HACIZ_HEDEFI_EKSIK' });
    });

    it('saklanan hesapta belgeyi üreten kişi yazar', async () => {
      const caseId = await mkCase('a', FILED, [legal()]);
      await letter(caseId, 'seizure-notice');
      expect((await records(caseId)).map((row) => row.createdById)).toEqual([admin.a]);
    });
  });

  describe('takip talebi faizi motorla aynı başlangıçtan ister (T-05, K-23)', () => {
    it('dayanağı seçilmiş takip öncesi faiz tutarıyla yazılır, işleyecek faiz takip gününden istenir (soru 13-A); haciz yazısı aynı günden hesaplar', async () => {
      const caseId = await mkCase('a', FILED, [legal({ start: '2026-08-01' })]);
      const out = await outputs(caseId);
      // 36.500 × %31 × 14 / 365 = 434
      for (const text of [out.text, out.word, out.pdf]) for (const part of ['434,00 TL İşlemiş faiz (01.08.2026 - 15.08.2026)', '36.934,00 TL tutarındaki', 've takip tarihinden itibaren asıl alacağa işleyecek']) expect(stripWhitespace(text)).toContain(stripWhitespace(part));
      expect(out.udf).not.toHaveProperty('startDates');
      const { totals } = await engine(caseId);
      expect(documentText(await letter(caseId, 'seizure-notice'))).toContain(tl(totals!.remainingDebt!));
    });

    it('takip öncesinde oran değişmişse işlemiş faiz dönem dönem hesaplanan tutarla yazılır; tek oranlı cümle o döneme uygulanmaz (soru 13-A)', async () => {
      const changed = await mkCase('a', FILED, [legal({ start: '2026-07-01' })]);
      const yazili = async (id: string, tutar: string) => {
        const metin = String((await takip(id)).body.content);
        for (const part of [`${tutar} TL İşlemiş faiz (01.07.2026 - 15.08.2026)`, 've takip tarihinden itibaren asıl alacağa işleyecek']) expect(metin).toContain(part);
      };
      await yazili(changed, '1.185,00'); // 30 gün × 24 TL + 15 gün × 31 TL
      expect((await engine(changed)).totals).toBeDefined();
      expect((await get(`/uyap-export/validate/${changed}`)).body.errors).toEqual([KAPI_ILETISI]);
      const schedule = [['2026-01-01', '2026-07-31', 20], ['2026-08-01', null, 30]].map(([validFrom, validTo, annualRatePercent]) => ({ kind: 'AKDI', currency: 'TRY', validFrom, validTo, annualRatePercent, sourceReference: 'Sentetik sözleşme m.5' }));
      await yazili(await mkCase('a', FILED, [{ code: 'CONTRACTUAL', schedule, start: '2026-07-01' }]), '1.040,00'); // 31 gün × 20 TL + 14 gün × 30 TL
      for (const items of [[legal({ start: '2026-08-01' })], [legal({ start: '2026-07-01' }), recorded('INTEREST', 500)]]) {
        expect((await takip(await mkCase('a', FILED, items))).body.message).toBeUndefined();
      }
    });

    it('ne kaydı ne dayanağı olan takip öncesi başlangıçta gün tahmin edilmez, belge durur', async () => {
      const caseId = await mkCase('a', FILED, [legal({ start: '2026-07-01', unfounded: true })]);
      expect(codeOf(await takip(caseId))).toEqual({ status: 400, code: 'FAIZ_BASLANGICI_DAYANAKSIZ' });
      // Hesap motoru da aynı nedenle durur; bakiye yazan yazı motorun nedenini taşır
      const yazi = await letter(caseId, 'seizure-notice');
      expect(codeOf(yazi)).toEqual({ status: 400, code: REJECTION_CODE });
      expect(JSON.stringify(yazi.body)).toContain('faiz başlangıcının dayanağı seçilmemiş');
      expect(await records(caseId)).toHaveLength(0);
    });

    it('işlemiş faiz ayrıca kayıtlıysa takip gününden istenir; aynı dönem iki kez istenmez', async () => {
      const caseId = await mkCase('a', FILED, [legal({ start: '2026-07-01' }), recorded('INTEREST', 500)]);
      const text = String((await takip(caseId)).body.content);
      expect(text).toContain('ve takip tarihinden itibaren asıl alacağa işleyecek');
      expect(documentText(await letter(caseId, 'seizure-notice'))).toContain(tl((await engine(caseId)).totals!.remainingDebt!));
    });
  });

  describe('motor duruyorsa belge de durur; oran motorun satırından gelir (T-04, T-07)', () => {
    it('başlangıcı ve dayanağı olmayan faizde takip talebi ve ödeme emri de motorun nedeniyle durur', async () => {
      const caseId = await mkCase('a', FILED, [legal({ undated: 'YOK' })]);
      await expect(engine(caseId, '2026-08-16')).rejects.toThrow();
      const claim = await takip(caseId);
      expect(codeOf(claim)).toEqual({ status: 400, code: REJECTION_CODE });
      expect((await order(caseId)).body).toMatchObject({ code: REJECTION_CODE, message: claim.body.message });
      expect((await get(`/documents/case/${caseId}/payment-order`)).body).toMatchObject({ code: REJECTION_CODE, message: claim.body.message });
      expect(await records(caseId)).toHaveLength(0);
    });

    it('banka yazısındaki döviz oranıyla hesaplanan dosyanın takip talebi aynı oranla çıkar; kaynaksız döviz oranında durur', async () => {
      const bank = [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2026-01-01', validTo: '2026-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı 1' }];
      const fx = { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: 40, exchangeDate: day(FILED), fxRateSource: 'Sentetik bülten', fxTlEquivalent: 40_000 };
      const caseId = await mkCase('a', FILED, [{ amount: 1_000, code: 'MEVDUAT_USD_BANKALARCA', schedule: bank }], fx);
      const claim = await takip(caseId);
      expect([claim.status, claim.body.message]).toEqual([200, undefined]);
      expect(String(claim.body.content)).toContain('YILLIK %3,65');
      const bare = await mkCase('a', FILED, [{ amount: 1_000, code: 'CONTRACTUAL', rate: 10 }], fx);
      expect(codeOf(await takip(bare))).toEqual({ status: 400, code: REJECTION_CODE });
    });

    it('sözleşmenin akdi oranı seçilen türden yüksekse belge de motorun uyguladığı oranı yazar (3095 m.2/3)', async () => {
      const schedule = [{ kind: 'AKDI', currency: 'TRY', validFrom: '2026-01-01', validTo: null, annualRatePercent: 60, sourceReference: 'Sentetik sözleşme m.4' }];
      const caseId = await mkCase('a', FILED, [avans({ schedule })]);
      expect((await engine(caseId, '2026-08-16')).segments[0].rate).toBe(0.6);
      const claim = await takip(caseId);
      expect([claim.status, String(claim.body.content).includes('YILLIK %60,00')]).toEqual([200, true]);
    });
  });

  describe('yazılamayan faiz kaydı sessizce düşmez (T-08, T-11, T-14, H-06, K-37, K-47)', () => {
    const CONTRACT = (second: number) => [
      { kind: 'AKDI', currency: 'TRY', validFrom: '2026-01-01', validTo: '2026-10-31', annualRatePercent: 36.5, sourceReference: 'Sentetik sözleşme m.5' },
      { kind: 'AKDI', currency: 'TRY', validFrom: '2026-11-01', validTo: null, annualRatePercent: second, sourceReference: 'Sentetik sözleşme m.5' },
    ];
    it.each<[string, () => ItemInput[], string]>([
      ['faizin bitiş günü yazılı', () => [legal({ end: '2026-11-01' })], 'FAIZ_BITIS_GUNU_YAZILAMIYOR'],
      ['sözleşme oranı takipten sonra değişiyor', () => [{ code: 'CONTRACTUAL', schedule: CONTRACT(73) }], 'DONEMLI_ORAN_YAZILAMIYOR'],
      ['akdi faiz takipten sonra bitip yasal faize dönüyor', () => [legal({ schedule: CONTRACT(36.5).slice(0, 1) })], 'DONEMLI_ORAN_YAZILAMIYOR'],
      ['takip sonrası faiz ayrı kalem', () => [legal(), recorded('POST_INTEREST', 300)], 'TAKIP_SONRASI_FAIZ_KAYDI'],
      ['işlemiş faiz tutarı yalnız asıl alacak satırında', () => [legal({ metadata: { dueInterest: { interestAmount: 412.37 } } })], 'ISLEMIS_FAIZ_KALEMI_EKSIK'],
      ['yan alacağa da faiz isteniyor', () => [legal(), { itemType: 'ATTORNEY_FEE', amount: 900, type: 'YASAL', code: 'LEGAL_3095' }], 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR'],
    ])('%s: takip talebi nedeniyle durur', async (_name, items, code) => {
      const caseId = await mkCase('a', FILED, items());
      for (const res of [await takip(caseId), await get(`/template-engine/case/${caseId}/udf?type=takip-talebi`), await get(`/pdf/takip-talebi/${caseId}`)]) expect(codeOf(res)).toEqual({ status: 400, code });
    });

    it('oranı değişmeyen sözleşme çizelgesi tek oranla yazılır; takip sonrası faiz kalemi ödeme emrini de durdurur', async () => {
      const flat = await mkCase('a', FILED, [{ code: 'CONTRACTUAL', schedule: CONTRACT(36.5) }]);
      expect(String((await takip(flat)).body.content)).toContain('YILLIK %36,50');
      const post300 = await mkCase('a', FILED, [legal(), recorded('POST_INTEREST', 300)]);
      expect(codeOf(await order(post300))).toEqual({ status: 400, code: 'TAKIP_SONRASI_FAIZ_KAYDI' });
      expect(codeOf(await get(`/documents/case/${post300}/payment-order`))).toEqual({ status: 400, code: 'TAKIP_SONRASI_FAIZ_KAYDI' });
    });

    it('dövizli dosyada kayıtlı cümle seçilen faiz türünden başkasını söylüyorsa belge durur', async () => {
      const schedule = [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-01-01', validTo: null, annualRatePercent: 9, sourceReference: 'Sentetik sözleşme m.1' }];
      const caseId = await mkCase('a', FILED, [{ amount: 1_000, code: 'CONTRACTUAL', schedule }], {
        currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: 40, exchangeDate: day(FILED), fxRateSource: 'Sentetik bülten', fxTlEquivalent: 40_000,
        interestDescription: 'fiili ödeme günündeki kur üzerinden ticari faizi ile tahsili talebidir.',
      });
      expect(codeOf(await takip(caseId))).toEqual({ status: 400, code: 'FAIZ_CUMLESI_TURLE_CELISIYOR' });
    });
  });

  describe('dövizli talepte biçim, kur ve Türk Lirası karşılığı yazılır (H-05, K-20)', () => {
    const FX = { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: 41.25, exchangeDate: day(FILED), fxRateSource: 'Sentetik bülten 1', fxTlEquivalent: 41_250 };
    const item = (): ItemInput => ({ amount: 1_000, code: 'CONTRACTUAL', schedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-01-01', validTo: null, annualRatePercent: 9, sourceReference: 'Sentetik sözleşme m.1' }] });

    it('bütün biçimler aynı karşılığı, kuru, günü ve kaynağı yazar; noktalı satır yoktur', async () => {
      const caseId = await mkCase('a', FILED, [item()], FX);
      const out = await outputs(caseId);
      for (const text of [out.text, out.word, out.pdf]) {
        const flat = stripWhitespace(text);
        for (const part of ['Türk Lirası karşılığı: 41.250,00 TL', '1 USD = 41,2500 TL (15.08.2026 günlü efektif satış kuru; kaynak: Sentetik bülten 1)', 'Talep biçimi:']) expect(flat).toContain(stripWhitespace(part));
        expect(flat).not.toMatch(/karşılığı:\.{3,}/);
      }
      for (const part of ['<TlEquivalent>41250.00</TlEquivalent>', '<Rate>41.25</Rate>', '<RateDate>2026-08-15</RateDate>', '<RateType>EFEKTIF_SATIS</RateType>', '<ClaimForm>FIILI_ODEME_KURU</ClaimForm>']) expect(out.xml).toContain(part);
      expect(String((await order(caseId)).body.content)).toContain('Türk Lirası karşılığı: 41.250,00 TL');
      expect(documentText(await binary(`/documents/case/${caseId}/payment-order`))).toContain('41.250,00 TL');
    });

    it.each<[string, Record<string, unknown>, string]>([
      ['karşılık yazılmamış', { fxTlEquivalent: null }, 'DOVIZ_TALEP_BILGISI_EKSIK'],
      ['kaynak yazılmamış', { fxRateSource: null }, 'DOVIZ_TALEP_BILGISI_EKSIK'],
      ['karşılık kurla uyuşmuyor', { fxTlEquivalent: 40_000 }, 'DOVIZ_TALEP_BILGISI_CELISKILI'],
      ['takip tarihi kuru seçilmiş, kur günü başka', { fxClaimForm: 'TAKIP_TARIHI_KURU', exchangeDate: day('2026-08-14') }, 'DOVIZ_TALEP_BILGISI_CELISKILI'],
    ])('%s: takip talebi ve iki ödeme emri durur', async (_name, extra, code) => {
      const caseId = await mkCase('a', FILED, [item()], { ...FX, ...extra });
      for (const res of [await takip(caseId), await order(caseId), await get(`/documents/case/${caseId}/payment-order`)]) expect(codeOf(res)).toEqual({ status: 400, code });
    });

    it('takip tarihi kuruyla Türk Lirasına çevrilen talepte faiz TL karşılığına TL faiziyle istenir; tür seçilmemişse durur', async () => {
      const form = { ...FX, fxClaimForm: 'TAKIP_TARIHI_KURU' };
      const caseId = await mkCase('a', FILED, [{ amount: 1_000, type: 'YASAL', code: 'LEGAL_3095' }], form);
      const claim = await takip(caseId);
      expect([claim.status, claim.body.message]).toEqual([200, undefined]);
      const text = String(claim.body.content);
      expect(text).toContain('asıl alacağın Türk Lirası karşılığına işleyecek (YILLIK %31,00 (YASAL) değişen oranlarda)');
      expect(text).toContain('Türk Lirası karşılığı: 41.250,00 TL');
      const none = await mkCase('a', FILED, [item()], { ...form, metadata: {} });
      expect(codeOf(await takip(none))).toEqual({ status: 400, code: REJECTION_CODE });
    });

    describe('takip kuruyla TL’ye çevrilen alacağa takipten önce döviz faizi işlemişse belge durur (B1)', () => {
      const EARLY = '2026-05-15';
      const usd = [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2026-01-01', validTo: '2026-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı 1' }];
      const early = (extra: ItemInput = {}): ItemInput => ({ amount: 1_000, type: 'YASAL', code: 'LEGAL_3095', schedule: usd, start: EARLY, ...extra });
      const form = { ...FX, fxClaimForm: 'TAKIP_TARIHI_KURU' };
      const ciktilar = (id: string): Array<[string, Promise<{ status: number; body: unknown }>]> => [
        ['takip talebi', takip(id) as never], ['takip talebi Word', binary(`/template-engine/case/${id}/word?type=takip-talebi`) as never],
        ['takip talebi PDF', binary(`/template-engine/case/${id}/pdf?type=takip-talebi`) as never], ['takip talebi XML', binary(`/template-engine/case/${id}/xml?type=takip-talebi`) as never],
        ['takip talebi UDF', get(`/template-engine/case/${id}/udf?type=takip-talebi`) as never], ['ödeme emri', order(id) as never],
        ['ödeme emri Word', binary(`/template-engine/case/${id}/word?type=odeme-emri`) as never], ['/documents ödeme emri', get(`/documents/case/${id}/payment-order`) as never],
      ];

      it('bütün faizli takip belgeleri ve UYAP denetimi aynı açık nedenle durur; hesap saklanmaz', async () => {
        const caseId = await mkCase('a', FILED, [early()], form);
        for (const [ad, istek] of ciktilar(caseId)) {
          const res = await istek;
          const { code, message } = jsonOf(res);
          expect({ ad, status: res.status, code, message: code === 'DOVIZ_TAKIP_ONCESI_FAIZ' ? null : message }).toEqual({ ad, status: 400, code: 'DOVIZ_TAKIP_ONCESI_FAIZ', message: null });
          for (const parca of ['15.05.2026', 'Türk Lirası', 'takip gününden önce', 'işlemiş faiz']) expect(message).toContain(parca);
        }
        expect(JSON.stringify((await get(`/uyap-export/validate/${caseId}`)).body.errors)).toContain('Takip gününden önce işleyen döviz faizi');
        expect(await records(caseId)).toHaveLength(0);
      });

      it('icra emri de aynı nedenle durur; faiz takip gününden başlıyorsa Türk Lirası karşılığına ister', async () => {
        const ILAMLI = { ...form, proceedingType: 'JUDGMENT_ENFORCEMENT' };
        const [erken, takipten] = [await mkCase('a', FILED, [early()], ILAMLI), await mkCase('a', FILED, [early({ start: FILED })], ILAMLI)];
        for (const path of [`/template-engine/icra-emri/case/${erken}`, `/template-engine/case/${erken}/word?type=icra-emri`, `/template-engine/case/${erken}/pdf?type=icra-emri`]) {
          const res = await binary(path);
          expect({ path, status: res.status, code: jsonOf(res).code }).toEqual({ path, status: 400, code: 'DOVIZ_TAKIP_ONCESI_FAIZ' });
        }
        const cikan = await get(`/template-engine/icra-emri/case/${takipten}`);
        expect(cikan.status).toBe(200);
        expect(String(cikan.body.content)).toContain('asıl alacağın Türk Lirası karşılığına işleyecek');
      });

      it('belge gününe kadar tutar yazan, başlangıç günü de basan kayıtlı şablon aynı nedenle durur; gün basmayan şablon çıkar', async () => {
        const caseId = await mkCase('a', FILED, [early()], form);
        const sablon = async (key: string, templateContent: string) =>
          (await db.documentTemplate.create({ data: { code: `B1_${key}_${suffix}`, name: 'Sentetik', title: 'Sentetik', category: 'HACIZ_MUZEKKERESI', templateContent } as never })).code;
        const kodlar = [await sablon('GUNLU', 'Faiz başlangıcı: {{interestStartDate}}'), await sablon('GUNSUZ', 'Dosya: {{fileNumber}}')];
        try {
          const [gunlu, gunsuz] = [await get(`/documents/case/${caseId}/generate/${kodlar[0]}`), await get(`/documents/case/${caseId}/generate/${kodlar[1]}`)];
          expect([codeOf(gunlu), gunsuz.status]).toEqual([{ status: 400, code: 'DOVIZ_TAKIP_ONCESI_FAIZ' }, 200]);
        } finally {
          await db.documentTemplate.deleteMany({ where: { code: { in: kodlar } } });
        }
      });

      it('kalemlerin başlangıcı farklı biçimde yazılıysa da en erken gün görülür: senette günü yazılmamış kalemin vadesi', async () => {
        const senet = { ...form, type: 'BOND', proceedingType: 'CAMBIO' };
        const vadeli = early({ undated: 'YOK', due: EARLY });
        const sonra = early({ amount: 500, start: '2026-08-20' });
        const [tek, iki] = [await mkCase('a', FILED, [vadeli], senet), await mkCase('a', FILED, [vadeli, sonra], { ...senet, fxTlEquivalent: 61_875 })];
        for (const id of [tek, iki]) expect([codeOf(await takip(id)), codeOf(await order(id))]).toEqual(Array(2).fill({ status: 400, code: 'DOVIZ_TAKIP_ONCESI_FAIZ' }));
      });

      it('takip gününden başlayan faiz, ayrı kayıtlı işlemiş faiz, faizsiz alacak, dövizde kalan talep ve vade kuru bu nedenle durmaz; takip öncesi faiz tutarla istenir (soru 13-A)', async () => {
        const kapali = async (items: ItemInput[], extra: Record<string, unknown>) => {
          const id = await mkCase('a', FILED, items, extra);
          return [codeOf(await takip(id)), codeOf(await order(id)), codeOf(await get(`/documents/case/${id}/payment-order`))];
        };
        const cikar = Array(3).fill({ status: 200, code: undefined });
        expect(await kapali([early({ start: FILED })], form)).toEqual(cikar);
        expect(await kapali([early(), recorded('INTEREST', 22.43)], { ...form, fxTlEquivalent: 42_175.24 })).toEqual(cikar);
        expect(await kapali([recorded('PRINCIPAL', 1_000)], form)).toEqual(cikar);
        // İşlemiş faiz (2,47 USD) toplama girer: kayıtlı Türk Lirası karşılığı da onu içermelidir
        expect(await kapali([{ ...item(), start: '2026-08-05' }], FX)).toEqual(Array(3).fill({ status: 400, code: 'DOVIZ_TALEP_BILGISI_CELISKILI' }));
        expect(await kapali([{ ...item(), start: '2026-08-05' }], { ...FX, fxTlEquivalent: 41_351.89 })).toEqual(cikar);
        // Vade kuruyla çevrilen alacağın faizi Türk Lirasıdır; dövizli toplama satır olarak eklenemez, kalem istenir
        expect(await kapali([early({ start: '2026-08-05', due: '2026-08-05' })], { ...FX, fxClaimForm: 'VADE_KURU', exchangeDate: day('2026-08-05') })).toEqual(Array(3).fill({ status: 400, code: 'ISLEMIS_FAIZ_KALEMI_GEREKLI' }));
      });
    });

    it('taslakta kur kaydı yoktur: karşılığın yeri noktayla boş bırakılmaz', async () => {
      for (const format of ['word', 'pdf'] as const) {
        const res = await post(`/template-engine/takip-talebi/${format}`, draft({ type: 'CONTRACTUAL', rate: 9 }, FILED, 'USD')).responseType('blob');
        const text = stripWhitespace(format === 'word' ? wordText(res.body as Buffer) : extractPdfText(res.body as Buffer).text);
        expect({ format, nokta: /\.{6,}TL/.test(text), not: text.includes(stripWhitespace('Taslakta Türk Lirası karşılığı yoktur')) }).toEqual({ format, nokta: false, not: true });
      }
    });
  });

  it('kaleme tablodan farklı oran yazılmışsa ödeme ve icra emri de durur; oran aynıysa ya da sözleşme oranıysa çıkar (B-3)', async () => {
    const ILAMLI = { proceedingType: 'JUDGMENT_ENFORCEMENT' };
    const yollar = (id: string) => [`/template-engine/odeme-emri/case/${id}`, `/template-engine/case/${id}/pdf?type=odeme-emri`, `/template-engine/case/${id}/word?type=odeme-emri`, `/documents/case/${id}/payment-order`];
    const sonuc = async (paths: string[]) => { const out = []; for (const path of paths) { const res = await binary(path); out.push(res.status === 200 ? { status: 200 } : codeOf(res)); } return out; };
    const farkli = await mkCase('a', FILED, [legal({ rate: 30.99 })]);
    const dur = { status: 400, code: 'FAIZ_ORANI_TABLODAN_FARKLI' };
    expect(await sonuc(yollar(farkli))).toEqual(Array(4).fill(dur));
    const { message } = jsonOf(await order(farkli));
    for (const parca of ['%30,99', '%31']) expect(message).toContain(parca);
    // Sıfır da yazılmış bir orandır: yazılmamış sayılmaz
    expect(await sonuc(yollar(await mkCase('a', FILED, [legal({ rate: 0 })])))).toEqual(Array(4).fill(dur));
    // Takip talebi aynı kalemde UYAP karşılaştırmasında durur (karşılaştırma burada GERÇEK kodla koşar)
    const compare = jest.mocked(compareInterestClaims);
    compare.mockImplementation(jest.requireActual('../takip-talebi-interest-parity').compareInterestClaims);
    try {
      expect(codeOf(await takip(farkli))).toEqual({ status: 400, code: 'TAKIP_UYAP_FARKI' });
    } finally {
      compare.mockImplementation(() => []);
    }
    const ilamli = await mkCase('a', FILED, [legal({ rate: 30.99 })], ILAMLI);
    expect(await sonuc([`/template-engine/icra-emri/case/${ilamli}`])).toEqual([dur]);
    // İki kalemden biri farklıysa da durur
    expect(await sonuc(yollar(await mkCase('a', FILED, [legal(), avans({ amount: 777.43, rate: 39 })])))).toEqual(Array(4).fill(dur));
    const cikar = Array(4).fill({ status: 200 });
    for (const kalem of [legal({ rate: 31 }), legal(), { code: 'CONTRACTUAL', rate: 9 }]) expect(await sonuc(yollar(await mkCase('a', FILED, [kalem])))).toEqual(cikar);
  });

  it('ödeme emri takip talebindeki faizin türünü, oranını ve başlangıcını yazar (İİK m.60/2-1); faizsiz dosyada cümle yoktur', async () => {
    const pdfOf = async (caseId: string) => stripWhitespace(extractPdfText((await binary(`/template-engine/case/${caseId}/pdf?type=odeme-emri`)).body as Buffer).text);
    const emirler = async (caseId: string) => [stripWhitespace(String((await order(caseId)).body.content)), await pdfOf(caseId), stripWhitespace(documentText(await binary(`/documents/case/${caseId}/payment-order`)))];
    const caseId = await mkCase('a', FILED, [legal()]);
    const istek = /ve \S+ tarihinden itibaren asıl alacağa işleyecek \([^)]*\([^)]*\)[^)]*\) faizi ile tahsili/.exec(String((await takip(caseId)).body.content));
    expect(istek?.[0]).toContain('YILLIK %31,00 (YASAL)');
    for (const emir of await emirler(caseId)) expect(emir).toContain(stripWhitespace(istek![0]));
    for (const emir of await emirler(await mkCase('a', FILED, [recorded('PRINCIPAL', 777.43)]))) expect(emir).not.toMatch(/faiziile|takiptalebindekiisteği/i);
  });

  it('ödeme emri metni süreleri takip yoluna göre yazar: ilamsızda 7 gün icra dairesi, kambiyoda 10 gün ödeme ve 5 gün icra mahkemesi', async () => {
    const metin = async (extra: Record<string, unknown>) => {
      const caseId = await mkCase('a', FILED, [legal()], extra);
      if (extra.proceedingType) await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'BONO', serialNo: 'SNT-7', issueDate: day('2026-01-05'), amount: 36_500, currency: 'TRY' } as never });
      const res = await order(caseId);
      expect([res.status, res.body.message]).toEqual([200, undefined]);
      return String(res.body.content);
    };
    const adi = await metin({});
    expect(adi).toContain('tebliğinden itibaren 7 GÜN içinde yukarıda yazılı borcu ve takip masraflarını icra dairesinin banka hesabına ödemeniz');
    expect(adi).toContain('takip hakkına itirazınız varsa bunu aynı süre içinde icra dairesine bildirmeniz');
    const kambiyo = await metin({ proceedingType: 'CAMBIO' });
    expect(kambiyo).toContain('10 GÜN içinde yukarıda yazılı borcu ve takip masraflarını icra dairesinin banka hesabına ödemeniz'); // m. 168/2
    expect(kambiyo.match(/5 GÜN içinde/g)).toHaveLength(3); // m. 168/3, 4, 5
    expect(kambiyo).not.toContain('aynı süre');
  });

  it.each([['2026-02-02', true], [null, false]] as const)('çek numarası ve ibraz günü bütün biçimlerde çek kaydından okunur; kalemin vadesi ibraz günü diye basılmaz: %s', async (presentment, printed) => {
    const caseId = await mkCase('a', FILED, [{ noInterest: true, due: '2026-03-03' }, recorded('CHECK_PENALTY', 3_650)], { proceedingType: 'CAMBIO', type: 'CHECK' });
    await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'CEK', serialNo: 'SNT-77743', issueDate: day('2026-01-05'), presentmentDate: presentment && day(presentment), presentmentDateSource: presentment && 'Sentetik banka şerhi', bankName: 'Sentetik Banka', amount: 36_500, currency: 'TRY' } as never });
    const out = await outputs(caseId);
    for (const [name, text] of Object.entries({ metin: out.text, word: out.word, pdf: out.pdf })) {
      const flat = stripWhitespace(text);
      expect({ name, no: flat.includes('ÇekNo:SNT-77743'), ibraz: /İbrazTarihi:02\.02\.2026/.test(flat), bos: /İbrazTarihi:(?!\d)/.test(flat), vade: /İbrazTarihi:03\.03\.2026/.test(flat) }).toEqual({ name, no: true, ibraz: printed, bos: false, vade: false });
    }
    expect(out.xml).toContain('<InstrumentNo>SNT-77743</InstrumentNo>');
  });

  /** İşlemiş faiz kayıtlı kalemden, yoksa hesap motorundan ayrı satır yazılır; işleyecek faiz takip gününden istenir (soru 13-A). */
  it.each<[string, number, number | null, string]>([
    ['faiz takipten önce başlıyor', 36_501.37, null, '2026-08-01'],
    ['işlemiş faiz ayrı kalem', 36_501.37, 777.43, FILED],
  ])('belge, ekran ve UYAP denetimi aynı tutarı, aynı başlangıcı ve aynı oranı verir: %s', async (_ad, principal, interest, start) => {
    const caseId = await mkCase('a', FILED, [legal({ amount: principal, start: '2026-08-01' }), ...(interest === null ? [] : [recorded('INTEREST', interest)])]);
    const accrued = interest ?? 434.02; // 36.501,37 × %31 × 14 / 365
    const total = Math.round((principal + accrued) * 100) / 100;
    const items = [principal, accrued];

    const screen = (await get(`/cases/${caseId}/calculation-summary?date=2026-08-16`)).body.motorHesabi.paraBirimleri[0];
    const running = screen.donemler.filter((row: any) => row.bolum === 'ASIL_ALACAK');
    expect(screen).toMatchObject({ durum: 'HESAPLANDI', asilAlacak: principal });
    expect(screen.takipOncesiFaiz).toBe(accrued); // ekran ile belge aynı tutar; aynı dönem ikinci kez hesaplanmaz
    expect(running[0]).toMatchObject({ baslangic: start, oranYuzde: 31, matrah: principal, oranSatiriId: rateIds.legal31 });
    expect(new Set(running.map((row: any) => row.oranYuzde))).toEqual(new Set([31]));

    const out = await outputs(caseId);
    for (const text of [out.text, out.word, out.pdf]) {
      const flat = stripWhitespace(text);
      for (const part of [...items.map((amount) => `${tl(amount)} TL`), `${tl(total)} TL tutarındaki alacağın`, 'YILLIK %31,00 (YASAL)', 've takip tarihinden itibaren asıl alacağa']) expect(flat).toContain(stripWhitespace(part));
    }
    expect(out.xml).toContain(`<Total>${total}</Total>`);
    expect(out.xml).toContain(`<RateId>${rateIds.legal31}</RateId>`);
    expect((await get(`/documents/case/${caseId}/preview-data`)).body.amounts).toMatchObject({ principal, interest: accrued, total });
    for (const emir of [String((await order(caseId)).body.content), documentText(await binary(`/documents/case/${caseId}/payment-order`))]) expect(emir).toContain(tl(total));

    const uyap = await eTakipXml(app, caseId, t.a, admin.a);
    expect([...uyap.matchAll(/alacakKalemTutar="([\d.]+)"/g)].map(([, amount]) => Number(amount))).toEqual(interest === null ? [principal] : items); // UYAP dosyası (kapalı) kaydı yazar: türetilen satır yok, faiz kendi gününden
    expect(faizBaslangiclari(uyap)).toEqual([start]); // yalnız asıl alacak; işlemiş faize ayrıca faiz yazılmaz
    expect((await get(`/uyap-export/validate/${caseId}`)).body.errors).toEqual([KAPI_ILETISI]); // öteki denetimlerde neden yok
    // Karşılaştırma burada GERÇEK kodla koşar: tür, başlangıç ve kalem aynıdır; kaleme yazılmayan kanuni faiz oranını iki taraf da
    // aynı doğrulanmış tablodan okur (GO-06H, 1). Fark kalmaz, takip talebi çıkar.
    const compare = jest.mocked(compareInterestClaims);
    compare.mockClear();
    compare.mockImplementation(jest.requireActual('../takip-talebi-interest-parity').compareInterestClaims);
    try {
      expect((await takip(caseId)).status).toBe(200); // denetim hiç çağrılmadan
      expect(compare).toHaveBeenCalled();
      expect((await get(`/uyap-export/validate/${caseId}`)).body.errors).toEqual([KAPI_ILETISI]);
    } finally {
      compare.mockImplementation(() => []);
    }
  });

  it('UYAP denetimi, tablodan okunan faiz oranının dosyaya yazılmadığını söyler; faizsiz dosyada söylemez (B-4)', async () => {
    const uyarilar = async (item: ItemInput) => (await get(`/uyap-export/validate/${await mkCase('a', FILED, [item])}`)).body.warnings as string[];
    const not = expect.stringContaining('faiz oranını yazmaz');
    expect(await uyarilar(legal())).toContainEqual(not);
    expect(await uyarilar(recorded('PRINCIPAL', 777.43))).not.toContainEqual(not);
  });

  it('takip talebi üretildikten sonra değişen alacakla ödeme emri çıkmaz; takip talebi yenilenince açılır (soru 12-A)', async () => {
    const caseId = await mkCase('a', FILED, [legal({ amount: 777.43 })]);
    const emirler = async () => [await order(caseId), await get(`/template-engine/case/${caseId}/word?type=odeme-emri`), await get(`/documents/case/${caseId}/payment-order`)].map((res) => (res.status === 200 ? 200 : jsonOf(res)));
    // Takip talebi hiç üretilmemiş dosyada karşılaştırılacak belge yoktur
    expect(await emirler()).toEqual([200, 200, 200]);
    expect((await takip(caseId)).status).toBe(200);
    // Takipten sonraki tahsilat takipte istenen alacağı değiştirmez
    await collect(caseId, 111.11, '2026-09-10');
    expect(await emirler()).toEqual([200, 200, 200]);

    await db.claimItem.updateMany({ where: { caseId }, data: { amount: 888.54, originalAmount: 888.54, demandedAmount: 888.54 } });
    const onceki = (await records(caseId)).length;
    for (const yanit of await emirler()) {
      expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI', message: expect.stringContaining('asıl alacak (takip talebi: 777,43 TRY; bugün: 888,54 TRY)') });
    }
    expect(await records(caseId)).toHaveLength(onceki); // duran belge kayıt bırakmaz
    expect((await takip(caseId)).status).toBe(200);
    expect(await emirler()).toEqual([200, 200, 200]);

    // Takip günü ve faizin oranı değişirse de aynı kural geçerlidir
    await db.case.update({ where: { id: caseId }, data: { caseDate: day('2026-07-20'), startDate: day('2026-07-20') } });
    await db.claimItem.updateMany({ where: { caseId }, data: { interestStartDate: day('2026-07-20') } });
    for (const yanit of await emirler()) expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI', message: expect.stringMatching(/takip günü \(takip talebi: 15\.08\.2026; bugün: 20\.07\.2026\)/) });
  });

  describe('takip talebinden sonra değişen faiz isteği ödeme ve icra emrini durdurur (soru 12-A)', () => {
    /** Ödeme / icra emrinin bütün biçimleri: metin, PDF, Word ve ayrı düzendeki ödeme emri. */
    const emirler = async (caseId: string, tur = 'odeme-emri') => {
      const yollar = [`/template-engine/${tur}/case/${caseId}`, `/template-engine/case/${caseId}/pdf?type=${tur}`, `/template-engine/case/${caseId}/word?type=${tur}`, ...(tur === 'odeme-emri' ? [`/documents/case/${caseId}/payment-order`] : [])];
      const sonuc: unknown[] = [];
      for (const yol of yollar) {
        const res = await binary(yol);
        sonuc.push(res.status === 200 ? 200 : { code: jsonOf(res).code, farklar: jsonOf(res).farklar });
      }
      return sonuc;
    };
    const FAIZSIZ = () => ({ interestAccrualStatus: 'NO_INTEREST', interestType: null, interestTypeCode: null, interestRate: null, interestStartDate: null, interestStartDateProvenance: null, noInterestReason: 'sentetik', noInterestConfirmedById: admin.a, noInterestConfirmedAt: new Date() });
    const FAIZLI = { interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: day(FILED), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED', noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null };
    const YASAL = 'yasal faiz (3095 s.K. m.1)';
    const AVANS = 'ticari temerrüt faizi (TCMB avans, 3095 s.K. m.2/2)';

    it.each<[string, ItemInput, () => object, string, string]>([
      ['faiz kaldırıldı', legal({ amount: 777.43 }), FAIZSIZ, YASAL, 'faiz istenmiyor'],
      ['faiz eklendi', recorded('PRINCIPAL', 777.43), () => FAIZLI, 'faiz istenmiyor', YASAL],
      ['başlangıç takip gününden sonraya alındı', legal({ amount: 777.43 }), () => ({ interestStartDate: day('2026-09-20') }), YASAL, `${YASAL}, 20.09.2026 gününden`],
    ])('%s', async (_ad, kalem, degisiklik, eski, yeni) => {
      const fark = { code: 'TAKIP_TALEBI_DEGISTI', farklar: [`faiz isteği (takip talebi: ${eski}; bugün: ${yeni})`] };
      for (const [tur, ek] of [['odeme-emri', {}], ['icra-emri', { proceedingType: 'JUDGMENT_ENFORCEMENT' }]] as const) {
        const caseId = await mkCase('a', FILED, [kalem], ek);
        expect((await takip(caseId)).status).toBe(200);
        expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
        const onceki = (await records(caseId)).length;
        await db.claimItem.updateMany({ where: { caseId }, data: degisiklik() as never });
        for (const emir of await emirler(caseId, tur)) expect({ tur, emir }).toEqual({ tur, emir: fark });
        expect(await records(caseId)).toHaveLength(onceki);
        // Takip talebi yeni hâliyle üretilirse emir de çıkar
        expect((await takip(caseId)).status).toBe(200);
        expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
      }
    });

    it.each<[string, object, string]>([
      ['kur', { fxRate: 50, fxTlEquivalent: 50_000 }, 'kur (takip talebi: 41,2500 TL; bugün: 50,0000 TL)'],
      ['talep biçimi', { fxClaimForm: 'AYNEN_ODEME' }, 'döviz talep biçimi (takip talebi: Fiilî ödeme günündeki kur; bugün: '],
      ['kur türü', { fxRateType: 'DOVIZ_SATIS' }, 'kur türü (takip talebi: efektif satış kuru; bugün: döviz satış kuru)'],
      ['kur günü', { exchangeDate: day('2026-08-14') }, 'kur günü (takip talebi: 15.08.2026; bugün: 14.08.2026)'],
    ])('dövizli talepte %s değişirse de durur; takip talebi yenilenince çıkar', async (_ad, degisiklik, beklenen) => {
      const caseId = await mkCase('a', FILED, [{ amount: 1_000, code: 'CONTRACTUAL', schedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-01-01', validTo: null, annualRatePercent: 9, sourceReference: 'Sentetik sözleşme m.1' }] }],
        { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: 41.25, exchangeDate: day(FILED), fxRateSource: 'Sentetik bülten', fxTlEquivalent: 41_250 });
      expect((await takip(caseId)).status).toBe(200);
      expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
      await db.case.update({ where: { id: caseId }, data: degisiklik as never });
      for (const emir of await emirler(caseId)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: [expect.stringContaining(beklenen)] });
      expect((await takip(caseId)).status).toBe(200);
      expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
    });

    const ilamDegis = (data: object) => (caseId: string) => db.caseJudgment.updateMany({ where: { caseId }, data: data as never });
    const dosyaDegis = (data: object) => (caseId: string) => db.case.update({ where: { id: caseId }, data: data as never });
    const ILAMLI_DOSYA = { proceedingType: 'JUDGMENT_ENFORCEMENT' };

    it.each<[string, string, ItemInput[], Record<string, unknown>, (caseId: string) => Promise<unknown>, string]>([
      ['ilamın mahkemesi', 'icra-emri', [legal()], ILAMLI_DOSYA, ilamDegis({ courtName: 'Sentetik 9. Asliye Hukuk Mahkemesi' }), 'dayanak belge (takip talebi: Mahkeme ilamı, Sentetik 1. Asliye Hukuk Mahkemesi'],
      ['ilamın esas ve karar numarası', 'icra-emri', [legal()], ILAMLI_DOSYA, ilamDegis({ caseNo: '2024/9', decisionNo: '2025/9' }), 'dayanak belge (takip talebi: Mahkeme ilamı'],
      ['dayanak belgenin türü', 'icra-emri', [legal()], ILAMLI_DOSYA, ilamDegis({ metadata: { belge: { tur: 'NOTER_SENEDI', yevmiyeNo: '77' } } }), 'bugün: Noter senedi'],
      ['ilamlıdan nafakaya', 'icra-emri', [legal()], ILAMLI_DOSYA, dosyaDegis({ subCategory: 'NAFAKA' }), 'takip yolu (takip talebi: ilamlı takip, HACİZ; bugün: nafaka ilamına dayalı takip, HACİZ)'],
      ['hacizden iflasa', 'odeme-emri', [legal()], {}, dosyaDegis({ proceedingType: 'BANKRUPTCY', bankruptcyType: 'ORDINARY' }), 'takip yolu (takip talebi: ilamsız takip, HACİZ; bugün: ilamsız takip, İFLAS)'],
      ['kalem kaydı olmayan eski dosyanın tutarı', 'odeme-emri', [], { principalAmount: 700 }, dosyaDegis({ principalAmount: 900 }), 'asıl alacak (takip talebi: 700,00 TRY; bugün: 900,00 TRY)'],
    ])('hesabın okumadığı bilgi değişirse de durur: %s', async (_ad, tur, kalemler, ek, degisiklik, beklenen) => {
      const caseId = await mkCase('a', FILED, kalemler, ek);
      expect((await takip(caseId)).status).toBe(200);
      expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
      await degisiklik(caseId);
      for (const emir of await emirler(caseId, tur)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: [expect.stringContaining(beklenen)] });
      expect((await takip(caseId)).status).toBe(200);
      expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
    });

    it('ilamın özeti ve kesinleşmesi emri durdurmaz; yol ve ilam bilgisi tutulmamış eski kayıt fark sayılmaz; kayıt bugünkü hesapla farklı görünmez', async () => {
      const caseId = await mkCase('a', FILED, [legal()], ILAMLI_DOSYA);
      expect((await takip(caseId)).status).toBe(200);
      await ilamDegis({ judgmentSummary: 'Başka özet', isFinalized: true, finalizationDate: day('2026-08-20') })(caseId);
      expect(new Set(await emirler(caseId, 'icra-emri'))).toEqual(new Set([200]));
      const [{ id, createdAt: _c, ...kayit }] = (await records(caseId)).filter((row: any) => row.purpose === 'TAKIP_TALEBI');
      const fark = await get(`/interest-engine/records/${id}/diff`);
      expect(fark.status).toBe(200);
      expect(jsonOf(fark)).toMatchObject({ kayitId: id });
      expect(JSON.stringify(jsonOf(fark))).not.toContain('"talep"');
      const { talep, ...eskiGirdi } = kayit.input as Record<string, unknown>;
      expect(talep).toMatchObject({ istek: { surum: 2, yol: 'ilamlı takip, HACİZ' } });
      await ilamDegis({ courtName: 'Sentetik 9. Asliye Hukuk Mahkemesi' })(caseId);
      await db.interestCalculationRecord.create({ data: { ...kayit, input: eskiGirdi } as never });
      expect(new Set(await emirler(caseId, 'icra-emri'))).toEqual(new Set([200]));
    });

    describe('toplamı koruyan kalem değişikliği', () => {
      const ikiFatura = async () => {
        const caseId = await mkCase('a', FILED, [legal({ amount: 770 }), legal({ amount: 70 })]);
        const [buyuk, kucuk] = await db.claimItem.findMany({ where: { caseId }, orderBy: { demandedAmount: 'desc' } });
        for (const [kalem, description, sortOrder] of [[buyuk, 'SNT-1 no.lu fatura', 1], [kucuk, 'SNT-2 no.lu fatura', 2]] as const) await db.claimItem.update({ where: { id: kalem.id }, data: { description, sortOrder } });
        expect((await takip(caseId)).status).toBe(200);
        expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        return { caseId, buyuk: buyuk.id, kucuk: kucuk.id };
      };
      const tutar = (id: string, amount: number) => db.claimItem.update({ where: { id }, data: { amount, originalAmount: amount, demandedAmount: amount } });
      type Dosya = Awaited<ReturnType<typeof ikiFatura>>;
      const YER = 'hangi kalemin ne kadar ve hangi faizle istendiği (takip talebinden sonra değişti)';

      it.each<[string, (d: Dosya) => Promise<unknown>, string]>([
        ['iki faturaya eşit bölündü', async (d) => { await tutar(d.buyuk, 420); await tutar(d.kucuk, 420); }, '770,00 TRY + 70,00 TRY; bugün: Asıl Alacak'],
        ['iki fatura tek kaleme indi', async (d) => { await db.claimItem.delete({ where: { id: d.kucuk } }); await tutar(d.buyuk, 840); }, 'bugün: Asıl Alacak'],
        ['tutarlar faturalar arasında yer değiştirdi', async (d) => { await tutar(d.buyuk, 70); await tutar(d.kucuk, 770); }, YER],
      ])('%s: dört emir de durur', async (_ad, degisiklik, beklenen) => {
        const dosya = await ikiFatura();
        await degisiklik(dosya);
        for (const emir of await emirler(dosya.caseId)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: [expect.stringContaining(beklenen)] });
        expect((await takip(dosya.caseId)).status).toBe(200);
        expect(new Set(await emirler(dosya.caseId))).toEqual(new Set([200]));
      });

      it('yalnız sırası ya da açıklaması değişen kalem ve açıklamayı tutmayan eski kayıt emri durdurmaz; açıklama kayda düz yazılmaz', async () => {
        const dosya = await ikiFatura();
        const [{ id: _id, createdAt: _c, ...kayit }] = (await records(dosya.caseId)).filter((row: any) => row.purpose === 'TAKIP_TALEBI');
        expect(JSON.stringify(kayit.input)).not.toContain('SNT-1');
        await db.claimItem.update({ where: { id: dosya.buyuk }, data: { sortOrder: 3 } });
        expect(new Set(await emirler(dosya.caseId))).toEqual(new Set([200]));
        await db.claimItem.update({ where: { id: dosya.buyuk }, data: { description: 'SNT-1 sayılı fatura' } });
        expect(new Set(await emirler(dosya.caseId))).toEqual(new Set([200]));
        await db.claimItem.update({ where: { id: dosya.buyuk }, data: { description: 'SNT-1 no.lu fatura' } });
        await tutar(dosya.buyuk, 70);
        await tutar(dosya.kucuk, 770);
        const { talep: _t, ...eski } = kayit.input as Record<string, unknown>;
        await db.interestCalculationRecord.create({ data: { ...kayit, input: eski } as never });
        expect(new Set(await emirler(dosya.caseId))).toEqual(new Set([200]));
      });

      it('faizin türü eşit tutarlı iki fatura arasında yer değiştirirse durur', async () => {
        const dosya = await ikiFatura();
        const [yasal, sabit] = [{ interestType: 'YASAL', interestTypeCode: 'LEGAL_3095' }, FAIZSIZ()];
        await tutar(dosya.buyuk, 420);
        await tutar(dosya.kucuk, 420);
        await db.claimItem.update({ where: { id: dosya.kucuk }, data: sabit as never });
        await metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER);
        try {
          expect((await takip(dosya.caseId)).status).toBe(200);
          expect(new Set(await emirler(dosya.caseId))).toEqual(new Set([200]));
          await db.claimItem.update({ where: { id: dosya.buyuk }, data: sabit as never });
          await db.claimItem.update({ where: { id: dosya.kucuk }, data: { ...FAIZLI, ...yasal } as never });
          for (const emir of await emirler(dosya.caseId)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: [YER] });
        } finally {
          await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
        }
      });
    });

    it('mali izni olmayan kişiye değişen bilgi dökülmez', async () => {
      const caseId = await mkCase('a', FILED, [legal()], ILAMLI_DOSYA);
      expect((await takip(caseId)).status).toBe(200);
      await ilamDegis({ courtName: 'Sentetik 9. Asliye Hukuk Mahkemesi' })(caseId);
      const { id } = await db.user.create({ data: { tenantId: t.a, email: `bm-fark-izinsiz-${suffix}@example.test`, name: 'Sentetik', surname: 'İzinsiz', role: 'ADMIN' } });
      const yanit = jsonOf(await http().get(`/template-engine/icra-emri/case/${caseId}`).set('x-test-user-id', id));
      expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI' });
      expect(yanit).not.toHaveProperty('farklar');
      expect(yanit.message).not.toMatch(/Farklar|takip talebi:|Mahkeme|tahsilat/);
    });

    const KURLU = { currency: 'USD', fxClaimForm: 'TAKIP_TARIHI_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: 41.25, exchangeDate: day(FILED), fxRateSource: 'Sentetik bülten', fxTlEquivalent: 41_250 };
    it.each([['dosya kartının anaparası', false], ['eski alacak satırı', true]] as const)('kalem kaydı olmayan eski dosyada (%s) kur ya da tutar değişirse durur; değişmeyen dosya ve eski kaydı olmayan dosya durmaz', async (_ad, satirli) => {
      const ac = async () => {
        const caseId = await mkCase('a', FILED, [], { ...KURLU, principalAmount: 1000 });
        if (satirli) await db.due.create({ data: { caseId, type: 'PRINCIPAL', description: 'Sentetik', amount: 1000, currency: 'USD', dueDate: day(FILED) } as never });
        return caseId;
      };
      const kur = dosyaDegis({ fxRate: 50, fxTlEquivalent: 50_000 });
      const kayitsiz = await ac();
      expect(new Set(await emirler(kayitsiz))).toEqual(new Set([200]));
      await kur(kayitsiz);
      expect(new Set(await emirler(kayitsiz))).toEqual(new Set([200]));

      const caseId = await ac();
      expect((await takip(caseId)).status).toBe(200);
      expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
      await kur(caseId);
      for (const emir of await emirler(caseId)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: ['kur (takip talebi: 41,2500 TL; bugün: 50,0000 TL)'] });
      expect(jsonOf(await order(caseId)).message).toMatch(/döviz talep bilgisini.*verilen talepteki hâline getirin\. Dosyada kurla sayılan ya da kuru beklenen tahsilat varsa .* önce o tahsilatın iptali gerekebilir\.$/);
      await dosyaDegis({ fxRate: 41.25, fxTlEquivalent: 41_250 })(caseId);
      expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
      if (satirli) await db.due.updateMany({ where: { caseId }, data: { amount: 2000 } });
      await dosyaDegis({ principalAmount: 2000, fxTlEquivalent: 82_500 })(caseId);
      for (const emir of await emirler(caseId)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: ['asıl alacak (takip talebi: 1.000,00 USD; bugün: 2.000,00 USD)'] });
      expect((await takip(caseId)).status).toBe(200);
      expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
    });

    it('kayıtlı ödeme emri şablonu da durur ve hesap kaydı bırakmaz; ödeme emri olmayan şablon etkilenmez', async () => {
      const icerik = 'ÖDEME EMRİ\nAlacaklı: {{creditor.name}}\nBorçlu: {{debtor.name}}\nAsıl alacak: {{principal}} {{currency}}\n{{paymentOrderNotice}}';
      const [emir, yazi] = [`ODEME_EMRI_DOVIZ_${suffix}`, `BM_FARK_YAZI_${suffix}`];
      await db.documentTemplate.create({ data: { code: emir, name: 'Sentetik', title: 'Sentetik', category: 'ODEME_EMRI', templateContent: icerik } as never });
      await db.documentTemplate.create({ data: { code: yazi, name: 'Sentetik', title: 'Sentetik', category: 'DIGER', templateContent: 'Borçlu {{debtor.name}}' } as never });
      try {
        const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)], { ...KURLU, fxClaimForm: 'FIILI_ODEME_KURU' });
        const uret = (kod: string) => get(`/documents/case/${caseId}/generate/${kod}`);
        const ilk = await uret(emir); // takip talebi hiç üretilmemiş
        expect({ status: ilk.status, code: jsonOf(ilk).code }).toEqual({ status: 200, code: undefined });
        expect((await takip(caseId)).status).toBe(200);
        expect((await uret(emir)).status).toBe(200);
        await db.claimItem.updateMany({ where: { caseId }, data: { amount: 2000, originalAmount: 2000, demandedAmount: 2000 } });
        await dosyaDegis({ fxTlEquivalent: 82_500 })(caseId);
        const onceki = (await records(caseId)).length;
        const yanit = await uret(emir);
        expect({ status: yanit.status, ...jsonOf(yanit) }).toMatchObject({ status: 400, code: 'TAKIP_TALEBI_DEGISTI', farklar: [expect.stringContaining('asıl alacak')] });
        expect(await records(caseId)).toHaveLength(onceki);
        expect((await uret(yazi)).status).toBe(200);
        expect((await takip(caseId)).status).toBe(200);
        expect((await uret(emir)).status).toBe(200);
      } finally {
        await db.documentTemplate.deleteMany({ where: { code: { in: [emir, yazi] } } });
      }
    });

    it('takip talebinden sonra alacak kalemi girilen eski dosyada belgeye yazılan toplam karşılaştırılır', async () => {
      const kalemGir = async (tutar: number) => {
        const caseId = await mkCase('a', FILED, [], { principalAmount: 700 });
        expect((await takip(caseId)).status).toBe(200);
        const kaynak = await mkCase('a', FILED, [legal({ amount: tutar })]);
        await db.claimItem.updateMany({ where: { caseId: kaynak }, data: { caseId } });
        await db.case.update({ where: { id: caseId }, data: { principalAmount: tutar } });
        return emirler(caseId);
      };
      expect(new Set(await kalemGir(700))).toEqual(new Set([200]));
      // Kur bilgisi de kalem girilirken değişmişse aranır
      const dovizli = await mkCase('a', FILED, [], { ...KURLU, principalAmount: 1000 });
      expect((await takip(dovizli)).status).toBe(200);
      const kaynak = await mkCase('a', FILED, [legal({ amount: 1000 })], KURLU);
      await db.claimItem.updateMany({ where: { caseId: kaynak }, data: { caseId: dovizli } });
      expect(new Set(await emirler(dovizli))).toEqual(new Set([200]));
      await dosyaDegis({ fxRate: 50, fxTlEquivalent: 50_000 })(dovizli);
      for (const emir of await emirler(dovizli)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: ['kur (takip talebi: 41,2500 TL; bugün: 50,0000 TL)'] });
      for (const emir of await kalemGir(900)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: ['asıl alacak (takip talebi: 700,00 TRY; bugün: 900,00 TRY)'] });
    });

    it('oran aynı kalıp yalnız faiz türü değişirse de durur', async () => {
      const avansGun = '2026-08-01'; // avans oranını o günden sonra kanuni faizle eşitle
      await db.rateSchedule.updateMany({ where: { id: rateIds.avans3975 }, data: { validTo: day('2026-07-31') } });
      const esit = await mkRate('COMMERCIAL_AVANS_3095_2_2', 0.31, avansGun, null);
      try {
        const caseId = await mkCase('a', FILED, [legal({ amount: 777.43 })]);
        expect((await takip(caseId)).status).toBe(200);
        await db.claimItem.updateMany({ where: { caseId }, data: { interestType: 'TICARI', interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' } });
        await db.case.update({ where: { id: caseId }, data: { interestType: 'TICARI' } });
        for (const emir of await emirler(caseId)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar: [`faiz isteği (takip talebi: ${YASAL}; bugün: ${AVANS})`] });
      } finally {
        await db.rateSchedule.delete({ where: { id: esit } });
        await db.rateSchedule.update({ where: { id: rateIds.avans3975 }, data: { validTo: SENTETIK_ORAN_SONU } });
      }
    });

    describe('istek belgeye basıldığı hâliyle saklanır ve karşılaştırılır', () => {
      const kalemYaz = (caseId: string, hangisi: object, data: object) => db.claimItem.updateMany({ where: { caseId, ...hangisi }, data: data as never });
      const YENIDEN = async (caseId: string, tur = 'odeme-emri') => {
        expect((await takip(caseId)).status).toBe(200);
        expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
      };
      const durur = async (caseId: string, farklar: unknown[], tur = 'odeme-emri') => {
        for (const emir of await emirler(caseId, tur)) expect(emir).toEqual({ code: 'TAKIP_TALEBI_DEGISTI', farklar });
      };
      /** Son takip talebi kaydını, istek bilgisi başka biçimde tutulmuş gibi yeniden yazar (kayıt yalnız eklenebilir). */
      const eskiKayit = async (caseId: string, talep?: object) => {
        const [{ id: _id, createdAt: _c, ...kayit }] = (await records(caseId)).filter((row: any) => row.purpose === 'TAKIP_TALEBI').sort((a: any, b: any) => b.createdAt - a.createdAt);
        const { talep: _t, ...girdi } = kayit.input as Record<string, unknown>;
        await db.interestCalculationRecord.create({ data: { ...kayit, input: { ...girdi, ...(talep ? { talep } : {}) } } as never });
      };

      const erkenIkiFatura = async () => {
        const caseId = await mkCase('a', FILED, [legal({ amount: 10_000, start: '2026-06-01' }), legal({ amount: 10_000, start: '2026-07-01' })]);
        const [a, b] = (await db.claimItem.findMany({ where: { caseId }, orderBy: { interestStartDate: 'asc' } })).map(({ id }) => id);
        await kalemYaz(caseId, { id: a }, { description: 'SNT-1 no.lu fatura', sortOrder: 1 });
        await kalemYaz(caseId, { id: b }, { description: 'SNT-2 no.lu fatura', sortOrder: 2 });
        return { caseId, a, b };
      };
      const baslat = (gun: string) => ({ interestStartDate: day(gun) });

      it('işlemiş faizin toplamı aynı kalıp dönemleri değişirse durur', async () => {
        const { caseId, a, b } = await erkenIkiFatura();
        await YENIDEN(caseId);
        await kalemYaz(caseId, { id: { in: [a, b] } }, baslat('2026-06-16'));
        await durur(caseId, [expect.stringMatching(/^alacak kalemi \(takip talebi: İşlemiş Faiz \(01\.06\.2026 - 15\.08\.2026\) 521,92 TRY ve İşlemiş Faiz \(01\.07\.2026 - 15\.08\.2026\) 324,66 TRY; bugün: İşlemiş Faiz \(16\.06\.2026 - 15\.08\.2026\) 423,29 TRY \+ 423,29 TRY\)$/)]);
        await YENIDEN(caseId);
      });

      it('eşit tutarlı iki faturanın erken faiz başlangıcı yer değiştirirse durur', async () => {
        await metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER);
        try {
          const { caseId, a, b } = await erkenIkiFatura();
          await YENIDEN(caseId);
          await kalemYaz(caseId, { id: a }, baslat('2026-07-01'));
          await kalemYaz(caseId, { id: b }, baslat('2026-06-01'));
          await durur(caseId, ['hangi kalemin ne kadar ve hangi faizle istendiği (takip talebinden sonra değişti)']);
          await YENIDEN(caseId);
        } finally {
          await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
        }
      });

      const kalemGir = async (caseId: string, kalem: ItemInput, kart: object = {}) => {
        const kaynak = await mkCase('a', FILED, [kalem]);
        await db.claimItem.updateMany({ where: { caseId: kaynak }, data: { caseId } });
        await dosyaDegis(kart)(caseId);
      };
      it.each<[string, ItemInput, object, unknown[]]>([
        ['faizin türü', avans({ amount: 700 }), { interestType: 'TICARI' }, [`faiz isteği (takip talebi: ${YASAL}; bugün: ${AVANS})`]],
        ['faiz istenmemesi', recorded('PRINCIPAL', 700), {}, [`faiz isteği (takip talebi: ${YASAL}; bugün: faiz istenmiyor)`]],
        ['faizin ileri başlangıcı', legal({ amount: 700, start: '2026-12-01' }), {}, [`faiz isteği (takip talebi: ${YASAL}; bugün: ${YASAL}, 01.12.2026 gününden)`]],
        ['faizin erken başlangıcı', legal({ amount: 700, start: '2026-06-01' }), {}, ['işlemiş faiz (takip talebi: 0,00 TRY; bugün: 36,54 TRY)', 'alacak kalemi (takip talebi: yok; bugün: İşlemiş Faiz (01.06.2026 - 15.08.2026) 36,54 TRY)']],
      ])('kalemsiz eski dosyaya toplamı aynı kalem girilince %s durdurur; eski biçimli kayıtta da yakalanır', async (_ad, kalem, kart, farklar) => {
        for (const eski of [false, true]) {
          const caseId = await mkCase('a', FILED, [], { principalAmount: 700 });
          await YENIDEN(caseId);
          if (eski) await eskiKayit(caseId, { 'takip yolu': 'ilamsız takip, HACİZ', 'istenen toplam': '700,00 TRY', 'alacak kalemi': 'Asıl Alacak (15.08.2026) 700,00 TRY', 'faiz isteği': await eskiFaizCumlesi(caseId) });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          await kalemGir(caseId, kalem, kart);
          await durur(caseId, eski ? [expect.stringContaining('faiz isteği (takip talebi: ')] : farklar);
          await YENIDEN(caseId);
        }
      });
      /** Kalemsiz dosyanın eski biçimde saklanan faiz cümlesi; yalnız belgedeki cümleden okunur. */
      const eskiFaizCumlesi = async (caseId: string): Promise<string> => {
        const servis = app.get(TemplateEngineService, { strict: false }) as unknown as { getCaseData: (...a: unknown[]) => Promise<{ interestInfo: never }> };
        return interestClause((await servis.getCaseData(caseId, t.a, undefined, { type: 'takip-talebi', format: 'TEXT', actorUserId: admin.a, demandOnly: true })).interestInfo).trim();
      };

      it('kalemli dosya kalemsiz kalırsa da aynı karşılaştırma çalışır', async () => {
        const caseId = await mkCase('a', FILED, [avans({ amount: 700, start: '2026-12-01' })], { principalAmount: 700 });
        await YENIDEN(caseId);
        await db.claimItem.deleteMany({ where: { caseId } });
        await dosyaDegis({ interestType: 'YASAL' })(caseId);
        await durur(caseId, [`faiz isteği (takip talebi: ${AVANS}, 01.12.2026 gününden; bugün: ${YASAL})`]);
        await YENIDEN(caseId);
      });

      it('takipten sonra başlayan faizin basılan oranı değişirse durur', async () => {
        const caseId = await mkCase('a', FILED, [legal({ amount: 1_000, start: '2026-09-20' })]);
        await YENIDEN(caseId);
        await db.rateSchedule.updateMany({ where: { id: rateIds.legal31 }, data: { annualRate: 0.37 } });
        try {
          await durur(caseId, ['faiz oranı (takip talebi: %31; bugün: %37)']);
          expect(jsonOf(await order(caseId)).message).toContain('faiz oranını');
        } finally {
          await db.rateSchedule.updateMany({ where: { id: rateIds.legal31 }, data: { annualRate: 0.31 } });
        }
        expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
      });

      describe('kayıtlı takip talebi şablonu da son taleptir', () => {
        const metin = 'TAKİP TALEBİ\nAlacaklı: {{creditor.name}}\nBorçlu: {{debtor.name}}\nAsıl alacak: {{principal}} {{currency}}';
        const kodlar: string[] = [];
        const sablon = async (code: string, templateContent = metin) => {
          kodlar.push(code);
          await db.documentTemplate.create({ data: { code, name: 'Sentetik', title: 'Sentetik', category: 'TAKIP_TALEBI', templateContent } as never });
          return (caseId: string) => get(`/documents/case/${caseId}/generate/${code}`);
        };
        afterAll(() => db.documentTemplate.deleteMany({ where: { code: { in: kodlar } } }));
        const tutarYap = (caseId: string, amount: number) => kalemYaz(caseId, {}, { amount, originalAmount: amount, demandedAmount: amount });

        it('yalnız şablonla üretilen talepten farklı emir durur; şablonla yenileme durmayı kaldırır', async () => {
          const uret = await sablon(`SNT_OZEL_${suffix}`); // adı değil kategorisi takip talebi
          const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)]);
          expect((await uret(caseId)).status).toBe(200);
          const [kayit] = await records(caseId);
          expect(kayit).toMatchObject({ purpose: `SABLON:SNT_OZEL_${suffix}`, input: { talep: { istek: { surum: 2, toplam: { tutar: 1000, paraBirimi: 'TRY' } } } } });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          await tutarYap(caseId, 2000);
          await durur(caseId, ['asıl alacak (takip talebi: 1.000,00 TRY; bugün: 2.000,00 TRY)']);
          expect((await uret(caseId)).status).toBe(200);
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          // Sonra gelen asıl takip talebi de şablonunkinin yerini alır
          await tutarYap(caseId, 3000);
          await YENIDEN(caseId);
        });

        it('istek bilgisi taşımayan eski şablon kaydı son talep sayılmaz: belgenin üretildiği ondan anlaşılamaz; üretilmeyen şablon kayıt bırakmaz', async () => {
          const uret = await sablon(`SNT_ESKI_${suffix}`);
          const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)]);
          await YENIDEN(caseId);
          // Önceki sürüm, reddettiği şablonun hesabını da istek bilgisi olmadan saklıyordu
          await tutarYap(caseId, 2000);
          expect((await uret(caseId)).status).toBe(200);
          const sablonKaydi = (await records(caseId)).find((row: any) => row.purpose.startsWith('SABLON:'))!;
          const { id: _id, createdAt: _c, ...kayit } = sablonKaydi;
          const { talep: _t, ...girdi } = kayit.input as Record<string, unknown>;
          const eski = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)]);
          await YENIDEN(eski);
          await db.interestCalculationRecord.create({ data: { ...kayit, caseId: eski, input: girdi } as never });
          expect(new Set(await emirler(eski))).toEqual(new Set([200])); // boşuna durmaz
          await tutarYap(eski, 2000);
          await durur(eski, ['asıl alacak (takip talebi: 1.000,00 TRY; bugün: 2.000,00 TRY)']); // kaçırmaz
          const bozuk = await sablon(`SNT_BOZUK_${suffix}`, `${metin}\nAsıl alacağa faiz de istenir`);
          const onceki = (await records(caseId)).length;
          expect(jsonOf(await bozuk(caseId)).code).toBe('SABLON_FAIZ_BOLUMU_YAZILAMIYOR');
          expect(await records(caseId)).toHaveLength(onceki);
        });

        it('zorunlu bilgisi eksik dosyada şablonla üretilen talebin isteği de saklanır: yol ya da vade değişirse emir durur', async () => {
          const uret = await sablon(`SNT_IPOTEK_${suffix}`);
          const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)], { executionPath: 'IPOTEK' });
          expect(jsonOf(await takip(caseId)).code).toBe('REHIN_BILGISI_EKSIK');
          expect((await uret(caseId)).status).toBe(200);
          await dosyaDegis({ executionPath: 'HACIZ' })(caseId);
          await durur(caseId, ['takip yolu (takip talebi: ilamsız takip, İPOTEK; bugün: ilamsız takip, HACİZ)']);
          expect((await uret(caseId)).status).toBe(200);
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        });

        it('şablonun bastığı aylık nafaka ve başlangıcı değişirse emir şablonu durur; geçen ay fark değildir', async () => {
          const nafaka = '\n{{creditor.name}}\n{{debtor.name}}\nAsıl: {{principal}} {{currency}}\nAylık Nafaka: {{monthlyAmount}} TL\nDönem: {{nafakaPeriod}}';
          const talep = await sablon(`SNT_NAFAKA_${suffix}`, `TAKİP TALEBİ${nafaka}`);
          const nafakasiz = await sablon(`SNT_NAFAKASIZ_${suffix}`);
          await sablon(`ODEME_EMRI_NAFAKA_${suffix}`, `ÖDEME EMRİ${nafaka}\n{{paymentOrderNotice}}`);
          await db.documentTemplate.update({ where: { code: `ODEME_EMRI_NAFAKA_${suffix}` }, data: { category: 'ODEME_EMRI' } as never });
          const emir = (caseId: string) => get(`/documents/case/${caseId}/generate/ODEME_EMRI_NAFAKA_${suffix}`);
          const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)], { monthlyNafakaAmount: 500, nafakaStartDate: day('2026-01-01') });
          expect([(await talep(caseId)).status, (await emir(caseId)).status]).toEqual([200, 200]);
          await dosyaDegis({ monthlyNafakaAmount: 900, nafakaStartDate: day('2026-03-01') })(caseId);
          const yanit = jsonOf(await emir(caseId));
          expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI', farklar: ['aylık nafaka (takip talebi: 500,00 TRY; bugün: 900,00 TRY)', 'nafaka başlangıcı (takip talebi: 01.01.2026; bugün: 01.03.2026)'] });
          expect(yanit.message).toContain('aylık nafaka bilgisini verilen talepteki hâline getirin');
          expect((await order(caseId)).status).toBe(200); // bu emir aylık nafakayı basmaz
          expect([(await talep(caseId)).status, (await emir(caseId)).status]).toEqual([200, 200]);
          // Talep aylık nafakayı basmadıysa karşılaştırılacak istek yoktur
          expect((await nafakasiz(caseId)).status).toBe(200);
          await dosyaDegis({ monthlyNafakaAmount: 1_000 })(caseId);
          expect((await emir(caseId)).status).toBe(200);
          // Alacak tutarı basmayan, yalnız aylık nafaka yazan talep de son taleptir
          const yalnizNafaka = await sablon(`SNT_YALNIZ_NAFAKA_${suffix}`, 'TAKİP TALEBİ\n{{creditor.name}}\n{{debtor.name}}\nAylık Nafaka: {{monthlyAmount}} TL');
          expect((await yalnizNafaka(caseId)).status).toBe(200);
          await dosyaDegis({ monthlyNafakaAmount: 1_200 })(caseId);
          expect(jsonOf(await emir(caseId)).farklar).toEqual(['aylık nafaka (takip talebi: 1.000,00 TRY; bugün: 1.200,00 TRY)']);
        });
      });

      describe('çek tazminatından sorumlu borçlu', () => {
        const borclu = async (caseId: string, role: string, ek: object = {}) => {
          const { id: debtorId } = await db.debtor.create({ data: { tenantId: t.a, type: 'COMPANY', name: `Sentetik ${role} ${randomUUID().slice(0, 4)}` } as never });
          await db.debtorAddress.create({ data: { debtorId, street: 'Sentetik Sokak No:2', city: 'İstanbul', fullText: 'Sentetik Sokak No:2' } });
          return db.caseDebtor.create({ data: { caseId, debtorId, role, ...ek } as never });
        };
        const cekDosyasi = async () => {
          const caseId = await mkCase('a', FILED, [legal({ due: '2026-08-01' }), recorded('CHECK_PENALTY', 3650)], { proceedingType: 'CAMBIO', type: 'CHECK' });
          await db.caseDebtor.updateMany({ where: { caseId }, data: { role: 'KESIDECI' } as never });
          await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'CEK', serialNo: 'S-1', issueDate: day('2026-08-01'), presentmentDate: day('2026-08-03'), presentmentDateSource: 'şerh', bankName: 'Sentetik Banka', amount: 36500, currency: 'TRY' } as never });
          return caseId;
        };
        beforeAll(() => metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER));
        afterAll(() => metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER));

        it.each([['yeni', false], ['eski', true]] as const)('sorumlu olmayan cirantanın eklenmesi ya da pasife alınması emri durdurmaz (%s biçimli kayıt)', async (_ad, eski) => {
          const caseId = await cekDosyasi();
          await YENIDEN(caseId);
          if (eski) await eskiKayit(caseId, { 'çek tazminatının istendiği borçlu': 'bütün borçlular' });
          const { id } = await borclu(caseId, 'CIRANTA');
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          await YENIDEN(caseId);
          if (eski) await eskiKayit(caseId, { 'çek tazminatının istendiği borçlu': 'yalnız keşideci ile onun avalisti' });
          await db.caseDebtor.update({ where: { id }, data: { lifecycleStatus: 'PASSIVE' } as never });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        });

        it('sorumlu borçlu değişirse durur; ileti kişi adı yazmaz, çıkış yolu borçlu kaydını söyler', async () => {
          const caseId = await cekDosyasi();
          const kesideci = (await db.caseDebtor.findFirstOrThrow({ where: { caseId } })).debtorId;
          await YENIDEN(caseId);
          await borclu(caseId, 'AVAL', { avalForDebtorId: kesideci });
          await durur(caseId, ['çek tazminatından sorumlu tutulan borçlu (takip talebinden sonra değişti)']);
          const { message } = jsonOf(await order(caseId));
          expect(message).toContain('keşideci ve keşidecinin avalisti olan borçlu kaydını verilen talepteki hâline getirin');
          expect(message).not.toMatch(/Sentetik|döviz|takip yolunu|dayanak belge/);
          const [kayit] = (await records(caseId)).filter((row: any) => row.purpose === 'TAKIP_TALEBI');
          expect(JSON.stringify((kayit.input as any).talep)).not.toMatch(/Sentetik/);
          await YENIDEN(caseId);
        });

        it.each<[string, boolean, (caseId: string, ciranta: string) => Promise<unknown>]>([
          ['rolün keşideci yapılması', true, (caseId) => db.caseDebtor.updateMany({ where: { caseId, role: 'ASIL_BORCLU' }, data: { role: 'KESIDECI' } as never })],
          ['çekteki boş keşideci adının yazılması', true, async (caseId) => db.caseInstrument.updateMany({ where: { caseId }, data: { drawerName: (await db.caseDebtor.findFirstOrThrow({ where: { caseId, role: 'ASIL_BORCLU' }, include: { debtor: true } })).debtor.name } })],
          ['cirantanın pasife alınması', true, (_caseId, ciranta) => db.caseDebtor.update({ where: { id: ciranta }, data: { lifecycleStatus: 'PASSIVE' } as never })],
          ['tek borçlunun yanına ciranta eklenmesi', false, (caseId) => borclu(caseId, 'CIRANTA')],
        ])('düzenleyeni kayıttan belirlenemeyen çekte %s durdurmaz', async (_ad, cirantali, degistir) => {
          const caseId = await cekDosyasi();
          await db.caseDebtor.updateMany({ where: { caseId }, data: { role: 'ASIL_BORCLU' } as never });
          const ciranta = cirantali ? (await borclu(caseId, 'CIRANTA')).id : '';
          await YENIDEN(caseId);
          await degistir(caseId, ciranta);
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        });

        it('avalistin kimin lehine aval verdiği sonradan yazılırsa durmaz; bilinen bağın başka borçluya geçmesi durdurur', async () => {
          const caseId = await cekDosyasi();
          const kesideci = (await db.caseDebtor.findFirstOrThrow({ where: { caseId } })).debtorId;
          const [aval, ciranta] = [await borclu(caseId, 'AVAL'), await borclu(caseId, 'CIRANTA')];
          await YENIDEN(caseId);
          await db.caseDebtor.update({ where: { id: aval.id }, data: { avalForDebtorId: kesideci } as never });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          await YENIDEN(caseId);
          await db.caseDebtor.update({ where: { id: aval.id }, data: { avalForDebtorId: ciranta.debtorId } as never });
          await durur(caseId, ['çek tazminatından sorumlu tutulan borçlu (takip talebinden sonra değişti)']);
        });

        it('talepte yazılı aval bağı sonradan silinirse durur; aynı keşidecinin işaretsiz iki çekinde bağın başkasına geçmesi de durdurur', async () => {
          const neden = ['çek tazminatından sorumlu tutulan borçlu (takip talebinden sonra değişti)'];
          const caseId = await cekDosyasi();
          const kesideci = (await db.caseDebtor.findFirstOrThrow({ where: { caseId }, include: { debtor: true } }));
          const aval = await borclu(caseId, 'AVAL');
          const bagla = (avalForDebtorId: string | null) => db.caseDebtor.update({ where: { id: aval.id }, data: { avalForDebtorId } as never });
          await bagla(kesideci.debtorId);
          await YENIDEN(caseId);
          await bagla(null);
          await durur(caseId, neden);
          await bagla(kesideci.debtorId);
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          const ciranta = await borclu(caseId, 'CIRANTA');
          await db.caseInstrument.updateMany({ where: { caseId }, data: { drawerName: kesideci.debtor.name, isBounced: false } as never });
          await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'CEK', serialNo: 'S-2', issueDate: day('2026-08-01'), presentmentDate: day('2026-08-03'), presentmentDateSource: 'şerh', bankName: 'Sentetik Banka', drawerName: kesideci.debtor.name, amount: 100, currency: 'TRY' } as never });
          await YENIDEN(caseId);
          await bagla(ciranta.debtorId);
          await durur(caseId, neden);
        });

        it('iki keşidecili dosyada karşılıksız işareti ya da boş keşideci adı sonradan yazılırsa durmaz', async () => {
          const caseId = await cekDosyasi();
          const ilk = (await db.caseDebtor.findFirstOrThrow({ where: { caseId }, include: { debtor: true } })).debtor.name;
          await borclu(caseId, 'KESIDECI');
          await borclu(caseId, 'CIRANTA');
          await YENIDEN(caseId);
          await db.caseInstrument.updateMany({ where: { caseId }, data: { drawerName: ilk } });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          const ikinci = (await db.caseDebtor.findFirstOrThrow({ where: { caseId, role: 'KESIDECI', debtor: { name: { not: ilk } } }, include: { debtor: true } })).debtor.name;
          const { id } = await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'CEK', serialNo: 'S-2', issueDate: day('2026-08-01'), presentmentDate: day('2026-08-03'), presentmentDateSource: 'şerh', bankName: 'Sentetik Banka', drawerName: ikinci, amount: 100, currency: 'TRY' } as never });
          await YENIDEN(caseId);
          await db.caseInstrument.update({ where: { id }, data: { isBounced: true, bounceDate: day('2026-08-03') } as never });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        });

        it('ara biçimli kayıt: sorumlu borçlu değiştiyse durur, yalnız sorumlu olmayan yeniden aktif edildiyse durmaz', async () => {
          const HEPSI = { 'çek tazminatının istendiği borçlu': 'bütün borçlular' };
          const YALNIZ = { 'çek tazminatının istendiği borçlu': 'yalnız keşideci ile onun avalisti' };
          const pasif = (id: string, lifecycleStatus = 'PASSIVE') => db.caseDebtor.update({ where: { id }, data: { lifecycleStatus } as never });
          const sonuc = async (caseId: string) => { const res = await order(caseId); return res.status === 200 ? 200 : jsonOf(res).code; };
          const kesideciOf = (caseId: string) => db.caseDebtor.findFirstOrThrow({ where: { caseId, role: 'KESIDECI' } });

          const degisen = await cekDosyasi();
          await YENIDEN(degisen);
          await eskiKayit(degisen, HEPSI);
          await pasif((await kesideciOf(degisen)).id);
          await borclu(degisen, 'KESIDECI');
          await borclu(degisen, 'CIRANTA');
          expect(await sonuc(degisen)).toBe('TAKIP_TALEBI_DEGISTI');

          const avaleDonen = await cekDosyasi();
          const { debtorId } = await kesideciOf(avaleDonen);
          const [ilk, ikinci] = [await borclu(avaleDonen, 'CIRANTA'), await borclu(avaleDonen, 'CIRANTA')];
          await YENIDEN(avaleDonen);
          await eskiKayit(avaleDonen, YALNIZ);
          await db.caseDebtor.update({ where: { id: ilk.id }, data: { role: 'AVAL', avalForDebtorId: debtorId } as never });
          await pasif(ikinci.id);
          expect(await sonuc(avaleDonen)).toBe('TAKIP_TALEBI_DEGISTI');

          const yenidenAktif = await cekDosyasi();
          const ciranta = await borclu(yenidenAktif, 'CIRANTA');
          await pasif(ciranta.id);
          await YENIDEN(yenidenAktif);
          await eskiKayit(yenidenAktif, HEPSI);
          await pasif(ciranta.id, 'ACTIVE');
          expect(await sonuc(yenidenAktif)).toBe(200);
        });
      });

      it.each([['yeni', false], ['eski', true]] as const)('boş vadenin sonradan yazılması fark değildir; değişmesi ve silinmesi farktır (%s biçimli kayıt)', async (_ad, eski) => {
        const caseId = await mkCase('a', FILED, [legal({ amount: 777.43 })]);
        await YENIDEN(caseId);
        if (eski) await eskiKayit(caseId);
        await kalemYaz(caseId, {}, { dueDate: day('2026-05-01') });
        expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        await YENIDEN(caseId);
        if (eski) await eskiKayit(caseId);
        await kalemYaz(caseId, {}, { dueDate: day('2026-05-02') });
        await durur(caseId, ['alacak kalemi (takip talebi: Asıl Alacak (01.05.2026) 777,43 TRY; bugün: Asıl Alacak (02.05.2026) 777,43 TRY)']);
        await kalemYaz(caseId, {}, { dueDate: null });
        await durur(caseId, ['alacak kalemi (takip talebi: Asıl Alacak (01.05.2026) 777,43 TRY; bugün: Asıl Alacak 777,43 TRY)']);
      });

      describe('takip gününden sonra eklenen satır', () => {
        it('aylık nafaka otomasyonunun satırı durdurur; ileti nedeni ve yapılacağı söyler', async () => {
          const caseId = await mkCase('a', FILED, [], { ...ILAMLI_DOSYA, subCategory: 'NAFAKA', metadata: { interestTypeSource: 'REQUEST_EXPLICIT', monthlyNafaka: 500 } });
          await db.due.create({ data: { caseId, type: 'NAFAKA', description: 'Ağustos 2026 Nafaka', amount: 500, currency: 'TRY', dueDate: day('2026-08-01') } as never });
          await YENIDEN(caseId, 'icra-emri');
          const otomasyon = Object.create(SchedulerService.prototype, { db: { value: db }, logger: { value: { log: () => undefined, warn: () => undefined, error: () => undefined } } });
          await otomasyon.addNafakaPeriod(await db.case.findUnique({ where: { id: caseId }, include: { dues: true, claimItems: true } }), 'Ocak 2027');
          const yanit = jsonOf(await get(`/template-engine/icra-emri/case/${caseId}`));
          expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI' });
          expect(yanit.message).toContain('takip gününden sonraki aya ait nafaka satırı eklendi');
          expect(yanit.message).toContain('Aylık nafaka satırını program kendiliğinden ekler');
          expect(yanit.message).not.toMatch(/döviz talep bilgisini|takip yolunu|dayanak belge kaydını/);
          const { id } = await db.user.create({ data: { tenantId: t.a, email: `bm-nafaka-izinsiz-${suffix}@example.test`, name: 'Sentetik', surname: 'İzinsiz', role: 'ADMIN' } });
          const izinsiz = jsonOf(await http().get(`/template-engine/icra-emri/case/${caseId}`).set('x-test-user-id', id));
          expect(izinsiz).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI' });
          expect(izinsiz).not.toHaveProperty('farklar');
          expect(izinsiz.message).not.toMatch(/500|TRY|Farklar/);
        });

        it('takip gününden sonraki tarihli masraf kalemi durdurur; ileti masrafı ve yapılacağı söyler', async () => {
          const caseId = await mkCase('a', FILED, [legal({ amount: 777.43 })]);
          await YENIDEN(caseId);
          await db.claimItem.create({ data: { tenantId: t.a, caseId, itemType: 'EXPENSE', status: 'ACTIVE', originalAmount: 120.5, demandedAmount: 120.5, amount: 120.5, currency: 'TRY', description: 'Haciz masrafı', issueDate: day('2026-09-20'), interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin.a, noInterestConfirmedAt: new Date() } as never });
          await metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER);
          try {
            await durur(caseId, ['masraf ve yan alacak (takip talebi: 0,00 TRY; bugün: 120,50 TRY)', 'alacak kalemi (takip talebi: yok; bugün: Masraf 120,50 TRY)']);
            expect(jsonOf(await order(caseId)).message).toContain('takip gününden sonraki tarihli masraf kalemi eklendi');
          } finally {
            await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
          }
        });
      });

      it('çıkış yolu yalnız değişen bilgiyi söyler', async () => {
        const caseId = await mkCase('a', FILED, [legal()], ILAMLI_DOSYA);
        await YENIDEN(caseId, 'icra-emri');
        await ilamDegis({ courtName: 'Sentetik 9. Asliye Hukuk Mahkemesi' })(caseId);
        const { message } = jsonOf(await get(`/template-engine/icra-emri/case/${caseId}`));
        expect(message).toMatch(/Verildiyse dayanak belge kaydını verilen talepteki hâline getirin\.$/);
      });

      it('UYAP biçiminde ve metin olarak üretilen takip talebi aynı isteği saklar', async () => {
        const caseId = await mkCase('a', FILED, [legal({ amount: 10_000, start: '2026-06-01' })]);
        expect((await takip(caseId)).status).toBe(200);
        expect((await get(`/template-engine/case/${caseId}/udf?type=takip-talebi`)).status).toBe(200);
        const [ilk, ikinci] = (await records(caseId)).map((row: any) => row.input.talep);
        expect(ikinci).toEqual(ilk);
        expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
      });

      describe('açıklaması da düzeltilen kalemler', () => {
        const SNT1 = { description: 'SNT-1 no.lu fatura' };
        const YER = 'hangi kalemin ne kadar ve hangi faizle istendiği (takip talebinden sonra değişti)';
        const sabit = (rate: number, due?: string, amount = 10_000): ItemInput => ({ type: 'SABIT', code: 'CONTRACTUAL', rate, amount, due });
        const erken = (start: string, due: string) => legal({ amount: 10_000, start, due });
        const kalemler = (caseId: string) => db.claimItem.findMany({ where: { caseId }, orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }] });
        beforeAll(() => metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER));
        afterAll(() => metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER));

        it.each<[string, ItemInput[], object[]]>([
          ['oranlar yer değişti, yalnız birinin açıklaması yazıldı', [sabit(30, '2026-06-01'), sabit(60, '2026-07-01')], [{ interestRate: 60, ...SNT1 }, { interestRate: 30 }]],
          ['oranlar yer değişti, ikisinin açıklaması da yazıldı', [sabit(30, '2026-06-01'), sabit(60, '2026-07-01')], [{ interestRate: 60, ...SNT1 }, { interestRate: 30, description: 'SNT-2 no.lu fatura' }]],
          ['vadesi yazılı olmayan kalemlerin oranı ve iki açıklaması değişti', [sabit(30), sabit(60)], [{ interestRate: 60, ...SNT1 }, { interestRate: 30, description: 'SNT-2 no.lu fatura' }]],
          ['erken faiz başlangıçları yer değişti', [erken('2026-06-01', '2026-05-01'), erken('2026-07-01', '2026-05-15')], [{ ...baslat('2026-07-01'), ...SNT1 }, baslat('2026-06-01')]],
          ['yalnız ilgisiz üçüncü kalemin açıklaması yazıldı', [sabit(30, '2026-06-01'), sabit(60, '2026-07-01'), sabit(30, '2026-07-05', 500)], [{ interestRate: 60 }, { interestRate: 30 }, { description: 'Kargo bedeli' }]],
        ])('%s: durur', async (_ad, ilk, degisiklikler) => {
          const caseId = await mkCase('a', FILED, ilk);
          await YENIDEN(caseId);
          const kayitli = await kalemler(caseId);
          for (const [index, degisiklik] of degisiklikler.entries()) await kalemYaz(caseId, { id: kayitli[index].id }, degisiklik);
          await durur(caseId, [YER]);
          await YENIDEN(caseId);
        });

        it('oranlar yer değişirken üçüncü kalem birincinin açıklamasını alırsa durur; yalnız açıklama taşınırsa durmaz', async () => {
          for (const oranlar of [[60, 30], [30, 60]]) {
            const caseId = await mkCase('a', FILED, [sabit(30, '2026-06-01'), sabit(60, '2026-06-01'), sabit(60, '2026-06-01', 500)]);
            const kayitli = (await db.claimItem.findMany({ where: { caseId } })).sort((a, b) => Number(b.amount) - Number(a.amount) || Number(a.interestRate) - Number(b.interestRate));
            for (const [index, no] of [1, 2, 2].entries()) await kalemYaz(caseId, { id: kayitli[index].id }, { description: `SNT-${no} no.lu fatura`, sortOrder: index });
            await YENIDEN(caseId);
            for (const [index, interestRate] of oranlar.entries()) await kalemYaz(caseId, { id: kayitli[index].id }, { interestRate });
            await kalemYaz(caseId, { id: kayitli[2].id }, SNT1);
            if (oranlar[0] === 60) await durur(caseId, [YER]);
            else expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          }
        });

        it('yalnız açıklamaların düzeltilmesi ya da aynı kalemin silinip yeniden girilmesi durdurmaz', async () => {
          const caseId = await mkCase('a', FILED, [sabit(30, '2026-06-01'), sabit(60, '2026-07-01'), sabit(60)]);
          await YENIDEN(caseId);
          for (const [index, { id }] of (await kalemler(caseId)).entries()) await kalemYaz(caseId, { id }, { description: `SNT-${index} no.lu fatura` });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
          const [{ id, ...kalem }] = await kalemler(caseId);
          await db.claimItem.delete({ where: { id } });
          await db.claimItem.create({ data: kalem as never });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        });
      });

      describe('UYAP biçiminin ayrıca bastığı senet ve ilam özeti', () => {
        const uyap = (caseId: string, tur: string) => Promise.all(['xml', 'udf'].map(async (bicim) => { const res = await binary(`/template-engine/case/${caseId}/${bicim}?type=${tur}`); return res.status === 200 ? 200 : jsonOf(res); }));
        const senetli = async () => {
          const caseId = await mkCase('a', FILED, [legal()], { type: 'BOND' });
          await db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'SENET', serialNo: '', issueDate: day('2026-02-01'), maturityDate: day('2026-08-01'), drawerName: 'Sentetik Borçlu A.Ş.', amount: 36_500, currency: 'TRY' } as never });
          expect((await takip(caseId)).status).toBe(200);
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, 200]);
          return caseId;
        };
        it.each<[string, object, string]>([
          ['tutarı', { amount: 99_000 }, 'senet ya da çek tutarı (takip talebi: 36.500,00 TRY; bugün: 99.000,00 TRY)'],
          ['düzenleme günü', { issueDate: day('2026-03-03') }, 'senet ya da çek düzenleme günü (takip talebi: 01.02.2026; bugün: 03.03.2026)'],
          ['vadesi', { maturityDate: day('2026-08-09') }, 'senet ya da çek vadesi (takip talebi: 01.08.2026; bugün: 09.08.2026)'],
        ])('senedin %s değişirse onu basan biçim durur; basmayan emir üretilir', async (_ad, data, fark) => {
          const caseId = await senetli();
          await db.caseInstrument.updateMany({ where: { caseId }, data: data as never });
          for (const yanit of await uyap(caseId, 'odeme-emri')) expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI', farklar: [fark], message: expect.stringContaining('senet ya da çek kaydını verilen talepteki hâline getirin') });
          expect((await order(caseId)).status).toBe(200);
          expect((await takip(caseId)).status).toBe(200);
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, 200]);
        });
        it('ikinci senet değişir, silinir ya da yenisi eklenirse hepsini basan UDF durur, yalnız ilkini basan XML çıkar', async () => {
          const caseId = await senetli();
          const ekle = (amount: number) => db.caseInstrument.create({ data: { tenantId: t.a, caseId, instrumentType: 'SENET', serialNo: '', issueDate: day('2026-02-02'), maturityDate: day('2026-08-02'), drawerName: 'Sentetik Borçlu A.Ş.', amount, currency: 'TRY' } as never });
          const durdu = { code: 'TAKIP_TALEBI_DEGISTI', farklar: ['senet ya da çek listesi (takip talebinden sonra değişti)'] };
          const { id } = await ekle(500);
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, expect.objectContaining(durdu)]);
          expect((await takip(caseId)).status).toBe(200);
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, 200]);
          await db.caseInstrument.update({ where: { id }, data: { amount: 900 } });
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, expect.objectContaining(durdu)]);
          expect((await order(caseId)).status).toBe(200);
          await db.caseInstrument.delete({ where: { id } });
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, expect.objectContaining(durdu)]);
          // Silinip aynısı girilen ilk senet sona geçer: bütün listeyi basan UDF aynıdır, yalnız ilk evrakı basan XML başka senedi yazar
          await ekle(500);
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, 200]);
          const { id: ilkId, createdAt: _c, ...ilkSenet } = await db.caseInstrument.findFirstOrThrow({ where: { caseId, amount: 36_500 } });
          await db.caseInstrument.delete({ where: { id: ilkId } });
          await db.caseInstrument.create({ data: ilkSenet as never });
          expect(await uyap(caseId, 'odeme-emri')).toEqual([expect.objectContaining({ code: 'TAKIP_TALEBI_DEGISTI' }), 200]);
        });
        it('boş olan senet numarasının sonradan yazılması durdurmaz; değişmesi durdurur ve kayda düz yazılmaz', async () => {
          const caseId = await senetli();
          await db.caseInstrument.updateMany({ where: { caseId }, data: { serialNo: 'SNT-A1' } });
          expect(await uyap(caseId, 'odeme-emri')).toEqual([200, 200]);
          expect((await takip(caseId)).status).toBe(200);
          expect(JSON.stringify((await records(caseId)).map(({ input }: any) => input.talep))).not.toMatch(/SNT-A1|Sentetik Borçlu/);
          await db.caseInstrument.updateMany({ where: { caseId }, data: { serialNo: 'SNT-A2' } });
          for (const yanit of await uyap(caseId, 'odeme-emri')) expect(yanit).toMatchObject({ farklar: ['senet ya da çek numarası (takip talebinden sonra değişti)'] });
        });
        it('ilam özeti değişirse onu basan biçim durur; özet kayda düz yazılmaz', async () => {
          const caseId = await mkCase('a', FILED, [legal()], ILAMLI_DOSYA);
          await YENIDEN(caseId, 'icra-emri');
          expect(await uyap(caseId, 'icra-emri')).toEqual([200, 200]);
          expect(JSON.stringify((await records(caseId)).map(({ input }: any) => input.talep))).not.toContain('hüküm özeti');
          await ilamDegis({ judgmentSummary: 'Bambaşka hüküm 77' })(caseId);
          for (const yanit of await uyap(caseId, 'icra-emri')) expect(yanit).toMatchObject({ code: 'TAKIP_TALEBI_DEGISTI', farklar: ['dayanak belgenin özeti (takip talebinden sonra değişti)'] });
          expect((await get(`/template-engine/icra-emri/case/${caseId}`)).status).toBe(200);
          await YENIDEN(caseId, 'icra-emri');
          expect(await uyap(caseId, 'icra-emri')).toEqual([200, 200]);
        });
      });

      it('saklanan istek tek anahtar altındadır: önceki sürüm onu kendi alanı sanmaz', async () => {
        const caseId = await mkCase('a', FILED, [legal()]);
        expect((await takip(caseId)).status).toBe(200);
        expect(Object.keys(((await records(caseId))[0].input as any).talep)).toEqual(['istek']);
      });

      it('ara biçimli kayıtta boş vadenin yazılması fark değildir', async () => {
        const caseId = await mkCase('a', FILED, [legal(), recorded('EXPENSE', 50)]);
        await metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER);
        try {
          await YENIDEN(caseId);
          const caseRow = await db.case.findUniqueOrThrow({ where: { id: caseId }, include: { claimItems: true } });
          const { kalemler } = filingBasisOf({ kind: 'ILAMSIZ', executionPath: 'HACIZ', cambioBankruptcy: false, total: { amount: 36_550, currency: 'TRY' }, caseRow, recordedItems: caseRow.claimItems });
          await eskiKayit(caseId, { kalemler });
          await kalemYaz(caseId, {}, { dueDate: day('2026-08-01') });
          expect(new Set(await emirler(caseId))).toEqual(new Set([200]));
        } finally {
          await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
        }
      });

      it('mali izni olmayan kişiye kur ile karşılığın çelişkisi tutarsız söylenir; izinli kişi tutarı görür', async () => {
        const { id } = await db.user.create({ data: { tenantId: t.a, email: `bm-kur-izinsiz-${suffix}@example.test`, name: 'Sentetik', surname: 'İzinsiz', role: 'ADMIN' } });
        const sablon = `ODEME_EMRI_KUR_${suffix}`;
        await db.documentTemplate.create({ data: { code: sablon, name: 'Sentetik', title: 'Sentetik', category: 'ODEME_EMRI', templateContent: 'ÖDEME EMRİ\n{{creditor.name}}\n{{debtor.name}}\n{{principal}} {{currency}}\n{{paymentOrderNotice}}' } as never });
        try {
          const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000)], { currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: 53, exchangeDate: day(FILED), fxRateSource: 'Sentetik bülten', fxTlEquivalent: 40_000 });
          for (const yol of [`/template-engine/takip-talebi/case/${caseId}`, `/template-engine/odeme-emri/case/${caseId}`, `/template-engine/case/${caseId}/pdf?type=odeme-emri`, `/documents/case/${caseId}/payment-order`, `/documents/case/${caseId}/generate/${sablon}`, `/documents/case/${caseId}/preview-data`, `/uyap-export/validate/${caseId}`]) {
            const gizli = JSON.stringify(jsonOf(await http().get(yol).set('x-test-user-id', id)));
            expect({ yol, gizli }).toEqual({ yol, gizli: expect.stringContaining('kayıtlı Türk Lirası karşılığı kayıtlı kurla bulunan tutarla uyuşmuyor') });
            expect(gizli).not.toMatch(/40\.000,00 TL|53\.000,00/);
            expect(JSON.stringify(jsonOf(await get(yol)))).toContain('(53.000,00 TL)');
          }
        } finally {
          await db.documentTemplate.delete({ where: { code: sablon } });
        }
      });

      it('/documents ödeme emri sözleşme cezasını masraf diye yazmaz; toplam aynıdır', async () => {
        await metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER);
        try {
          const caseId = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000), recorded('YARGILAMA_GIDERI', 777.43), recorded('CONTRACTUAL_PENALTY', 613.57)]);
          const metin = stripWhitespace(extractPdfText((await binary(`/documents/case/${caseId}/payment-order`)).body as Buffer).text);
          expect(metin).toContain(stripWhitespace('Masraflar: ₺777,43'));
          expect(metin).toContain(stripWhitespace('Diğer alacaklar: ₺613,57'));
          expect(metin).toContain(stripWhitespace('TOPLAM: ₺2.391,00'));
          const yalnizMasraf = await mkCase('a', FILED, [recorded('PRINCIPAL', 1000), recorded('EXPENSE', 50)]);
          expect(stripWhitespace(extractPdfText((await binary(`/documents/case/${yalnizMasraf}/payment-order`)).body as Buffer).text)).not.toContain(stripWhitespace('Diğer alacaklar'));
        } finally {
          await metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER);
        }
      });
    });

    describe('bitiş günü, dönemli oran ve kalem farkı (cümleleri onaylı büro)', () => {
      beforeAll(() => metinOnayla(db, t.a, admin.a, ...DEGISKEN_METINLER));
      afterAll(() => metinOnayiniGeriAl(db, t.a, admin.a, ...DEGISKEN_METINLER));
      const cizelge = (...oranlar: number[]) => oranlar.map((annualRatePercent, i) => ({ kind: 'AKDI', currency: 'TRY', validFrom: ['2026-08-15', '2026-11-01'][i], validTo: i < oranlar.length - 1 ? '2026-10-31' : null, annualRatePercent, sourceReference: 'Sentetik sözleşme m. 5' }));
      const akdi = (...oranlar: number[]): ItemInput => ({ amount: 777.43, type: 'SABIT', code: 'CONTRACTUAL', rate: oranlar[0], schedule: cizelge(...oranlar) });

      it.each<[string, ItemInput[], object, object, string, string]>([
        ['bitiş günü eklendi', [legal({ amount: 777.43 })], {}, { interestEndDate: day('2026-12-01') }, `faiz isteği (takip talebi: ${YASAL}`, `bugün: ${YASAL}, 01.12.2026 gününe kadar)`],
        ['bitiş günü kaldırıldı', [legal({ amount: 777.43, end: '2026-12-01' })], {}, { interestEndDate: null }, `faiz isteği (takip talebi: ${YASAL}, 01.12.2026 gününe kadar`, `bugün: ${YASAL})`],
        ['bitiş günü değişti', [legal({ amount: 777.43, end: '2026-12-01' })], {}, { interestEndDate: day('2027-06-01') }, `faiz isteği (takip talebi: ${YASAL}, 01.12.2026 gününe kadar`, `bugün: ${YASAL}, 01.06.2027 gününe kadar)`],
        ['sonraki dönemin oranı değişti', [akdi(30, 35)], {}, { interestRateSchedule: cizelge(30, 60) }, 'faiz isteği (takip talebi: 777,43 TRY (%30, 01.11.2026 gününden %35) için ', 'bugün: 777,43 TRY (%30, 01.11.2026 gününden %60) için '],
        ['sonraki dönem eklendi', [akdi(30)], {}, { interestRateSchedule: cizelge(30, 35) }, 'faiz isteği (takip talebi: 777,43 TRY (%30) için ', 'bugün: 777,43 TRY (%30, 01.11.2026 gününden %35) için '],
        ['sonraki dönem kaldırıldı', [akdi(30, 35)], {}, { interestRateSchedule: cizelge(30) }, 'faiz isteği (takip talebi: 777,43 TRY (%30, 01.11.2026 gününden %35) için ', 'bugün: 777,43 TRY (%30) için '],
        ['yan kalemin türü değişti', [legal({ amount: 777.43 }), recorded('YARGILAMA_GIDERI', 77)], { itemType: 'YARGILAMA_GIDERI' }, { itemType: 'ATTORNEY_FEE' }, 'alacak kalemi (takip talebi: Yargılama Gideri 77,00 TRY', 'bugün: Vekalet Ücreti 77,00 TRY)'],
        ['vade değişti', [legal({ amount: 777.43, due: '2026-05-01' })], {}, { dueDate: day('2026-06-01') }, 'alacak kalemi (takip talebi: Asıl Alacak (01.05.2026) 777,43 TRY', 'bugün: Asıl Alacak (01.06.2026) 777,43 TRY)'],
      ])('%s', async (_ad, kalemler, hangisi, degisiklik, eski, yeni) => {
        for (const [tur, ek] of [['odeme-emri', {}], ['icra-emri', { proceedingType: 'JUDGMENT_ENFORCEMENT' }]] as const) {
          const caseId = await mkCase('a', FILED, kalemler, ek);
          expect((await takip(caseId)).status).toBe(200);
          expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
          await db.claimItem.updateMany({ where: { caseId, ...hangisi }, data: degisiklik as never });
          for (const emir of await emirler(caseId, tur)) expect({ tur, emir }).toEqual({ tur, emir: { code: 'TAKIP_TALEBI_DEGISTI', farklar: [expect.stringContaining(eski)] } });
          for (const emir of (await emirler(caseId, tur)) as Array<{ farklar: string[] }>) expect(emir.farklar[0]).toContain(yeni);
          expect((await takip(caseId)).status).toBe(200);
          expect(new Set(await emirler(caseId, tur))).toEqual(new Set([200]));
        }
      });

      it('aynı oranların bölünmüş yazılışı emri durdurmaz', async () => {
        const caseId = await mkCase('a', FILED, [akdi(30, 35)]);
        expect((await takip(caseId)).status).toBe(200);
        const [ilk, son] = cizelge(30, 35);
        await db.claimItem.updateMany({ where: { caseId }, data: { interestRateSchedule: [ilk, { ...son, validTo: '2026-12-31' }, { ...son, validFrom: '2027-01-01', sourceReference: 'Sentetik ek protokol' }] } });
        expect(await emirler(caseId)).toEqual([200, 200, 200, 200]);
      });
    });

    it('faiz bilgisi hiç tutulmamış eski hesap kaydı fark sayılmaz; aynı isteğin başka yazılışı da fark değildir', async () => {
      const caseId = await mkCase('a', FILED, [legal({ amount: 777.43 })]);
      expect((await takip(caseId)).status).toBe(200);
      await db.claimItem.updateMany({ where: { caseId }, data: { interestTypeCode: null } }); // YASAL = LEGAL_3095
      expect(await emirler(caseId)).toEqual([200, 200, 200, 200]);
      const [{ id: _id, createdAt: _c, ...kayit }] = await records(caseId);
      const sonuc = kayit.result as Record<string, any>;
      await db.interestCalculationRecord.create({ data: { ...kayit, input: {}, rateRows: [], result: { ...sonuc, paraBirimleri: sonuc.paraBirimleri.map(({ donemler: _d, ...row }: any) => row) } } as never });
      expect(await emirler(caseId)).toEqual([200, 200, 200, 200]);
    });
  });

  it('takip talebinin kullandığı hesap saklanır; duran belge kayıt bırakmaz (K-14)', async () => {
    const caseId = await mkCase('a', FILED, [legal()]);
    const res = await takip(caseId);
    expect(res.status).toBe(200);
    const [kept] = await records(caseId);
    expect(kept).toMatchObject({ purpose: 'TAKIP_TALEBI', createdById: admin.a });
    expect(kept.calculationDate.toISOString().slice(0, 10)).toBe('2026-08-16'); // takip gününün faizini içeren hesap (bitiş günü hariç)
    expect(kept.rateRows).toEqual(expect.arrayContaining([expect.objectContaining({ id: rateIds.legal31 })]));
    const noRate = await mkCase('b', FILED, [legal()]);
    expect((await get(`/template-engine/takip-talebi/case/${noRate}`, 'b')).status).toBe(400);
    expect(await records(noRate)).toHaveLength(0);
  });
});
