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
import { Test } from '@nestjs/testing';
import { LegalCaseStatus, Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as request from 'supertest';
import { f03TestRole } from '../../../common/__tests__/f03-test-role';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 görev / dosya sırası testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
type Tx = Prisma.TransactionClient;

describeDb('F03 kısıtlı profil — dosyaya bağlı görev ile dosya değişikliğinin sırası', () => {
  jest.setTimeout(120_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const f03 = f03TestRole(db, TEST_DB_URL);
  const { suffix, role } = f03;
  let app: INestApplication;
  let restricted: PrismaClient;
  let tenantId: string;
  let officeId: string;
  let admin: Person;
  let actor: Person;
  let next: Person;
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
    tenantId = (await db.tenant.create({ data: { name: 'Sentetik büro', slug: `sira-${suffix}` } })).id;
    officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    const password = randomUUID();
    admin = await person('yonetici', 'ADMIN', password);
    actor = await person('eski', 'USER', password);
    next = await person('yeni', 'USER', password);
  });

  afterAll(async () => {
    try {
      await app?.close();
      await restricted?.$disconnect();
      const own = { where: { tenantId } };
      await db.taskHistoryEvent.deleteMany(own);
      await db.auditLog.deleteMany(own);
      await db.errorLog.deleteMany(own);
      await db.task.deleteMany(own);
      await db.case.deleteMany(own);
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
      tenantId, fileNumber: `SIRA-${randomUUID()}`, type: 'GENERAL_EXECUTION', caseStatus: 'DERDEST', createdById: admin.userId,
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
