/**
 * F08 R03 PR-3 — ONAY KAYDI + FORM BAGLANTISI: PASIF MUVEKKIL, KOPMUS ILISKI, KONU BAGI
 * (gercek PostgreSQL, sentetik veri; e-posta dagiticisi TAKLITTIR, gercek aliciya e-posta gitmez).
 *
 * Olculen kurallar (paket §3.1, §3.2, §3.15):
 *   - Onay kaydi olusturma / gonderme / karar: pasif muvekkilde 4xx; kayit, olay ve e-posta olusmaz.
 *   - Konu masraf talebi ise AYNI dosyaya ve muvekkile ait olmalidir; etiketteki para birimi talepten gelir.
 *   - Eski form baglantisi ucu: pasif muvekkilde baglanti uretilmez.
 *   - Herkese acik form: muvekkil pasiflesmis ya da dosya iliskisi kalkmissa form ve gonderim neden
 *     ayrimi yapmayan ayni "gecersiz baglanti" yanitini doner; sayac artmaz, baglanti durumu degismez
 *     (toplu iptal yazilmaz).
 */
import { createHash, randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';

import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { NotificationDispatcherService } from '../../client-notification/notification-dispatcher.service';
import { OfficeService } from '../../office/office.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { ClientIntakePublicService } from '../../client-intake-public/client-intake-public.service';
import { ClientApprovalService } from '../client-approval.service';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('F08_PR3_APPROVAL_INTAKE_ACTIVE_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const GENERIC_INVALID = 'Bağlantı geçersiz veya süresi dolmuş.';

dbDescribe('F08 PR-3 onay kaydi + form baglantisi: pasif muvekkil, kopmus iliski, konu bagi (gercek PostgreSQL)', () => {
  jest.setTimeout(120_000);

  let db: PrismaService;
  let approvals: ClientApprovalService;
  let links: ClientIntakeLinkService;
  let publicIntake: ClientIntakePublicService;
  const dispatcher = { dispatch: jest.fn<any, any[]>(async () => ({ status: 'sent' })) };
  const office = { getOfficeIdentity: jest.fn<any, any[]>(async () => ({ name: 'Sentetik Buro' })) };
  const audit = { log: jest.fn(async () => undefined), logInTransaction: jest.fn(async () => undefined) };

  let tenant: string;
  let foreignTenant: string;
  let caseId: string;
  let otherCaseId: string;
  let clientId: string; // dosyada CaseClient, aktif
  let otherClientId: string; // ayni dosyada ikinci CaseClient
  let actorId: string; // dosyanin avukati

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    await db.$connect();
    const module = await Test.createTestingModule({
      providers: [
        ClientApprovalService,
        ClientIntakeLinkService,
        ClientIntakePublicService,
        { provide: PrismaService, useValue: db },
        { provide: NotificationDispatcherService, useValue: dispatcher },
        { provide: OfficeService, useValue: office },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    approvals = module.get(ClientApprovalService);
    links = module.get(ClientIntakeLinkService);
    publicIntake = module.get(ClientIntakePublicService);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    dispatcher.dispatch.mockClear();
    office.getOfficeIdentity.mockClear();
    tenant = `f08p3-test-${randomUUID()}`;
    foreignTenant = `f08p3-foreign-test-${randomUUID()}`;
    for (const id of [tenant, foreignTenant]) {
      await db.tenant.create({ data: { id, slug: id, name: 'Sentetik F08 PR-3' } });
    }
    clientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik Aktif', email: 'aktif@test.invalid' } })).id;
    otherClientId = (await db.client.create({ data: { tenantId: tenant, type: 'PERSON', name: 'Sentetik Ikinci' } })).id;
    caseId = (await db.case.create({ data: { tenantId: tenant, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    otherCaseId = (await db.case.create({ data: { tenantId: tenant, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } })).id;
    await db.caseClient.createMany({
      data: [
        { caseId, clientId },
        { caseId, clientId: otherClientId },
        { caseId: otherCaseId, clientId },
      ],
    });
    const user = await db.user.create({
      data: { tenantId: tenant, email: `${randomUUID()}@test.invalid`, role: 'USER', name: 'Sentetik', surname: 'Avukat' },
    });
    actorId = user.id;
    const lawyer = await db.lawyer.create({
      data: { tenantId: tenant, userId: user.id, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'PARTNER' },
    });
    await db.caseLawyer.createMany({ data: [{ caseId, lawyerId: lawyer.id }, { caseId: otherCaseId, lawyerId: lawyer.id }] });
  });

  afterEach(async () => {
    const tenants = [tenant, foreignTenant];
    await db.clientIntakeField.deleteMany({ where: { submission: { tenantId: { in: tenants } } } });
    await db.clientIntakeSubmission.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.clientIntakeLink.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.clientApprovalEvent.deleteMany({ where: { approvalRequest: { tenantId: { in: tenants } } } });
    await db.clientApprovalRequest.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.expenseRequest.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
    await db.caseClient.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
    await db.case.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.lawyer.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.client.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
  });

  const deactivate = () => db.client.update({ where: { id: clientId }, data: { isActive: false } });
  const expense = (data: { tenantId?: string; caseId?: string; clientId?: string; currency?: string }) =>
    db.expenseRequest.create({
      data: {
        tenantId: data.tenantId ?? tenant,
        caseId: data.caseId ?? caseId,
        clientId: data.clientId ?? clientId,
        totalAmount: 250,
        currency: data.currency ?? 'TRY',
        createdById: actorId,
      },
      select: { id: true },
    });
  const approvalCount = () => db.clientApprovalRequest.count({ where: { tenantId: tenant } });

  describe('onay kaydi olusturma', () => {
    it('OLUMLU: aktif muvekkil + ayni dosyanin masraf talebi -> DRAFT; etikette talebin para birimi', async () => {
      const er = await expense({ currency: 'EUR' });
      const created = await approvals.create(tenant, caseId, actorId, {
        clientId, subjectType: 'EXPENSE_REQUEST' as any, subjectId: er.id,
      });
      expect(created.status).toBe('DRAFT');
      expect(created.subjectLabel).toContain('250 EUR');
      expect(created.subjectLabel).not.toContain('TRY');
      expect(await db.clientApprovalEvent.count({ where: { approvalRequestId: created.id } })).toBe(1);
    });

    it('pasif muvekkil -> 409; kayit 0, olay 0, e-posta 0', async () => {
      await deactivate();
      await expect(
        approvals.create(tenant, caseId, actorId, { clientId, subjectType: 'OTHER' as any }),
      ).rejects.toMatchObject({ status: 409, response: { reasonCode: 'CLIENT_APPROVAL_CLIENT_INACTIVE' } });
      expect(await approvalCount()).toBe(0);
      expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('masraf talebi BASKA dosyaya / BASKA muvekkile / BASKA buroya ait -> 404; kayit 0', async () => {
      const otherCase = await expense({ caseId: otherCaseId });
      const otherClient = await expense({ clientId: otherClientId });
      const fClient = await db.client.create({ data: { tenantId: foreignTenant, type: 'PERSON', name: 'Sentetik Yabanci' } });
      const fCase = await db.case.create({ data: { tenantId: foreignTenant, type: 'GENERAL_EXECUTION', fileNumber: randomUUID() } });
      const foreign = await expense({ tenantId: foreignTenant, caseId: fCase.id, clientId: fClient.id });
      for (const subjectId of [otherCase.id, otherClient.id, foreign.id, 'olmayan-kimlik']) {
        await expect(
          approvals.create(tenant, caseId, actorId, { clientId, subjectType: 'EXPENSE_REQUEST' as any, subjectId }),
        ).rejects.toMatchObject({ status: 404 });
      }
      expect(await approvalCount()).toBe(0);
    });
  });

  describe('onay kaydi gonderme / karar', () => {
    const draft = async () =>
      (await approvals.create(tenant, caseId, actorId, { clientId, subjectType: 'OTHER' as any })).id;

    it('OLUMLU: aktif muvekkilde gonder -> SENT, karar -> APPROVED', async () => {
      const id = await draft();
      expect((await approvals.send(tenant, id, actorId)).status).toBe('SENT');
      expect((await approvals.decision(tenant, id, actorId, { decision: 'APPROVE' as any })).status).toBe('APPROVED');
    });

    it('gonder: muvekkil sonradan pasif -> 409; durum DRAFT kalir, yeni olay ve e-posta yok', async () => {
      const id = await draft();
      await deactivate();
      await expect(approvals.send(tenant, id, actorId)).rejects.toMatchObject({
        status: 409, response: { reasonCode: 'CLIENT_APPROVAL_CLIENT_INACTIVE' },
      });
      const row = await db.clientApprovalRequest.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe('DRAFT');
      expect(row.sentAt).toBeNull();
      expect(await db.clientApprovalEvent.count({ where: { approvalRequestId: id } })).toBe(1);
      expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('karar: muvekkil sonradan pasif -> 409; durum SENT kalir, karar alanlari bos, sonuc e-postasi yok', async () => {
      const id = await draft();
      await approvals.send(tenant, id, actorId);
      dispatcher.dispatch.mockClear();
      await deactivate();
      await expect(
        approvals.decision(tenant, id, actorId, { decision: 'REJECT' as any, note: 'sentetik' }),
      ).rejects.toMatchObject({ status: 409, response: { reasonCode: 'CLIENT_APPROVAL_CLIENT_INACTIVE' } });
      const row = await db.clientApprovalRequest.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe('SENT');
      expect(row.decision).toBeNull();
      expect(row.decidedAt).toBeNull();
      expect(await db.clientApprovalEvent.count({ where: { approvalRequestId: id } })).toBe(2);
      expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('iptal: pasif muvekkilde de ACIK kalir (kayit kapatilabilir)', async () => {
      const id = await draft();
      await deactivate();
      expect((await approvals.cancel(tenant, id, actorId)).status).toBe('CANCELLED');
    });

    it('sure dolumu: pasif muvekkilde de ACIK kalir (aktiflik yalniz gonder ve kararda aranir)', async () => {
      const id = await draft();
      await approvals.send(tenant, id, actorId);
      await deactivate();
      expect((await approvals.expire(tenant, id, actorId)).status).toBe('EXPIRED');
    });

    it('ayni islem: aktiflik okumasi muvekkil satirini tutar; eszamanli pasiflestirme gonderimin bitmesini bekler', async () => {
      const id = await draft();
      const other = new PrismaService({ datasources: { db: { url } } });
      await other.$connect();
      try {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let locked!: () => void;
        const lockTaken = new Promise<void>(resolve => { locked = resolve; });
        // Gonderim isleminin kullandigi AYNI satir kilidi (FOR SHARE) ikinci baglantida tutulur.
        const holder = other.$transaction(async tx => {
          await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${clientId} FOR SHARE`;
          locked();
          await held;
        });
        await lockTaken;
        let done = false;
        const passivate = db.client.update({ where: { id: clientId }, data: { isActive: false } }).then(() => { done = true; });
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(done).toBe(false); // paylasimli satir kilidi pasiflestirmeyi bekletir
        release();
        await holder;
        await passivate;
        expect(done).toBe(true);
        await expect(approvals.send(tenant, id, actorId)).rejects.toMatchObject({ status: 409 });
      } finally {
        await other.$disconnect();
      }
    });
  });

  describe('eski form baglantisi ucu', () => {
    const linkDto = () => ({ clientId, scope: ['ADDRESS'] as any });

    it('OLUMLU: aktif muvekkilde baglanti uretilir', async () => {
      const result: any = await links.create(tenant, caseId, actorId, linkDto() as any);
      expect(result.link.status).toBe('ACTIVE');
      expect(await db.clientIntakeLink.count({ where: { tenantId: tenant } })).toBe(1);
    });

    it('pasif muvekkil -> 4xx; baglanti 0, e-posta 0', async () => {
      await deactivate();
      await expect(links.create(tenant, caseId, actorId, linkDto() as any)).rejects.toMatchObject({ status: 404 });
      expect(await db.clientIntakeLink.count({ where: { tenantId: tenant } })).toBe(0);
      expect(dispatcher.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('herkese acik form (kullanim aninda denetim)', () => {
    const TOKEN = `sentetik-${randomUUID()}`;
    const fields = { fields: [{ category: 'ADDRESS' as any, value: 'Sentetik Sokak 1' }] };
    let linkId: string;

    beforeEach(async () => {
      linkId = (
        await db.clientIntakeLink.create({
          data: {
            tenantId: tenant, caseId, clientId,
            tokenHash: createHash('sha256').update(TOKEN).digest('hex'),
            scope: ['ADDRESS'], maxUses: 2, createdById: actorId,
          },
          select: { id: true },
        })
      ).id;
    });

    const expectGenericInvalid = async () => {
      await expect(publicIntake.getForm(TOKEN)).rejects.toMatchObject({ response: { statusCode: 404, message: GENERIC_INVALID } });
      await expect(publicIntake.submit(TOKEN, fields, '203.0.113.7', 'ua')).rejects.toMatchObject({
        response: { statusCode: 404, message: GENERIC_INVALID },
      });
      const link = await db.clientIntakeLink.findUniqueOrThrow({ where: { id: linkId } });
      // Sayac artmaz, gonderim olusmaz, baglanti durumu DEGISMEZ (toplu iptal yazilmaz).
      expect(link.useCount).toBe(0);
      expect(link.status).toBe('ACTIVE');
      expect(await db.clientIntakeSubmission.count({ where: { intakeLinkId: linkId } })).toBe(0);
    };

    it('OLUMLU: aktif muvekkil + dosya iliskisi -> form acilir, gonderim yazilir, sayac 1', async () => {
      expect(await publicIntake.getForm(TOKEN)).toEqual({ title: 'Bilgi Formu', scope: ['ADDRESS'] });
      expect(await publicIntake.submit(TOKEN, fields, '203.0.113.7', 'ua')).toEqual({ ok: true });
      expect((await db.clientIntakeLink.findUniqueOrThrow({ where: { id: linkId } })).useCount).toBe(1);
      expect(await db.clientIntakeSubmission.count({ where: { intakeLinkId: linkId } })).toBe(1);
    });

    it('muvekkil pasiflesti -> form ve gonderim ayni generic 404', async () => {
      await deactivate();
      await expectGenericInvalid();
    });

    it('dosya iliskisi kalkti -> form ve gonderim ayni generic 404', async () => {
      await db.caseClient.deleteMany({ where: { caseId, clientId } });
      await expectGenericInvalid();
    });

    it('muvekkil yeniden aktiflesince AYNI baglanti calisir (iptal yazilmamistir)', async () => {
      await deactivate();
      await expectGenericInvalid();
      await db.client.update({ where: { id: clientId }, data: { isActive: true } });
      expect(await publicIntake.submit(TOKEN, fields, '203.0.113.7', 'ua')).toEqual({ ok: true });
    });
  });
});
