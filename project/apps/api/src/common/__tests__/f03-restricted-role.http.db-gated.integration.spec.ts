/**
 * K-EK-12, K-EK-13, Y-10 ve Y-39 — kısıtlı profil uçtan uca: gerçek AppModule, gerçek HTTP ve yalnız BELGELİ okuma ve
 * yazma haklarını taşıyan gerçek bir PostgreSQL rolü.
 *
 *  0. `f03_guard` kurulu değilken uygulama açılmaz ve nedenini yazar; kurulumdan sonra açılır ve iletişim güncellemesi çalışır.
 *  1. İzin matrisindeki HER satır çalıştırılır: beklenen yanıtı verir, yalnız bildirdiği tablolara yazar, rol reddi almaz.
 *  2. Uygulamaya kayıtlı öteki BÜTÜN yazma uçları yönetici belirteciyle çağrılır: hiçbiri işleyiciye ulaşmaz, hiçbiri yazmaz.
 *  3. Kişiye atama ve kontrol kararı ek hak olmadan çalışır: izin kaydı okunmaz, izinli kişi teyidi istenmez.
 *  4. Belgeli HER önizleme çağrılır ve hiçbir yazma göndermez; iz yazan işaretli uç işleyiciye ulaşmaz.
 *  5. Rolün kendi reddi (42501) 500 değil açık 403'tür ve satır bırakmaz; profil kapalıyken 500 kalır.
 *
 * Rol burada kurulur, testin sonunda silinir. Bütün veri sentetiktir.
 */
// CaseController grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as ExcelJS from 'exceljs';
import * as request from 'supertest';
import { proveTestIdentities } from '../../modules/office-approval/__tests__/synthetic-tckn.fixture';
import { allowCaseTaskCreate } from '../../../test/case-task-permission';
import { metinOnayla } from '../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../test/finance-access';
import { INTEREST_FREE } from '../../../test/interest-claim-seeds';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { F03_PREVIEW_ROUTES, F03_WRITE_ROUTES } from '../f03-write-matrix';
import { f03DraftDocument, f03PreviewCalls } from './f03-preview-calls';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../test/sentetik-oran-satirlari';
import { F03_DB_READ_RIGHTS, F03_RATE_READ_ADDITION, F03_TEST_RATE_READS, F03_TEST_REASONED_READS } from './f03-read-rights';
import { f03TestRole } from './f03-test-role';
import { moduleGraph, WriteRoute, writeRoutesOf } from './f03-write-routes';
import { extractPdfText, stripWhitespace } from '../../modules/template-engine/__tests__/pdf-text-extract';
import { useTariff2026 } from '../../modules/tariff/__tests__/tariff-2026.fixture';

useTariff2026();

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 kısıtlı rol testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Call = { path: string; body?: object; token?: string | null; status: number; after?: () => Promise<unknown> };
const ROLE_REFUSED = {
  code: 'F03_ROLE_DENIED',
  message: 'Bu profilde bu işlem kapalı: sınırlı kurulumun veritabanı yetkisi bu kayıtları kapsamıyor. Gerekiyorsa sistem yöneticinize başvurun.',
};
describeDb('F03 kısıtlı profil — belgeli haklarla kurulmuş gerçek rol', () => {
  jest.setTimeout(120_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const { suffix, role } = f03;
  const statements: string[] = [];
  const refusals: string[] = [];
  let app: INestApplication;
  let startedWithoutGuard: unknown;
  let restricted: PrismaClient<Prisma.PrismaClientOptions, 'query' | 'error'>;
  let boundary: { limited: boolean };
  let writeRoutes: WriteRoute[];
  let tenantId: string;
  let caseId: string;
  let clientId: string;
  let staffId: string;
  let password: string;
  let admin: Awaited<ReturnType<typeof person>>;
  let lawyer: Awaited<ReturnType<typeof person>>;

  async function person(officeId: string, name: string, userRole: 'ADMIN' | 'USER', lawyerRank: 'PARTNER' | 'LAWYER') {
    const email = `${name}-${suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId, email, name: 'Sentetik', surname: name, role: userRole, passwordHash: await bcrypt.hash(password, 4) } });
    const card = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: 'Sentetik', surname: name, lawyerRank, email } });
    await db.caseLawyer.create({ data: { caseId, lawyerId: card.id } });
    const login = await request(app.getHttpServer()).post('/api/auth/login').send({ email, password, tenantSlug: `f03-${suffix}` }).expect(201);
    return { userId: user.id, lawyerId: card.id, email, token: login.body.token as string };
  }

  beforeAll(async () => {
    // Tek kullanımlık test veritabanı: yarıda kalmış bir koşunun şeması varsa temizlenir.
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await f03.create();
    await db.$executeRawUnsafe(`GRANT SELECT ON public."DocumentTextApproval" TO "${f03.role}"`); // sürümün istediği okuma hakkı (YAYIN-NOTLARI); yazma hakkı yok
    Object.assign(process.env, { DATABASE_URL: f03.url, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1', JWT_SECRET: randomUUID() + randomUUID() });
    restricted = new PrismaClient({ datasources: { db: { url: f03.url } }, log: [{ emit: 'event', level: 'query' }, { emit: 'event', level: 'error' }] });
    restricted.$on('query', (event) => { statements.push(event.query); });
    restricted.$on('error', (event) => { if (event.message.includes('42501')) refusals.push(event.message); });

    // Profil içe aktarma anında okunur; uygulama bu yüzden ortam kurulduktan SONRA yüklenir.
    const { AppModule } = await import('../../app.module');
    const { PrismaService } = await import('../../prisma/prisma.service');
    const { PublicIntakeRateLimitStore } = await import('../../modules/client-intake-public/public-intake-rate-limit.store');
    boundary = await import('../f03-boundary') as { limited: boolean };
    writeRoutes = writeRoutesOf(moduleGraph(AppModule).controllers);
    Logger.overrideLogger(false);
    const start = async () => {
      // Genel form ucunun hız sınırı Redis yoksa matristen ÖNCE 503 verir; burada ölçülen matristir, bu yüzden sınır izin veren sayaçla kurulur.
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(restricted)
        .overrideProvider(PublicIntakeRateLimitStore).useValue({ consume: async () => ({ allowed: true, ipCount: 1, tokenCount: 1, retryAfterMs: 0 }) }).compile();
      app = moduleRef.createNestApplication({ logger: false });
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      app.setGlobalPrefix('api');
      // Dinlemeyen sunucuda supertest ilk yanıttan sonra sunucuyu kapatır; eşzamanlı öteki istekler Linux'ta ECONNRESET alır.
      await app.listen(0, '127.0.0.1');
    };
    startedWithoutGuard = await start().then(() => null, (error: unknown) => error);
    await app.close().catch(() => undefined);
    app.get('PROM_REGISTRY', { strict: false }).clear();
    await f03.install();
    await start();

    password = randomUUID();
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `f03-${suffix}` } })).id;
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    await sentetikOranSatirlari(db, tenantId);
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `F03-${suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil', firstName: 'Sentetik', lastName: 'Müvekkil' } })).id;
    const debtorId = (await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borçlu', firstName: 'Sentetik', lastName: 'Borçlu' } })).id;
    await db.caseClient.create({ data: { caseId, clientId } });
    await db.caseDebtor.create({ data: { caseId, debtorId } });
    await db.due.create({ data: { caseId: caseId, type: 'EXPENSE', amount: 777.43, currency: 'TRY', dueDate: new Date('2026-02-01'), accruesInterest: false } }); // 69-A: alacaksız dosyadan UYAP çıktısı yok
    await db.claimItem.create({ data: { tenantId, caseId: caseId, itemType: 'EXPENSE', description: 'Sentetik masraf', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: 'TRY', status: 'ACTIVE', interestAccrualStatus: 'NO_INTEREST', dueDate: new Date('2026-02-01') } as never });
    staffId = (await db.staffMember.create({ data: { tenantId, officeId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'SEKRETER' } })).id;
    admin = await person(officeId, 'yonetici', 'ADMIN', 'PARTNER');
    lawyer = await person(officeId, 'avukat', 'USER', 'LAWYER');
    await allowCaseTaskCreate(db, tenantId, admin.userId);
    await metinOnayla(db, tenantId, admin.userId); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    await grantClientFinance(db, tenantId, admin.userId, clientId); // bu dosyada ölçülen, kısıtlı profil ve rol reddidir (soru 17-B, 61-A)
    await proveTestIdentities(db, tenantId, [admin.userId, lawyer.userId]); // kontrol kararı iki kanıtlı kişi ister (R06 / S34)
  });

  afterAll(async () => {
    try {
      await app?.close();
      await restricted?.$disconnect();
      const own = { where: { tenantId } };
      await db.taskCancellationEvent.deleteMany(own);
      await db.taskHistoryEvent.deleteMany(own);
      await db.auditLog.deleteMany(own);
      await db.task.deleteMany(own);
      await db.permissionGrant.deleteMany(own);
      await db.calendarEvent.deleteMany(own);
      await db.reportingLine.deleteMany(own);
      await db.errorLog.deleteMany(own);
      await db.case.deleteMany(own);
      await db.client.deleteMany(own);
      await db.debtor.deleteMany(own);
      await db.staffMember.deleteMany(own);
      await db.lawyer.deleteMany(own);
      await db.user.deleteMany(own);
      await sentetikOranSil(db, [tenantId]);
      await db.office.deleteMany(own);
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await f03.drop();
      await db.$disconnect();
    }
  });

  /**
   * Prisma sorgu olayları yanıtla yarışır. İşaret sorgusunun olayı gelene kadar beklenir; böylece isteğin bütün sorguları
   * sayılmış olur. Rolün veritabanına GÖNDERDİĞİ yazmaları (`Tablo:İŞLEM`) ve aldığı retleri döndürür, sayacı sıfırlar.
   */
  async function sent() {
    const marker = `SELECT '${randomUUID()}'`;
    await restricted.$queryRawUnsafe(marker);
    while (!statements.includes(marker)) await new Promise((done) => setTimeout(done, 5));
    const writes = statements.flatMap((statement) =>
      [...statement.matchAll(/\b(INSERT|UPDATE|DELETE)\b(?: INTO| FROM)?\s+(?:"public"\.)?"(\w+)"/gi)].map((match) => `${match[2]}:${match[1].toUpperCase()}`));
    const result = { writes: [...new Set(writes)].sort(), refusals: [...refusals] };
    statements.length = 0;
    refusals.length = 0;
    return result;
  }

  function call(method: string, path: string, body: object = {}, token: string | null = admin.token) {
    const pending = request(app.getHttpServer())[method.toLowerCase() as 'post'](`/api${path}`);
    return (token ? pending.set('Authorization', `Bearer ${token}`) : pending).send(body);
  }

  const newTask = (data: Partial<Prisma.TaskUncheckedCreateInput> = {}) =>
    db.task.create({ data: { tenantId, title: 'Sentetik görev', createdById: admin.userId, ...data } });

  /** Matristeki her satır için bir geçerli çağrı. Satır eklenip burada senaryosu yazılmazsa test kırılır. */
  const scenarios: Record<string, () => Call | Promise<Call>> = {
    'POST /auth/login': () => ({ path: '/auth/login', token: null, body: { email: admin.email, password, tenantSlug: `f03-${suffix}` }, status: 201 }),
    'POST /auth/account-recovery/find-tenants': () => ({ path: '/auth/account-recovery/find-tenants', token: null, body: { email: admin.email }, status: 201 }),

    'POST /calendar/events': () => ({ path: '/calendar/events', body: { title: 'Sentetik olay', date: '2026-01-06', type: 'OTHER' }, status: 201 }),
    'PUT /calendar/events/:id': async () => {
      const event = await db.calendarEvent.create({ data: { tenantId, title: 'Sentetik', date: new Date('2026-01-05T09:00:00Z'), type: 'OTHER', createdById: admin.userId } });
      return { path: `/calendar/events/${event.id}`, body: { title: 'Sentetik olay 2' }, status: 200 };
    },

    'POST /clients': () => ({
      path: '/clients',
      body: { type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Yeni', phones: [{ type: 'MOBILE', value: '5550000001' }], addresses: [{ city: 'Ankara', street: 'Sentetik Sokak' }] },
      status: 201,
    }),
    'PUT /clients/:id': async () => ({
      path: `/clients/${clientId}`,
      body: { expectedVersion: (await db.client.findUniqueOrThrow({ where: { id: clientId } })).version, notes: 'Sentetik not' },
      status: 200,
    }),
    'POST /clients/:clientId/addresses': () => ({ path: `/clients/${clientId}/addresses`, body: { type: 'BEYAN', city: 'Ankara', street: 'Sentetik Sokak', isPrimary: true }, status: 201 }),
    'PUT /clients/:clientId/addresses/:addressId': async () => {
      const address = await db.clientAddress.create({ data: { clientId, type: 'BEYAN', city: 'Ankara', street: 'Sentetik Sokak' } });
      return { path: `/clients/${clientId}/addresses/${address.id}`, body: { city: 'İzmir' }, status: 200 };
    },
    'POST /clients/:id/special-category-records': () => ({ path: `/clients/${clientId}/special-category-records`, body: { category: 'HEALTH', content: 'Sentetik' }, status: 403 }),

    'PUT /lawyers/:id': () => ({ path: `/lawyers/${lawyer.lawyerId}`, body: { phone: '5550000003' }, status: 200 }),
    'POST /lawyers/:id/account-reopen': () => ({ path: `/lawyers/${lawyer.lawyerId}/account-reopen`, body: { reason: 'Sentetik gerekçe', reviewFingerprint: 'a'.repeat(64) }, status: 403 }),

    'PUT /office': () => ({ path: '/office', body: { city: 'Ankara' }, status: 200 }),
    'PUT /office/escalation-settings': () => ({ path: '/office/escalation-settings', body: { opReminderDays: 3 }, status: 200 }),
    'PUT /office/greeting-settings': () => ({ path: '/office/greeting-settings', body: { autoGreetingEnabled: true }, status: 200 }),
    'PUT /office/iik78-settings': () => ({ path: '/office/iik78-settings', body: { inactivityThresholdDays: 300 }, status: 200 }),
    'PUT /office/poa-expiry-settings': () => ({ path: '/office/poa-expiry-settings', body: { poaExpiryThresholdDays: 20 }, status: 200 }),
    'PATCH /office-contact/office': () => ({ path: '/office-contact/office', body: { phone: '3120000000' }, status: 200 }),
    'PATCH /office-contact/staff/:id': () => ({ path: `/office-contact/staff/${staffId}`, body: { phone: '3120000001' }, status: 200 }),

    // Politikada bekleyen ek hak yalnız bu iki satır için kurulur ve hemen geri alınır; öteki satırlar politikanın kendi haklarıyla ölçülür.
    ...Object.fromEntries([['', { effect: 'ALLOW' }], ['/revoke', {}]].map(([suffixPath, extra]) => [`POST /office/view-all-permissions${suffixPath}`, async () => {
      await db.permissionGrant.create({ data: { tenantId, subjectUserId: lawyer.userId, permissionKey: 'office.case_tasks.create', effect: 'ALLOW', scope: 'GLOBAL' } });
      await f03.grantPending();
      return {
        path: `/office/view-all-permissions${suffixPath}`, status: 201, after: f03.revokePending,
        body: { personType: 'lawyer', personId: lawyer.lawyerId, key: 'office.case_tasks.create', ...(extra as object) },
      };
    }])),

    'POST /reporting-lines/assign': () => ({ path: '/reporting-lines/assign', body: { actorUserId: lawyer.userId, managerUserId: admin.userId }, status: 201 }),
    'POST /reporting-lines/end': async () => {
      await db.reportingLine.updateMany({ where: { tenantId, actorUserId: lawyer.userId, validUntil: null }, data: { validUntil: new Date() } });
      await db.reportingLine.create({ data: { tenantId, actorUserId: lawyer.userId, managerUserId: admin.userId } });
      return { path: '/reporting-lines/end', body: { actorUserId: lawyer.userId }, status: 201 };
    },
    'POST /reporting-lines/top-level': () => ({ path: '/reporting-lines/top-level', body: { actorUserId: lawyer.userId }, status: 201 }),

    // Rolün üç mali sütunda ekleme hakkı YOKTUR; paketin kendi istemcisi bu sütunları INSERT'e katmaz (şema: `dbgenerated()`).
    'POST /staff': () => ({ path: '/staff', body: { firstName: 'Sentetik', lastName: 'Yeni Personel', staffType: 'SEKRETER' }, status: 201 }),
    'PUT /staff/:id': () => ({ path: `/staff/${staffId}`, body: { phone: '3120000002' }, status: 200 }),
    'PUT /staff/order/update': () => ({ path: '/staff/order/update', body: { staffIds: [staffId] }, status: 200 }),
    'POST /staff/:id/reactivate': () => ({
      path: `/staff/${staffId}/reactivate`,
      body: {
        staffType: 'SEKRETER', canCreateCase: false, canEditCase: false, canGenerateDocuments: false, canApproveDocuments: false, canSeeFinance: false,
        canApproveFinance: false, canPrepareCollectionDisposition: false, canSendNotifications: false, isDefaultForNewCases: false,
      },
      status: 403,
    }),

    'POST /tasks': () => ({ path: '/tasks', body: { title: 'Sentetik görev', assigneeId: lawyer.userId }, status: 201 }),
    'PUT /tasks/:id': async () => ({ path: `/tasks/${(await newTask()).id}`, body: { status: 'IN_PROGRESS', assigneeId: lawyer.userId }, status: 200 }),
    'POST /tasks/:id/cancel': async () => ({ path: `/tasks/${(await newTask()).id}/cancel`, body: { reason: 'Sentetik gerekçe' }, status: 201 }),
    'POST /tasks/:id/review': async () => {
      const task = await newTask({
        status: 'IN_PROGRESS', assigneeId: lawyer.userId, reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedAt: new Date(), reviewSubmittedByUserId: lawyer.userId,
      });
      return { path: `/tasks/${task.id}/review`, body: { decision: 'APPROVE' }, status: 201 };
    },
    'POST /tasks/:id/review-requirement': async () => ({ path: `/tasks/${(await newTask({ assigneeId: lawyer.userId })).id}/review-requirement`, body: { required: true }, status: 201 }),

    ...Object.fromEntries(['pdf', 'word', 'xml'].map((format) => [`POST /template-engine/takip-talebi/${format}`, () => ({
      path: `/template-engine/takip-talebi/${format}`,
      body: { ...f03DraftDocument, creditors: [{ type: 'INDIVIDUAL', name: 'Sentetik Müvekkil', clientId }] },
      status: 201,
    })])),

    'POST /error-logs/log': () => ({ path: '/error-logs/log', body: { message: 'Sentetik istemci hatası', level: 'ERROR' }, status: 201 }),
    'POST /uyap-export/batch/download': () => ({ path: '/uyap-export/batch/download', body: { caseIds: [caseId] }, status: 400 }),
  };

  it('f03_guard kurulu değilken uygulama açılmaz; nedenini ve yapılacağı yazar, sır yazmaz', () => {
    expect(startedWithoutGuard).toBeInstanceOf(Error);
    const { message } = startedWithoutGuard as Error;
    expect(message).toMatch(/^F03_GUARD_MISSING: Kısıtlı profil açılamaz\. Veritabanında f03_guard\.clear_channels işlevi kurulu değil\./);
    expect(message).toContain('scripts/f03-guard-v1.sql');
    for (const secret of [f03.password, role, new URL(TEST_DB_URL).host, 'postgresql://']) expect(message).not.toContain(secret);
  });

  it('kurulumdan sonra müvekkilin telefonu değişir; dokunulmayan e-postası kalır', async () => {
    await db.clientContact.createMany({ data: [{ clientId, type: 'MOBILE', value: '5550000010' }, { clientId, type: 'EMAIL', value: 'sentetik@example.test' }] });
    const { version } = await db.client.findUniqueOrThrow({ where: { id: clientId } });
    const response = await call('PUT', `/clients/${clientId}`, { expectedVersion: version, phones: [{ type: 'MOBILE', value: '5550000011' }] });
    expect({ status: response.status, refusals: (await sent()).refusals }).toEqual({ status: 200, refusals: [] });
    const contacts = await db.clientContact.findMany({ where: { clientId }, orderBy: { type: 'asc' }, select: { type: true, value: true } });
    expect(contacts).toEqual([{ type: 'EMAIL', value: 'sentetik@example.test' }, { type: 'MOBILE', value: expect.stringMatching(/5550000011$/) }]);
  });

  it('matristeki her satırın bir senaryosu var', () => {
    expect(Object.keys(scenarios).sort()).toEqual(Object.keys(F03_WRITE_ROUTES).sort());
  });

  it.each(Object.keys(F03_WRITE_ROUTES))('%s: beklenen yanıt, yalnız bildirilen yazmalar, rol reddi yok', async (key) => {
    const scenario = await scenarios[key]();
    await sent();
    try {
      const response = await call(key.split(' ')[0], scenario.path, scenario.body, scenario.token);
      const { writes, refusals: refused } = await sent();
      expect({ status: response.status, body: response.status === scenario.status ? undefined : response.body }).toEqual({ status: scenario.status, body: undefined });
      expect(refused).toEqual([]);
      expect(writes.filter((write) => !F03_WRITE_ROUTES[key].writes.includes(write))).toEqual([]);
      // Ret veren ya da yalnız okuyan satır hiç yazmaz; öteki satırlar bildirdiği işin en az birini gerçekten yapar.
      expect(writes.length > 0).toBe(F03_WRITE_ROUTES[key].writes.length > 0);
    } finally {
      await scenario.after?.();
    }
  });

  it('karşılaştırılan rota listesi, çalışan uygulamanın yönlendiricisindeki yazma uçlarıyla aynıdır', () => {
    type Layer = { route?: { path: string; methods: Record<string, boolean> } };
    const stack: Layer[] = app.getHttpAdapter().getInstance()._router.stack;
    const registered = stack.flatMap(({ route }) => (route ? Object.keys(route.methods).map((verb) => `${verb.toUpperCase()} ${route.path.replace(/^\/api/, '')}`) : []))
      .filter((key) => !/^(GET|HEAD|OPTIONS) /.test(key));
    expect([...new Set(registered)].sort()).toEqual([...new Set(writeRoutes.map((route) => route.key))].sort());
  });

  it('matriste olmayan her yazma ucu kapalıdır: yönetici de 403 alır (ya da ucun kendi girişinde 401) ve hiçbir yazma gitmez', async () => {
    const closed = [...new Set(writeRoutes.filter((route) => !F03_PREVIEW_ROUTES.has(route.key) && !(route.key in F03_WRITE_ROUTES)).map((route) => route.key))];
    expect(closed.length).toBeGreaterThan(450);
    await sent();
    const open: string[] = [];
    for (let index = 0; index < closed.length; index += 10) {
      await Promise.all(closed.slice(index, index + 10).map(async (key) => {
        const [method, path] = key.split(' ');
        const response = await call(method, path.replace(/:\w+/g, 'f03-sentetik'));
        if (response.status !== 403 && response.status !== 401) open.push(`${response.status} ${key}`);
      }));
    }
    expect(open).toEqual([]);
    expect((await sent()).writes).toEqual([]);
  });

  it.each([
    ['UYAP mal varlığı sorgusu', '/uyap/debtor/assets', { debtorIdentityNo: '10000000146' }],
    ['işlem yapılabilir mi sorusu (karar kaydı yazar)', '/policy-engine/cases/:caseId/can-perform-action', { actionCode: 'UYAP_SEND' }],
  ])('işaretli olduğu hâlde iz yazan önizleme kapalıdır: %s işleyiciye ulaşmaz', async (_ad, path, body) => {
    await sent();
    const response = await call('POST', path.replace(':caseId', caseId), path.includes(':caseId') ? body : { ...body, caseId });
    const { writes, refusals: refused } = await sent();
    expect({ status: response.status, code: response.body.code, writes, refused }).toEqual({ status: 403, code: 'F03_READ_ONLY', writes: [], refused: [] });
  });

  // Owner 25.12.2026: oran merkezî tablodan okunur. Politika 07 `rate_schedule` okumasını verir (`F03_DB_READ_RIGHTS`); hak
  // kurulumda eksikse ekran varsayılan oran basmak yerine durur.
  it.each([
    ['taslak belge', '/template-engine/takip-talebi/pdf', { ...f03DraftDocument, interestInfo: { type: 'YASAL', variableRate: true } }, 201],
    ['faiz ön izlemesi', '/interest-engine/preview', { principalAmount: 1000, interestType: 'LEGAL_3095', startDate: '2026-01-01', endDate: '2026-02-01' }, 200],
  ])('değişen oranlı %s belgeli okuma hakkıyla çalışır; hak yoksa 403 ile durur, yazma ve belge yok', async (_ad, path, body, status) => {
    await sent();
    expect({ status: (await call('POST', path, body)).status, ...await sent() }).toEqual({ status, writes: [], refusals: [] });
    const columns = [...F03_DB_READ_RIGHTS.rate_schedule as readonly string[], ...F03_RATE_READ_ADDITION.rate_schedule];
    await db.$executeRawUnsafe(`REVOKE SELECT ON public."rate_schedule" FROM "${role}"`);
    try {
      const response = await call('POST', path, body);
      const { writes, refusals: refused } = await sent();
      expect({ status: response.status, code: response.body.code, writes }).toEqual({ status: 403, code: 'F03_ROLE_DENIED', writes: [] });
      expect(refused.join()).toContain('permission denied for table rate_schedule');
    } finally {
      await db.$executeRawUnsafe(`GRANT SELECT (${columns.map((name) => `"${name}"`).join(', ')}) ON public."rate_schedule" TO "${role}"`);
    }
  });

  it('yalnız politika 07 verilmişse (oran eki yoksa) oranlı ön izleme ve oran listesi sahte oran göstermeden 403 ile durur', async () => {
    const columns = F03_RATE_READ_ADDITION.rate_schedule.map((name) => `"${name}"`).join(', ');
    await db.$executeRawUnsafe(`REVOKE SELECT (${columns}) ON public."rate_schedule" FROM "${role}"`);
    try {
      for (const response of [
        await call('POST', '/interest-engine/preview', { principalAmount: 1000, interestType: 'LEGAL_3095', startDate: '2026-01-01', endDate: '2026-02-01' }),
        await call('GET', '/interest-rates'),
      ]) expect({ status: response.status, code: response.body.code }).toEqual({ status: 403, code: 'F03_ROLE_DENIED' });
    } finally {
      await db.$executeRawUnsafe(`GRANT SELECT (${columns}) ON public."rate_schedule" TO "${role}"`);
      await sent();
    }
  });

  it('oran listesi okuma ekiyle açılır; rol oran satırını ve geçmişini ne ekleyebilir, ne değiştirebilir, ne silebilir', async () => {
    const office = await db.office.findUniqueOrThrow({ where: { tenantId } });
    await sent();
    const response = await call('GET', '/interest-rates');
    expect({ status: response.status, ...await sent() }).toEqual({ status: 200, writes: [], refusals: [] });
    expect(response.body.types.flatMap((type: { rows: unknown[] }) => type.rows).length).toBeGreaterThan(0);

    const before = await db.rateSchedule.findMany({ where: { tenantId: office.id }, orderBy: { id: 'asc' } });
    for (const statement of [
      `INSERT INTO rate_schedule (id, "tenantId", "interestType", "validFrom", "annualRate", source, "versionHash") VALUES ('f03-oran', '${office.id}', 'LEGAL_3095', '2027-01-01', 0.1, 'TCMB', 'x')`,
      `UPDATE rate_schedule SET "annualRate" = 0.1`,
      `UPDATE rate_schedule SET status = 'DOGRULANDI'`,
      `DELETE FROM rate_schedule`,
      `INSERT INTO rate_schedule_history (id, "tenantId", "rateId", "interestType", action, "validFrom", "annualRate", "versionHash", actor) VALUES ('f03-gecmis', '${office.id}', 'x', 'LEGAL_3095', 'EKLENDI', '2027-01-01', 0.1, 'x', 'x')`,
      `DELETE FROM rate_schedule_history`,
    ]) await expect(restricted.$executeRawUnsafe(statement)).rejects.toThrow(/permission denied for table rate_schedule/);
    expect(await db.rateSchedule.findMany({ where: { tenantId: office.id }, orderBy: { id: 'asc' } })).toEqual(before);
    await sent();
  });

  it('belgeli önizlemelerin hiçbiri veritabanına yazma göndermez', async () => {
    const code = `F03-${suffix}`;
    const caseClient = await db.caseClient.findFirstOrThrow({ where: { caseId, clientId } });
    // Mahsup önizlemesi yalnız dağıtım kararı onaylı masrafta sonuna kadar çalışır (F07 K8).
    const expense = await db.expenseRequest.create({ data: { tenantId, caseId, clientId, totalAmount: 100, createdById: admin.userId, expenseApprovalStatus: 'APPROVED' } });
    const costPackage = await db.costPackage.create({ data: { tenantId, code, name: 'Sentetik paket' } });
    const template = await db.documentTemplate.create({ data: { code, name: 'Sentetik', title: 'Sentetik', category: 'HACIZ_MUZEKKERESI', templateContent: 'Sayın {{ad}}' } });
    // İşleyici okuma reddiyle yarıda kalırsa yazmadığı ölçülmüş olmaz: rol bu test boyunca her tabloyu OKUYABİLİR.
    await db.$executeRawUnsafe(`GRANT pg_read_all_data TO "${role}" WITH INHERIT TRUE`);
    try {
      const calls = f03PreviewCalls({ caseId, clientId, lawyerId: lawyer.lawyerId, caseClientId: caseClient.id, expenseRequestId: expense.id, code });
      expect(Object.keys(calls).sort()).toEqual([...F03_PREVIEW_ROUTES].sort());
      const measured: unknown[] = [];
      await sent();
      for (const [key, { path, body, status = 201 }] of Object.entries(calls)) {
        const response = await call('POST', path ?? key.split(' ')[1], body);
        const result = { key, status: response.status, ...await sent() };
        if (result.status !== status || result.writes.length || result.refusals.length) measured.push({ ...result, body: response.body });
      }
      expect(measured).toEqual([]);
    } finally {
      await db.$executeRawUnsafe(`REVOKE pg_read_all_data FROM "${role}"`);
      await db.documentTemplate.delete({ where: { id: template.id } });
      await db.costPackage.delete({ where: { id: costPackage.id } });
      await db.expenseRequest.delete({ where: { id: expense.id } });
    }
  });

  it('soru 6-A: doğrulanmış oran yokken faiz isteyen takip talebi taslağı kısıtlı profilde de üretilmez; yazma ve rol reddi yok', async () => {
    const rates = await db.rateSchedule.findMany({ where: { tenant: { tenantId } }, select: { id: true, status: true } });
    expect(rates.length).toBeGreaterThan(0);
    await db.rateSchedule.updateMany({ where: { id: { in: rates.map(({ id }) => id) } }, data: { status: null } }); // doğrulanmamış satır hesaba girmez
    try {
    const body = { ...f03DraftDocument, interestInfo: { type: 'YASAL', rate: 24, description: 'Yasal faiz', variableRate: true } };
    for (const path of ['', '/preview', '/download', '/pdf', '/word', '/udf', '/xml']) {
      await sent();
      const response = await call('POST', `/template-engine/takip-talebi${path}`, body);
      expect({ path, status: response.status, code: response.body.code, ...await sent() })
        .toEqual({ path, status: 400, code: 'INTEREST_RATE_UNAVAILABLE', writes: [], refusals: [] });
    }
    } finally {
      for (const { id, status } of rates) await db.rateSchedule.update({ where: { id }, data: { status } });
    }
  });

  it('izinli kişiye atama ve kontrol kararı teyit istemeden çalışır; satır ve geçmiş kaydı oluşur (Y-39)', async () => {
    const absence = await db.personAbsence.create({ data: { tenantId, lawyerId: lawyer.lawyerId, startsAt: new Date('2026-01-01'), createdById: admin.userId } });
    const saved = async (id: string) => ({
      ...await db.task.findUniqueOrThrow({ where: { id }, select: { assigneeId: true, status: true, reviewStatus: true } }),
      history: (await db.taskHistoryEvent.findMany({ where: { taskId: id }, orderBy: { createdAt: 'asc' }, select: { eventType: true } })).map((row) => row.eventType),
    });
    try {
      await sent();
      const created = await call('POST', '/tasks', { title: 'Sentetik atamalı görev', assigneeId: lawyer.userId });
      expect({ status: created.status, body: created.status === 201 ? undefined : created.body }).toEqual({ status: 201, body: undefined });
      expect(await saved(created.body.id)).toEqual({ assigneeId: lawyer.userId, status: 'PENDING', reviewStatus: null, history: ['CREATED'] });

      const unassigned = await newTask();
      expect((await call('PUT', `/tasks/${unassigned.id}`, { assigneeId: lawyer.userId })).status).toBe(200);
      expect(await saved(unassigned.id)).toEqual({ assigneeId: lawyer.userId, status: 'PENDING', reviewStatus: null, history: ['ASSIGNEE_CHANGED'] });

      const awaiting = await newTask({
        status: 'IN_PROGRESS', assigneeId: lawyer.userId, reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedAt: new Date(), reviewSubmittedByUserId: lawyer.userId,
      });
      expect((await call('POST', `/tasks/${awaiting.id}/review`, { decision: 'REQUEST_REVISION', note: 'Sentetik düzeltme notu' })).status).toBe(201);
      expect(await saved(awaiting.id)).toEqual({ assigneeId: lawyer.userId, status: 'IN_PROGRESS', reviewStatus: 'REVISION_REQUESTED', history: ['REVIEW_REVISION_REQUESTED'] });
      expect((await sent()).refusals).toEqual([]);
    } finally {
      await db.personAbsence.delete({ where: { id: absence.id } });
    }
  });

  // Karar 5: rolün dosya satırına hakkı yoktur; sırayı dosyayı değiştirenlerle ortak danışma kilidi kurar. Yarış:
  // `task-case-order-f03-restricted-role` testi.
  // R06 / EK-E22: dosya görünüm kapsamı ayarı bu testte AÇIK DEĞİLDİR; kısıtlı kullanımda erişim yine de aranır.
  it('kapsam ayarı kapalıyken de erişilemeyen dosyaya görev açılamaz ve bağlanamaz: var olmayan dosyayla aynı 400; dosya bağı gelince açılır', async () => {
    expect(process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED).toBeUndefined();
    const hidden = await db.case.create({ data: { tenantId, fileNumber: `F03-E22-${suffix}`, type: 'GENERAL_EXECUTION' } });
    const create = (own: string) => call('POST', '/tasks', { title: 'Sentetik kapsam denemesi', caseId: own });
    const free = await call('POST', '/tasks', { title: 'Sentetik dosyasız görev' });
    expect(free.status).toBe(201);
    await sent();
    const missing = await create('yok-boyle-dosya');
    expect(missing.status).toBe(400);
    for (const response of [await create(hidden.id), await call('PUT', `/tasks/${free.body.id}`, { caseId: hidden.id })]) {
      expect([response.status, response.body.message]).toEqual([400, missing.body.message]);
    }
    expect((await sent()).writes).toEqual([]);
    expect(await db.task.count({ where: { tenantId, title: 'Sentetik kapsam denemesi' } })).toBe(0);
    expect((await db.task.findUniqueOrThrow({ where: { id: free.body.id } })).caseId).toBeNull();
    await db.caseLawyer.create({ data: { caseId: hidden.id, lawyerId: admin.lawyerId } });
    expect((await create(hidden.id)).status).toBe(201);
  });

  it('dosyaya bağlı görev açılır ve durumu değişir: rol reddi yok, dosyaya yazma yok', async () => {
    await sent();
    const created = await call('POST', '/tasks', { title: 'Sentetik bağlı görev', caseId });
    expect({ status: created.status, body: created.status === 201 ? undefined : created.body }).toEqual({ status: 201, body: undefined });
    for (const status of ['IN_PROGRESS', 'COMPLETED']) expect((await call('PUT', `/tasks/${created.body.id}`, { status })).status).toBe(200);
    expect(await db.task.findUniqueOrThrow({ where: { id: created.body.id }, select: { caseId: true, status: true, completedByUserId: true } }))
      .toEqual({ caseId, status: 'COMPLETED', completedByUserId: admin.userId });
    expect(await sent()).toEqual({ writes: ['AuditLog:INSERT', 'Task:INSERT', 'Task:UPDATE', 'TaskHistoryEvent:INSERT'], refusals: [] });
  });

  it('avukat hesabı incelemesi rol reddi almaz: açık hesapta durumu, kapalı hesapta neden açılamadığını söyler (K-EK-10)', async () => {
    const review = async () => {
      const response = await call('GET', `/lawyers/${lawyer.lawyerId}/account-reopen-review`);
      return { status: response.status, reopenable: response.body.data?.reopenable ?? response.body.reopenable, reason: response.body.data?.reason ?? response.body.reason };
    };
    await sent();
    expect(await review()).toEqual({ status: 200, reopenable: false, reason: 'ACCOUNT_ALREADY_ACTIVE' });
    await db.user.update({ where: { id: lawyer.userId }, data: { isActive: false } });
    try {
      expect(await review()).toEqual({ status: 200, reopenable: false, reason: 'LINK_SENDING_DISABLED' });
    } finally {
      await db.user.update({ where: { id: lawyer.userId }, data: { isActive: true } });
    }
    expect(await sent()).toEqual({ writes: [], refusals: [] });
  });

  // `select`siz okunan tabloya politikada olmayan bir sütun eklenirse buradaki 200'ler 403 olur (sütun denetimi: `f03-write-matrix.spec.ts`).
  /** S7-A, S25-A, S32-A: yeni tabloların okuma hakkı yoktur. Kurla çevrilmiş ödeme ekranları kapatmaz, tutar defterden aynı okunur. */
  it('kurla çevrilmiş TL ödemeli dosya okunur; teminat listesi ve yeni tahsilat yazımları açıkça reddedilir', async () => {
    const file = await db.case.create({ data: { tenantId, fileNumber: `F03-KUR-${suffix}`, type: 'GENERAL_EXECUTION', caseStatus: 'DERDEST', currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU' as never, caseDate: new Date('2026-09-01') } });
    try {
      await db.caseClient.create({ data: { caseId: file.id, clientId } });
      const item = await db.claimItem.create({ data: {
        tenantId, caseId: file.id, itemType: 'PRINCIPAL', description: 'Sentetik alacak', originalAmount: 1000, demandedAmount: 1000, amount: 1000, collectedAmount: 500, currency: 'USD', status: 'ACTIVE', ...INTEREST_FREE,
      } as never });
      const day = new Date('2026-11-10');
      const payment = await db.collection.create({ data: { tenantId, caseId: file.id, amount: 20_000, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: day, status: 'CONFIRMED', idempotencyKey: `f03-kur-${suffix}` } as never });
      const entry = await db.ledgerEntry.create({ data: {
        tenantId, caseId: file.id, collectionId: payment.id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 500, currency: 'USD', entryDate: day, effectiveDate: day,
        allocations: { create: [{ claimItemId: item.id, amount: 500, allocationOrder: 1 }] },
      } as never });
      await db.collectionFxConversion.create({ data: {
        tenantId, caseId: file.id, collectionId: payment.id, ledgerEntryId: entry.id, paymentDate: day, paymentAmount: 20_000, paymentCurrency: 'TRY', debtCurrency: 'USD', debtAmount: 500,
        rateType: 'DOVIZ_SATIS', rate: 40, rateDate: day, rateSource: 'Sentetik kur tablosu', allocatedAmount: 500, remainderAmount: 0, createdById: admin.userId,
      } });
      await sent();
      const measured: Record<string, unknown> = {};
      for (const path of ['/cases?limit=100', `/cases/${file.id}`, `/cases/${file.id}/collections`, `/cases/${file.id}/finance-summary`, `/cases/${file.id}/calculation-summary`, `/collections/cover/${file.id}`, `/reports/case-debt/${file.id}`]) {
        const response = await call('GET', path);
        const { refusals: refused } = await sent();
        measured[path.replace(file.id, ':id')] = [response.status, ...new Set(refused.map((message) => /permission denied for table (\w+)/.exec(message)?.[1]))];
        const body = response.body?.data ?? response.body;
        if (path.startsWith('/cases?')) expect(body.find((row: any) => row.id === file.id)?.totalCollected).toBe(500);
        if (path.endsWith('/calculation-summary')) expect(body.motorHesabi).toMatchObject({ durum: 'HESAPLANMADI', paraBirimleri: [] });
        if (path.endsWith('/collections')) expect(body).toMatchObject([{ id: payment.id, currency: 'TRY' }]);
      }
      // Kalan borç mahsup defterini ister; owner kararı 4-B gereği kapalıdır. Kur kaydı yüzünden kapanan ekran yoktur.
      const ledgerClosed = [403, 'LedgerAllocation'];
      expect(measured).toEqual({
        '/cases?limit=100': [200], '/cases/:id': [200], '/cases/:id/collections': [200], '/cases/:id/finance-summary': ledgerClosed, '/cases/:id/calculation-summary': [200, 'LedgerAllocation'], // sayfa açılır, motor hesabı tutarsız gelir
        '/collections/cover/:id': ledgerClosed, '/reports/case-debt/:id': ledgerClosed,
      });
      const deposits = await call('GET', `/cases/${file.id}/security-deposits`);
      expect([deposits.status, deposits.body.code]).toEqual([403, 'F03_ROLE_DENIED']);
      await sent();
      for (const path of ['security-deposits', `collections/${payment.id}/reentry`, `collections/${payment.id}/allocation/complete`]) {
        const response = await call('POST', `/cases/${file.id}/${path}`, {});
        expect([path, response.status, response.body.code, ...(await sent()).writes]).toEqual([path, 403, 'F03_READ_ONLY']);
      }
    } finally {
      await db.collectionFxConversion.deleteMany({ where: { caseId: file.id } });
      await db.ledgerAllocation.deleteMany({ where: { ledgerEntry: { caseId: file.id } } });
      await db.ledgerEntry.deleteMany({ where: { caseId: file.id } });
      await db.collection.deleteMany({ where: { caseId: file.id } });
      await db.claimItem.deleteMany({ where: { caseId: file.id } });
      await db.case.delete({ where: { id: file.id } });
      await sent();
    }
  });

  it('dosya ve borçlu okumaları: açık olanlar yanıt verir, kapalı olan adıyla yazılıdır', async () => {
    const link = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
    const debtor = `/debtors/${link.debtorId}`;
    await db.debtorAddress.create({ data: { debtorId: link.debtorId, type: 'DECLARED', source: 'USER_INPUT', street: 'Sentetik Sokak', city: 'Ankara', isPrimary: true } });
    await sent();
    const measured: Record<string, unknown> = {};
    for (const path of ['/cases', `/cases/${caseId}`, `/cases/${caseId}/debtors`, `/debtors/case/${caseId}`, '/debtors', debtor, `${debtor}/addresses`]) {
      const response = await call('GET', path);
      const denied = (await sent()).refusals.map((message) => /permission denied for table (\w+)/.exec(message)?.[1]);
      measured[path.replace(caseId, ':caseId').replace(link.debtorId, ':id')] = response.status === 200 && !denied.length ? 200 : { status: response.status, code: response.body.code, denied };
    }
    expect(measured).toEqual({
      '/cases': 200, '/cases/:caseId': 200, '/cases/:caseId/debtors': 200, '/debtors/case/:caseId': 200, '/debtors': 200, '/debtors/:id': 200,
      // KISITLI PROFİLDE KAPALI (R06b S26): veritabanına gidilmeden, uygulama kapısında durur.
      '/debtors/:id/addresses': { status: 403, code: 'F03_SECTION_CLOSED', denied: [] },
    });
  });

  /**
   * R06b S26 — kapalılık veritabanı hakkına dayanmaz. Rol bu testte her tabloyu OKUYABİLİR ve portal oturumu geçerlidir: tam profilde
   * bölümler çalışır, kısıtlı profilde aynı istekler işleyiciye ve veritabanına ulaşmadan aynı nötr 403'ü alır.
   */
  it('portal ve borçlu adres listeleri rol fazla yetkiliyken ve oturum açıkken de kapalıdır; tam profilde çalışır', async () => {
    const link = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
    const portalUser = await db.clientPortalUser.create({ data: { clientId, email: `portal-${suffix}@example.test`, passwordHash: 'sentetik' } });
    const session = new JwtService({ secret: process.env.JWT_SECRET }).sign({ sub: portalUser.id, clientId, tenantId, type: 'portal', tokenVersion: 0 });
    const portalPaths = ['/portal/cases', `/portal/cases/${caseId}`, '/portal/financial-disclosures', '/portal/poas', '/portal/notifications', '/portal/documents', '/portal/messages'];
    const officePaths = [
      '/portal/admin/documents/pending', '/portal/admin/messages/clients', `/debtors/${link.debtorId}/addresses`, `/debtors/${link.debtorId}/addresses/sorted`,
      `/debtors/${link.debtorId}/deleted-addresses`, `/debtors/${link.debtorId}/notification-chain`, `/address-discovery/cross-file/${link.debtorId}/addresses`, '/debtors/olmayan-borclu/addresses',
    ];
    const requests = [...portalPaths.map((path) => [path, session] as const), ...officePaths.map((path) => [path, admin.token] as const)];
    const read = async () => {
      const answers: Array<[string, number, string | undefined]> = [];
      for (const [path, token] of requests) {
        const response = await call('GET', path, {}, token);
        answers.push([path, response.status, response.body?.code]);
      }
      return answers;
    };
    await db.$executeRawUnsafe(`GRANT pg_read_all_data TO "${role}" WITH INHERIT TRUE`);
    try {
      boundary.limited = false;
      const full = await read();
      expect(full.filter(([, status]) => status === 403 || status === 401)).toEqual([]);
      expect(full.filter(([path, status]) => status !== 200 && path !== '/debtors/olmayan-borclu/addresses')).toEqual([]);
      boundary.limited = true;
      await sent();
      expect(await read()).toEqual(requests.map(([path]) => [path, 403, 'F03_SECTION_CLOSED']));
      // Portal uçları hiçbir portal kaydı okumaz.
      expect(statements.filter((statement) => /"(ClientPortalUser|PortalDocument|PortalMessage|DebtorAddress)"/.test(statement))).toEqual([]);
    } finally {
      boundary.limited = true;
      await db.$executeRawUnsafe(`REVOKE pg_read_all_data FROM "${role}"`);
      await db.clientPortalUser.delete({ where: { id: portalUser.id } });
      await sent();
    }
  });

  // R06b S26: kapalı adres listesinin verdiği bilgi toplu listeden, dışa aktarmadan ya da şehir süzgecinden alınamaz.
  it('toplu borçlu listesi ve dışa aktarması kısıtlı profilde adres taşımaz; şehir süzgeci kapalıdır; tam profilde değişmez', async () => {
    const street = `Sentetik Kapalı Sokak ${suffix}`;
    const heirStreet = `Sentetik Mirasçı Sokağı ${suffix}`;
    const debtor = await db.debtor.create({
      data: {
        tenantId, type: 'ESTATE', name: 'Sentetik Tereke', deceasedName: 'Sentetik Tereke', addresses: { primary: street },
        debtorAddresses: { create: { type: 'DECLARED', source: 'USER_INPUT', street, fullText: street, city: 'Şehirsentetik', isPrimary: true } },
        estateHeirs: { create: { name: 'Sentetik Mirasçı', address: heirStreet, city: 'Mirasşehir', district: 'Mirasilçe' } },
      },
      include: { debtorAddresses: true },
    });
    await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id, selectedAddressId: debtor.debtorAddresses[0].id } });
    const city = `city=${encodeURIComponent('Şehirsentetik')}`;
    const file = async (kind: 'excel' | 'pdf', query = '') => {
      const response = await request(app.getHttpServer()).get(`/api/export-import/debtors/${kind}${query}`).set('Authorization', `Bearer ${admin.token}`)
        .buffer(true).parse((res, done) => { const parts: Buffer[] = []; res.on('data', (part: Buffer) => parts.push(part)); res.on('end', () => done(null, Buffer.concat(parts))); });
      if (response.status !== 200) return { status: response.status, code: JSON.parse(response.body.toString()).code };
      if (kind === 'pdf') return { status: 200, text: stripWhitespace(extractPdfText(response.body).text) };
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(response.body);
      return { status: 200, text: stripWhitespace(JSON.stringify(book.worksheets[0].getSheetValues())) };
    };
    const list = async () => {
      const response = await call('GET', '/debtors?limit=500');
      return { status: response.status, text: JSON.stringify(response.body), row: response.body.data.find((row: any) => row.id === debtor.id) };
    };
    try {
      const closed = await list();
      expect(closed.status).toBe(200);
      expect(closed.text).not.toMatch(/Sentetik Kapalı Sokak|Şehirsentetik|Mirasçı Sokağı|Mirasşehir|Mirasilçe|"debtorAddresses"|"defaultAddressId"/);
      expect(closed.row).toMatchObject({ name: 'Sentetik Tereke', estateHeirs: [{ name: 'Sentetik Mirasçı' }], _count: { caseDebtors: 1 } });
      expect(closed.row.missingFields).not.toContain('address'); // adres var; yalnız içeriği kapalı
      for (const kind of ['excel', 'pdf'] as const) {
        const answer = await file(kind);
        expect({ kind, status: answer.status, listed: answer.text?.includes('SentetikTereke'), city: answer.text?.includes('Şehirsentetik') }).toEqual({ kind, status: 200, listed: true, city: false });
        expect(await file(kind, `?${city}`)).toEqual({ status: 403, code: 'F03_SECTION_CLOSED' });
      }
      const cases = await call('GET', '/cases');
      expect([cases.status, JSON.stringify(cases.body).includes('Sentetik Tereke')]).toEqual([200, true]);
      expect(JSON.stringify(cases.body)).not.toMatch(/Sentetik Kapalı Sokak|Şehirsentetik/);
      const filtered = await call('GET', `/debtors?${city}`);
      expect([filtered.status, filtered.body.code]).toEqual([403, 'F03_SECTION_CLOSED']);

      await db.$executeRawUnsafe(`GRANT pg_read_all_data TO "${role}" WITH INHERIT TRUE`);
      boundary.limited = false;
      const open = await list();
      expect(open.row.debtorAddresses).toMatchObject([{ street, city: 'Şehirsentetik' }]);
      const openCases = JSON.stringify((await call('GET', '/cases')).body);
      expect([openCases.includes(`"street":"${street}"`), openCases.includes(`"address":"${street}"`)]).toEqual([true, true]);
      expect(open.row.estateHeirs).toMatchObject([{ address: heirStreet }]);
      expect((await call('GET', `/debtors?${city}`)).body.data).toHaveLength(1);
      expect((await file('excel', `?${city}`)).text).toContain('Şehirsentetik');
    } finally {
      boundary.limited = true;
      await db.$executeRawUnsafe(`REVOKE pg_read_all_data FROM "${role}"`);
      await db.caseDebtor.deleteMany({ where: { debtorId: debtor.id } });
      await db.debtor.delete({ where: { id: debtor.id } });
      await sent();
    }
  });

  // R06b EK-M8: sekiz tabloda toplu okuma yoktur; verilen her alan borçlu ekranı için tek tek zorunludur.
  it('test rolü beş tabloyu hiç, oran tablosunu yalnız oran motorunun sütunlarıyla okur; kalan iki tabloda her alan kapatıldığında borçlu ayrıntısı 403 olur', async () => {
    const reads = async (table: string, right: string) => {
      const [{ allowed }] = await db.$queryRawUnsafe<Array<{ allowed: boolean }>>(`SELECT ${right}('${role}', '"${table}"', 'SELECT') AS allowed`);
      return allowed;
    };
    const { debtorId } = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
    const status = async () => (await call('GET', `/debtors/${debtorId}`)).status;
    expect(await status()).toBe(200);
    const unnecessary: string[] = [];
    const rateColumns = await db.$queryRawUnsafe<Array<{ name: string; allowed: boolean }>>(
      `SELECT column_name AS name, has_column_privilege('${role}', 'public.rate_schedule', column_name, 'SELECT') AS allowed FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'rate_schedule'`,
    );
    expect(rateColumns.filter((column) => column.allowed).map((column) => column.name).sort()).toEqual([...F03_TEST_RATE_READS.rate_schedule].sort());
    for (const [table, fields] of Object.entries(F03_TEST_REASONED_READS)) {
      // Tablo düzeyinde hak yok: sonradan eklenen sütun kendiliğinden okunur olmaz.
      expect([table, await reads(table, 'has_table_privilege'), await reads(table, 'has_any_column_privilege')]).toEqual([table, false, Object.keys(fields).length > 0 || table in F03_TEST_RATE_READS]);
      for (const field of Object.keys(fields)) {
        await db.$executeRawUnsafe(`REVOKE SELECT ("${field}") ON public."${table}" FROM "${role}"`);
        try {
          if ((await status()) !== 403) unnecessary.push(`${table}.${field}`);
        } finally {
          await db.$executeRawUnsafe(`GRANT SELECT ("${field}") ON public."${table}" TO "${role}"`);
        }
      }
    }
    expect(unnecessary).toEqual([]);
    expect(await status()).toBe(200);
    await sent();
  });

  describe('rolün kendi reddi (42501)', () => {
    const rows = (title: string) => db.task.count({ where: { tenantId, title } });
    const errorLogs = () => db.errorLog.count({ where: { tenantId, source: 'API' } });

    it('avans ve ekstrenin eski okuma ekranları bu profilde çalışır; sahip kaydına dayanan yeni ekranlar açık 403 verir (FINAL R04)', async () => {
      const at = new Date('2026-10-10T09:00:00Z');
      const balance = await db.caseBalance.create({ data: { tenantId, caseId, balance: 10, currency: 'TRY' } });
      await db.balanceLedger.create({ data: { tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount: 10, source: 'manual', createdAt: at } });
      const period = { periodStart: new Date('2026-09-30T21:00:00Z'), periodEnd: new Date('2026-10-31T20:59:59.999Z') };
      const made = await Promise.all([caseId, null].map((own) => db.clientStatement.create({
        data: { tenantId, clientId, caseId: own, ...period, openingBalance: 0, closingBalance: 10, generatedById: admin.userId,
          lines: { create: { lineDate: at, lineType: 'INFORMATIONAL_ACCRUED_INTEREST', refType: 'InterestEngineCaseBalance', refId: caseId, debit: 0, credit: 0, runningBalance: 10, interestAmount: 1, caseId: own ? null : caseId } } },
      })));
      try {
        await sent();
        for (const path of [`/cases/${caseId}/balance`, `/client-statements/case/${caseId}`, `/client-statements/client/${clientId}`, ...made.map((s) => `/client-statements/${s.id}`)]) {
          expect({ path, status: (await call('GET', path)).status, refusals: (await sent()).refusals }).toEqual({ path, status: 200, refusals: [] });
        }
        for (const path of [`/cases/${caseId}/balance/ownership`, '/client-statements/review/affected']) {
          const response = await call('GET', path);
          expect({ path, status: response.status, code: response.body.code, refusals: (await sent()).refusals }).toEqual({ path, status: 403, code: 'F03_READ_ONLY', refusals: [] });
        }
        // Ortak dosya (R06b S41): sahip tablosu okunmadan toplam yerine neden döner.
        const other = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Ortak' } });
        const link = await db.caseClient.create({ data: { caseId, clientId: other.id, role: 'ORTAK_ALACAKLI' } });
        await grantClientFinance(db, tenantId, admin.userId, other.id);
        try {
          const shared = await call('GET', `/cases/${caseId}/balance?clientId=${other.id}`);
          expect({ status: shared.status, body: shared.body, refusals: (await sent()).refusals }).toEqual({
            status: 200, refusals: [],
            body: expect.objectContaining({ balance: null, recentLedger: [], balanceNotice: expect.any(String), advanceShared: { registered: null, available: null, reason: expect.any(String) } }),
          });
          const ledger = await call('GET', `/cases/${caseId}/balance/ledger`);
          expect({ status: ledger.status, code: ledger.body.code, refusals: (await sent()).refusals }).toEqual({ status: 403, code: 'ADVANCE_SHARED_CASE', refusals: [] });
        } finally {
          await db.caseClient.delete({ where: { id: link.id } });
          await db.client.delete({ where: { id: other.id } });
        }
        // Müvekkiller sayfası bağlantı için sorar: liste bu profilde kapalıdır; cevap reddedilen tablo okumadan "hayır"dır.
        const access = await call('GET', '/client-statements/review/access');
        expect({ status: access.status, body: access.body, refusals: (await sent()).refusals }).toEqual({ status: 200, body: { allowed: false }, refusals: [] });
      } finally {
        await db.clientStatement.deleteMany({ where: { tenantId } });
        await db.balanceLedger.deleteMany({ where: { tenantId } });
        await db.caseBalance.deleteMany({ where: { tenantId } });
      }
    });

    it('belgeli listede olmayan tabloyu okuyan uç da 403 verir: izin kayıtları bu profilde kapalıdır', async () => {
      const response = await call('GET', '/office-lifecycle/people/me/absences');
      expect({ status: response.status, body: response.body }).toEqual({ status: 403, body: ROLE_REFUSED });
      expect((await sent()).refusals.join()).toContain('permission denied for table PersonAbsence');
    });

    it('okuma fiiliyle yazan uç matriste görünmez; onu rol durdurur ve yanıt yine 403 olur (UYAP sorgu izi)', async () => {
      const response = await call('GET', `/uyap/case/${caseId}/status`);
      expect({ status: response.status, body: response.body }).toEqual({ status: 403, body: ROLE_REFUSED });
      const { writes, refusals: refused } = await sent();
      expect(writes).toEqual(['UyapRequestLog:INSERT']);
      expect(refused.join()).toContain('permission denied for table UyapRequestLog');
    });

    it('yeni adres sütunları eski borçlu ekranlarını kapatmaz; okunamayan karar söylenir; geçmişi okuyan yeni uçlar 403 verir (FINAL R04 ADR-1 / ADR-3)', async () => {
      const link = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
      const address = await db.debtorAddress.create({
        data: { debtorId: link.debtorId, type: 'MERNIS', source: 'CLIENT', street: 'Sentetik Sokak 1', city: 'Ankara', serviceEligibility: 'NOT_ELIGIBLE', tk21_2Eligibility: 'NOT_APPLICABLE' },
      });
      const tebligat = await db.tebligat.create({
        data: {
          tenantId, caseId, caseDebtorId: link.id, addressId: address.id, tebligatType: 'ODEME_EMRI', addressType: 'MERNIS', addressText: 'Sentetik Sokak 1', recipientName: 'Sentetik', channel: 'PTT',
          status: 'MUHTARLIGA_BIRAKILDI', pttResult: 'MUHTARLIGA_BIRAKILDI', tk21Type: 'TK_21_2',
        },
      });
      try {
        // Belgenin hesap kaydı politikada bekleyen hak ister: kurulana kadar takip talebi nedeniyle durur, satır yazılmaz
        const stopped = await call('GET', `/template-engine/takip-talebi/case/${caseId}`);
        expect({ status: stopped.status, code: stopped.body.code }).toEqual({ status: 400, code: 'HESAP_KAYDI_YAZILAMADI' });
        expect(await db.interestCalculationRecord.count({ where: { tenantId } })).toBe(0);
        await f03.grantPending();
        await sent();
        const denied: Record<string, unknown> = {};
        const bodies: Record<string, any> = {};
        for (const path of [
          '/debtors', '/debtors/:debtorId', '/debtors/:debtorId/addresses', '/debtors/case/:caseId', '/debtors/case/:caseId/:linkId', '/cases/:caseId/debtors', '/cases/:caseId',
          '/tebligat/case/:caseId', '/tebligat/case-debtor/:linkId', '/template-engine/takip-talebi/case/:caseId', '/uyap/xml/case/:caseId',
        ]) {
          const response = await call('GET', path.replace(':debtorId', link.debtorId).replace(':caseId', caseId).replace(':linkId', link.id));
          const tables = [...(await sent()).refusals.join().matchAll(/permission denied for (\w+ \w+)/g)].map((match) => match[1]);
          denied[path] = response.status === 200 && !tables.length ? 200 : [response.status, ...new Set(tables)];
          bodies[path] = response.body?.data ?? response.body;
        }
        // Adres listesi bu profilde uygulama kapısıyla kapalıdır (R06b S26); veritabanına gidilmez.
        expect(denied).toEqual({
          '/debtors': 200, '/debtors/:debtorId': 200, '/debtors/:debtorId/addresses': [403], '/debtors/case/:caseId': 200, '/debtors/case/:caseId/:linkId': 200,
          '/cases/:caseId/debtors': 200, '/cases/:caseId': 200, '/tebligat/case/:caseId': 200, '/tebligat/case-debtor/:linkId': 200,
          '/template-engine/takip-talebi/case/:caseId': 200, '/uyap/xml/case/:caseId': [400], // UYAP dosyası verilmez
        });
        // Karar kayıtlı ama okunamıyor: ne "belirlenmedi" ne de elverişli gibi görünür; kullanılan adres uyarı taşır.
        expect(bodies['/debtors/:debtorId'].debtorAddresses.find((row: any) => row.id === address.id)).toMatchObject({ street: 'Sentetik Sokak 1', serviceEligibility: 'UNAVAILABLE', tk21_2Eligibility: 'UNAVAILABLE' });
        expect(bodies['/debtors/case/:caseId/:linkId'].selectedAddressWarning).toContain('okunamıyor');
        expect(bodies['/template-engine/takip-talebi/case/:caseId'].addressWarnings.join()).toContain('okunamıyor');
        for (const path of [`/addresses/${address.id}/changes`]) {
          const response = await call('GET', path);
          expect({ path, status: response.status, body: response.body }).toEqual({ path, status: 403, body: ROLE_REFUSED });
          expect((await sent()).refusals.join()).toContain('permission denied for table DebtorAddress'); // adresin kendisi ya da geçmişi
        }
      } finally {
        await f03.revokePending();
        await db.tebligat.delete({ where: { id: tebligat.id } });
        await db.debtorAddress.delete({ where: { id: address.id } });
      }
    });

    it('yeni rehin sütunları (S45) teminat okumalarını kapatmaz; okunamayan rehin bilgisi yanıtta yer almaz', async () => {
      const row = await db.caseCollateral.create({ data: { tenantId, caseId, collateralType: 'IPOTEK', description: 'Sentetik taşınmaz', ownerStatus: 'BORCLU', ownerName: 'Sentetik Malik' } });
      try {
        for (const path of [`/case-collaterals/case/${caseId}`, `/case-collaterals/${row.id}`]) {
          const response = await call('GET', path);
          expect({ path, status: response.status, refusals: (await sent()).refusals }).toEqual({ path, status: 200, refusals: [] });
          const [body] = [response.body?.data ?? response.body].flat();
          expect(body).toMatchObject({ id: row.id, description: 'Sentetik taşınmaz' });
          expect(body).not.toHaveProperty('ownerName');
        }
      } finally {
        await db.caseCollateral.delete({ where: { id: row.id } });
      }
    });

    it.each([
      '/reports/pre-haciz-risk-distribution',
      '/policy-engine/cases/:caseId/next-actions',
      '/icrabot/v28/rules/packs',
    ])('%s rol reddini boş sonuç gibi göstermez: 403', async (path) => {
      // Yeni dosya: önizleme testi okuma haklarını genişletirken önbelleğe alınan dosya olguları reddi örtmesin.
      const own = await db.case.create({ data: { tenantId, fileNumber: `F03-RET-${randomUUID()}`, clientId, type: 'GENERAL_EXECUTION', caseStatus: 'DERDEST' } });
      await sent();
      const response = await call('GET', path.replace(':caseId', own.id));
      expect({ status: response.status, body: response.body }).toEqual({ status: 403, body: ROLE_REFUSED });
      expect((await sent()).refusals.join()).toContain('permission denied for table');
    });

    // Owner kararı 4-B: kısıtlı role mahsup defteri okuması verilmez; ekran 500 ya da sıfır tutar değil, açık 403 görür.
    it('mahsup defterini okuyan uç açık 403 verir; deftere okuma hakkı yoktur', async () => {
      const [{ allowed }] = await db.$queryRawUnsafe<Array<{ allowed: boolean }>>(`SELECT has_any_column_privilege('${role}', '"LedgerAllocation"', 'SELECT') AS allowed`);
      expect(allowed).toBe(false);
      const response = await call('GET', `/collections/cover/${caseId}`);
      expect({ status: response.status, body: response.body }).toEqual({ status: 403, body: ROLE_REFUSED });
      expect((await sent()).refusals.join()).toContain('permission denied for table LedgerAllocation');
    });

    it('profil kapalıyken aynı ret gizlenmez: 500 kalır ve hata kaydına düşer', async () => {
      const before = await errorLogs();
      boundary.limited = false;
      try {
        const response = await call('POST', '/tasks', { title: 'Sentetik dosyalı görev', caseId });
        expect({ status: response.status, body: response.body }).toEqual({ status: 500, body: { statusCode: 500, message: 'Internal server error' } });
      } finally {
        boundary.limited = true;
      }
      for (let i = 0; i < 100 && (await errorLogs()) === before; i += 1) await new Promise((done) => setTimeout(done, 20));
      expect(await errorLogs()).toBe(before + 1);
      expect(await rows('Sentetik dosyalı görev')).toBe(0);
    });
  });
});
