/**
 * F08 R03 (§3.5 / §7.4) — BILGI TALEBI PENCERESI: VARSAYILAN ALICI OKUMASI (gercek HTTP + gercek
 * PostgreSQL, sentetik veri).
 *
 * Talep penceresi alici alanini duz `Client.email` alanindan dolduruyordu; sunucu ise acik alici
 * verilmediginde kanonik cozumleyiciyi kullanir (birincil e-posta satiri -> uygun e-posta satiri ->
 * muvekkil e-postasi). Bu okuma pencereye sunucunun SECECEGI adresi verir.
 *
 * Olculen kurallar:
 *   - Okumanin dondurdugu adres, acik alici verilmeden yapilan gonderimin kullandigi adresle AYNIDIR.
 *   - Yetki gonderimle AYNIDIR (ADMIN ya da yukseltilmis yetki + 1b nesne kapsami + dosyada aktif
 *     muvekkil). Gonderemeyen aktor adresi OKUYAMAZ; ret yanitinda adres yoktur.
 *   - Okuma yan etki uretmez: e-posta, talep kaydi ve denetim kaydi olusmaz.
 *
 * Kimlik taklidi gercek veritabani kullanicisini cozer; JWT kriptografisi ve ayri P3 dosya gorunum
 * kapisi olculmez (ikincisi atlanir: servis kapisinin kendisi reddetmelidir). Ofis onay yeterliligi
 * ve e-posta saglayicisi TAKLITTIR: gercek aliciya e-posta gitmez.
 */
import { Test } from '@nestjs/testing';
import { ForbiddenException, ValidationPipe, type INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request = require('supertest');
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseViewScopeGuard } from '../../case/case-view-scope.guard';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { AddressDiscoveryController } from '../address-discovery.controller';
import { AddressDiscoveryService } from '../address-discovery.service';
import { ClientInfoRequestService } from '../client-info-request.service';
import { ConfidenceScoreService } from '../confidence-score.service';
import { CrossFileService } from '../cross-file.service';
import { UyapQueryService } from '../uyap-query.service';
import { InstitutionLetterService } from '../institution-letter.service';

const databaseUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !databaseUrl) throw new Error('INFO_REQUEST_DEFAULT_RECIPIENT_TEST_DATABASE_REQUIRED');
const describeDb = databaseUrl ? describe : describe.skip;

describeDb('F08 bilgi talebi varsayilan alici okumasi (HTTP + gercek PostgreSQL)', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
  const s = randomUUID().slice(0, 8);
  const tenant = `f08dr-t-${s}`, foreignTenant = `f08dr-o-${s}`;
  const caseId = `f08dr-case-${s}`, otherCase = `f08dr-case2-${s}`;
  // Muvekkiller: her biri ayri bir alici durumunu tasir.
  const primaryRow = `f08dr-c-primary-${s}`; // duz e-posta + ondan FARKLI birincil satir
  const rowOnly = `f08dr-c-rowonly-${s}`; // duz e-posta bos, yalniz (birincil olmayan) satirlar
  const flatOnly = `f08dr-c-flat-${s}`; // yalniz duz e-posta
  const noEmail = `f08dr-c-none-${s}`; // hicbir e-posta yok
  const passive = `f08dr-c-passive-${s}`; // dosyada CaseClient, pasif
  const unlinked = `f08dr-c-unlinked-${s}`; // ayni buroda aktif, bu dosyada CaseClient DEGIL
  const admin = `f08dr-admin-${s}`, ordinary = `f08dr-user-${s}`, elevated = `f08dr-elev-${s}`;
  const viewer = `f08dr-viewer-${s}`, outsider = `f08dr-outsider-${s}`, foreign = `f08dr-foreign-${s}`;
  const addr = (label: string) => `${label}-${s}@example.test`;
  let http: INestApplication;
  const email = { send: jest.fn(async () => ({ success: true, messageId: 'sentetik', deliveryOutcome: 'ACCEPTED' })) };
  const approval = { isApproverEligible: jest.fn(async (id: string) => id === elevated) };
  const audit = new AuditService(prisma as unknown as PrismaService);
  const service = new ClientInfoRequestService(prisma as unknown as PrismaService, email as any, audit, approval as any, {} as any);

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.tenant.createMany({ data: [tenant, foreignTenant].map(id => ({ id, name: id, slug: id })) });
    const clients: Array<[string, string | null, boolean]> = [
      [primaryRow, addr('duz'), true], [rowOnly, null, true], [flatOnly, addr('yalniz-duz'), true],
      [noEmail, null, true], [passive, addr('pasif'), false], [unlinked, addr('bagsiz'), true],
    ];
    for (const [id, flat, isActive] of clients) {
      await prisma.client.create({ data: { id, tenantId: tenant, type: 'PERSON', displayName: 'Sentetik Müvekkil', email: flat, isActive } });
    }
    const t0 = Date.now() - 60_000;
    await prisma.clientContact.createMany({ data: [
      // Birincil satir EN YENI satirdir: secim olusturma sirasina degil birincil isaretine bakar.
      { clientId: primaryRow, type: 'EMAIL', value: addr('ikincil'), isPrimary: false, createdAt: new Date(t0) },
      { clientId: primaryRow, type: 'EMAIL', value: addr('birincil'), isPrimary: true, createdAt: new Date(t0 + 2000) },
      { clientId: primaryRow, type: 'MOBILE', value: '0000000000', isPrimary: true, createdAt: new Date(t0 - 1000) },
      // Birincil satir yok: en eski e-posta satiri secilir.
      { clientId: rowOnly, type: 'EMAIL', value: addr('yeni-satir'), isPrimary: false, createdAt: new Date(t0 + 2000) },
      { clientId: rowOnly, type: 'EMAIL', value: addr('eski-satir'), isPrimary: false, createdAt: new Date(t0) },
    ] });
    for (const id of [caseId, otherCase]) await prisma.case.create({ data: { id, tenantId: tenant, fileNumber: id, type: 'GENERAL_EXECUTION' } });
    await prisma.caseClient.createMany({ data: [
      ...[primaryRow, rowOnly, flatOnly, noEmail, passive].map(clientId => ({ caseId, clientId })),
      { caseId: otherCase, clientId: unlinked },
    ] });
    for (const id of [admin, ordinary, elevated, viewer, outsider, foreign]) {
      await prisma.user.create({ data: { id, tenantId: id === foreign ? foreignTenant : tenant,
        email: `${id}@example.test`, name: 'Sentetik', surname: id,
        role: [admin, outsider, foreign].includes(id) ? 'ADMIN' : id === viewer ? 'VIEWER' : 'USER' } });
      if (![viewer, foreign].includes(id)) {
        const lawyer = await prisma.lawyer.create({ data: { tenantId: tenant, userId: id, name: 'Sentetik', surname: id,
          lawyerRank: id === elevated ? 'PARTNER' : 'LAWYER', isActive: true } });
        // `outsider` ayni buroda ADMIN'dir ama bu dosyada gorevi yoktur.
        if (id !== outsider) await prisma.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
      }
    }
    const builder = Test.createTestingModule({ controllers: [AddressDiscoveryController], providers: [
      { provide: PrismaService, useValue: prisma }, { provide: ClientInfoRequestService, useValue: service },
      ...[AddressDiscoveryService, ConfidenceScoreService, CrossFileService, UyapQueryService, InstitutionLetterService, CaseViewScopeService]
        .map(provide => ({ provide, useValue: {} })),
    ] }).overrideGuard(JwtAuthGuard).useValue({ canActivate: async (context: any) => {
      const req = context.switchToHttp().getRequest(), id = req.headers['x-test-user'];
      const actor = typeof id === 'string' ? await prisma.user.findUnique({ where: { id } }) : null;
      if (!actor?.isActive) throw new ForbiddenException();
      req.user = actor; return true;
    } }).overrideGuard(CaseViewScopeGuard).useValue({ canActivate: () => true });
    http = (await builder.compile()).createNestApplication();
    http.useLogger(false);
    http.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await http.init();
  });

  beforeEach(() => { email.send.mockClear(); approval.isApproverEligible.mockClear(); });

  const cleanRows = async () => {
    await prisma.auditLog.deleteMany({ where: { tenantId: tenant } });
    await prisma.addressAuditLog.deleteMany({ where: { tenantId: tenant } }).catch(() => undefined);
    await prisma.clientNotification.deleteMany({ where: { tenantId: tenant } }).catch(() => undefined);
    await prisma.clientInfoRequest.deleteMany({ where: { tenantId: tenant } });
  };
  afterEach(cleanRows);

  afterAll(async () => {
    await http?.close();
    await cleanRows();
    await prisma.caseLawyer.deleteMany({ where: { caseId: { in: [caseId, otherCase] } } });
    await prisma.caseClient.deleteMany({ where: { caseId: { in: [caseId, otherCase] } } });
    await prisma.case.deleteMany({ where: { tenantId: tenant } });
    await prisma.client.deleteMany({ where: { tenantId: tenant } });
    await prisma.lawyer.deleteMany({ where: { tenantId: tenant } });
    await prisma.user.deleteMany({ where: { tenantId: { in: [tenant, foreignTenant] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [tenant, foreignTenant] } } });
    await prisma.$disconnect();
  });

  const read = (actor: string, clientId?: string, targetCase = caseId) =>
    request(http.getHttpServer())
      .get(`/address-discovery/client-info-request/case/${targetCase}/default-recipient${clientId === undefined ? '' : `?clientId=${clientId}`}`)
      .set('x-test-user', actor);

  /** Okuma hicbir is kaydi ya da dis gonderim uretmez. */
  async function expectNoSideEffects() {
    expect(email.send).not.toHaveBeenCalled();
    expect(await prisma.clientInfoRequest.count({ where: { tenantId: tenant } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { tenantId: tenant } })).toBe(0);
  }

  /** Ret yanitinda hicbir muvekkil adresi bulunmaz. */
  function expectNoAddress(body: unknown) {
    const text = JSON.stringify(body ?? {});
    expect(text).not.toContain('@example.test');
    expect(text).not.toContain('emailTo');
  }

  it.each([
    ['birincil satir duz e-postadan FARKLI -> birincil satir', primaryRow, addr('birincil')],
    ['duz e-posta bos, birincil satir yok -> en eski e-posta satiri', rowOnly, addr('eski-satir')],
    ['yalniz duz e-posta -> duz e-posta', flatOnly, addr('yalniz-duz')],
  ])('%s; acik alicisiz gonderim AYNI adresi kullanir', async (_label, clientId, expected) => {
    const result = await read(admin, clientId).expect(200);
    expect(result.body).toEqual({ emailTo: expected });
    await expectNoSideEffects();

    const created = await request(http.getHttpServer()).post('/address-discovery/client-info-request')
      .set('x-test-user', admin).send({ caseId, clientId }).expect(201);
    expect(email.send).toHaveBeenCalledTimes(1);
    expect((email.send.mock.calls[0] as any[])[0].to).toBe(expected);
    expect(created.body.emailTo).toBe(expected);
  });

  it('yukseltilmis yetkili USER da okur (gonderim esigiyle ayni)', async () => {
    const result = await read(elevated, primaryRow).expect(200);
    expect(result.body).toEqual({ emailTo: addr('birincil') });
    await expectNoSideEffects();
  });

  it('kayitli e-posta yok -> emailTo null (adres uydurulmaz)', async () => {
    const result = await read(admin, noEmail).expect(200);
    expect(result.body).toEqual({ emailTo: null });
    await expectNoSideEffects();
  });

  it.each([
    ['gonderim yetkisi olmayan USER', ordinary, 403],
    ['VIEWER', viewer, 403],
    ['ayni buroda, dosyada gorevi olmayan ADMIN', outsider, 404],
    ['baska buronun ADMIN kullanicisi', foreign, 404],
  ])('%s adresi OKUYAMAZ', async (_label, actor, status) => {
    const result = await read(actor, primaryRow).expect(status);
    expectNoAddress(result.body);
    await expectNoSideEffects();
  });

  it('pasif muvekkil -> gonderimle ayni ret (409), adres donmez', async () => {
    const result = await read(admin, passive).expect(409);
    expect(result.body.reasonCode).toBe('CLIENT_INFO_REQUEST_CLIENT_INACTIVE');
    expectNoAddress(result.body);
    await expectNoSideEffects();
  });

  it('muvekkil bu dosyada CaseClient degil -> 404, adres donmez', async () => {
    const result = await read(admin, unlinked).expect(404);
    expectNoAddress(result.body);
    await expectNoSideEffects();
  });

  it('muvekkil kimligi verilmezse -> 400', async () => {
    const result = await read(admin).expect(400);
    expectNoAddress(result.body);
    await expectNoSideEffects();
  });
});
