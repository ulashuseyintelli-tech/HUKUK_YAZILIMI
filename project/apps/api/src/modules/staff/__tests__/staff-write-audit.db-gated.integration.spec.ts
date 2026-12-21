import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { RequestIdMiddleware } from '../../../common/request-id.middleware';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuditModule } from '../../audit/audit.module';
import { AuditService } from '../../audit/audit.service';
import { AuthService } from '../../auth/auth.service';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { StaffModule } from '../staff.module';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('STAFF-WRITE-AUDIT DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;
const JWT_SECRET = process.env.JWT_SECRET || `staff-write-test-${randomUUID()}`;
const operations = ['create', 'update'] as const;
type Operation = typeof operations[number];

describeWithDisposableDb('F04 personel yazımı — gerçek JWT, F01 ve denetim (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(60_000);
  const tenantId = `test-ci-staff-write-${randomUUID()}`;
  let prisma: PrismaClient;
  let app: INestApplication;
  let jwt: JwtService;
  let audit: AuditService;
  let sequence = 0;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET })] }),
        PrismaModule,
        AuditModule,
        StaffModule,
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: JWT_SECRET, signOptions: { expiresIn: '1h' } }),
      ],
      providers: [JwtStrategy, AuthService],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    app.use(new RequestIdMiddleware().use);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    jwt = moduleRef.get(JwtService);
    audit = moduleRef.get(AuditService);
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI F04', slug: tenantId } });
    await prisma.office.create({ data: { tenantId, name: 'CI F04 Bürosu' } });
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  async function fixture(operation: Operation) {
    const id = ++sequence;
    const actor = await prisma.user.create({
      data: { tenantId, email: `staff-admin-${id}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' },
    });
    // İmzalı eski rol ve gövdedeki kart yankıları, güncel aktörün veya tenant'ın yerine geçemez.
    const token = jwt.sign({ sub: actor.id, email: actor.email, role: 'USER', tenantId, tokenVersion: actor.tokenVersion });
    const requestId = randomUUID();
    const details = (n: number) => ({
      firstName: `SentetikAd${n}`,
      lastName: `SentetikSoyad${n}`,
      tckn: String(10000000000 + n),
      email: `sentetik-${n}@example.test`,
      phone: String(2000000000 + n),
      mobilePhone: String(5000000000 + n),
      whatsappPhone: String(5100000000 + n),
    });
    const previous = details(2 * id);
    const next = details(2 * id + 1);
    const original = operation === 'update'
      ? await prisma.staffMember.create({ data: { tenantId, ...previous, canEditCase: false, staffType: 'DIGER' } })
      : null;
    const payload = { ...next, canEditCase: true, userId: randomUUID(), tenantId: randomUUID() };
    const send = () => {
      const http = request(app.getHttpServer());
      const req = original ? http.put(`/staff/${original.id}`) : http.post('/staff');
      return req.set('Authorization', `Bearer ${token}`).set('x-request-id', requestId).send(payload);
    };
    const readCard = () => prisma.staffMember.findFirst({
      where: original ? { tenantId, id: original.id } : { tenantId, email: next.email },
    });
    const readAudit = () => prisma.auditLog.findMany({ where: { tenantId, userId: actor.id, entityType: 'STAFF' } });
    const personal = [...Object.values(previous), ...Object.values(next), actor.email, payload.userId, payload.tenantId];
    return { actor, original, requestId, send, readCard, readAudit, personal };
  }

  it.each(operations)('%s — gerçek aktör ve izin değişikliği izlenir, kimlik ve iletişim değerleri izde yoktur', async (operation) => {
    const test = await fixture(operation);
    const response = await test.send();
    expect(response.status).toBe(operation === 'create' ? 201 : 200);
    const card = await test.readCard();
    expect(card).toMatchObject({ id: response.body.data.id, userId: null, canEditCase: true });
    const rows = await test.readAudit();
    expect(rows).toHaveLength(1);
    expect(test.personal.some(value => JSON.stringify(rows).includes(value))).toBe(false);
    expect(rows[0]).toMatchObject({
      tenantId, userId: test.actor.id, actorType: 'USER', entityType: 'STAFF', entityId: card!.id,
      action: operation === 'create' ? 'STAFF_CREATE' : 'STAFF_UPDATE',
      decisionResult: 'SUCCESS', requestId: test.requestId, correlationId: test.requestId,
      metadata: { actorRole: 'ADMIN' },
      newValues: { canEditCase: true },
    });
    if (operation === 'update') {
      expect(rows[0].oldValues).toMatchObject({ canEditCase: false });
    } else {
      const duplicate = await test.send();
      expect(duplicate.body.data).toMatchObject({ id: card!.id, _existingReturned: true });
      expect(await test.readAudit()).toHaveLength(1);
    }
  });

  it.each(operations)('%s — denetim yazımı hata verirse kart ve denetim birlikte geri alınır', async (operation) => {
    const test = await fixture(operation);
    const write = audit.logInTransaction.bind(audit);
    const fault = jest.spyOn(audit, 'logInTransaction').mockImplementationOnce(async (tx, input) => {
      await write(tx, input);
      throw new Error('Sentetik denetim hatası');
    });
    try {
      const response = await test.send();
      expect(response.status).toBe(500);
      expect(fault).toHaveBeenCalledTimes(1);
      expect(await test.readCard()).toEqual(test.original);
      expect(await test.readAudit()).toHaveLength(0);
    } finally {
      fault.mockRestore();
    }
  });

  it.each(operations)('%s — F01 kontrolü ile yazım arasında rolü düşürülen yönetici kartı değiştiremez', async (operation) => {
    const test = await fixture(operation);
    // Başka bir işlem rolü değiştirirken guard, henüz commit edilmemiş değişiklikten önceki ADMIN rolünü okur.
    // Yalnızca bu oturumun kilidini bekleyen bağlantıyı izle. Commit'ten sonra yazıcı yetkiyi yeniden sınamalı.
    let pending!: Promise<request.Response>;
    let blocked = false;
    let completed = false;
    await prisma.$transaction(async tx => {
      await tx.user.update({ where: { id: test.actor.id }, data: { role: 'USER' } });
      pending = test.send().then(response => { completed = true; return response; });
      const deadline = Date.now() + 10_000;
      while (!completed && Date.now() < deadline) {
        const rows = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS waiting
        `;
        if (rows[0].waiting) {
          blocked = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }, { timeout: 20_000 });
    expect((await pending).status).toBe(403);
    expect(blocked).toBe(true);
    expect(await test.readCard()).toEqual(test.original);
    expect(await test.readAudit()).toHaveLength(0);
  });
});
