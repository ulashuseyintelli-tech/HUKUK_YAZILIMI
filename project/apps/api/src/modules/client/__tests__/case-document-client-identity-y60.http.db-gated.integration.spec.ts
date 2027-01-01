// UyapModule grafiği `pdf-poppler` yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { UyapCaseMapperService } from '../../uyap-export/uyap-case-mapper.service';
import { eTakipXml, KAPI } from '../../uyap/__tests__/uyap-ic-veri';
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp, scopeFlag } from '../../../../test/p3-scope-world';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditModule } from '../../audit/audit.module';
import { AuditService } from '../../audit/audit.service';
import { DocumentModule } from '../../document/document.module';
import { PdfModule } from '../../pdf/pdf.module';
import { RelatedLawsuitsModule } from '../../related-lawsuits/related-lawsuits.module';
import { extractPdfText, stripWhitespace } from '../../template-engine/__tests__/pdf-text-extract';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

/**
 * Y-60 (owner kararı 16-A) — kural yalnız sihirbaz taslağında değil, DOSYADAN üretilen her belgede aynıdır:
 *  - Müvekkilin tam TCKN / VKN'si yalnız BELGESİ ÜRETİLEN dosyada görevli etkin kullanıcının belgesine yazılır; müvekkilin başka
 *    dosyasında görevli olmak yetmez (R06b S24: talimat tercihi 26.12.2026, kesin onay ayrıca alınacak).
 *  - Görevsiz kişi, yönetici ve VIEWER belgeyi alır; numara maskelidir ve belge nedenini söyler.
 *  - Her erişim denetim izine girer, izde numara yoktur; iz yazılamazsa belge verilmez.
 * GERÇEK HTTP + tek kullanımlık PostgreSQL. Numaralar sentetiktir; dosya görünüm kapsamı bayrağı kapalıdır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Y-60 case document gate requires TEST_DATABASE_URL in CI.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

const TCKN = '10000000146';
const MASKED_TCKN = '100****46';
const STALE_TCKN = '20000000082';
const VKN = '1234567890';
const MERSIS = '0123456789000015';
const NOT_ALLOWED = 'bu müvekkilin tam kimlik numarasını görme yetkiniz yok';
const DENIED = ['unassigned', 'admin', 'viewer'] as const;

type Kind = 'text' | 'pdf' | 'word';
type Route = { name: string; kind?: Kind; method?: 'get' | 'post'; path: (ids: Ids) => string; body?: (ids: Ids) => object; viewer?: false };
type Ids = { plain: string; check: string; template: string; noNumberTemplate: string };

const get = (path: string, kind: Kind = 'text'): Route => ({
  name: `GET ${path}`,
  kind,
  path: (ids) => path.replace(':cek', ids.check).replace(':id', ids.plain).replace(':code', ids.template),
});
const post = (path: string, body: Route['body'], kind: Kind = 'text', viewer?: false): Route => ({
  name: `POST ${path}`, method: 'post', kind, body, viewer, path: (ids) => path.replace(':id', ids.plain),
});

/** Müvekkil numarasını basan, dosyadan üretilen bütün uçlar. */
const ROUTES: Route[] = [
  get('/template-engine/takip-talebi/case/:id'),
  get('/template-engine/case/:id/pdf', 'pdf'),
  get('/template-engine/case/:id/word', 'word'),
  get('/template-engine/case/:id/xml'),
  get('/template-engine/case/:id/xml?type=odeme-emri'),
  get('/template-engine/case/:id/udf'),
  get('/template-engine/karsiliksiz-cek/case/:cek'),
  get('/template-engine/karsiliksiz-cek/case/:cek/preview'),
  get('/template-engine/karsiliksiz-cek/case/:cek/word', 'word'),
  get('/template-engine/karsiliksiz-cek/case/:cek/download'),
  get('/related-lawsuits/generate/karsiliksiz-cek/:cek'),
  get('/related-lawsuits/generate/karsiliksiz-cek/:cek/preview'),
  get('/related-lawsuits/generate/karsiliksiz-cek/:cek/word', 'word'),
  get('/pdf/takip-talebi/:id', 'pdf'),
  get('/documents/case/:id/payment-order', 'pdf'),
  get('/documents/case/:id/preview-data'),
  get('/documents/case/:id/generate/:code'),
  post('/template-engine/cases/:id/documents/docx', () => ({}), 'word', false),
  post('/template-engine/cases/:id/documents/pdf', () => ({}), 'pdf', false),
  post('/template-engine/cases/:id/documents/xml', () => ({}), 'text', false),
];

/** UYAP dosyası verilmez: yanıt numara taşımaz, erişim izi de oluşmaz. */
const UYAP_ROUTES: Route[] = [
  get('/template-engine/case/:id/udf/download'),
  get('/documents/case/:id/uyap-xml'),
  get('/uyap/xml/case/:id'),
  get('/uyap/xml/case/:id/download'),
  get('/uyap-export/download/:id'),
  post('/uyap-export/single', (ids) => ({ caseId: ids.plain })),
  post('/uyap-export/batch', (ids) => ({ caseIds: [ids.plain] })),
  post('/uyap-export/batch/download', (ids) => ({ caseIds: [ids.plain] })),
];

/** Şikâyet dilekçesinin kurucu bilgileri: işlem, günü ve dayanağı yazılı ibraz. */
const KARSILIKSIZ = { isBounced: true, bounceDate: new Date('2026-01-02T00:00:00.000Z'), presentmentDate: new Date('2026-01-02T00:00:00.000Z'), presentmentDateSource: 'Sentetik banka şerhi' };

describeDb('Y-60 — dosyadan üretilen belgelerde müvekkil kimliği (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `y60d-${suffix}`;
  const flag = scopeFlag();
  let prisma: PrismaClient;
  let app: INestApplication;
  const users: Record<string, string> = {};
  const ids = {} as Ids;
  let person: string;
  let company: string;
  let newClient: (data: object) => Promise<string>;
  let newCase: (key: string, type: string, clients?: string[]) => Promise<string>;

  beforeAll(async () => {
    flag.off();
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
    app = await buildScopeApp(() => prisma, [
      AuditModule, TemplateEngineModule, RelatedLawsuitsModule, PdfModule, DocumentModule, UyapModule, UyapExportModule,
    ]);
    app.useLogger(false);

    await prisma.tenant.create({ data: { id: tenantId, name: 'Sentetik büro', slug: tenantId } });
    await sentetikOranSatirlari(prisma, tenantId); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    for (const [key, role] of [['assigned', 'USER'], ['unassigned', 'USER'], ['admin', 'ADMIN'], ['viewer', 'VIEWER']] as const) {
      users[key] = (await prisma.user.create({ data: { tenantId, email: `${key}-${suffix}@example.test`, name: key, surname: 'Y60', role } })).id;
    }
    await metinOnayla(prisma, tenantId, users.admin); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    newClient = async (data: object) => (await prisma.client.create({ data: { tenantId, ...data } as never })).id;
    person = await newClient({ type: 'INDIVIDUAL', name: 'Sentetik Kişi', displayName: 'Sentetik Kişi', firstName: 'Sentetik', lastName: 'Kişi', tckn: TCKN, identityNo: TCKN });
    // Türü şirkete dönmüş kayıt: kolonda kalan eski TCKN hiçbir belgeye yazılmaz (K-EK-20).
    company = await newClient({ type: 'COMPANY', displayName: 'Sentetik Kurum', companyName: 'Sentetik Kurum', vkn: VKN, tckn: STALE_TCKN, identityNo: STALE_TCKN, mersisNo: MERSIS });

    newCase = async (key: string, type: string, clients = [person, company]) => {
      const caseId = (await prisma.case.create({
        data: { tenantId, fileNumber: `Y60D-${key}-${suffix}`, type, ...(type === 'GENERAL_EXECUTION' ? { proceedingType: type } : {}), clientId: clients[0], startDate: new Date('2026-01-05T00:00:00.000Z') } as never,
      })).id;
      for (const [index, clientId] of clients.entries()) {
        await prisma.caseClient.create({ data: { caseId, clientId, createdAt: new Date(Date.UTC(2026, 0, 1 + index)) } as never });
      }
      const debtor = await prisma.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu', firstName: 'Sentetik', lastName: 'Borçlu' } as never });
      await prisma.caseDebtor.create({ data: { caseId, debtorId: debtor.id, role: type === 'CHECK' ? 'KESIDECI' : 'ASIL_BORCLU' } as never });
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: 'EXPENSE', originalAmount: 100, demandedAmount: 100, amount: 100, currency: 'TRY', dueDate: new Date('2026-01-05'),
          // Denetimli faizsizlik beyanı: belgeler tutarı kalemden okur, faizi bilinmeyen dosyada durur (owner 25.12.2026)
          interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: users.admin, noInterestConfirmedAt: new Date(),
        } as never,
      });
      // S19: faiz karşılaştırması bu testin konusu değil; dosyada faiz istenmeyen tek masraf kalemi var.
      await prisma.due.create({
        data: { caseId, type: 'EXPENSE', description: 'Sentetik', amount: 100, currency: 'TRY', dueDate: new Date('2026-01-05') } as never,
      });
      return caseId;
    };
    ids.plain = await newCase('duz', 'GENERAL_EXECUTION');
    // İcra emri ilam bilgisi olmadan üretilmez (YR-1)
    await prisma.caseJudgment.create({
      data: { tenantId, caseId: ids.plain, courtName: 'Sentetik 1. Asliye Hukuk Mahkemesi', caseNo: '2025/1', decisionNo: '2025/2', decisionDate: new Date('2025-12-01') },
    });
    ids.check = await newCase('cek', 'CHECK');
    await prisma.caseInstrument.create({
      data: { tenantId, caseId: ids.check, instrumentType: 'CEK', serialNo: 'S-1', amount: 100, currency: 'TRY', bankName: 'Sentetik Banka', issueDate: new Date('2026-01-01T00:00:00.000Z'), ...KARSILIKSIZ } as never,
    });
    // VIEWER de iki dosyada görevlidir: reddi görevsizlikten değil rolden gelir.
    for (const key of ['assigned', 'viewer']) {
      const lawyer = await prisma.lawyer.create({ data: { tenantId, userId: users[key], name: key, surname: 'Y60' } as never });
      for (const caseId of [ids.plain, ids.check]) await prisma.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    }
    const newTemplate = async (key: string, templateContent: string) =>
      (await prisma.documentTemplate.create({ data: { code: `Y60D_${key}_${suffix}`, name: key, title: key, category: 'TAKIP_TALEBI', templateContent } as never })).code;
    ids.template = await newTemplate('NO', 'Alacaklı: {{creditor.name}} {{creditor.identityNo}}');
    ids.noNumberTemplate = await newTemplate('NONO', 'Alacaklı: {{creditor.name}}');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.auditLog.deleteMany({ where: { tenantId } });
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    const own = { where: { tenantId } };
    await prisma.documentTemplate.deleteMany({ where: { code: { in: [ids.template, ids.noNumberTemplate].filter(Boolean) } } });
    await prisma.documentArtifact.deleteMany(own);
    await prisma.auditLog.deleteMany(own);
    await prisma.claimItem.deleteMany(own);
    await prisma.case.deleteMany(own);
    await prisma.debtor.deleteMany(own);
    await prisma.client.deleteMany(own);
    await prisma.lawyer.deleteMany(own);
    await prisma.user.deleteMany(own);
    await sentetikOranSil(prisma, [tenantId]);
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  const call = async (user: string, route: Route, target = ids) => {
    const http = request(app.getHttpServer());
    const pending = route.method === 'post' ? http.post(route.path(target)).send(route.body?.(target) ?? {}) : http.get(route.path(target));
    const response = await pending.set('x-test-user-id', users[user]).buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
    return { status: response.status, content: response.body as Buffer };
  };
  const document = async (user: string, route: Route, target = ids) => {
    const { status, content } = await call(user, route, target);
    expect({ user, status, error: status < 300 ? undefined : content.toString('utf8') }).toEqual({ user, status: route.method === 'post' ? 201 : 200, error: undefined });
    return stripWhitespace(
      route.kind === 'pdf' ? extractPdfText(content).text
        : route.kind === 'word' ? new AdmZip(content).readAsText('word/document.xml').split(/<[^>]+>/).join('')
          : content.toString('utf8'),
    );
  };
  const accesses = () => prisma.auditLog.findMany({ where: { tenantId, action: 'CASE_DOCUMENT_CLIENT_IDENTITY_ACCESS' }, orderBy: { createdAt: 'asc' } });
  const NUMBERS = new RegExp([TCKN, STALE_TCKN, VKN, MERSIS].join('|'));
  const named = ROUTES.map((route) => [route.name, route] as const);

  it.each(named)('%s: dosyada görevli kişinin belgesinde tam numara vardır; iz kalır, izde numara yoktur', async (_name, route) => {
    const text = await document('assigned', route);
    expect({ full: text.includes(TCKN), stale: text.includes(STALE_TCKN), notice: text.includes(stripWhitespace(NOT_ALLOWED)) }).toEqual({ full: true, stale: false, notice: false });
    const rows = await accesses();
    expect(rows.map((row) => [row.userId, row.entityType, row.decisionResult])).toEqual(rows.map(() => [users.assigned, 'CLIENT', 'ALLOW']));
    expect(rows.filter((row) => row.entityId === person)).toHaveLength(1);
    expect(rows.filter((row) => row.entityId === company).length).toBeLessThanOrEqual(1);
    expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId } }))).not.toMatch(NUMBERS);
  });

  it.each(named)('%s: görevsiz kişi, yönetici ve VIEWER belgeyi maskeli numarayla alır; belge nedenini yazar, ret izlenir', async (_name, route) => {
    for (const user of DENIED.filter((key) => key !== 'viewer' || route.viewer !== false)) {
      const text = await document(user, route);
      // Eski PDF ucu gömülü olmayan yazı tipi kullanır: ı / ğ / ş harfleri i / g / s basılır.
      const expectedNotice = stripWhitespace(route.path(ids).startsWith('/pdf/') ? 'bu müvekkilin tam kimlik numarasini görme yetkiniz yok' : NOT_ALLOWED);
      expect({ user, leaked: NUMBERS.test(text), masked: text.includes(MASKED_TCKN), notice: text.includes(expectedNotice) })
        .toEqual({ user, leaked: false, masked: true, notice: true });
      const rows = await accesses();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map((row) => [row.userId, row.decisionResult])).toEqual(rows.map(() => [users[user], 'DENY']));
      await prisma.auditLog.deleteMany({ where: { tenantId } });
    }
  });

  it.each(UYAP_ROUTES.map((route) => [route.name, route] as const))('%s: görevliye de görevsize de dosya verilmez; yanıtta numara, izde kayıt yoktur', async (_name, route) => {
    for (const user of ['assigned', ...DENIED]) {
      const body = (await call(user, route)).content.toString('utf8');
      expect({ user, code: JSON.parse(body).code, xml: JSON.parse(body).xml, leaked: NUMBERS.test(body) }).toEqual({ user, code: KAPI, xml: undefined, leaked: false });
    }
    expect(await accesses()).toEqual([]);
  });

  // R06b S24: `assigned` bu iki dosyada görevli değildir, aynı müvekkillerin öteki dosyalarında görevlidir.
  it('müvekkilin yalnız başka dosyasında görevli kişi hiçbir belgede tam numara almaz; ret izlenir', async () => {
    const target = { ...ids, plain: await newCase('baska-duz', 'GENERAL_EXECUTION'), check: await newCase('baska-cek', 'CHECK') };
    await prisma.caseInstrument.create({
      data: { tenantId, caseId: target.check, instrumentType: 'CEK', serialNo: 'S-1', amount: 100, currency: 'TRY', bankName: 'Sentetik Banka', issueDate: new Date('2026-01-01T00:00:00.000Z'), ...KARSILIKSIZ } as never,
    });
    for (const route of ROUTES) {
      const text = await document('assigned', route, target);
      expect({ route: route.name, leaked: NUMBERS.test(text), masked: text.includes(MASKED_TCKN), notice: text.includes('yetkinizyok') })
        .toEqual({ route: route.name, leaked: false, masked: true, notice: true });
      const rows = await accesses();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map((row) => [row.userId, row.decisionResult])).toEqual(rows.map(() => [users.assigned, 'DENY']));
      await prisma.auditLog.deleteMany({ where: { tenantId } });
    }
  });

  describe('not yalnız o belgenin bastığı numara maskelendiyse çıkar', () => {
    const PASSPORT = 'U12345678';
    const MASKED_PASSPORT = 'U12****78';
    /** Adında "takip talebi / XML / UDF / çek şikâyeti" geçen her belge şablon motorundan çıkar: yalnız TCKN / VKN sütununu basar. */
    const ENGINE = ROUTES.filter((route) => !/^(GET|POST) \/(documents|uyap|uyap-export)\//.test(route.name));
    const casesFor = async (clients: string[]): Promise<Ids> => {
      const target = { ...ids, plain: await newCase(randomUUID().slice(0, 6), 'GENERAL_EXECUTION', clients), check: await newCase(randomUUID().slice(0, 6), 'CHECK', clients) };
      await prisma.caseInstrument.create({
        data: { tenantId, caseId: target.check, instrumentType: 'CEK', serialNo: 'S-1', amount: 100, currency: 'TRY', bankName: 'Sentetik Banka', issueDate: new Date('2026-01-01T00:00:00.000Z'), ...KARSILIKSIZ } as never,
      });
      return target;
    };
    /** Eski PDF ucunun yazı tipi ı / ş / ğ harflerini bozar; "yetkiniz yok" her uçta aynı basılır. */
    const seen = (text: string, number: RegExp) => ({ notice: text.includes('yetkinizyok'), masked: text.includes('****'), leaked: number.test(text) });
    const named = (name: string) => ROUTES.find((route) => route.name === name)!;

    it('şablon motoru: yalnız MERSİS ya da yalnız birleşik kimlik kayıtlıysa belgede numara da not da yoktur; ret yine izlenir', async () => {
      const mersisOnly = await newClient({ type: 'COMPANY', displayName: 'Sentetik Vakıf', companyName: 'Sentetik Vakıf', mersisNo: MERSIS });
      const unifiedOnly = await newClient({ type: 'INDIVIDUAL', name: 'Yabancı Kişi', displayName: 'Yabancı Kişi', identityNo: PASSPORT });
      for (const clientId of [mersisOnly, unifiedOnly]) {
        const target = await casesFor([clientId]);
        for (const route of ENGINE) {
          const text = await document('unassigned', route, target);
          expect({ route: route.name, ...seen(text, new RegExp(`${MERSIS}|${PASSPORT}`)) }).toEqual({ route: route.name, notice: false, masked: false, leaked: false });
        }
        expect(new Set((await accesses()).map((row) => `${row.entityId} ${row.decisionResult}`))).toEqual(new Set([`${clientId} DENY`]));
        await prisma.auditLog.deleteMany({ where: { tenantId } });
      }
    });

    it('numarayı gerçekten basan belgede maske ve not sürer: UYAP iç verisi MERSİS, büro belgesi birleşik kimlik', async () => {
      const mersisOnly = await newClient({ type: 'COMPANY', displayName: 'Sentetik Vakıf', companyName: 'Sentetik Vakıf', mersisNo: MERSIS });
      const unifiedOnly = await newClient({ type: 'INDIVIDUAL', name: 'Yabancı Kişi', displayName: 'Yabancı Kişi', identityNo: PASSPORT });
      const [byMersis, byUnified] = [await casesFor([mersisOnly]), await casesFor([unifiedOnly])];
      // UYAP iç doğrulama verisi MERSİS'i basar (maskeli), birleşik kimliği basmaz; dışa aktarım verisi MERSİS'i basmaz
      const plain = (text: string, number: RegExp) => ({ masked: text.includes('****'), leaked: number.test(text) });
      expect(plain(await eTakipXml(app, byMersis.plain, tenantId, users.unassigned), new RegExp(MERSIS))).toEqual({ masked: true, leaked: false });
      expect(plain(await eTakipXml(app, byUnified.plain, tenantId, users.unassigned), new RegExp(PASSPORT))).toEqual({ masked: false, leaked: false });
      const exported = JSON.stringify(await app.get(UyapCaseMapperService, { strict: false }).mapCaseToTakipTalebi(byMersis.plain, tenantId, users.unassigned));
      expect(plain(exported, new RegExp(MERSIS))).toEqual({ masked: false, leaked: false });
      const text = await document('unassigned', named('GET /documents/case/:id/payment-order'), byUnified);
      expect([seen(text, new RegExp(PASSPORT)), text.includes(MASKED_PASSPORT)]).toEqual([{ notice: true, masked: true, leaked: false }, true]);
    });

    it('belge bütün alacaklıları basar: ikinci alacaklının numarası maskelenir ve not çıkar', async () => {
      const withoutNumber = await newClient({ type: 'INDIVIDUAL', name: 'Numarasız Kişi', displayName: 'Numarasız Kişi' });
      const target = await casesFor([withoutNumber, person]);
      for (const route of ENGINE) {
        expect({ route: route.name, ...seen(await document('unassigned', route, target), NUMBERS) }).toEqual({ route: route.name, notice: true, masked: true, leaked: false });
      }
    });
  });

  it('denetim izi yazılamazsa hiçbir belge verilmez; hata numarayı taşımaz', async () => {
    jest.spyOn(app.get(AuditService, { strict: false }), 'logInTransaction').mockRejectedValue(new Error('iz yazılamadı'));
    for (const route of ROUTES) {
      const { status, content } = await call('assigned', route);
      expect({ route: route.name, status, leaked: NUMBERS.test(content.toString('latin1')) }).toEqual({ route: route.name, status: 500, leaked: false });
    }
  });

  it('numara basmayan belge iz bırakmaz, not taşımaz ve numarayı içermez', async () => {
    const silent: Route[] = [
      get('/template-engine/odeme-emri/case/:id'),
      get('/template-engine/case/:id/pdf?type=odeme-emri', 'pdf'),
      get('/template-engine/case/:id/word?type=icra-emri', 'word'),
      get('/template-engine/itirazin-iptali/case/:id'),
      get('/documents/case/:id/available-templates'),
      { name: 'numarasız şablon', path: (i) => `/documents/case/${i.plain}/generate/${i.noNumberTemplate}` },
      { ...post('/documents/case/:id/sale-request', () => ({ assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' } })), name: 'satış talebi' },
    ];
    await grantClientFinance(prisma, tenantId, users.unassigned, person, company); // satış talebi kalan borcu yazar (soru 61-A)
    for (const route of silent) {
      const text = await document('unassigned', route);
      expect({ route: route.name, leaked: NUMBERS.test(text), notice: text.includes(stripWhitespace(NOT_ALLOWED)) }).toEqual({ route: route.name, leaked: false, notice: false });
    }
    expect(await accesses()).toEqual([]);
  });
});
