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
  /** FINAL-R01 B15-2: doluysa YALNIZ sonraki saglayici cagrisi bu soz cozulene kadar bekletilir. */
  let providerHold: Promise<void> | undefined;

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
    providerHold = undefined;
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
        const hold = providerHold;
        providerHold = undefined;
        if (hold) await hold;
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
    // F08 K3: acik alici muvekkil kartinda kayitli olmalidir (`makeClient('Aktif')` e-postasi).
    ({ caseId, clientId, debtorId, emailTo: 'aktif@test.invalid', attachIntakeLink: true }) as any;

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

  // Okuma yollari BU birimde degismez: dosya kimlikli liste ve tek kayit okumasi F02 P3 S4
  // sozlesmesindedir (D1 dosya kapsami, CaseViewScopeGuard / nesne kapisi; bayrak kapaliyken
  // bugunku davranis) ve o sozlesmenin kendi testiyle korunur. Asagidaki iki test yalniz mevcut
  // davranisi sabitler; okumaya 1b nesne kapsami eklenmesi ayri urun karari olarak raporlanir.
  describe('okuma (degismedi)', () => {
    it('muvekkil kimligi verilen liste yolunda mevcut 1b korumasi yerinde: kapsam disi aktor 404', async () => {
      await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      expect(await service.getRequestsForCase(tenantId, caseId, insider(), activeClientId)).toHaveLength(1);
      await expect(service.getRequestsForCase(tenantId, caseId, outsider(), activeClientId)).rejects.toMatchObject({ status: 404 });
    });

    it('dosya kimlikli liste ve tek kayit okumasi servis duzeyinde bugunku gibi calisir (kapsam F02 kapisindadir)', async () => {
      const created: any = await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
      expect(await service.getRequestsForCase(tenantId, caseId)).toHaveLength(1);
      expect(((await service.getRequest(tenantId, created.id)) as any).id).toBe(created.id);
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

    // FINAL-R01 B15-2 — otomatik yolda on okuma + gonderim + kayit, dosya + muvekkil + borclu uclusune ozgu islem
    // duzeyi danisma kilidi altindadir. Onceki kusur: on okuma kilitsizdi; eszamanli iki tetik ayni ucluye iki
    // e-posta gonderip iki kayit yaziyordu.
    describe('FINAL-R01 B15-2 eszamanli otomatik tetik', () => {
      const gate = () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        return { held, release };
      };
      /**
       * FINAL-R01 G-4: sabit bekleme YOK — kosul UST SURELI yoklanir. Kosul saglaninca hemen donulur; sure dolarsa
       * test acik bir iletiyle kirilir (sessizce ilerlenmez). Yavas kosucuda yanlis kirmizi olusmaz.
       */
      const until = async (label: string, condition: () => boolean | Promise<boolean>, timeoutMs = 30_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!(await condition())) {
          if (Date.now() >= deadline) throw new Error(`kosul ${timeoutMs} ms icinde saglanmadi: ${label}`);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      };
      const requestCount = (where: Record<string, unknown> = {}) => prisma.clientInfoRequest.count({ where: { tenantId, ...where } });
      /** Bu veritabaninda tutulan / beklenen danisma kilitleri (baska veritabanlari sayilmaz). */
      const advisoryLocks = async () => {
        const rows = await prisma.$queryRaw<{ granted: boolean; n: number }[]>`
          SELECT l.granted, count(*)::int AS n FROM pg_locks l
          WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          GROUP BY l.granted`;
        return { held: rows.find(row => row.granted)?.n ?? 0, waiting: rows.find(row => !row.granted)?.n ?? 0 };
      };

      it('ayni uclu icin iki eszamanli tetik -> TEK e-posta ve TEK kayit', async () => {
        const hold = gate();
        providerHold = hold.held; // ilk gonderim "yolda" kalir
        const first = service.sendAutoRequestOnCaseCreate(tenantId, caseId);
        let second: Promise<void> = Promise.resolve();
        try {
          await until('ilk gonderim saglayiciya ulasti', () => sent.length >= 1);
          expect(sent).toHaveLength(1);
          second = service.sendAutoRequestOnCaseCreate(tenantId, caseId);
          // Ikinci tetik danisma kilidinde BEKLIYOR olmali; kusurlu (kilitsiz) akis ikinci e-postayi gonderir.
          await until('ikinci tetik danisma kilidini bekliyor', async () => sent.length >= 2 || (await advisoryLocks()).waiting >= 1);
          // Eski (kilitsiz) akista ikinci tetik on okumada kayit gormez ve ikinci e-postayi gonderirdi.
          expect(sent).toHaveLength(1);
          expect(await advisoryLocks()).toEqual({ held: 1, waiting: 1 });
        } finally {
          hold.release(); // beklenti kirilsa da yoldaki gonderim serbest kalir
          await Promise.all([first, second]);
        }
        expect(sent).toHaveLength(1);
        expect(await requestCount({ caseId, clientId: activeClientId, debtorId })).toBe(1);
        expect(await prisma.clientNotification.count({ where: { tenantId } })).toBe(1);
        expect(await advisoryLocks()).toEqual({ held: 0, waiting: 0 }); // kilit islemle birlikte birakildi
      });

      it('OLUMLU: farkli borclular icin ayri talepler surer (eszamanli iki tetikte borclu basina TEK e-posta)', async () => {
        const secondDebtorId = (await prisma.debtor.create({ data: { tenantId, name: 'Sentetik Ikinci Borclu', type: 'INDIVIDUAL' }, select: { id: true } })).id;
        await prisma.caseDebtor.create({ data: { caseId, debtorId: secondDebtorId } });
        await Promise.all([service.sendAutoRequestOnCaseCreate(tenantId, caseId), service.sendAutoRequestOnCaseCreate(tenantId, caseId)]);
        expect(sent).toHaveLength(2);
        expect(await requestCount({ clientId: activeClientId, debtorId })).toBe(1);
        expect(await requestCount({ clientId: activeClientId, debtorId: secondDebtorId })).toBe(1);
        expect(await requestCount()).toBe(2);
      });

      it('karsi ornek: kilit ucluye ozgudur; baska dosyanin otomatik talebi yoldaki gonderimi BEKLEMEZ', async () => {
        const otherCaseId = (
          await prisma.case.create({
            data: { tenantId, fileNumber: `F08P1-IKINCI-${randomUUID().slice(0, 8)}`, type: 'GENERAL_EXECUTION', clientId: activeClientId, caseStatus: 'DERDEST' },
            select: { id: true },
          })
        ).id;
        await prisma.caseClient.create({ data: { caseId: otherCaseId, clientId: activeClientId } });
        await prisma.caseDebtor.create({ data: { caseId: otherCaseId, debtorId } });
        const hold = gate();
        providerHold = hold.held; // ilk dosyanin gonderimi "yolda" kalir
        const first = service.sendAutoRequestOnCaseCreate(tenantId, caseId);
        try {
          await until('ilk dosyanin gonderimi saglayiciya ulasti', () => sent.length >= 1);
          expect(sent).toHaveLength(1);
          await service.sendAutoRequestOnCaseCreate(tenantId, otherCaseId); // beklemeden tamamlanir
          expect(sent).toHaveLength(2);
          expect(await requestCount({ caseId: otherCaseId })).toBe(1);
          expect(await requestCount({ caseId })).toBe(0); // ilk dosyanin kaydi henuz yazilmadi
        } finally {
          hold.release();
          await first;
        }
        expect(await requestCount({ caseId })).toBe(1);
        expect(sent).toHaveLength(2);
      });

      it('karsi ornek: sirali ikinci tetik de (kilit bosken) ikinci e-posta uretmez; elle talep kilide takilmaz', async () => {
        await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
        await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
        expect(sent).toHaveLength(1);
        // Elle (yetkili) yol danisma kilidini ve "daha once talep var" kuralini KULLANMAZ: kullanici karariyla yeni talep gider.
        await service.createRequest(tenantId, { ...dto(activeClientId), attachIntakeLink: false }, insider());
        expect(sent).toHaveLength(2);
        expect(await requestCount({ caseId, clientId: activeClientId, debtorId })).toBe(2);
      });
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
