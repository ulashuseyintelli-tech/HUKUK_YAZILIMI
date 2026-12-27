import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { scopeFlag } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { cleanupRemainingWorld, createRemainingWorld, grantWorldFinance, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { closeExpenseTasksInTx, expenseEmailNotSentTaskKey, expenseSentFollowupTaskKey, syncExpenseTasksWithRemaining } from '../../expense-request/expense-task-link';
import { systemCompletion } from '../task-history';
import { TaskModule } from '../task.module';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('FINAL R03 F07 EK-10 closure reason requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * FINAL R03 F07 EK-10 — sistemin kapattığı masraf görevinde kapanış nedeni görev okuma yanıtında (`closureReason`).
 *
 * Kapanışları masraf akışlarının ortak gerçek işlevi yazar; okuma gerçek JWT + controller + TaskService + PostgreSQL'dir.
 * Görev durumu ve kapanış türü değişmez. Bütün kayıtlar sentetiktir.
 */
dbDescribe('FINAL R03 F07 EK-10 — görev kapanış nedeni (HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const caseFlag = scopeFlag(CASE_VIEW_SCOPE_FLAG);
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let jwt: JwtService;
  let w: RemainingWorld;
  /** Dosyaya avukat olarak bağlı ve bağsız büro kullanıcıları. */
  let linked: string;
  let unlinked: string;

  const get = async (path: string, sub: string) => {
    const response = await request(app.getHttpServer()).get(path).set('Authorization', 'Bearer ' + jwt.sign({ sub, tokenVersion: 0 }, { expiresIn: '10m' }));
    expect(response.status).toBe(200);
    return response.body;
  };
  /** Liste ve tek görev yanıtı aynı değeri taşır. */
  const reason = async (id: string, sub = w.adminId) => {
    const one = (await get(`/tasks/${id}`, sub)).closureReason;
    const row = (await get('/tasks?limit=100', sub)).data.find((task: { id: string }) => task.id === id);
    expect(row.closureReason).toEqual(one);
    return one;
  };
  const seed = async (data: Partial<Prisma.TaskUncheckedCreateInput> = {}) => (await db.task.create({ data: {
    tenantId: w.tenantId, caseId: w.caseId, title: 'Sentetik görev', status: 'PENDING', createdById: w.adminId, ...data,
  } })).id;
  const followup = () => seed({ dedupeKey: expenseSentFollowupTaskKey(w.expenseRequestId) });
  const close = (producer: Parameters<typeof closeExpenseTasksInTx>[3]) => db.$transaction((tx) =>
    closeExpenseTasksInTx(tx, w.tenantId, { id: w.expenseRequestId, caseId: w.caseId }, producer, new Date()));
  const remaining = (before: number, after: number, producer: Parameters<typeof syncExpenseTasksWithRemaining>[2]['producer']) => db.$transaction((tx) =>
    syncExpenseTasksWithRemaining(tx, w.tenantId, {
      expenseRequestId: w.expenseRequestId, remainingBefore: new Prisma.Decimal(before), remainingAfter: new Prisma.Decimal(after), producer,
    }));

  beforeAll(async () => {
    const secret = randomUUID();
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: secret })] }),
        PassportModule.register({ defaultStrategy: 'jwt' }), JwtModule.register({ secret }), TaskModule,
      ],
      providers: [AuthService, JwtStrategy],
    }).overrideProvider(PrismaService).useValue(db).compile();
    app = mod.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
    jwt = mod.get(JwtService);
  });
  beforeEach(async () => {
    caseFlag.off();
    expenseFlag.off();
    w = await createRemainingWorld(db);
    const user = async (key: string) => (await db.user.create({
      data: { tenantId: w.tenantId, email: `${key}-${w.suffix}@example.test`, name: 'Synthetic', surname: key, role: 'USER' },
    })).id;
    linked = await user('linked');
    unlinked = await user('unlinked');
    // Masraf kapsamı ölçülür: üç kişi de müvekkilin mali iznini taşır (soru 17-B).
    await grantWorldFinance(db, w, w.adminId, linked, unlinked);
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, name: 'Synthetic', surname: 'Linked', userId: linked } });
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: lawyer.id } });
  });
  afterEach(() => cleanupRemainingWorld(db, w));
  afterAll(async () => {
    caseFlag.restore();
    expenseFlag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  it.each([
    'EXPENSE_CANCEL', 'EXPENSE_PAYMENT', 'EXPENSE_OFFSET', 'EXPENSE_REIMBURSEMENT',
    'EXPENSE_PAYMENT_REVERSAL', 'EXPENSE_OFFSET_REVERSAL', 'EXPENSE_REIMBURSEMENT_REVERSAL',
  ] as const)('%s ile kapanan görev o nedeni taşır; durum ve kapanış türü değişmez', async (producer) => {
    const id = await followup();
    expect(await reason(id)).toBeNull();
    await close(producer);
    expect(await reason(id)).toBe(producer);
    expect(await get(`/tasks/${id}`, w.adminId)).toMatchObject({ status: 'COMPLETED', resolutionType: 'AUTO_SYSTEM', title: 'Masraf takibi' });
  });

  it('gerçek gönderimle kapanan gönderim hatası görevi EXPENSE_EMAIL_SENT nedenini taşır', async () => {
    const id = await seed({ dedupeKey: expenseEmailNotSentTaskKey(w.expenseRequestId) });
    await close('EXPENSE_EMAIL_SENT');
    expect(await reason(id)).toBe('EXPENSE_EMAIL_SENT');
  });

  it('ters kayıtla yeniden açılan görevde neden kalkar; sonraki kapanışta SON neden yazılır', async () => {
    const id = await followup();
    await remaining(100, 0, 'EXPENSE_OFFSET');
    expect(await reason(id)).toBe('EXPENSE_OFFSET');
    await remaining(0, 100, 'EXPENSE_OFFSET_REVERSAL');
    expect(await reason(id)).toBeNull();
    await close('EXPENSE_CANCEL');
    expect(await reason(id)).toBe('EXPENSE_CANCEL');
  });

  it('kullanıcının tamamladığı / iptal ettiği görev, masraf dışı sistem kapanışı ve geçmişi olmayan eski kapanış neden taşımaz', async () => {
    const completed = { status: 'COMPLETED' as const, completedAt: new Date() };
    // Önce sistemce kapanıp yeniden açılmış, sonra kullanıcının tamamladığı görev: eski neden kullanıcının kapanışına yazılmaz.
    const user = await followup();
    await remaining(100, 0, 'EXPENSE_OFFSET');
    await remaining(0, 100, 'EXPENSE_OFFSET_REVERSAL');
    await db.task.update({ where: { id: user }, data: { ...completed, resolutionType: 'MANUAL', completedByUserId: w.adminId } });
    const cancelled = await seed({ status: 'CANCELLED' });
    const legacy = await seed({ ...completed, resolutionType: 'AUTO_SYSTEM' });
    const other = await seed({ ...completed, resolutionType: 'AUTO_SYSTEM' });
    await db.taskHistoryEvent.create({ data: systemCompletion(w.tenantId, other, 'CLIENT_CONTACT_FOLLOWUP', 'PENDING') });
    for (const id of [user, cancelled, legacy, other]) expect(await reason(id)).toBeNull();
    expect((await get(`/tasks/${user}`, w.adminId)).status).toBe('COMPLETED');
  });

  it('dosyayı ya da masrafı göremeyen kullanıcıya neden gönderilmez; görebilene gönderilir', async () => {
    const id = await followup();
    await close('EXPENSE_CANCEL');
    expect(await reason(id, unlinked)).toBe('EXPENSE_CANCEL'); // iki kapsam da kapalı: bugünkü büro geneli görünüm
    caseFlag.on();
    expect([await reason(id, unlinked), await reason(id, linked)]).toEqual([null, 'EXPENSE_CANCEL']);
    caseFlag.off();
    expenseFlag.on();
    expect([await reason(id, unlinked), await reason(id, linked)]).toEqual([null, 'EXPENSE_CANCEL']);
    expect(await reason(id, w.adminId)).toBe('EXPENSE_CANCEL'); // talebi oluşturan
    await db.permissionGrant.create({ data: { tenantId: w.tenantId, permissionKey: EXPENSE_VIEW_ALL_KEY, subjectUserId: unlinked, effect: 'ALLOW', scope: 'GLOBAL' } });
    expect(await reason(id, unlinked)).toBe('EXPENSE_CANCEL');
  });
});
