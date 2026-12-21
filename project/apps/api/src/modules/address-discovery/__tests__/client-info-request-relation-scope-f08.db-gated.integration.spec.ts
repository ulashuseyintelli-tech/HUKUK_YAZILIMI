/**
 * F08 R03 PR-1 — BILGI TALEBI: ILISKI, AKTIFLIK, NESNE KAPSAMI (gercek PostgreSQL, sentetik veri).
 *
 * Olculen kurallar (paket §3.1, §3.6; kabul §7.1, §7.2):
 *   - Muvekkil o dosyada `CaseClient` degilse ya da pasifse elle talep 4xx doner; talep, form
 *     baglantisi, bildirim, dosya notu, is denetimi ve e-posta OLUSMAZ.
 *   - Aktor icin 1b nesne kapsami (aktor -> dosya -> CaseClient) gonderimden ONCE aranir; ADMIN
 *     unvani tek basina kapsam vermez.
 *   - Hatirlatma: pasif muvekkilde ret; sayac degismez, e-posta gitmez.
 *   - Okuma: muvekkil kimligi verilmeden de liste ve tek kayit ayni nesne kapsamindadir.
 *   - Otomatik yol: pasif muvekkil atlanir; ayni dosya + muvekkil + borclu icin ikinci cagri
 *     ikinci e-posta uretmez; baska buronun dosya kimligi islenmez.
 *
 * E-posta saglayicisi ve intake baglanti servisi TAKLITTIR: gercek aliciya e-posta gitmez.
 */
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { EmailProviderService } from '../../notification/email-provider.service';
import { ClientInfoRequestService } from '../client-info-request.service';

const TEST_DATABASE_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DATABASE_URL) {
  throw new Error('INFO_REQUEST_RELATION_SCOPE_TEST_DATABASE_REQUIRED');
}
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;

describeWithDatabase('F08 PR-1 bilgi talebi: iliski + aktiflik + nesne kapsami (gercek PostgreSQL)', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaClient;
  let service: ClientInfoRequestService;
  let sent: any[];
  let auditLog: jest.Mock;
  let auditLogInTransaction: jest.Mock;
  let intakeLink: { createForClientWorkspace: jest.Mock };

  let tenantId: string;
  let otherTenantId: string;
  let caseId: string;
  let debtorId: string;
  let insiderId: string; // dosyanin avukati
  let outsiderId: string; // ayni buroda ADMIN, dosyada gorevi yok
  let activeClientId: string; // dosyada CaseClient, aktif
  let passiveClientId: string; // dosyada CaseClient, pasif
  let unlinkedClientId: string; // ayni buroda aktif, bu dosyada CaseClient DEGIL

  const insider = () => ({ userId: insiderId, tenantId, role: 'ADMIN' });
  const outsider = () => ({ userId: outsiderId, tenantId, role: 'ADMIN' });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL! } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeClient(tenant: string, label: string, isActive: boolean) {
    const row = await prisma.client.create({
      data: {
        tenantId: tenant,
        type: 'INDIVIDUAL',
        firstName: 'Sentetik',
        lastName: label,
        displayName: `Sentetik ${label}`,
        name: `Sentetik ${label}`,
        email: `${label.toLowerCase()}@test.invalid`,
        isActive,
      },
      select: { id: true },
    });
    return row.id;
  }

  async function makeUser(tenant: string, label: string) {
    const row = await prisma.user.create({
      data: {
        tenantId: tenant,
        email: `${label}-${randomUUID().slice(0, 8)}@test.invalid`,
        passwordHash: 'x'.repeat(20),
        name: 'Sentetik',
        surname: label,
        role: 'ADMIN',
      },
      select: { id: true },
    });
    return row.id;
  }

  beforeEach(async () => {
    sent = [];
    const sfx = randomUUID().slice(0, 8);
    tenantId = (await prisma.tenant.create({ data: { name: `F08P1 ${sfx}`, slug: `f08p1-${sfx}` }, select: { id: true } })).id;
    otherTenantId = (await prisma.tenant.create({ data: { name: `F08P1 B ${sfx}`, slug: `f08p1-b-${sfx}` }, select: { id: true } })).id;

    insiderId = await makeUser(tenantId, 'icerde');
    outsiderId = await makeUser(tenantId, 'disarda');
    activeClientId = await makeClient(tenantId, 'Aktif', true);
    passiveClientId = await makeClient(tenantId, 'Pasif', false);
    unlinkedClientId = await makeClient(tenantId, 'Bagsiz', true);

    caseId = (
      await prisma.case.create({
        // Eski tekil `Case.clientId` BAGSIZ muvekkili gosterir: tek basina iliski sayilmamalidir.
        data: { tenantId, fileNumber: `F08P1-${sfx}`, type: 'GENERAL_EXECUTION', clientId: unlinkedClientId, caseStatus: 'DERDEST' },
        select: { id: true },
      })
    ).id;
    await prisma.caseClient.createMany({
      data: [
        { caseId, clientId: activeClientId },
        { caseId, clientId: passiveClientId },
      ],
    });
    const lawyer = await prisma.lawyer.create({
      data: { tenantId, userId: insiderId, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'LAWYER', isActive: true },
      select: { id: true },
    });
    await prisma.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    debtorId = (await prisma.debtor.create({ data: { tenantId, name: 'Sentetik Borclu', type: 'INDIVIDUAL' }, select: { id: true } })).id;
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });

    const emailProvider = {
      send: jest.fn(async (payload: any) => {
        sent.push(payload);
        return { success: true, deliveryOutcome: 'ACCEPTED' };
      }),
    };
    auditLog = jest.fn(async () => undefined);
    auditLogInTransaction = jest.fn(async () => undefined);
    intakeLink = {
      createForClientWorkspace: jest.fn(async () => ({
        link: { id: `link-${randomUUID().slice(0, 8)}`, expiresAt: null },
        rawToken: 'SENTETIK-TOKEN',
        intakeUrl: 'https://portal.example.test/intake/SENTETIK-TOKEN',
      })),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        ClientInfoRequestService,
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        { provide: EmailProviderService, useValue: emailProvider },
        { provide: AuditService, useValue: { log: auditLog, logInTransaction: auditLogInTransaction } },
        { provide: OfficeApprovalService, useValue: { isApproverEligible: jest.fn().mockResolvedValue(true) } },
        { provide: ClientIntakeLinkService, useValue: intakeLink },
      ],
    }).compile();
    service = moduleRef.get(ClientInfoRequestService);
  });

  afterEach(async () => {
    for (const t of [tenantId, otherTenantId]) {
      await prisma.clientInfoRequest.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.addressAuditLog.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.clientNotification.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.caseDebtor.deleteMany({ where: { case: { tenantId: t } } }).catch(() => undefined);
      await prisma.debtor.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.caseLawyer.deleteMany({ where: { case: { tenantId: t } } }).catch(() => undefined);
      await prisma.lawyer.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.caseClient.deleteMany({ where: { case: { tenantId: t } } }).catch(() => undefined);
      await prisma.case.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.client.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { tenantId: t } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: t } }).catch(() => undefined);
    }
  });

  /** Reddedilen yazimda hicbir is kaydi ve dis gonderim olusmadigini olcer. */
  async function expectNoSideEffects() {
    expect(sent).toHaveLength(0);
    expect(intakeLink.createForClientWorkspace).not.toHaveBeenCalled();
    expect(await prisma.clientInfoRequest.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.clientNotification.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.addressAuditLog.count({ where: { tenantId } })).toBe(0);
    expect(auditLog).not.toHaveBeenCalled();
    expect(auditLogInTransaction).not.toHaveBeenCalled();
  }

  const dto = (clientId: string) =>
    ({ caseId, clientId, debtorId, emailTo: 'alici@test.invalid', attachIntakeLink: true }) as any;

  describe('elle talep (createRequest)', () => {
    it('OLUMLU: kapsamdaki aktor + dosyada aktif muvekkil -> talep, e-posta ve denetim olusur', async () => {
      const created: any = await service.createRequest(tenantId, dto(activeClientId), insider());
      expect(created.id).toBeTruthy();
      expect(sent).toHaveLength(1);
      expect(await prisma.clientInfoRequest.count({ where: { tenantId, caseId, clientId: activeClientId } })).toBe(1);
      expect(auditLog).toHaveBeenCalledTimes(1);
    });

    it('muvekkil dosyada CaseClient DEGIL (yalniz eski Case.clientId) -> 404, yan kayit 0', async () => {
      await expect(service.createRequest(tenantId, dto(unlinkedClientId), insider())).rejects.toMatchObject({ status: 404 });
      await expectNoSideEffects();
    });

    it('muvekkil dosyada ama PASIF -> 409 CLIENT_INFO_REQUEST_CLIENT_INACTIVE, yan kayit 0', async () => {
      await expect(service.createRequest(tenantId, dto(passiveClientId), insider())).rejects.toMatchObject({
        status: 409,
        response: { reasonCode: 'CLIENT_INFO_REQUEST_CLIENT_INACTIVE' },
      });
      await expectNoSideEffects();
    });

    it('aktor dosyada gorevli degil (ADMIN unvani yetmez) -> 404, yan kayit 0', async () => {
      await expect(service.createRequest(tenantId, dto(activeClientId), outsider())).rejects.toMatchObject({ status: 404 });
      await expectNoSideEffects();
    });
  });

  describe('hatirlatma (sendReminder)', () => {
    async function seedSentRequest() {
      const created: any = await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      sent.length = 0;
      auditLog.mockClear();
      auditLogInTransaction.mockClear();
      return created.id as string;
    }

    it('OLUMLU: aktif muvekkilde hatirlatma gider, sayac artar', async () => {
      const id = await seedSentRequest();
      await service.sendReminder(tenantId, id, insider());
      expect(sent).toHaveLength(1);
      expect((await prisma.clientInfoRequest.findUniqueOrThrow({ where: { id } })).reminderCount).toBe(1);
    });

    it('muvekkil sonradan PASIF oldu -> 409, e-posta 0, sayac ve denetim degismez', async () => {
      const id = await seedSentRequest();
      await prisma.client.update({ where: { id: activeClientId }, data: { isActive: false } });
      await expect(service.sendReminder(tenantId, id, insider())).rejects.toMatchObject({
        status: 409,
        response: { reasonCode: 'CLIENT_INFO_REQUEST_CLIENT_INACTIVE' },
      });
      expect(sent).toHaveLength(0);
      const row = await prisma.clientInfoRequest.findUniqueOrThrow({ where: { id } });
      expect(row.reminderCount).toBe(0);
      expect(row.reminderSentAt).toBeNull();
      expect(auditLogInTransaction).not.toHaveBeenCalled();
    });

    // KARAKTERIZASYON: bu ret, fark oncesinde de var olan komut oncesi nesne kapsamindan gelir;
    // islem ici yeniden okuma ayni sonucu yaris penceresi icin korur.
    it('dosya iliskisi sonradan kalkti -> 404, e-posta 0, sayac degismez', async () => {
      const id = await seedSentRequest();
      await prisma.caseClient.deleteMany({ where: { caseId, clientId: activeClientId } });
      await expect(service.sendReminder(tenantId, id, insider())).rejects.toMatchObject({ status: 404 });
      expect(sent).toHaveLength(0);
      expect((await prisma.clientInfoRequest.findUniqueOrThrow({ where: { id } })).reminderCount).toBe(0);
    });
  });

  describe('okuma kapsami', () => {
    it('liste: muvekkil kimligi verilmeden de kapsam uygulanir (iceride 1; disarida sessiz bos liste DEGIL 404)', async () => {
      await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      expect(await service.getRequestsForCase(tenantId, caseId, insider())).toHaveLength(1);
      await expect(service.getRequestsForCase(tenantId, caseId, outsider())).rejects.toMatchObject({ status: 404 });
      // Muvekkil kimligi verilen yol ile AYNI sonuc.
      await expect(service.getRequestsForCase(tenantId, caseId, outsider(), activeClientId)).rejects.toMatchObject({ status: 404 });
    });

    it('liste: kapsamdaki aktor, dosya iliskisi sonradan kalkmis muvekkilin gecmis talebini de gorur', async () => {
      await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      await prisma.caseClient.deleteMany({ where: { caseId, clientId: activeClientId } });
      expect(await service.getRequestsForCase(tenantId, caseId, insider())).toHaveLength(1);
    });

    it('VIEWER: liste 403; tek kayitta var olan ve olmayan kimlik AYNI 403 (varlik ayirt edilemez)', async () => {
      const created: any = await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      await prisma.user.update({ where: { id: outsiderId }, data: { role: 'VIEWER' } });
      const viewer = { userId: outsiderId, tenantId, role: 'VIEWER' };
      await expect(service.getRequestsForCase(tenantId, caseId, viewer)).rejects.toMatchObject({ status: 403 });
      await expect(service.getRequest(tenantId, created.id, viewer)).rejects.toMatchObject({ status: 403 });
      await expect(service.getRequest(tenantId, 'olmayan-kimlik', viewer)).rejects.toMatchObject({ status: 403 });
    });

    it('tek kayit: kapsam disi aktor 404 alir, kapsamdaki aktor kaydi okur', async () => {
      const created: any = await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      await expect(service.getRequest(tenantId, created.id, outsider())).rejects.toMatchObject({ status: 404 });
      const detail: any = await service.getRequest(tenantId, created.id, insider());
      expect(detail.id).toBe(created.id);
    });

    it('aktor baglami baska buro ise liste ve tek kayit 403', async () => {
      const foreign = { userId: insiderId, tenantId: otherTenantId, role: 'ADMIN' };
      await expect(service.getRequestsForCase(tenantId, caseId, foreign)).rejects.toMatchObject({ status: 403 });
      await expect(service.getRequest(tenantId, 'yok', foreign)).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('otomatik yol (sendAutoRequestOnCaseCreate)', () => {
    it('pasif muvekkil atlanir; aktif muvekkile tek e-posta gider', async () => {
      await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('aktif@test.invalid');
      expect(await prisma.clientInfoRequest.count({ where: { tenantId, clientId: passiveClientId } })).toBe(0);
      expect(await prisma.clientInfoRequest.count({ where: { tenantId, clientId: activeClientId } })).toBe(1);
      // Sistem yolu form baglantisi uretmez ve is denetimi (workspace komutu) yazmaz.
      expect(intakeLink.createForClientWorkspace).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled();
    });

    it('ayni dosya + muvekkil + borclu icin ikinci cagri ikinci e-posta URETMEZ', async () => {
      await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
      await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
      expect(sent).toHaveLength(1);
      expect(await prisma.clientInfoRequest.count({ where: { tenantId, caseId, clientId: activeClientId, debtorId } })).toBe(1);
    });

    it('baska buronun dosya kimligi islenmez (dosya okumasi buro suzgecli; gonderim yoluna hic girilmez)', async () => {
      const inner = jest.spyOn(service as any, 'createRequestUnchecked');
      await service.sendAutoRequestOnCaseCreate(otherTenantId, caseId);
      expect(inner).not.toHaveBeenCalled();
      inner.mockRestore();
      expect(sent).toHaveLength(0);
      expect(await prisma.clientInfoRequest.count({ where: { caseId } })).toBe(0);
    });
  });
});
