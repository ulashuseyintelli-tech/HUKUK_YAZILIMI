/**
 * Karar 5 / talimat §5 — kısıtlı profilde dosyaya bağlı görev açma ve durum değiştirme, dosyayı değiştiren işlemle SIRALANIR.
 *
 * Gerçek AppModule + HTTP, belgeli haklarla kurulmuş gerçek PostgreSQL rolü; rakip işlem tam haklı bağlantıdır.
 * Her rakip iki yönde denenir:
 *  - rakip önde: görev isteği rakip bitene kadar bekler ve sonucu rakibin SON hâline göre verir;
 *  - görev önde: rakip, görev işlemi bitene kadar bekler ve görevi görür.
 * Bekleme süreyle değil `pg_blocking_pids` ile ölçülür. Bütün veri sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { LegalCaseStatus, Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { allowCaseTaskCreate } from '../../../../test/case-task-permission';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 görev / dosya sırası testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
type Tx = Prisma.TransactionClient;

describeDb('F03 kısıtlı profil — dosyaya bağlı görev ile dosya değişikliğinin sırası', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const { suffix, role } = f03;
  let app: INestApplication;
  let restricted: PrismaClient;
  /** Aynı uygulamanın servisleri, tam haklı bağlantıyla: rakip yollar ürünün kendi yöntemleridir. */
  let full: TestingModule;
  /** Zamanlanmış işler yalnız sınanan dosyayı bulur; veritabanındaki başka testlerin dosyalarına dokunmaz. */
  let onlyCase = '';
  let tenantId: string;
  let officeId: string;
  let admin: Person;
  let actor: Person;
  let next: Person;
  let clientId: string;
  type Person = { userId: string; lawyerId: string; token: string };
  type Setup = { caseId: string; taskId: string };

  async function person(name: string, userRole: 'ADMIN' | 'USER', password: string): Promise<Person> {
    const email = `${name}-${suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId, email, name: 'Sentetik', surname: name, role: userRole, passwordHash: await bcrypt.hash(password, 4) } });
    const card = await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name: 'Sentetik', surname: name, lawyerRank: 'PARTNER', canBeResponsible: true, email } });
    const login = await request(app.getHttpServer()).post('/api/auth/login').send({ email, password, tenantSlug: `sira-${suffix}` }).expect(201);
    return { userId: user.id, lawyerId: card.id, token: login.body.token };
  }

  beforeAll(async () => {
    await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS f03_guard CASCADE');
    await f03.create();
    await f03.install();
    Object.assign(process.env, {
      DATABASE_URL: f03.url, HUKUK_F03_LIMITED_WRITES: '1', HUKUK_INTERACTIVE_ONLY: '1', JWT_SECRET: randomUUID() + randomUUID(),
      OFFICE_CASE_VIEW_SCOPE_ENABLED: 'true',
    });
    restricted = new PrismaClient({ datasources: { db: { url: f03.url } } });
    const { AppModule } = await import('../../../app.module');
    const { PrismaService } = await import('../../../prisma/prisma.service');
    Logger.overrideLogger(false);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(restricted).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const scoped = db.$extends({ query: { case: { findMany: ({ args, query }) => query({ ...args, where: { AND: [args.where ?? {}, { id: onlyCase }] } }) } } });
    app.get('PROM_REGISTRY', { strict: false }).clear(); // ölçüm adları süreçte tekildir; ikinci modül yeniden kaydeder
    full = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(scoped).compile();
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `sira-${suffix}` } })).id;
    officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    const password = randomUUID();
    admin = await person('yonetici', 'ADMIN', password);
    // Dosyayı kapatan, arşivleyen ve silen kişi mali izinlidir (soru 61-A, 68-B): burada ölçülen kilit sırasıdır.
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik müvekkil' } })).id;
    await grantClientFinance(db, tenantId, admin.userId, clientId);
    actor = await person('eski', 'USER', password);
    await allowCaseTaskCreate(db, tenantId, actor.userId); // soru 5: burada ölçülen sıra kuralıdır
    next = await person('yeni', 'USER', password);
  });

  afterAll(async () => {
    try {
      await app?.close();
      await full?.close();
      await restricted?.$disconnect();
      const own = { where: { tenantId } };
      await db.taskHistoryEvent.deleteMany(own);
      await db.permissionGrant.deleteMany(own);
      await db.auditLog.deleteMany(own);
      await db.errorLog.deleteMany(own);
      await db.task.deleteMany(own);
      await db.precautionaryOrder.deleteMany(own);
      await db.case.deleteMany(own);
      await db.client.deleteMany(own);
      await db.executionOffice.deleteMany(own);
      await db.lookupTakipTuru.deleteMany(own);
      await db.lawyer.deleteMany(own);
      await db.user.deleteMany(own);
      await db.office.deleteMany(own);
      await db.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await f03.drop();
      await db.$disconnect();
    }
  });

  /** `team`: aktörün dosya bağı ekip satırıdır; değilse operasyon sorumluluğudur. */
  async function setup(team: boolean): Promise<Setup> {
    const row = await db.case.create({ data: {
      tenantId, clientId, fileNumber: `SIRA-${randomUUID()}`, type: 'GENERAL_EXECUTION', caseStatus: 'DERDEST', createdById: admin.userId,
      ...(team ? { lawyers: { create: { lawyerId: actor.lawyerId } } } : { responsibleLawyerId: actor.lawyerId }),
    } });
    const task = await db.task.create({ data: { tenantId, caseId: row.id, title: 'Sentetik mevcut görev', createdById: actor.userId } });
    return { caseId: row.id, taskId: task.id };
  }

  const send = {
    create: ({ caseId }: Setup) => request(app.getHttpServer()).post('/api/tasks').set('Authorization', `Bearer ${actor.token}`).send({ title: 'Sentetik yeni görev', caseId }),
    status: ({ taskId }: Setup) => request(app.getHttpServer()).put(`/api/tasks/${taskId}`).set('Authorization', `Bearer ${actor.token}`).send({ status: 'IN_PROGRESS' }),
  };
  type Action = keyof typeof send;
  const written = ({ caseId, taskId }: Setup, action: Action, client: Tx = db) => action === 'create'
    ? client.task.count({ where: { caseId, title: 'Sentetik yeni görev' } })
    : client.task.count({ where: { id: taskId, status: 'IN_PROGRESS' } });
  const traces = async ({ caseId }: Setup) => db.taskHistoryEvent.count({ where: { taskId: { in: (await db.task.findMany({ where: { caseId }, select: { id: true } })).map((t) => t.id) } } });

  /** Rakipler ürünün kendi yollarıdır; yalnız işlemleri tam haklı bağlantıda açılır. `lost`: aktörün dosya bağı kalkar. */
  const rivals: Record<string, { team: boolean; lost: boolean; run: (tx: Tx, caseId: string) => Promise<unknown> }> = {
    'operasyon sorumlusu değişimi (ürün servisi)': {
      team: false, lost: true,
      run: async (tx, caseId) => {
        const { ResponsibleCandidatesService } = await import('../../case/responsible-candidates.service');
        return app.get(ResponsibleCandidatesService, { strict: false }).assignOperationOwnerInTx(tx, tenantId, caseId, { responsibleLawyerId: next.lawyerId }, admin.userId);
      },
    },
    'operasyon sorumlusu değişimi (doğrudan SQL)': {
      team: false, lost: true,
      run: (tx, caseId) => tx.$executeRaw`UPDATE "Case" SET "responsibleLawyerId" = ${next.lawyerId} WHERE "id" = ${caseId}`,
    },
    'ekipten çıkarma (ürün kilidi)': {
      team: true, lost: true,
      run: async (tx, caseId) => {
        const { lockPeople } = await import('../../office-lifecycle/lifecycle-locks');
        await lockPeople(tx, { tenantId, actorUserId: admin.userId, cardType: 'LAWYER', cardId: actor.lawyerId } as never, []);
        return tx.caseLawyer.deleteMany({ where: { caseId, lawyerId: actor.lawyerId } });
      },
    },
    'dosya kapatma (ürün kilidi)': {
      team: false, lost: false,
      run: async (tx, caseId) => {
        const { lockCaseStatus } = await import('../../case-status/pending-financial-close');
        await lockCaseStatus(tx, tenantId, caseId);
        return tx.case.update({ where: { id: caseId }, data: { caseStatus: LegalCaseStatus.HITAM, status: 'CLOSED' } });
      },
    },
    'arşivleme (doğrudan güncelleme)': {
      team: false, lost: false,
      run: (tx, caseId) => tx.case.updateMany({ where: { id: caseId, tenantId }, data: { status: 'ARCHIVED' as never } }),
    },
  };

  const poll = async <T>(read: () => Promise<T | undefined | false>): Promise<T> => {
    for (let i = 0; i < 400; i += 1) {
      const value = await read();
      if (value) return value;
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error('beklenen kilit bekleyişi oluşmadı');
  };
  /** Kısıtlı rolün, `pid` işlemini bekleyen bağlantısı. */
  const roleWaitsFor = (pid: number) => poll(async () =>
    (await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_stat_activity WHERE usename = ${role} AND ${pid}::int = ANY(pg_blocking_pids(pid))`)[0]?.pid);
  const pidWaitsFor = (pid: number, blocker: number) => poll(async () =>
    (await db.$queryRaw<{ ok: boolean }[]>`SELECT ${blocker}::int = ANY(pg_blocking_pids(${pid}::int)) AS ok`)[0].ok);
  const ownPid = async (tx: Tx) => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
  /** İşlemi açar, `body` bitince `release` çağrılana kadar açık tutar. */
  function hold(body: (tx: Tx) => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let ready!: (pid: number) => void;
    let failed!: (error: unknown) => void;
    const held = new Promise<number>((done, fail) => { ready = done; failed = fail; });
    const done = db.$transaction(async (tx) => {
      const pid = await ownPid(tx);
      await body(tx);
      ready(pid);
      await gate;
    }, { timeout: 30_000 });
    done.catch(failed);
    return { held, release, done };
  }

  const cases = Object.keys(rivals).flatMap((rival) => (['create', 'status'] as const).map((action) => [rival, action] as const));

  it.each(cases)('rakip önde — %s, görev: %s', async (name, action) => {
    const rival = rivals[name];
    const row = await setup(rival.team);
    const first = hold((tx) => rival.run(tx, row.caseId));
    const pid = await first.held;
    const pending = send[action](row).then((response) => response);
    try {
      await Promise.race([
        roleWaitsFor(pid),
        pending.then((response) => { throw new Error(`istek beklemedi: ${response.status} ${JSON.stringify(response.body)}`); }),
      ]);
    } finally {
      first.release();
      await first.done;
    }
    const response = await pending;
    const expected = rival.lost ? { create: 400, status: 404 }[action] : { create: 201, status: 200 }[action];
    expect({ status: response.status, body: response.status === expected ? undefined : response.body }).toEqual({ status: expected, body: undefined });
    expect(await written(row, action)).toBe(rival.lost ? 0 : 1);
    expect(await traces(row)).toBe(rival.lost ? 0 : 1);
  });

  it.each(cases)('görev önde — %s, görev: %s', async (name, action) => {
    const rival = rivals[name];
    const row = await setup(rival.team);
    // Görev işlemi bütün kilitlerini aldıktan sonra geçmiş satırını yazarken bekletilir.
    const pause = hold((tx) => tx.$executeRaw`LOCK TABLE "TaskHistoryEvent" IN SHARE MODE`);
    const pausePid = await pause.held;
    const pending = send[action](row).then((response) => response);
    let seen = -1;
    let rivalDone: Promise<unknown> | undefined;
    try {
      const taskPid = await Promise.race([
        roleWaitsFor(pausePid),
        pending.then((response) => { throw new Error(`istek beklemedi: ${response.status} ${JSON.stringify(response.body)}`); }),
      ]);
      let rivalPid!: (pid: number) => void;
      const started = new Promise<number>((done) => { rivalPid = done; });
      let settled = false;
      rivalDone = db.$transaction(async (tx) => {
        rivalPid(await ownPid(tx));
        await rival.run(tx, row.caseId);
        seen = await written(row, action, tx);
      }, { timeout: 30_000 }).finally(() => { settled = true; });
      rivalDone.catch(() => undefined);
      await pidWaitsFor(await started, taskPid);
      expect(settled).toBe(false);
    } finally {
      pause.release();
      await pause.done;
    }
    const response = await pending;
    await rivalDone;
    expect({ status: response.status, seen }).toEqual({ status: { create: 201, status: 200 }[action], seen: 1 });
    expect(await traces(row)).toBe(1);
  });

  /**
   * Satırı önceden kilitleyen yollar ortak kilidi satır kilidinden ÖNCE ister. Tersi sırada görev ekleyen işlem yabancı anahtar
   * için satırı, dosyayı değiştiren işlem ortak kilidi bekler ve veritabanı birini iptal eder (40P01).
   */
  it.each(['lockWork', 'lockCaseStatus', 'resolveExpenseTarget', 'assignOperationOwnerInTx', 'changeLegalResponsibleLawyer'])(
    'dosya satırını kilitleyen yol ortak kilidi önce ister: %s', async (path) => {
      const { caseId } = await setup(false);
      await db.caseLawyer.createMany({ data: [{ caseId, lawyerId: actor.lawyerId, isResponsible: true }, { caseId, lawyerId: next.lawyerId }] });
      let pid!: (value: number) => void;
      const started = new Promise<number>((done) => { pid = done; });
      const inTx = (body: (tx: Tx) => Promise<unknown>) => db.$transaction(async (tx) => { pid(await ownPid(tx)); await body(tx); }, { timeout: 30_000 });
      const paths: Record<string, () => Promise<unknown>> = {
        lockWork: async () => {
          const { lockWork } = await import('../../office-lifecycle/lifecycle-locks');
          return inTx((tx) => lockWork(tx, tenantId, [{ kind: 'CASE', id: caseId, caseId }] as never));
        },
        lockCaseStatus: async () => {
          const { lockCaseStatus } = await import('../../case-status/pending-financial-close');
          return inTx((tx) => lockCaseStatus(tx, tenantId, caseId));
        },
        resolveExpenseTarget: async () => {
          const { resolveExpenseTarget } = await import('../../expense-request/expense-target');
          // Alacaklısı olmayan dosyada ret, kilitlerden SONRA gelir; burada ölçülen sıradır.
          return inTx((tx) => resolveExpenseTarget(tx, caseId, tenantId).catch(() => undefined));
        },
        assignOperationOwnerInTx: async () => inTx((tx) => rivals['operasyon sorumlusu değişimi (ürün servisi)'].run(tx, caseId)),
        changeLegalResponsibleLawyer: async () => {
          const { LegalResponsibleLawyerService } = await import('../../case/legal-responsible-lawyer.service');
          const full = Object.create(db, { $transaction: { value: (body: (tx: Tx) => Promise<unknown>, options: object) =>
            db.$transaction(async (tx) => { pid(await ownPid(tx)); return body(tx); }, { ...options, timeout: 30_000 }) } });
          const service = Object.assign(Object.create(app.get(LegalResponsibleLawyerService, { strict: false })), { prisma: full });
          return service.changeLegalResponsibleLawyer(tenantId, caseId, { lawyerId: next.lawyerId, reason: 'Sentetik gerekçe' }, admin.userId, 'ADMIN');
        },
      };
      const { lockCaseOrderForTask } = await import('../../../common/case-task-order');
      const task = hold((tx) => lockCaseOrderForTask(tx, [caseId]));
      const taskPid = await task.held;
      const change = paths[path]();
      try {
        await Promise.race([started.then((value) => pidWaitsFor(value, taskPid)), change.then(() => { throw new Error('yol ortak kilidi istemedi'); })]);
        await db.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE NOWAIT`;
      } finally {
        task.release();
        await task.done;
      }
      await change;
    });

  /** Görev isteğini ortak kilidi aldıktan hemen sonra, görev satırını eklemeden ÖNCE bekletir. */
  async function pauseTaskAfterOrderLock() {
    const { TaskAssignmentService } = await import('../task-assignment.service');
    const service = app.get(TaskAssignmentService, { strict: false });
    const original = service.lockCasesInTx.bind(service);
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let reached!: (pid: number) => void;
    const held = new Promise<number>((done) => { reached = done; });
    const spy = jest.spyOn(service, 'lockCasesInTx').mockImplementation(async (tx, ...rest) => {
      await original(tx, ...rest);
      reached(await ownPid(tx));
      await gate;
    });
    return { held, release: () => { release(); spy.mockRestore(); } };
  }
  const someoneWaitsFor = (pid: number) => poll(async () =>
    (await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`)[0]?.pid);

  /**
   * Dosya satırını yazan ya da kilitleyen ürün yollarının tamamı (liste: common/__tests__/case-order-writers.static-guard.spec.ts).
   * `prepare` yolun ön koşulunu kurar; `run` ürünün kendi yöntemidir.
   */
  type Path = { prepare?: (row: Setup) => Promise<unknown>; run: (row: Setup, prepared: any) => Promise<unknown> };
  const service = async <T>(load: () => Promise<new (...args: any[]) => T>) => full.get(await load(), { strict: false }) as any;
  const caseService = () => service(async () => (await import('../../case/case.service')).CaseService);
  const automation = () => service(async () => (await import('../../automation/automation.service')).AutomationService);
  const workflow = () => service(async () => (await import('../../automation/workflow-engine.service')).WorkflowEngine);
  /** IcrabotModule AppModule'e bağlı değildir (karantina); yolları gerçek sınıfla, dosyaya yazmayan bağımlılıkları taklitle kurulur. */
  const recipes = { calculateNextBestActions: async () => [], buildDigitalTwin: async () => ({ stage: 'ACILIS', icraType: 'GENEL' }) };
  const icrabot = async (client: unknown = db) => {
    const { IcrabotService } = await import('../../icrabot/icrabot.service');
    return new IcrabotService(client as never, recipes as never, { enqueueTasks: async () => [] } as never, {} as never, await caseService());
  };
  const precautionary = () => service(async () => (await import('../../precautionary-order/precautionary-order.service')).PrecautionaryOrderService);
  const scheduler = () => service(async () => (await import('../../scheduler/scheduler.service')).SchedulerService);
  const takipTuru = (code: string) => db.lookupTakipTuru.create({ data: { tenantId, code, name: code } });
  const order = { courtName: 'Sentetik mahkeme', decisionDate: '2026-01-05', securedAmount: 1 };
  const delivered = ({ caseId }: Setup, status: 'DELIVERED') => db.notificationQueue.create({ data: { tenantId, caseId, type: 'PAYMENT_ORDER', channel: 'E_TEBLIGAT', recipient: 'sentetik', status } });

  const productPaths: Record<string, Path> = {
    'PUT dosya: yeni dosya numarası': { run: async ({ caseId }) => (await caseService()).update(tenantId, caseId, { fileNumber: `YENI-${randomUUID()}` }, admin.userId) },
    'PUT dosya: form aynı numarayı geri gönderir': {
      run: async ({ caseId }) => (await caseService()).update(tenantId, caseId,
        { fileNumber: (await db.case.findUniqueOrThrow({ where: { id: caseId } })).fileNumber, notes: 'sentetik' }, admin.userId),
    },
    'PUT dosya: eski statü alanı': { run: async ({ caseId }) => (await caseService()).update(tenantId, caseId, { status: 'ARCHIVED', fileNumber: `YENI-${randomUUID()}` }, admin.userId) },
    'PUT dosya: kambiyo alt formu denetimi': {
      prepare: async ({ caseId }) => db.case.update({ where: { id: caseId }, data: { takipTuruId: (await takipTuru('KAMBIYO_SENET')).id } }),
      run: async ({ caseId }) => (await caseService()).update(tenantId, caseId, { subType: 'FORM_10_BONO', fileNumber: `YENI-${randomUUID()}` }, admin.userId),
    },
    'PATCH dosya bayrağı': { run: async ({ caseId }) => (await caseService()).patchFlags(tenantId, caseId, { isAutomationEnabled: false }, { userId: admin.userId }) },
    'PATCH müvekkile gösterim': {
      prepare: ({ caseId }) => db.caseLawyer.create({ data: { caseId, lawyerId: admin.lawyerId } }),
      run: async ({ caseId }) => {
        const { showToClient } = await db.case.findUniqueOrThrow({ where: { id: caseId } });
        return (await caseService()).patchFlags(tenantId, caseId, { showToClient: !showToClient }, { userId: admin.userId });
      },
    },
    'toplu güncelleme': { run: async ({ caseId }) => (await caseService()).batchUpdate(tenantId, [caseId], { sorumluPersonelId: next.userId }, admin.userId) },
    'toplu güncelleme: kambiyo takip türü': {
      prepare: async () => (await db.lookupTakipTuru.findFirst({ where: { tenantId, code: 'KAMBIYO_CEK' } })) ?? takipTuru('KAMBIYO_CEK'),
      run: async ({ caseId }, turu) => (await caseService()).batchUpdate(tenantId, [caseId], { takipTuruId: turu.id }, admin.userId),
    },
    'eksik UYAP kodu düzeltme': {
      prepare: async ({ caseId }) => {
        const office = await db.executionOffice.create({ data: { tenantId, name: 'Sentetik daire', city: 'Sentetik', uyapCode: '000' } });
        return db.case.update({ where: { id: caseId }, data: { executionOfficeId: office.id } });
      },
      run: async () => (await caseService()).fixMissingUyapCodes(tenantId, admin.userId),
    },
    'statü değişikliği': {
      run: async ({ caseId }) => (await service(async () => (await import('../../case-status/case-status.service')).CaseStatusService)).changeStatus(tenantId, caseId, 'HITAM', admin.userId),
    },
    'mali kapanış onayının statü yazımı': {
      run: async ({ caseId }) => {
        const { applyCaseStatusChange } = await import('../../case-status/case-status.service');
        return db.$transaction((tx) => applyCaseStatusChange(tx, tenantId, caseId, 'HITAM', admin.userId), { timeout: 30_000 });
      },
    },
    'onay devri dosya kilidi': {
      run: async ({ caseId }) => {
        const { lockDelegationTarget } = await import('../../office-approval/approval-delegation-policy');
        return db.$transaction((tx) => lockDelegationTarget(tx, tenantId, caseId), { timeout: 30_000 });
      },
    },
    'otomasyon döngüsü': {
      prepare: ({ caseId }) => db.case.update({ where: { id: caseId }, data: { isAutoMode: true, isAutomationEnabled: true, allowUyapActions: true } }),
      run: async () => Object.assign(Object.create(await automation()), {
        workflowEngine: { processCase: async () => undefined, calculateNextActionTime: async () => new Date() },
      }).processPendingCases(),
    },
    'gün sayacı': {
      prepare: ({ caseId }) => db.case.update({ where: { id: caseId }, data: { nextActionAt: new Date(Date.now() + 86_400_000) } }),
      run: async () => (await automation()).updateDaysLeft(),
    },
    'risk skoru': { run: async () => (await automation()).updateRiskScores() },
    'otomatik kip aç / kapat': { run: async ({ caseId }) => (await automation()).toggleAutoMode(caseId, true, tenantId) },
    'aşama değişikliği': { run: async ({ caseId }) => (await workflow()).updateCaseStage(caseId, tenantId, 'WAITING_RESPONSE', 'sentetik') },
    'otomasyon kuralı sayacı': { run: async ({ caseId }) => (await workflow()).executeRule(caseId, { action: 'SENTETIK', reason: 'sentetik' }, { caseId, tenantId }) },
    'otomasyon olay kuralı': {
      prepare: (row) => delivered(row, 'DELIVERED'),
      run: async ({ caseId }, sent) => (await workflow()).applyEventRule(caseId, { action: 'SENTETIK', reason: 'sentetik', nextStage: 'WAITING_RESPONSE' }, { caseId, tenantId }, { type: 'NOTIFICATION', id: sent.id }),
    },
    'icrabot başlat': { run: async ({ caseId }) => (await icrabot()).startAutomation(caseId, tenantId, admin.userId) },
    'icrabot durdur': { run: async ({ caseId }) => (await icrabot()).stopAutomation(caseId, tenantId, admin.userId) },
    'icrabot olay geçişi': {
      // Karantinadaki bu yol, dosya yazımından SONRA enum'da olmayan aşama adıyla geçmiş satırı yazmaya çalışır (ayrı kusur); burada ölçülen dosya yazımıdır.
      run: async ({ caseId }) => (await icrabot(Object.create(db, { caseLifecycle: { value: { create: async () => undefined } } }))).processEvent(caseId, 'UYAP_SUBMITTED', tenantId),
    },
    'icrabot görev sonucu': {
      run: async ({ caseId }) => {
        const { TaskOrchestratorService } = await import('../../icrabot/task-orchestrator.service');
        return (new TaskOrchestratorService(db as never, recipes as never, {} as never) as any).applyUpdates(caseId, { riskScore: 5 });
      },
    },
    'icrabot v28 statü eylemi': {
      run: async ({ caseId }) => (await service(async () => (await import('../../icrabot/v28-engine/action-handler.service')).ActionHandlerService))
        // Aktörsüz kapanış ve arşivleme, dosya onaylı yoldan kapanmadıkça reddedilir (soru 19-A × 61-A); burada izinli durum yazımı ölçülür.
        .executeDirectly('update_case_status', { status: 'SUSPENDED' }, caseId, { kind: 'tenant', tenantId }),
    },
    'icrabot v28 arşivleme (onaylı kapanıştan sonra)': {
      prepare: ({ caseId }) => db.case.update({ where: { id: caseId }, data: { caseStatus: 'SULH' } }),
      run: async ({ caseId }) => (await service(async () => (await import('../../icrabot/v28-engine/action-handler.service')).ActionHandlerService))
        .executeDirectly('update_case_status', { status: 'ARCHIVED' }, caseId, { kind: 'tenant', tenantId }),
    },
    'politika motoru geçişi': {
      run: async ({ caseId }) => {
        const engine = await service(async () => (await import('../../policy-engine/state-machine/state-machine.service')).StateMachineService);
        const result = await Object.assign(Object.create(engine), { canTransition: () => ({ allowed: true, targetState: 'WAITING_RESPONSE' }) }).applyTransition(caseId, 'SENTETIK');
        if (!result.success) throw new Error(result.errorMessage);
      },
    },
    'ihtiyati haciz ekleme': { run: async ({ caseId }) => (await precautionary()).create(tenantId, { caseId, ...order }, admin.userId) },
    'ihtiyati haciz silme': {
      prepare: ({ caseId }) => db.precautionaryOrder.create({ data: { ...order, tenantId, caseId, orderType: 'IHTIYATI_HACIZ', decisionDate: new Date(order.decisionDate), status: 'DECIDED' } }),
      run: async (_row, created) => (await precautionary()).delete(tenantId, created.id, admin.userId),
    },
    'zamanlayıcı: ödeme emri süresi': { run: async ({ caseId }) => (await scheduler()).processExpiredPaymentOrder({ id: caseId, tenantId, fileNumber: 'SENTETIK' }) },
    'zamanlayıcı: MTS dönüşü': { run: async ({ caseId }) => (await scheduler()).processMtsReturn({ id: caseId, tenantId, fileNumber: 'SENTETIK' }) },
  };

  it.each(Object.keys(productPaths))('görev kilidi önde, dosyayı yazan yol satırı kilitlemeden bekler; ikisi de tamamlanır: %s', async (name) => {
    const row = await setup(false);
    onlyCase = row.caseId;
    const prepared = await productPaths[name].prepare?.(row);
    const pause = await pauseTaskAfterOrderLock();
    let task: Promise<request.Response> | undefined;
    let change: Promise<string> | undefined;
    let rowFree: string;
    try {
      task = send.create(row).then((response) => response);
      const taskPid = await pause.held;
      change = productPaths[name].run(row, prepared).then(() => 'tamam', (error: Error) => `hata: ${error.message}`);
      await Promise.race([someoneWaitsFor(taskPid), change.then((result) => { throw new Error(`yol ortak kilidi beklemedi: ${result}`); })]);
      rowFree = await db.$queryRaw`SELECT id FROM "Case" WHERE id = ${row.caseId} FOR UPDATE NOWAIT`.then(() => 'serbest', () => 'kilitli');
    } finally {
      pause.release();
    }
    const [response, result] = await Promise.all([task, change]);
    expect({ rowFree, status: response.status, result }).toEqual({ rowFree: 'serbest', status: 201, result: 'tamam' });
    expect(await written(row, 'create')).toBe(1);
  });

  it('dosya numarası yazımı önde: görev bekler, sonra açılır', async () => {
    const row = await setup(false);
    const { lockCaseOrderForChange } = await import('../../../common/case-task-order');
    const first = hold(async (tx) => {
      await lockCaseOrderForChange(tx, [row.caseId]);
      await tx.case.update({ where: { id: row.caseId }, data: { fileNumber: `YENI-${randomUUID()}` } });
    });
    const pending = first.held.then(() => send.create(row).then((response) => response));
    await roleWaitsFor(await first.held);
    first.release();
    await first.done;
    expect((await pending).status).toBe(201);
  });

  /** Dosyada iz yoksa silme serbesttir; `setup` görevi iz sayıldığından kaldırılır. */
  const emptyCase = async () => {
    const row = await setup(false);
    await db.task.delete({ where: { id: row.taskId } });
    return row;
  };
  const deleteCase = async ({ caseId }: Setup) => (await caseService()).delete(tenantId, caseId, admin.userId)
    .then(() => 'silindi', (error: any) => `${error.status ?? 'hata'} ${error.response?.code ?? error.message}`);
  /** Silme işlemini, silmeden sonra ve tamamlanmadan önce bekletir. */
  async function pauseDelete() {
    const cases = await caseService();
    const audit = cases.auditService;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let reached!: (pid: number) => void;
    const held = new Promise<number>((done) => { reached = done; });
    const original = audit.logInTransaction.bind(audit);
    const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx: any, entry: any) => {
      reached(await ownPid(tx));
      await gate;
      return original(tx, entry);
    });
    return { held, release: () => { release(); spy.mockRestore(); } };
  }

  it('dosya silme önde: görev açma bekler, 404 ve anlaşılır ileti döner', async () => {
    const row = await emptyCase();
    const pause = await pauseDelete();
    const removal = deleteCase(row);
    let pending!: Promise<request.Response>;
    try {
      const pid = await pause.held;
      pending = send.create(row).then((response) => response);
      await roleWaitsFor(pid);
    } finally {
      pause.release();
    }
    expect(await removal).toBe('silindi');
    const response = await pending;
    expect({ status: response.status, message: response.body.message }).toEqual({ status: 404, message: 'Dosya bulunamadı. Dosya silinmiş olabilir; listeyi yenileyin.' });
    expect(await written(row, 'create')).toBe(0);
  });

  it('dosya silme önde, silen doğrudan SQL (ortak kilidi almaz): görev açma yine 404 alır', async () => {
    const row = await emptyCase();
    const first = hold((tx) => tx.$executeRaw`DELETE FROM "Case" WHERE id = ${row.caseId}`);
    const pid = await first.held;
    const pending = send.create(row).then((response) => response);
    await roleWaitsFor(pid);
    first.release();
    await first.done;
    const response = await pending;
    expect({ status: response.status, message: response.body.message }).toEqual({ status: 404, message: 'Dosya bulunamadı. Dosya silinmiş olabilir; listeyi yenileyin.' });
  });

  it('dosya silme önde, görev durum değişikliği: 404', async () => {
    const row = await setup(false);
    const first = hold((tx) => tx.$executeRaw`DELETE FROM "Case" WHERE id = ${row.caseId}`);
    const pid = await first.held;
    const pending = send.status(row).then((response) => response);
    await roleWaitsFor(pid);
    first.release();
    await first.done;
    expect((await pending).status).toBe(404);
  });

  it('görev açma önde (kısıtlı profil): dosya silme bekler, 409 alır ve yeni görev kaybolmaz', async () => {
    const row = await emptyCase();
    const pause = await pauseTaskAfterOrderLock();
    let task!: Promise<request.Response>;
    let removal!: Promise<string>;
    try {
      task = send.create(row).then((response) => response);
      const taskPid = await pause.held;
      removal = deleteCase(row);
      await someoneWaitsFor(taskPid);
    } finally {
      pause.release();
    }
    expect((await task).status).toBe(201);
    expect(await removal).toBe('409 CASE_DELETE_FINANCIAL_ACTIVITY');
    expect(await written(row, 'create')).toBe(1);
  });

  it('görev açma önde (tam profilin satır kilidi): dosya silme bekler, 409 alır ve yeni görev kaybolmaz', async () => {
    const row = await emptyCase();
    const first = hold(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${row.caseId} FOR SHARE`;
      await tx.task.create({ data: { tenantId, caseId: row.caseId, title: 'Sentetik yeni görev', createdById: actor.userId } });
    });
    const pid = await first.held;
    const removal = deleteCase(row);
    await someoneWaitsFor(pid);
    first.release();
    await first.done;
    expect(await removal).toBe('409 CASE_DELETE_FINANCIAL_ACTIVITY');
    expect(await written(row, 'create')).toBe(1);
  });

  it('aynı dosyayı iki kişi siler: ikincisi 404 alır', async () => {
    const row = await emptyCase();
    const pause = await pauseDelete();
    const first = deleteCase(row);
    let second!: Promise<string>;
    try {
      const pid = await pause.held;
      second = deleteCase(row);
      await someoneWaitsFor(pid);
    } finally {
      pause.release();
    }
    expect([await first, await second]).toEqual(['silindi', '404 Dosya bulunamadı']);
  });

  it('dosya düzenlenirken silinirse düzenleme 404 alır', async () => {
    const row = await setup(false);
    const first = hold((tx) => tx.$executeRaw`DELETE FROM "Case" WHERE id = ${row.caseId}`);
    const pid = await first.held;
    const cases = await caseService();
    const pending = [
      cases.update(tenantId, row.caseId, { notes: 'sentetik' }, admin.userId),
      cases.patchFlags(tenantId, row.caseId, { isAutomationEnabled: false }, { userId: admin.userId }),
    ].map((work: Promise<unknown>) => work.then(() => 'tamam', (error: any) => `${error.status ?? 'hata'} ${error.message}`));
    await poll(async () => (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`)[0].n >= 1);
    first.release();
    await first.done;
    expect(await Promise.all(pending)).toEqual(['404 Dosya bulunamadı', '404 Dosya bulunamadı']);
  });

  it('kısıtlı rolün dosya satırına hakkı hâlâ yoktur: ne güncelleyebilir ne satır kilidi alabilir', async () => {
    const { caseId } = await setup(false);
    for (const sql of ['UPDATE "Case" SET "updatedAt" = now() WHERE id = $1', 'SELECT id FROM "Case" WHERE id = $1 FOR SHARE', 'SELECT id FROM "Case" WHERE id = $1 FOR KEY SHARE']) {
      await expect(restricted.$executeRawUnsafe(sql, caseId)).rejects.toThrow('42501');
    }
    const [execute] = await db.$queryRaw<{ ok: boolean }[]>`SELECT bool_or(has_function_privilege(${role}, p.oid, 'EXECUTE')) AS ok
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = '"Case"'::regclass AND NOT t.tgisinternal`;
    expect(execute.ok).toBe(false);
  });

  it('veritabanı tetikleyicisi kapalıysa görev yazımı kapalı kalır: 403, satır yok', async () => {
    const row = await setup(false);
    await db.$executeRawUnsafe('ALTER TABLE "Case" DISABLE TRIGGER "Case_order_with_task_write"');
    try {
      for (const action of ['create', 'status'] as const) {
        const response = await send[action](row);
        expect({ status: response.status, code: response.body.code }).toEqual({ status: 403, code: 'F03_ROLE_DENIED' });
        expect(await written(row, action)).toBe(0);
      }
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "Case" ENABLE TRIGGER "Case_order_with_task_write"');
    }
  });

  it('kapsam dışı ve başka bürodaki dosya kısıtlı profilde de aynı reddi alır', async () => {
    const foreign = await db.case.create({ data: { tenantId, fileNumber: `SIRA-${randomUUID()}`, type: 'GENERAL_EXECUTION', responsibleLawyerId: next.lawyerId } });
    const hidden = await send.create({ caseId: foreign.id, taskId: '' });
    const missing = await send.create({ caseId: randomUUID(), taskId: '' });
    expect({ status: hidden.status, body: hidden.body }).toEqual({ status: 400, body: missing.body });
    expect(await db.task.count({ where: { caseId: foreign.id } })).toBe(0);
  });
});
