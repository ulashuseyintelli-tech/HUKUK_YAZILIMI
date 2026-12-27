import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { AuditModule } from '../../audit/audit.module';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText, stripWhitespace } from './pdf-text-extract';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

// Soru 6-A: bu dosyanın konusu faiz oranı değildir; oran doğrulanmış sayılır. Kapalı durum: interest-rate-unverified spec'i.
jest.mock('../verified-interest-rate', () => ({ verifiedInterestRate: async () => 24 }));

/**
 * Y-60 (owner kararı 16-A): taslak takip talebinde kayıtlı müvekkilin tam TCKN / VKN'sini SUNUCU yazar.
 *  - Ekran numara değil `clientId` gönderir; numara yalnız müvekkilin dosyasında görevli kişinin PDF / Word / XML'ine yazılır.
 *  - Görevsiz kişi, yönetici, VIEWER ve başka büro: alan boş, belgede nedeni yazar; başka büronun kaydı "yok" ile aynıdır.
 *  - Her istek denetim izine girer; izde numara yoktur; iz yazılamazsa belge verilmez.
 * GERÇEK HTTP + disposable PostgreSQL. Numaralar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Y-60 DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const TCKN = '10000000146';
const STALE_TCKN = '20000000082';
const VKN = '1234567890';
const PASSPORT = 'U12345678';
const NOT_ALLOWED = 'bu müvekkilin tam kimlik numarasını görme yetkiniz yok';
const FORMATS = ['pdf', 'word', 'xml'] as const;
type Format = (typeof FORMATS)[number];

class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
    if (!user?.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeWithDisposableDb('Y-60 — taslak takip talebinde müvekkil kimliği sunucuda yazılır (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const tenantIds = [`y60-a-${suffix}`, `y60-b-${suffix}`];
  const [tenantId, otherTenantId] = tenantIds;
  let prisma: PrismaClient;
  let app: INestApplication;
  const users: Record<string, string> = {};
  let person: string;
  let company: string;
  let withoutNumber: string;
  let unifiedOnly: string;
  let foreign: string;
  /** `person` ve ötekilerin dosyası; `assigned` burada görevlidir. */
  let fileId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, AuditModule, ErrorLogModule, TemplateEngineModule],
    })
      .overrideGuard(JwtAuthGuard).useValue(new DbUserIdentityGuard(() => prisma))
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    for (const id of tenantIds) await prisma.tenant.create({ data: { id, name: 'Sentetik büro', slug: id } });
    await sentetikOranSatirlari(prisma, tenantId);
    await sentetikOranSatirlari(prisma, otherTenantId);
    for (const [key, role] of [['assigned', 'USER'], ['unassigned', 'USER'], ['admin', 'ADMIN'], ['viewer', 'VIEWER']] as const) {
      users[key] = (await prisma.user.create({ data: { tenantId, email: `${key}-${suffix}@example.test`, name: key, surname: 'Y60', role } })).id;
    }
    const newClient = async (tenant: string, data: object) =>
      (await prisma.client.create({ data: { tenantId: tenant, firstName: 'Sentetik', lastName: 'Kişi', ...data } as never })).id;
    person = await newClient(tenantId, { type: 'INDIVIDUAL', displayName: 'Sentetik Kişi', tckn: TCKN });
    // Türü şirkete dönmüş kayıt: kolonda kalan eski TCKN belgeye yazılmaz (K-EK-20).
    company = await newClient(tenantId, { type: 'COMPANY', displayName: 'Sentetik Kurum', companyName: 'Sentetik Kurum', vkn: VKN, tckn: STALE_TCKN, taxOffice: 'Deneme VD' });
    withoutNumber = await newClient(tenantId, { type: 'INDIVIDUAL', displayName: 'Numarasız Kişi' });
    unifiedOnly = await newClient(tenantId, { type: 'INDIVIDUAL', displayName: 'Yabancı Kişi', identityNo: PASSPORT });
    foreign = await newClient(otherTenantId, { type: 'INDIVIDUAL', displayName: 'Öteki Kişi', tckn: TCKN });

    const caseId = (await prisma.case.create({ data: { tenantId, fileNumber: `Y60-${suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    fileId = caseId;
    for (const clientId of [person, company, withoutNumber, unifiedOnly]) await prisma.caseClient.create({ data: { caseId, clientId } });
    // VIEWER de dosyada görevlidir: reddi görevsizlikten değil rolden gelir.
    for (const key of ['assigned', 'viewer']) {
      const lawyer = await prisma.lawyer.create({ data: { tenantId, userId: users[key], name: key, surname: 'Y60' } as never });
      await prisma.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
  });

  afterAll(async () => {
    await app?.close();
    const own = { where: { tenantId: { in: tenantIds } } };
    await prisma.auditLog.deleteMany(own);
    await prisma.case.deleteMany(own);
    await prisma.client.deleteMany(own);
    await prisma.lawyer.deleteMany(own);
    await prisma.user.deleteMany(own);
    await sentetikOranSil(prisma, tenantIds);
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  });

  const body = (creditors: object[], identityCaseId: string | null = fileId) => ({
    ...(identityCaseId === null ? {} : { identityCaseId }),
    fileNumber: `Y60-${suffix}`,
    filingDate: '01.10.2026',
    executionOffice: { name: 'Sentetik İcra Dairesi', city: 'Ankara' },
    creditors,
    lawyers: [{ name: 'Ada Vekil', barNumber: '1', barCity: 'Ankara' }],
    debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu' }],
    claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency: 'TRY' }],
    totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
    interestInfo: { type: 'YASAL', description: 'Yasal faiz', variableRate: true },
    caseType: 'ILAMSIZ',
    subCategory: 'GENEL',
    executionPath: 'HACIZ',
  });
  const post = (user: string, format: string, creditors: object[], identityCaseId?: string | null) =>
    request(app.getHttpServer()).post(`/template-engine/takip-talebi/${format}`).set('x-test-user-id', users[user]).send(body(creditors, identityCaseId))
      .buffer(true).parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  const readText = (format: Format, content: Buffer) => stripWhitespace(
    format === 'pdf' ? extractPdfText(content).text
      : format === 'word' ? new AdmZip(content).readAsText('word/document.xml').split(/<[^>]+>/).join('')
        : content.toString('utf8'),
  );
  const draft = async (user: string, format: Format, creditors: object[], identityCaseId?: string | null) => {
    const response = await post(user, format, creditors, identityCaseId);
    expect({ status: response.status, error: response.status === 201 ? undefined : response.body.toString() }).toEqual({ status: 201, error: undefined });
    return readText(format, response.body);
  };
  const audits = () => prisma.auditLog.findMany({ where: { tenantId: { in: tenantIds } }, orderBy: { createdAt: 'asc' } });
  const has = (text: string, part: string) => text.includes(stripWhitespace(part));

  it.each(FORMATS)('%s: dosyada görevli kişinin belgesine tam TCKN / VKN yazılır; iz kalır, izde numara yoktur', async (format) => {
    const text = await draft('assigned', format, [
      { type: 'INDIVIDUAL', name: 'Sentetik Kişi', clientId: person, identityNo: '99999999999' },
    ]);
    expect({ full: text.includes(TCKN), sentByScreen: text.includes('99999999999'), note: has(text, 'yazılmadı') }).toEqual({ full: true, sentByScreen: false, note: false });

    const companyText = await draft('assigned', format, [{ type: 'COMPANY', name: 'Sentetik Kurum', clientId: company }]);
    expect({ vkn: companyText.includes(VKN), staleTckn: companyText.includes(STALE_TCKN), office: has(companyText, 'Deneme VD') })
      .toEqual({ vkn: true, staleTckn: false, office: format !== 'xml' }); // XML biçiminde vergi dairesi alanı yoktur

    const rows = await audits();
    expect(rows.map((row) => [row.action, row.userId, row.entityType, row.entityId, row.decisionResult])).toEqual([
      ['DRAFT_DOCUMENT_CLIENT_IDENTITY_ACCESS', users.assigned, 'CLIENT', person, 'ALLOW'],
      ['DRAFT_DOCUMENT_CLIENT_IDENTITY_ACCESS', users.assigned, 'CLIENT', company, 'ALLOW'],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(new RegExp(`${TCKN}|${STALE_TCKN}|${VKN}|99999999999`));
  });

  it.each(FORMATS)('%s: görevsiz kişi, yönetici ve VIEWER numarayı alamaz; belge nedenini yazar, ret izlenir', async (format) => {
    for (const user of ['unassigned', 'admin', 'viewer']) {
      const text = await draft(user, format, [{ type: 'INDIVIDUAL', name: 'Sentetik Kişi', clientId: person, identityNo: TCKN }]);
      expect({ user, full: text.includes(TCKN), note: has(text, NOT_ALLOWED) }).toEqual({ user, full: false, note: true });
    }
    expect((await audits()).map((row) => [row.userId, row.decisionResult])).toEqual([
      [users.unassigned, 'DENY'], [users.admin, 'DENY'], [users.viewer, 'DENY'],
    ]);
  });

  describe('soru 33 (A) — önce dosya seçilir, numarayı yalnız o dosyanın görevlisi görür', () => {
    const CHOOSE = 'tam numara için önce bu müvekkilin görevli olduğunuz bir dosyasını seçin';
    /** Aynı büroda: görevlinin başka dosyası (`person` taraf değil), `person`ın görevlinin bulunmadığı ikinci dosyası; başka büronun dosyası. */
    let ownOther: string;
    let personOther: string;
    let foreignCase: string;
    beforeAll(async () => {
      const file = async (tenant: string, name: string, clientId: string) => {
        const id = (await prisma.case.create({ data: { tenantId: tenant, fileNumber: `Y60-${name}-${suffix}`, type: 'GENERAL_EXECUTION' } })).id;
        await prisma.caseClient.create({ data: { caseId: id, clientId } });
        return id;
      };
      ownOther = await file(tenantId, 'baska', company);
      personOther = await file(tenantId, 'ikinci', person);
      foreignCase = await file(otherTenantId, 'yabanci', foreign);
      const lawyer = async (key: string) => (await prisma.lawyer.findFirst({ where: { tenantId, userId: users[key] } }))
        ?? prisma.lawyer.create({ data: { tenantId, userId: users[key], name: key, surname: 'Y60' } as never });
      await prisma.caseLawyer.create({ data: { caseId: ownOther, lawyerId: (await lawyer('assigned')).id } });
      await prisma.caseLawyer.create({ data: { caseId: personOther, lawyerId: (await lawyer('unassigned')).id } });
    });

    it.each(FORMATS)('%s: dosya seçilmediyse görevli kişi de numarayı alamaz; belge dosya seçmesini söyler, ret izlenir', async (format) => {
      for (const identityCaseId of [null, '']) {
        const text = await draft('assigned', format, [{ type: 'INDIVIDUAL', name: 'Sentetik Kişi', clientId: person }], identityCaseId);
        expect([text.includes(TCKN), has(text, CHOOSE)]).toEqual([false, true]);
      }
      expect((await audits()).map((row) => row.decisionResult)).toEqual(['DENY', 'DENY']);
    });

    it.each(FORMATS)('%s: müvekkilin başka dosyasında görevli olmak yetmez; seçilen dosya kişinin ve müvekkilin olmalıdır', async (format) => {
      const creditors = [{ type: 'INDIVIDUAL', name: 'Sentetik Kişi', clientId: person }];
      const read = async (user: string, identityCaseId: string) => { const text = await draft(user, format, creditors, identityCaseId); return [text.includes(TCKN), has(text, NOT_ALLOWED)]; };
      expect(await read('assigned', personOther)).toEqual([false, true]); // müvekkilin dosyası, ama görevlisi değil
      expect(await read('assigned', ownOther)).toEqual([false, true]); // görevlisi, ama müvekkil bu dosyada yok
      expect(await read('assigned', foreignCase)).toEqual([false, true]);
      expect(await read('assigned', 'yok-boyle-bir-dosya')).toEqual([false, true]);
      expect(await read('unassigned', fileId)).toEqual([false, true]); // müvekkilin ÖTEKİ dosyasında görevli
      expect(await read('unassigned', personOther)).toEqual([true, false]);
      expect((await audits()).map((row) => row.decisionResult)).toEqual(['DENY', 'DENY', 'DENY', 'DENY', 'DENY', 'ALLOW']);
      await prisma.caseLawyer.deleteMany({ where: { caseId: personOther } });
      expect(await read('unassigned', personOther)).toEqual([false, true]); // görev bitince aynı oturumda kapanır
      await prisma.caseLawyer.create({ data: { caseId: personOther, lawyerId: (await prisma.lawyer.findFirstOrThrow({ where: { tenantId, userId: users.unassigned } })).id } });
    });

    it('elle yazılan kayıtlı numara da dosya seçilmeden ve yanlış dosyayla hiçbir uçta basılmaz', async () => {
      for (const path of ['', 'preview', 'download', 'udf', ...FORMATS]) {
        for (const identityCaseId of [null, ownOther, personOther]) {
          const response = await post('assigned', path, [{ type: 'INDIVIDUAL', name: 'Elle Yazılan', identityNo: TCKN }], identityCaseId);
          expect(response.status).toBe(201);
          const text = (FORMATS as readonly string[]).includes(path) ? readText(path as Format, response.body) : stripWhitespace(response.body.toString('utf8'));
          expect({ path, identityCaseId, full: text.includes(TCKN) }).toEqual({ path, identityCaseId, full: false });
        }
      }
    });
  });

  it('başka büronun müvekkili ile var olmayan kayıt aynı belgeyi verir; iz isteği yapanın bürosundadır', async () => {
    const texts: string[] = [];
    for (const clientId of [foreign, 'yok-boyle-bir-kayit']) {
      texts.push((await draft('assigned', 'xml', [{ type: 'INDIVIDUAL', name: 'Öteki Kişi', clientId }])).replace(/<CreatedAt>[^<]*/, ''));
    }
    expect(texts[0]).toBe(texts[1]);
    expect({ full: texts[0].includes(TCKN), note: has(texts[0], NOT_ALLOWED) }).toEqual({ full: false, note: true });
    expect((await audits()).map((row) => [row.tenantId, row.decisionResult])).toEqual([[tenantId, 'DENY'], [tenantId, 'DENY']]);
  });

  it('kayıtta numara yoksa neden ayrıca söylenir; kayıtsız alacaklının yazılan numarası kalır, maskeli değer basılmaz', async () => {
    expect(has(await draft('assigned', 'xml', [{ type: 'INDIVIDUAL', name: 'Numarasız Kişi', clientId: withoutNumber }]), 'müvekkil kaydında numara yok')).toBe(true);
    await prisma.auditLog.deleteMany({ where: { tenantId } });

    const text = await draft('unassigned', 'xml', [
      { type: 'INDIVIDUAL', name: 'Yeni Kişi', identityNo: '11111111110' },
      { type: 'INDIVIDUAL', name: 'Maskeli -- <Kişi>', identityNo: '100****46' },
    ]);
    expect({ typed: text.includes('11111111110'), masked: text.includes('100****46'), note: has(text, 'numara maskeli gönderildi') })
      .toEqual({ typed: true, masked: false, note: true });
    expect(await audits()).toEqual([]);
  });

  it.each(FORMATS)('%s: numara yalnız birleşik kimlik alanındaysa not bunu söyler; numara belgeye, nota ve ize yazılmaz', async (format) => {
    const creditors = [{ type: 'INDIVIDUAL', name: 'Yabancı Kişi', clientId: unifiedOnly }];
    const text = await draft('assigned', format, creditors);
    expect({
      note: has(text, 'kayıttaki numara T.C. kimlik / vergi numarası alanında değil; elle ekleyin'), missing: has(text, 'numara yok'), printed: text.includes(PASSPORT),
    }).toEqual({ note: true, missing: false, printed: false });
    expect(JSON.stringify(await audits())).not.toContain(PASSPORT);

    const denied = await draft('unassigned', format, creditors); // görevsiz kişi kaydın içeriğini öğrenmez
    expect([has(denied, NOT_ALLOWED), has(denied, 'alanında değil'), denied.includes(PASSPORT)]).toEqual([true, false, false]);
  });

  it('metin / JSON dönen uçlar kayıtlı müvekkilin numarasını yanıta koymaz', async () => {
    for (const path of ['', '/preview', '/download', '/udf']) {
      const response = await post('assigned', path.slice(1), [{ type: 'INDIVIDUAL', name: 'Sentetik Kişi', clientId: person }]);
      expect({ path, status: response.status, full: response.body.toString('utf8').includes(TCKN) }).toEqual({ path, status: 201, full: false });
    }
  });

  describe('elle yazılan numara maskeyi aşmaz (R06b S24)', () => {
    const PATHS = ['', 'preview', 'download', 'udf', ...FORMATS];
    const UNVERIFIED = 'numara doğrulanamadı; yetkili incelemesi gerekir';
    /** Metin / JSON uçları ile belge uçları aynı metne indirgenir. */
    const typed = async (user: string, path: string, creditor: object) => {
      const response = await post(user, path, [{ type: 'INDIVIDUAL', name: 'Elle Yazılan', ...creditor }]);
      expect({ path, status: response.status }).toEqual({ path, status: 201 });
      return (FORMATS as readonly string[]).includes(path) ? readText(path as Format, response.body) : stripWhitespace(response.body.toString('utf8'));
    };

    it.each(PATHS)('takip-talebi/%s: kapsam dışı kayıtlı müvekkilin numarası boş kalır; not kaydı açıklamaz, ret izlenir', async (path) => {
      for (const user of ['unassigned', 'admin', 'viewer']) {
        const text = await typed(user, path, { identityNo: TCKN });
        expect({ user, full: text.includes(TCKN), note: has(text, UNVERIFIED), reveals: /kayıtlı|müvekkilin|görmeyetkiniz/.test(text) })
          .toEqual({ user, full: false, note: true, reveals: false });
      }
      const rows = await audits();
      expect(rows.map((row) => [row.userId, row.entityId, row.decisionResult])).toEqual(['unassigned', 'admin', 'viewer'].map((user) => [users[user], person, 'DENY']));
      expect(JSON.stringify(rows)).not.toContain(TCKN);
    });

    it.each(PATHS)('takip-talebi/%s: görevli kişinin yazdığı numara basılır, izlenir; kayıtsız numara izsiz basılır', async (path) => {
      expect((await typed('assigned', path, { identityNo: TCKN })).includes(TCKN)).toBe(true);
      expect((await audits()).map((row) => [row.userId, row.entityId, row.decisionResult])).toEqual([[users.assigned, person, 'ALLOW']]);
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      expect((await typed('unassigned', path, { identityNo: '11111111110' })).includes('11111111110')).toBe(true);
      expect(await audits()).toEqual([]);
    });

    it.each([
      ['ayraçlı yazım', { identityNo: '100 000 001-46' }, /100000001-?46/],
      ['önüne metin eklenmiş', { identityNo: `T.C. ${TCKN}` }, new RegExp(TCKN)],
      ['vergi numarası alanına yazılmış TCKN', { taxNo: TCKN }, new RegExp(TCKN)],
      ['kurumun vergi numarası', { taxNo: VKN }, new RegExp(VKN)],
      ['birleşik alandaki pasaport', { identityNo: PASSPORT }, new RegExp(PASSPORT)],
    ])('%s da eşleşir', async (_label, creditor, number) => {
      const text = await typed('unassigned', 'xml', creditor);
      expect({ printed: number.test(text), note: has(text, UNVERIFIED) }).toEqual({ printed: false, note: true });
    });

    describe('karma ve ekli yazım', () => {
      const HIDDEN_VKN = '9876543217';
      let hidden: string;
      beforeAll(async () => {
        hidden = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Görevsiz Kurum', companyName: 'Görevsiz Kurum', vkn: HIDDEN_VKN } as never })).id;
      });

      it.each(PATHS)('takip-talebi/%s: kendi müvekkilinin numarası öteki alandaki kapsam dışı numarayı açmaz', async (path) => {
        // Hangi alanın basılacağını alacaklının türü seçer; iki tür de, iki yön de denenir.
        for (const type of ['INDIVIDUAL', 'COMPANY']) {
          for (const creditor of [{ type, identityNo: TCKN, taxNo: HIDDEN_VKN }, { type, identityNo: HIDDEN_VKN, taxNo: TCKN }]) {
            const text = await typed('assigned', path, creditor);
            expect({ path, creditor, hidden: text.includes(HIDDEN_VKN), note: has(text, UNVERIFIED) }).toEqual({ path, creditor, hidden: false, note: true });
          }
        }
        const rows = await audits();
        expect(new Set(rows.map((row) => `${row.entityId}:${row.decisionResult}`))).toEqual(new Set([`${person}:ALLOW`, `${hidden}:DENY`]));
        expect(JSON.stringify(rows)).not.toContain(HIDDEN_VKN);
      });

      it('görevli olunan numara, öteki alan boş kalsa da basılır', async () => {
        expect((await typed('assigned', 'xml', { identityNo: TCKN, taxNo: HIDDEN_VKN })).includes(TCKN)).toBe(true);
      });

      it('aynı alanda yan yana yazılan iki numaradan biri kapsam dışıysa alan boş kalır', async () => {
        const text = await typed('assigned', 'xml', { identityNo: `${TCKN} ${HIDDEN_VKN}` });
        expect([text.includes(HIDDEN_VKN), has(text, UNVERIFIED)]).toEqual([false, true]);
      });

      it.each([
        ['sona ek', `${TCKN}-1`], ['bitişik ek', `${TCKN}1`], ['başa ek', `7${TCKN}`], ['ayraçlı ve ekli', '100 000 001 46 / 1'], ['uzun ek', `${TCKN}-000000000001`],
        ['tam genişlikte rakam', [...TCKN].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join('')],
        ['başka yazının rakamları', [...TCKN].map((digit) => String.fromCharCode(0x0660 + Number(digit))).join('')],
        ['ekli vergi numarası', `${HIDDEN_VKN}-1`], ['ekli pasaport', `${PASSPORT}-1`], ['küçük harfli pasaport', PASSPORT.toLowerCase()],
      ])('numaraya ek ya da başka yazım denetimi atlatmaz: %s', async (_label, value) => {
        for (const field of ['identityNo', 'taxNo']) {
          const text = await typed('unassigned', 'xml', { [field]: value });
          expect({ field, printed: text.includes(stripWhitespace(value)) || text.includes(stripWhitespace(value.normalize('NFKC'))), note: has(text, UNVERIFIED) })
            .toEqual({ field, printed: false, note: true });
        }
      });

      it('eşleşmeyen ekli değer ve kayıtsız iki alan eskisi gibi basılır, iz yazılmaz', async () => {
        expect((await typed('unassigned', 'xml', { identityNo: '11111111110-1' })).includes('11111111110-1')).toBe(true);
        expect((await typed('unassigned', 'xml', { type: 'COMPANY', identityNo: '11111111110', taxNo: '1111111111' })).includes('1111111111')).toBe(true);
        expect(await audits()).toEqual([]);
      });
    });

    it('başka büronun kaydı eşleşmez ve etkilenmez', async () => {
      const other = '30000000018';
      await prisma.client.create({ data: { tenantId: otherTenantId, type: 'INDIVIDUAL', displayName: 'Öteki', tckn: other } as never });
      expect((await typed('unassigned', 'xml', { identityNo: other })).includes(other)).toBe(true);
      expect(await audits()).toEqual([]);
    });

    it('metin uçlarında kayıtlı müvekkil satırına yazılan numara da denetlenir', async () => {
      expect((await typed('unassigned', 'download', { clientId: person, identityNo: TCKN })).includes(TCKN)).toBe(false);
    });
  });

  it('denetim izi yazılamazsa belge verilmez; hata numarayı taşımaz', async () => {
    jest.spyOn(app.get(AuditService, { strict: false }), 'logInTransaction').mockRejectedValue(new Error('iz yazılamadı'));
    for (const format of FORMATS) {
      const response = await post('assigned', format, [{ type: 'INDIVIDUAL', name: 'Sentetik Kişi', clientId: person }]);
      expect({ status: response.status, full: response.body.toString('latin1').includes(TCKN) }).toEqual({ status: 500, full: false });
    }
  });
});
