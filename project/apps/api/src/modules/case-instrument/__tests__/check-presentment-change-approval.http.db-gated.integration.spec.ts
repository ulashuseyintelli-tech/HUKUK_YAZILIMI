jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in this spec'); } }));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { OfficeApprovalExecutionStatus, OfficeApprovalStatus, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance, revokeClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { CaseInstrumentModule } from '../case-instrument.module';

/**
 * S32 (ibraz kısmı): yazılmış çek ibraz gününün değişikliği gerekçeli, denetlenebilir ve ikinci onaylıdır.
 * Gerçek HTTP + gerçek onay servisi + tek kullanımlık PostgreSQL. Kişi, tarih ve tutarlar sentetik.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('PRESENTMENT-CHANGE DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const SERH = 'Sentetik banka şerhi';
const DEGISIKLIK = { presentmentDate: '2026-01-20', sourceReference: 'Sentetik düzeltilmiş şerh', changeReason: 'Sentetik gerekçe: gün yanlış okunmuş' };

class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) }, include: { tenant: true } });
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeDb('S32 — çek ibraz günü değişikliği ikinci onaylıdır (HTTP + gerçek onay + PostgreSQL)', () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ibraz-degisiklik-${suffix}`;
  let clientId: string;
  let talepEden: string;
  let onayci: string;
  let sira = 0;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), CaseInstrumentModule] })
      .overrideGuard(JwtAuthGuard).useValue(new DbUserIdentityGuard(() => db)).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    approvals = app.get(OfficeApprovalService);
    await db.tenant.create({ data: { id: tenantId, name: 'Sentetik büro', slug: tenantId } });
    const office = await db.office.create({ data: { tenantId, name: 'Sentetik büro' } });
    const kisi = async (key: string, role: 'USER' | 'ADMIN', rank: 'AUTHORIZED' | 'PARTNER') => {
      const user = await db.user.create({ data: { tenantId, email: `ibraz-${key}-${suffix}@example.test`, name: 'Sentetik', surname: key, role } });
      await db.lawyer.create({ data: { tenantId, officeId: office.id, userId: user.id, name: 'Sentetik', surname: key, lawyerRank: rank, tckn: syntheticTckn(++sira) } });
      return user.id;
    };
    talepEden = await kisi('Talep', 'USER', 'AUTHORIZED');
    onayci = await kisi('Onayci', 'ADMIN', 'PARTNER');
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', name: `Sentetik müvekkil ${suffix}` } })).id;
    for (const id of [talepEden, onayci]) await grantClientFinance(db, tenantId, id, clientId);
    await appointFinanceManager(db, tenantId, onayci);
    await appointSecondFinanceApprover(db, tenantId, talepEden);
  });

  afterAll(async () => {
    await app?.close();
    await db.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await db.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await db.$disconnect();
  });

  const http = (method: 'put' | 'delete', path: string, body: object = {}) => request(app.getHttpServer())[method](path).set('x-test-user-id', talepEden).send(body);
  const yaz = (id: string, body: object) => http('put', `/case-instruments/${id}/presentment-day`, body);
  const oku = async (id: string) => {
    const row = await db.caseInstrument.findUniqueOrThrow({ where: { id } });
    return [row.presentmentDate?.toISOString().slice(0, 10) ?? null, row.presentmentDateSource];
  };
  const kayitlar = async (id: string) => (await db.auditLog.findMany({ where: { tenantId, entityId: id }, orderBy: { createdAt: 'asc' } })).map((k) => [k.action, k.userId, k.metadata]);

  async function cek(gun: string | null, dayanak: string | null = SERH) {
    const no = `IBR-${++sira}-${suffix}`;
    const dosya = await db.case.create({ data: { tenantId, fileNumber: no, clientId, type: 'CHECK', currency: 'TRY', caseDate: day('2026-02-01') } as never });
    const row = await db.caseInstrument.create({ data: { tenantId, caseId: dosya.id, instrumentType: 'CEK', serialNo: no, amount: 777.43, issueDate: day('2026-01-05'), presentmentDate: gun && day(gun), presentmentDateSource: gun && dayanak } as never });
    return { caseId: dosya.id, id: row.id, no };
  }

  it('ilk yazım ve kayıtlı güne dayanak eklenmesi hemen uygulanır; değişiklik gerekçesiz kabul edilmez', async () => {
    const yeni = await cek(null);
    expect((await yaz(yeni.id, { presentmentDate: '2026-01-10', sourceReference: SERH })).body).toMatchObject({ applied: true, presentmentDateSource: SERH });
    const eski = await cek('2026-01-10', null);
    expect((await yaz(eski.id, { presentmentDate: '2026-01-10', sourceReference: SERH })).status).toBe(200);
    expect(await oku(eski.id)).toEqual(['2026-01-10', SERH]);
    const res = await yaz(eski.id, { ...DEGISIKLIK, changeReason: undefined });
    expect([res.status, res.body.code]).toEqual([400, 'IBRAZ_GUNU_GEREKCE_GEREKLI']);
    expect((await yaz(eski.id, { ...DEGISIKLIK, changeReason: ' a ' })).status).toBe(400);
    expect(await oku(eski.id)).toEqual(['2026-01-10', SERH]);
    expect(await db.officeApprovalRequest.count({ where: { tenantId, targetRef: { in: [yeni.caseId, eski.caseId] } } })).toBe(0);
  });

  it('değişiklik onaya gider: kayıt değişmez, talep eden onaylayamaz, ikinci kişi onaylayınca yazılır ve iz kalır', async () => {
    const c = await cek('2026-01-10');
    const res = await yaz(c.id, DEGISIKLIK);
    expect([res.status, res.body.applied, res.body.approvalRequired]).toEqual([202, false, true]);
    expect(await oku(c.id)).toEqual(['2026-01-10', SERH]);
    const id = res.body.approvalRequestId as string;
    expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
      actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE', targetType: 'CLAIM_ITEM_CASE', targetRef: c.caseId, requesterUserId: talepEden,
      savedIntent: {
        version: 'CHECK_PRESENTMENT_DAY_V1', caseId: c.caseId, instrumentId: c.id, serialNo: c.no, reason: DEGISIKLIK.changeReason,
        before: { presentmentDate: '2026-01-10', sourceReference: SERH }, after: { presentmentDate: '2026-01-20', sourceReference: DEGISIKLIK.sourceReference },
      },
    });
    // Aynı istek aynı talebi döndürür; farklı istek bekleyen talebi ezmez
    expect((await yaz(c.id, DEGISIKLIK)).body.approvalRequestId).toBe(id);
    const baska = await yaz(c.id, { ...DEGISIKLIK, presentmentDate: '2026-01-21' });
    expect([baska.status, baska.body.code]).toEqual([409, 'IBRAZ_GUNU_BEKLEYEN_TALEP']);

    await expect(approvals.approve(id, talepEden)).rejects.toBeDefined();
    expect(await oku(c.id)).toEqual(['2026-01-10', SERH]);
    expect(await approvals.approve(id, onayci)).toMatchObject({ status: OfficeApprovalStatus.APPROVED });
    expect(await oku(c.id)).toEqual(['2026-01-20', DEGISIKLIK.sourceReference]);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })).executionStatus).toBe(OfficeApprovalExecutionStatus.SUCCEEDED);
    expect(await kayitlar(c.id)).toEqual([
      ['CHECK_PRESENTMENT_DAY_CHANGE_REQUESTED', talepEden, { caseId: c.caseId, oncekiGun: '2026-01-10', yeniGun: '2026-01-20', dayanak: DEGISIKLIK.sourceReference, gerekce: DEGISIKLIK.changeReason, onayTalebi: id }],
      ['CHECK_PRESENTMENT_DAY_SET', talepEden, { caseId: c.caseId, oncekiGun: '2026-01-10', oncekiDayanak: SERH, yeniGun: '2026-01-20', dayanak: DEGISIKLIK.sourceReference, gerekce: DEGISIKLIK.changeReason, onayTalebi: id, onaylayan: onayci }],
    ]);
  });

  it('ret gün yazmaz; talepten sonra kayıt değiştiyse onay uygulanmaz ve talep bekler kalır', async () => {
    const reddedilen = await cek('2026-01-10');
    await approvals.reject((await yaz(reddedilen.id, DEGISIKLIK)).body.approvalRequestId, onayci, 'Sentetik ret gerekçesi');
    expect(await oku(reddedilen.id)).toEqual(['2026-01-10', SERH]);
    const c = await cek('2026-01-10');
    const id = (await yaz(c.id, DEGISIKLIK)).body.approvalRequestId as string;
    expect((await yaz(c.id, { presentmentDate: '2026-01-10', sourceReference: 'Sentetik ikinci dayanak' })).status).toBe(200);
    await expect(approvals.approve(id, onayci)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'IBRAZ_GUNU_DEGISMIS' }) });
    expect(await oku(c.id)).toEqual(['2026-01-10', 'Sentetik ikinci dayanak']);
    expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe(OfficeApprovalStatus.PENDING_APPROVAL);
  });

  it('mali izni olmayan ikinci kişi onaylayamaz', async () => {
    const c = await cek('2026-01-10');
    const id = (await yaz(c.id, DEGISIKLIK)).body.approvalRequestId as string;
    await db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    await appointFinanceManager(db, tenantId, talepEden);
    await revokeClientFinance(db, tenantId, onayci, clientId);
    try {
      await expect(approvals.approve(id, onayci)).rejects.toBeDefined();
      expect(await oku(c.id)).toEqual(['2026-01-10', SERH]);
    } finally {
      await appointFinanceManager(db, tenantId, onayci);
      await grantClientFinance(db, tenantId, onayci, clientId);
    }
  });

  it('onay dolanılamaz: günü yazılı ve kaleme bağlı çek silinmez, evrak türü değişmez; kalemsiz kayıt silinebilir', async () => {
    const c = await cek('2026-01-10');
    await db.claimItem.create({ data: { tenantId, caseId: c.caseId, itemType: 'PRINCIPAL', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: 'TRY', description: 'Sentetik çek', status: 'ACTIVE', instrumentId: c.id } as never });
    const silme = await http('delete', `/case-instruments/${c.id}`);
    expect([silme.status, silme.body.code]).toEqual([409, 'IBRAZ_GUNU_YAZILI_CEK_SILINEMEZ']);
    const tur = await http('put', `/case-instruments/${c.id}`, { instrumentType: 'SENET' });
    expect([tur.status, tur.body.code]).toEqual([400, 'IBRAZ_GUNU_YAZILI_CEK_TURU']);
    expect(await oku(c.id)).toEqual(['2026-01-10', SERH]);
    const kalemsiz = await cek('2026-01-10');
    expect((await http('delete', `/case-instruments/${kalemsiz.id}`)).status).toBe(200);
  });
});
