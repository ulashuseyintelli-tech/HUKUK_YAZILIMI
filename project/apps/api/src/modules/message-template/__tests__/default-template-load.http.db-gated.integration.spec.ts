import { CanActivate, ExecutionContext, INestApplication, Logger, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { MessageTemplateController } from '../message-template.controller';
import { MessageTemplateService } from '../message-template.service';

/**
 * F07 K17 — eksik varsayılan şablonların yüklenmesi (`POST /message-templates/seed`): var olan şablon ezilmez, eksik olan
 * eklenir, her yükleme denetim kaydı bırakır.
 *
 * Gerçek HTTP denetleyicisi, gerçek yazma kapısı ve atılabilir PostgreSQL. Bütün veriler sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('DEFAULT_TEMPLATE_LOAD_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

// 12 + müvekkil şablon bildiriminin iki şablonu (owner kararı 15-A).
const CATALOG_SIZE = 14;

dbDescribe('F07 K17 — eksik varsayılan şablonları yükleme (HTTP + PostgreSQL)', () => {
  jest.setTimeout(60_000);
  const suffix = randomUUID().slice(0, 8);
  let db: PrismaClient;
  let app: INestApplication;
  let audit: AuditService;
  const tenants: string[] = [];

  const load = (actorId: string) => request(app.getHttpServer()).post('/message-templates/seed').set('x-test-user-id', actorId);
  const templates = (tenantId: string) => db.messageTemplate.findMany({ where: { tenantId }, orderBy: { code: 'asc' } });
  const audits = (tenantId: string) => db.auditLog.findMany({
    where: { tenantId, entityType: 'MESSAGE_TEMPLATE' }, orderBy: { createdAt: 'asc' },
    select: { action: true, userId: true, metadata: true },
  });

  /** Büro + yönetici ortak + yetkisiz avukat. Büroda yalnız iki şablon vardır: biri elle değiştirilmiş ve kapalı, biri büroya özel. */
  const createOffice = async (key: string) => {
    const tenantId = (await db.tenant.create({ data: { name: `r03c-k17-${key}-${suffix}`, slug: `r03c-k17-${key}-${suffix}` } })).id;
    tenants.push(tenantId);
    const officeId = (await db.office.create({ data: { tenantId, name: `Sentetik Büro ${key}` } })).id;
    const lawyer = async (name: string, rank: 'PARTNER' | 'LAWYER') => {
      const user = await db.user.create({ data: { tenantId, email: `${name}-${key}-${suffix}@test.invalid`, name, surname: 'Sentetik', role: 'USER' } });
      await db.lawyer.create({ data: { tenantId, officeId, userId: user.id, name, surname: 'Sentetik', lawyerRank: rank } });
      return user.id;
    };
    const partnerId = await lawyer('ortak', 'PARTNER');
    const plainId = await lawyer('avukat', 'LAWYER');
    await db.messageTemplate.createMany({
      data: [
        { tenantId, code: 'EXPENSE_REQUEST', name: 'Büronun kendi metni', category: 'EXPENSE_REQUEST', subject: 'Özel konu', body: 'Özel gövde', isActive: false },
        { tenantId, code: 'BUROYA_OZEL', name: 'Özel', category: 'OTHER', subject: null, body: 'Yalnız bu büroda' },
      ],
    });
    return { tenantId, partnerId, plainId };
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    const prisma = db as unknown as PrismaService;
    audit = new AuditService(prisma);
    const identity: CanActivate = {
      canActivate: async (context: ExecutionContext) => {
        const req = context.switchToHttp().getRequest();
        const user = await db.user.findUnique({ where: { id: String(req.headers['x-test-user-id']) } });
        if (!user?.isActive) throw new UnauthorizedException();
        req.user = user;
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [MessageTemplateController],
      providers: [
        MessageTemplateService,
        { provide: PrismaService, useValue: prisma }, { provide: AuditService, useValue: audit },
        { provide: OfficeApprovalService, useValue: new OfficeApprovalService(prisma, audit) },
      ],
    }).overrideGuard(AuthGuard('jwt')).useValue(identity).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await db?.auditLog.deleteMany({ where: { tenantId: { in: tenants } } });
    await db?.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it('eksik olan eklenir, var olan ezilmez; yanıt ve denetim kaydı ekleneni ve değişmeyeni söyler', async () => {
    const { tenantId, partnerId } = await createOffice('ilk');
    const before = await templates(tenantId);

    const response = await load(partnerId);

    expect(response.status).toBe(201);
    const after = await templates(tenantId);
    const added = after.filter((row) => !before.some((old) => old.id === row.id));
    expect(after.filter((row) => before.some((old) => old.id === row.id))).toEqual(before);
    expect(added).toHaveLength(CATALOG_SIZE - 1);
    expect(added.map((row) => row.code)).toContain('EXPENSE_REMINDER');
    expect(added.map((row) => row.code)).not.toContain('EXPENSE_REQUEST');
    expect(added.every((row) => row.isActive && row.isSystem)).toBe(true);
    expect(response.body).toEqual({
      success: true,
      added: added.map(({ code, name }) => ({ code, name })),
      keptCount: 1,
      message: '13 eksik şablon eklendi. Mevcut şablonlar değiştirilmedi.',
    });
    expect(await audits(tenantId)).toEqual([{
      action: 'MESSAGE_TEMPLATE_DEFAULTS_LOADED', userId: partnerId,
      metadata: { addedCodes: added.map((row) => row.code), keptCodes: ['EXPENSE_REQUEST'] },
    }]);
  });

  it('yükleme tekrar çalışınca hiçbir şablon eklenmez, değişmez; ikinci yükleme de denetime yazılır', async () => {
    const { tenantId, partnerId } = await createOffice('tekrar');
    await load(partnerId);
    const before = await templates(tenantId);

    const response = await load(partnerId);

    expect(response.body).toEqual({
      success: true, added: [], keptCount: CATALOG_SIZE, message: 'Eksik şablon yok. Mevcut şablonlar değiştirilmedi.',
    });
    expect(await templates(tenantId)).toEqual(before);
    const log = await audits(tenantId);
    expect(log).toHaveLength(2);
    expect(log[1]).toMatchObject({ userId: partnerId, metadata: { addedCodes: [] } });
  });

  it('aynı anda gelen iki yüklemede her eksik şablon bir kez eklenir ve yalnız bir yanıtta görünür', async () => {
    const { tenantId, partnerId } = await createOffice('yaris');

    const responses = await Promise.all([load(partnerId), load(partnerId)]);

    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const reported = responses.flatMap((response) => response.body.added.map((row: { code: string }) => row.code));
    expect(reported).toHaveLength(CATALOG_SIZE - 1);
    expect(new Set(reported).size).toBe(CATALOG_SIZE - 1);
    expect(await templates(tenantId)).toHaveLength(CATALOG_SIZE + 1);
  });

  it('denetim kaydı yazılamazsa şablon da eklenmez', async () => {
    const { tenantId, partnerId } = await createOffice('denetim');
    const before = await templates(tenantId);
    const fault = jest.spyOn(audit, 'logInTransaction').mockRejectedValueOnce(new Error('sentetik denetim hatası'));

    const response = await load(partnerId);

    fault.mockRestore();
    expect(response.status).toBe(500);
    expect(await templates(tenantId)).toEqual(before);
    expect(await audits(tenantId)).toEqual([]);
  });

  it('yetkisiz avukat yükleyemez; başka büronun şablonlarına ve denetimine dokunulmaz', async () => {
    const own = await createOffice('kendi');
    const other = await createOffice('oteki');
    const otherBefore = await templates(other.tenantId);

    const refused = await load(own.plainId);

    expect(refused.status).toBe(403);
    expect(await templates(own.tenantId)).toHaveLength(2);
    expect(await audits(own.tenantId)).toEqual([]);

    expect((await load(own.partnerId)).status).toBe(201);
    expect(await templates(other.tenantId)).toEqual(otherBefore);
    expect(await audits(other.tenantId)).toEqual([]);
  });
});
