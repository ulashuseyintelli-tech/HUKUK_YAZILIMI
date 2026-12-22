import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CpeRequiredGuard } from '../../policy-engine';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseViewService } from '../expense-view.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F07 R03 PR-9 expense stats measurement requires disposable TEST_DATABASE_URL');
const dbDescribe = url ? describe : describe.skip;

/**
 * F07 R03 PR-9 — `GET /expense-requests/stats` içindeki `RECEIVED` sayımının ÖLÇÜMÜ (karakterizasyon; istenen davranış
 * tanımı DEĞİLDİR).
 *
 * Ölçülen katman: gerçek HTTP + controller + gerçek `ExpenseRequestService.getStats` + tek kullanımlık PostgreSQL.
 * Talep satırları doğrudan yazılır (ölçülen katman sayımdır; ödeme komutu kendi testlerinde ölçülür): ödenmiş satırlar
 * `recordPayment`in yazdığı biçimdedir (PAID: `paidTotal` = `paidAmount` = toplam; PARTIAL: yalnız `paidTotal`), eski
 * "alındı" satırı yalnız `paidAmount` taşır. Bütün kayıtlar sentetiktir.
 *
 * Bugünkü durum: `received` ve `totalReceived` YALNIZ eski `RECEIVED` satırlarını okur; ödeme komutuyla kaydedilen
 * ödemeler (PAID / PARTIAL) bu iki alana hiç girmez. Ucun ürün ekranında çağıranı yoktur. Bu birimde sayım ÖLÇÜLDÜ,
 * DEĞİŞTİRİLMEDİ: sayacın tanımı (yalnız eski alındı mı, kaydedilmiş ödemeler mi) ayrı bir owner kararı bekler; paket §9
 * K18 yalnız eski alındı satırlarının dönüştürülmemesini kapsar, sayacın tanımını kapsamaz. Karar verildiğinde bu testin
 * beklentisi kararla birlikte güncellenir.
 *
 * Görünüm kapsamı bayrağı testte açıkça sabitlenir (kabuktaki değere bağlı değildir): her testten önce KAPALI; bayrağın
 * AÇIK kolu gerçek `WorkScopePermissionService` ile ayrıca ölçülür. Sayım kuralı iki kolda aynıdır; bayrak yalnız
 * hangi taleplerin sayıldığını daraltır.
 */
dbDescribe('F07 R03 PR-9 — masraf istatistiğinde RECEIVED sayımı (ölçüm; HTTP + PostgreSQL)', () => {
  jest.setTimeout(120_000);
  let db: PrismaClient, app: INestApplication;
  let tenantId: string, userId: string, outsiderId: string, caseId: string, otherCaseId: string, clientId: string;
  const suffix = randomUUID().slice(0, 8);
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  const originalFlag = process.env[FLAG];
  const stats = async (query = '', actor = userId) => {
    const response = await request(app.getHttpServer()).get(`/expense-requests/stats${query}`).set('x-test-user-id', actor);
    expect(response.status).toBe(200);
    return { ...response.body, totalReceived: Number(response.body.totalReceived) };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } }); await db.$connect();
    tenantId = (await db.tenant.create({ data: { name: `f07p9s-${suffix}`, slug: `f07p9s-${suffix}` } })).id;
    userId = (await db.user.create({ data: { tenantId, email: `stats-${suffix}@example.test`, name: 'stats', surname: 'f07p9', role: 'USER' } })).id;
    outsiderId = (await db.user.create({ data: { tenantId, email: `stats-out-${suffix}@example.test`, name: 'outsider', surname: 'f07p9', role: 'USER' } })).id;
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', displayName: 'Synthetic client' } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p9s-a-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    otherCaseId = (await db.case.create({ data: { tenantId, fileNumber: `f07p9s-b-${suffix}`, type: 'GENERAL_EXECUTION', clientId } })).id;
    const make = (targetCaseId: string, totalAmount: number, over: Record<string, unknown>) => db.expenseRequest.create({ data: {
      tenantId, caseId: targetCaseId, clientId, createdById: userId, totalAmount, currency: 'TRY', gateType: 'NON_BLOCKING', ...over,
    } as never });
    await make(caseId, 100, { status: 'PENDING' });
    await make(caseId, 200, { status: 'SENT' });
    await make(caseId, 250, { status: 'REMINDED' });
    await make(caseId, 300, { status: 'PAID', paidTotal: 300, paidAmount: 300 });
    await make(caseId, 500, { status: 'PARTIAL', paidTotal: 200 });
    await make(otherCaseId, 400, { status: 'RECEIVED', paidAmount: 400 });
    const prisma = db as unknown as PrismaService;
    const expenses = new ExpenseRequestService(prisma, {} as never, {} as never, {} as never, {} as never, {} as never,
      undefined, undefined, new WorkScopePermissionService(prisma, new AuditService(prisma)));
    const identity: CanActivate = { canActivate: async (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest(); const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
      if (!user?.isActive) throw new UnauthorizedException(); req.user = user; return true;
    } };
    const module = await Test.createTestingModule({
      controllers: [ExpenseRequestController],
      providers: [
        { provide: ExpenseRequestService, useValue: expenses }, { provide: ExpenseNotificationService, useValue: {} },
        { provide: ExpenseGateService, useValue: {} }, { provide: ExpenseViewService, useValue: {} }, { provide: ExpenseCalculatorService, useValue: {} },
        { provide: AuditService, useValue: new AuditService(prisma) }, { provide: PrismaService, useValue: prisma },
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity)
      .overrideGuard(CpeRequiredGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication(); app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(() => { delete process.env[FLAG]; });
  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = originalFlag;
    await app?.close();
    await db?.auditLog.deleteMany({ where: { tenantId } });
    await db?.tenant.deleteMany({ where: { id: tenantId } }); await db?.$disconnect();
  });

  it('büro geneli: `received` / `totalReceived` yalnız eski RECEIVED satırını okur; kaydedilmiş tam ve kısmi ödemeler bu alanlara girmez', async () => {
    // 300 (tam) + 200 (kısmi) kayıtlı ödeme sayıma ve toplama girmiyor; 400 eski alındı satırından geliyor.
    expect(await stats()).toEqual({ pending: 1, sent: 2, received: 1, totalReceived: 400 });
  });

  it('yalnız ödeme komutuyla ödenmiş talepleri olan dosyada `received` 0 ve `totalReceived` 0 döner', async () => {
    expect(await stats(`?caseId=${caseId}`)).toEqual({ pending: 1, sent: 2, received: 0, totalReceived: 0 });
  });

  it('eski RECEIVED satırı sayım sırasında değişmez (otomatik dönüştürme yok)', async () => {
    const before = await db.expenseRequest.findMany({ where: { tenantId, status: 'RECEIVED' }, select: { id: true, status: true, paidTotal: true, paidAmount: true, updatedAt: true } });
    expect(await stats(`?caseId=${otherCaseId}`)).toEqual({ pending: 0, sent: 0, received: 1, totalReceived: 400 });
    expect(await db.expenseRequest.findMany({ where: { tenantId, status: 'RECEIVED' }, select: { id: true, status: true, paidTotal: true, paidAmount: true, updatedAt: true } })).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it('görünüm kapsamı bayrağı AÇIK: talepleri oluşturan kullanıcıda sayım kuralı aynıdır (kaydedilmiş ödemeler yine `received` dışında)', async () => {
    process.env[FLAG] = 'true';
    expect(await stats()).toEqual({ pending: 1, sent: 2, received: 1, totalReceived: 400 });
    expect(await stats(`?caseId=${caseId}`)).toEqual({ pending: 1, sent: 2, received: 0, totalReceived: 0 });
  });

  it('görünüm kapsamı bayrağı AÇIK: dosya bağı olmayan kullanıcı hiçbir talebi saymaz; bayrak KAPALI iken büro geneli sayım döner', async () => {
    process.env[FLAG] = 'true';
    expect(await stats('', outsiderId)).toEqual({ pending: 0, sent: 0, received: 0, totalReceived: 0 });
    delete process.env[FLAG];
    expect(await stats('', outsiderId)).toEqual({ pending: 1, sent: 2, received: 1, totalReceived: 400 });
  });
});
