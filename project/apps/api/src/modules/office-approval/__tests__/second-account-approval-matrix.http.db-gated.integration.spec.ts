// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { scopeFlag, stopScopeAppScheduledJobs } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { APPROVAL_IDENTITY_PROOF_FLAG } from '../../../common/approval-identity';
import { StorageModule } from '../../../common/storage/storage.module';
import { AuditModule } from '../../audit/audit.module';
import { AuthModule } from '../../auth/auth.module';
import { CaseStatusModule } from '../../case-status/case-status.module';
import { CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG } from '../../client-financial-disclosure/client-financial-disclosure-activation';
import { ClientFinancialDisclosureWriterService } from '../../client-financial-disclosure/client-financial-disclosure-writer.service';
import { ClientFinancialDisclosureModule } from '../../client-financial-disclosure/client-financial-disclosure.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { OfficeApprovalModule } from '../office-approval.module';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R05 / F1 (KARAR-LISTESI 8 ve 61; OFF/OD-11, K-A1 sınır, B03-b) — İKİNCİ HESAPLA MALİ ONAY MATRİSİ.
 *
 * `OFFICE_APPROVAL_IDENTITY_PROOF_REQUIRED` KAPALI ve AÇIK iken iki ayrı karar yolu GERÇEK HTTP + GERÇEK JWT + PostgreSQL ile
 * ölçülür: genel onay motoru (mali kapanış talebi ürünün kendi ucuyla açılır) ve mali bildirimin kendi onay uçları. Her hücre
 * HTTP kodunu, neden kodunu, kalan durumu, "onaylayan" alanını ve onay izi sayısını birlikte doğrular.
 *
 * SINIR: iki ayrı hesap iki ayrı kişinin kanıtı DEĞİLDİR. Kanıt yalnız kişi kartındaki geçerli TCKN'dir; o da elle girilir
 * ve kurumdan doğrulanmaz. Kapalı bayrakla mali bildirimin geçirdiği hücreler "BİLİNEN AÇIK" olarak yazılıdır (f02a F1 ile
 * aynı açık); doğru davranış sayılmaz, açık kapatılınca bu beklentiler kırmızı olur. Kimlik numaraları sentetiktir.
 */
const dbUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !dbUrl) throw new Error('İkinci hesap onay matrisi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = dbUrl ? describe : describe.skip;

const FD_APPROVED = 'CLIENT_FINANCIAL_DISCLOSURE_OFFICE_APPROVED';
const FD_CONTENT_APPROVED = 'CLIENT_FINANCIAL_DISCLOSURE_CONTENT_APPROVED';
const FD_UNPROVEN = 'DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN';
const FD_SELF = 'DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN';

describeDb('İkinci hesapla mali onay matrisi (gerçek HTTP + JWT + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const write = scopeFlag(CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG);

  beforeAll(async () => {
    write.on();
    db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await db.$connect();
    const secret = randomUUID() + randomUUID();
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: secret })] }),
        StorageModule, ErrorLogModule, MetricsRegistryModule, AuditModule,
        AuthModule, CaseStatusModule, OfficeApprovalModule, ClientFinancialDisclosureModule,
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    stopScopeAppScheduledJobs(app);
  });

  afterAll(async () => {
    write.restore();
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.clientFinancialDisclosureLine.deleteMany({ where });
    await db.clientFinancialDisclosure.updateMany({ where, data: { currentVersionId: null } });
    await db.clientFinancialDisclosureVersion.deleteMany({ where });
    await db.clientFinancialDisclosure.deleteMany({ where });
    await db.permissionGrant.deleteMany({ where });
    await db.officeApprovalRequest.deleteMany({ where });
    await db.collectionDispositionLine.deleteMany({ where: { disposition: where } });
    await db.collectionDisposition.deleteMany({ where });
    await db.collection.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.caseStatusHistory.deleteMany({ where: { case: where } });
    await db.caseClient.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  /** Kişi 1: `card1`, `card1b` (aynı TCKN'li iki kart) ve kartsız `bare`. Kişi 2: `card2`. Kişi 3: `card3`. */
  async function office() {
    const tenantId = 'test-r05co-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const account = async () => (await db.user.create({
      data: { tenantId, name: 'Test', surname: 'R05', email: randomUUID() + '@example.test', role: 'ADMIN' },
    })).id;
    const partner = async (tckn: string | null) => {
      const userId = await account();
      await db.lawyer.create({ data: { tenantId, officeId, userId, name: 'Test', surname: 'R05', tckn, lawyerRank: LawyerRank.PARTNER } });
      return userId;
    };
    const post = async (actor: string, path: string, body: object = {}) => {
      const user = await db.user.findUniqueOrThrow({ where: { id: actor } });
      const token = app.get(JwtService, { strict: false }).sign({
        sub: user.id, tenantId, email: user.email, role: user.role, tokenVersion: user.tokenVersion,
      });
      return request(app.getHttpServer()).post(path).set('Authorization', `Bearer ${token}`).send(body);
    };
    /** Soru 17-B: her dosyanın müvekkilinde mali izinli hesaplar; ret kişi eşitliğinden / kimlikten gelir. */
    let viewers: string[] = [];
    /** Soru 51-B: mali yetki sahibi ve ikinci mali yetkili. */
    const appoint = async (manager: string, second: string) => {
      await appointFinanceManager(db, tenantId, manager);
      await appointSecondFinanceApprover(db, tenantId, second);
    };
    const dossier = async () => {
      const key = randomUUID();
      const { id: clientId } = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik', email: `${key}@example.test` } });
      const { id: caseId } = await db.case.create({ data: { tenantId, fileNumber: key, type: 'GENERAL_EXECUTION', clientId } });
      const { id: caseClientId } = await db.caseClient.create({ data: { caseId, clientId } });
      for (const userId of viewers) await grantClientFinance(db, tenantId, userId, clientId);
      return { key, clientId, caseId, caseClientId, recipient: `${key}@example.test` };
    };

    /** Genel onay motoru: mali kapanış talebi ürünün kendi ucuyla açılır. */
    const closure = async (requester: string) => {
      const { caseId } = await dossier();
      await post(requester, `/case-status/${caseId}/change`, { status: 'HITAM', reason: 'Sentetik kapanış gerekçesi' });
      const { id } = await db.officeApprovalRequest.findFirstOrThrow({ where: { tenantId, actionCode: 'FINANCIAL_CASE_CLOSE', targetRef: caseId } });
      return {
        /** [HTTP, neden kodu, dosya durumu, talep durumu, onaylayan, onay izi] */
        approve: async (actor: string) => {
          const res = await post(actor, `/office-approvals/${id}/approve`);
          const row = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } });
          const trail = await db.auditLog.count({ where: { tenantId, entityType: 'OFFICE_APPROVAL', entityId: id, action: 'OFFICE_APPROVAL_APPROVED' } });
          const { caseStatus } = await db.case.findUniqueOrThrow({ where: { id: caseId } });
          return [res.status, res.body.code, caseStatus, row.status, row.approverUserId, trail];
        },
      };
    };

    /** Mali bildirim: taslak gerçek yazıcıyla üretilir; talep ve iki onay mali bildirimin kendi HTTP uçlarından geçer. */
    const disclosure = async (requester: string) => {
      const d = await dossier();
      const { id: collectionId } = await db.collection.create({
        data: { tenantId, caseId: d.caseId, amount: 1000, currency: 'TRY', type: 'TAHSILAT', date: new Date('2026-03-01T09:30:00Z'), status: 'CONFIRMED', idempotencyKey: d.key },
      });
      const { id: collectionDispositionId } = await db.collectionDisposition.create({
        data: {
          tenantId, caseId: d.caseId, collectionId, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId: d.caseClientId,
          status: 'POSTED', totalAmount: 1000, currency: 'TRY', postedAt: new Date('2026-03-02T10:00:00Z'),
          lines: { create: [{ type: 'CLIENT_PAYABLE', amount: 700 }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: 300 }] },
        },
      });
      const { versionId } = await app.get(ClientFinancialDisclosureWriterService).createDisclosureVersion({
        tenantId, caseId: d.caseId, caseClientId: d.caseClientId, collectionDispositionId, sendIdempotencyKey: d.key,
      });
      return disclosureFlow(d, versionId, requester);
    };

    const disclosureFlow = async (d: Awaited<ReturnType<typeof dossier>>, versionId: string, requester: string) => {
      const command = (actor: string, name: string, body?: object) => post(actor, `/client-financial-disclosures/${versionId}/${name}`, body);
      expect((await command(requester, 'request-office-approval')).status).toBe(201);
      const version = () => db.clientFinancialDisclosureVersion.findUniqueOrThrow({ where: { id: versionId } });
      const requestId = (await version()).officeApprovalRequestId as string;
      const trail = (action: string) => db.auditLog.count({ where: { tenantId, entityId: versionId, action } });
      /** [HTTP, neden kodu, sürüm durumu, talep durumu, onaylayan, onay izi] */
      const office = async (res: request.Response) => {
        const v = await version();
        const row = await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: requestId } });
        return [res.status, res.body.code, v.status, row.status, v.officeApprovedById, await trail(FD_APPROVED)];
      };
      return {
        requestId,
        approve: async (actor: string) => office(await command(actor, 'complete-office-approval', {})),
        recover: async (actor: string) => office(await command(actor, 'reconcile-consumed-office-approval')),
        /** Tarihsel karşılık: karar eski genel kutuda verilmiş, sürüm geçişi yapılmamış (bugün HTTP ile üretilemez). */
        consume: (approverUserId: string) => db.officeApprovalRequest.update({
          where: { id: requestId }, data: { status: 'APPROVED', approverUserId, decidedAt: new Date('2026-03-04T08:00:00Z') },
        }),
        requestContent: async (actor: string) => (await command(actor, 'request-content-approval', { approvedRecipientEmail: d.recipient })).status,
        /** [HTTP, neden kodu, sürüm durumu, içerik onaylayan, içerik onayı izi] */
        approveContent: async (actor: string) => {
          const res = await command(actor, 'complete-content-approval');
          const v = await version();
          return [res.status, res.body.code, v.status, v.contentApprovedById, await trail(FD_CONTENT_APPROVED)];
        },
        /** Kapalı kalan bildirimin çıkış yolu: gerekçeli iptal + aynı dağıtım için yeni sürüm + yeni ofis onayı talebi. */
        renew: async (actor: string, newRequester: string) => {
          const cancelled = await command(actor, 'cancel', { reason: 'Sentetik iptal gerekçesi', expectedStatus: (await version()).status });
          expect([cancelled.status, (await version()).status]).toEqual([201, 'CANCELLED']);
          const renewed = await post(actor, `/client-financial-disclosures/office/clients/${d.clientId}/versions/${versionId}/reissue`);
          expect([renewed.status, renewed.body.status, renewed.body.version]).toEqual([201, 'DRAFT', 2]);
          return disclosureFlow(d, renewed.body.disclosureVersionId, newRequester);
        },
      };
    };

    const people = {
      card1: await partner(syntheticTckn(1)), card1b: await partner(syntheticTckn(1)),
      card2: await partner(syntheticTckn(2)), card3: await partner(syntheticTckn(3)),
      noTckn: await partner(null), bare: await account(), bare2: await account(),
    };
    viewers = [people.card1, people.card1b, people.card2, people.card3, people.noTckn, people.bare, people.bare2];
    await appoint(people.card2, people.card3);
    return { tenantId, officeId, post, closure, disclosure, partner, appoint, ...people };
  }

  /** Reddedilen onayın değişmeyen kalanı: talep bekler, onaylayan yok, onay izi 0. */
  const closureRefused = (status: number, code: string) => [status, code, 'DERDEST', 'PENDING_APPROVAL', null, 0];
  const closureApproved = (by: string) => [201, undefined, 'HITAM', 'APPROVED', by, 1];
  const officeRefused = (code: string) => [403, code, 'OFFICE_APPROVAL_PENDING', 'PENDING_APPROVAL', null, 0];
  const officeApproved = (by: string) => [201, undefined, 'OFFICE_APPROVED', 'APPROVED', by, 1];

  describe.each([['KAPALI (kod varsayılanı)', false], ['AÇIK', true]])('kimlik kanıtı ayarı %s (sonuç aynıdır)', (_label, required) => {
    const flag = scopeFlag(APPROVAL_IDENTITY_PROOF_FLAG);
    beforeAll(() => (required ? flag.on() : flag.off()));
    afterAll(() => flag.restore());

    it('genel onay motoru: kartsız, TCKN\'siz ve aynı kişinin hesapları onaylayamaz; iki farklı kartlı kişi onaylar (bayraktan bağımsız)', async () => {
      const o = await office();
      const unproven = closureRefused(403, 'APPROVAL_IDENTITY_UNPROVEN');
      const notEligible = closureRefused(403, 'OFFICE_APPROVAL_NOT_ELIGIBLE');
      await o.appoint(o.card1, o.card2); // soru 51-B: kararı ölçülen iki kartlı kişi
      const fromBare = await o.closure(o.bare);
      expect(await fromBare.approve(o.card1)).toEqual(unproven); // aynı kişinin kartlı hesabı
      expect(await fromBare.approve(o.card2)).toEqual(unproven); // farklı kişi: aynı kişi OLMADIĞI bilinemez
      expect(await fromBare.approve(o.bare2)).toEqual(notEligible); // iki kartsız hesap: yeterlilik kapısı önce durdurur
      expect(await fromBare.approve(o.bare)).toEqual(closureRefused(400, 'SELF_APPROVAL_FORBIDDEN'));
      const fromCard = await o.closure(o.card1);
      expect(await fromCard.approve(o.bare)).toEqual(notEligible);
      // Soru 51-B: kimliği kanıtsız hesap mali yetkili olamaz; hakkı yazılsa da ret değişmez, talep karara kapanır.
      expect(await fromCard.approve(o.noTckn)).toEqual(closureRefused(403, 'FINANCE_APPROVER_NOT_AUTHORIZED'));
      await o.appoint(o.card2, o.noTckn);
      expect(await fromCard.approve(o.noTckn)).toEqual(closureRefused(409, 'SECOND_FINANCE_APPROVER_MISSING'));
      await o.appoint(o.card1, o.card2);
      expect(await fromCard.approve(o.card1b)).toEqual(closureRefused(400, 'SELF_APPROVAL_FORBIDDEN'));
      expect(await fromCard.approve(o.card2)).toEqual(closureApproved(o.card2));
    });

    it('mali bildirim: kartsız ya da TCKN\'siz tarafın bulunduğu ofis onayı reddedilir; talep bekler, onaylayan yok, onay izi 0', async () => {
      const o = await office();
      expect(await (await o.disclosure(o.bare)).approve(o.card1)).toEqual(officeRefused(FD_UNPROVEN)); // aynı kişi, biri kartsız
      expect(await (await o.disclosure(o.noTckn)).approve(o.card1)).toEqual(officeRefused(FD_UNPROVEN));
      expect(await (await o.disclosure(o.card1)).approve(o.noTckn)).toEqual(officeRefused(FD_UNPROVEN));
    });

    it('mali bildirim: kartsız hesap onaylayan olamaz; aynı TCKN\'li iki kartın hesapları birbirini onaylayamaz', async () => {
      const o = await office();
      const bareApprover = officeRefused(FD_UNPROVEN);
      expect(await (await o.disclosure(o.bare)).approve(o.bare2)).toEqual(bareApprover);
      const own = await o.disclosure(o.card1);
      expect(await own.approve(o.bare)).toEqual(bareApprover);
      expect(await own.approve(o.card1b)).toEqual(officeRefused(FD_SELF));
      expect(await own.approve(o.card1)).toEqual(officeRefused(FD_SELF));
      // Mali bildirim talebi genel onay ucundan da karara bağlanamaz.
      const generic = await o.post(o.card2, `/office-approvals/${own.requestId}/approve`);
      expect([generic.status, generic.body.code]).toEqual([409, 'DOMAIN_ACTION_REQUIRED']);
      expect((await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: own.requestId } })).status).toBe('PENDING_APPROVAL');
    });

    it('mali bildirim: farklı kartlı kişiler işlemi tamamlar; içerik onayında üçüncü kişi gerekir', async () => {
      const o = await office();
      const fd = await o.disclosure(o.card1);
      expect(await fd.approve(o.card2)).toEqual(officeApproved(o.card2));
      expect(await fd.requestContent(o.card1)).toBe(201);
      const pending = (code: string) => [403, code, 'CONTENT_APPROVAL_PENDING', null, 0];
      expect(await fd.approveContent(o.card1b)).toEqual(pending(FD_SELF));
      expect(await fd.approveContent(o.card2)).toEqual(pending('DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION'));
      expect(await fd.approveContent(o.card3)).toEqual([201, undefined, 'CONTENT_APPROVED', o.card3, 1]);
    });

    it('aynı karta ikinci hesap bağlanamaz; kartsız hesaba aynı TCKN\'li personel kartı bağlanınca öz-onay yasağı çalışır', async () => {
      const o = await office();
      const lawyer = await db.lawyer.findUniqueOrThrow({ where: { userId: o.card1 } });
      expect((await o.post(o.card2, '/auth/account-card-links', { userId: o.bare, lawyerId: lawyer.id })).status).toBe(409);
      expect((await db.lawyer.findUniqueOrThrow({ where: { id: lawyer.id } })).userId).toBe(o.card1);

      await o.appoint(o.card1, o.card2);
      const fd = await o.disclosure(o.bare);
      const closure = await o.closure(o.bare);
      const staff = await db.staffMember.create({
        data: { tenantId: o.tenantId, officeId: o.officeId, firstName: 'Test', lastName: 'R05', staffType: 'SEKRETER', tckn: syntheticTckn(1) },
      });
      const linked = await o.post(o.card2, '/auth/account-card-links', { userId: o.bare, staffMemberId: staff.id });
      expect([linked.status, linked.body.identityProofReady]).toEqual([201, true]);
      expect(await fd.approve(o.card1)).toEqual(officeRefused(FD_SELF));
      expect(await closure.approve(o.card1)).toEqual(closureRefused(400, 'SELF_APPROVAL_FORBIDDEN'));
      // Kart bağlanınca bekleyen talep yeniden açılmadan farklı kişinin onayına açılır.
      expect(await fd.approve(o.card2)).toEqual(officeApproved(o.card2));
      expect(await closure.approve(o.card2)).toEqual(closureApproved(o.card2));
    });

    it('kayıtlı kararın bildirime taşınması kişi ayrılığını atlamaz: aynı kişinin öteki hesabının kararı taşınmaz', async () => {
      const o = await office();
      const same = await o.disclosure(o.card1);
      await same.consume(o.card1b);
      expect(await same.recover(o.card1b)).toEqual([403, FD_SELF, 'OFFICE_APPROVAL_PENDING', 'APPROVED', null, 0]);
      // Kayıt başka onaycıyla da ilerlemez; çıkışı iptal + yeni sürümdür.
      expect(await same.approve(o.card2)).toEqual([409, 'DISCLOSURE_APPROVAL_REQUEST_CONSUMED', 'OFFICE_APPROVAL_PENDING', 'APPROVED', null, 0]);
      expect(await (await same.renew(o.card2, o.card1)).approve(o.card2)).toEqual(officeApproved(o.card2));
      const bare = await o.disclosure(o.bare);
      await bare.consume(o.card1);
      expect(await bare.recover(o.card1)).toEqual([403, FD_UNPROVEN, 'OFFICE_APPROVAL_PENDING', 'APPROVED', null, 0]);
      const other = await o.disclosure(o.card1);
      await other.consume(o.card2);
      expect(await other.recover(o.card2)).toEqual(officeApproved(o.card2));
    });
  });

  /** Kural gelmeden ÖNCE verilmiş ofis onayının kaydı (bugün HTTP ile üretilemez): sürüm ve talep o günkü hâliyle yazılır. */
  const legacyOfficeApproval = async (requestId: string, by: string) => {
    const decided = new Date('2026-03-04T08:00:00Z');
    await db.officeApprovalRequest.update({ where: { id: requestId }, data: { status: 'APPROVED', approverUserId: by, decidedAt: decided } });
    await db.clientFinancialDisclosureVersion.updateMany({
      where: { officeApprovalRequestId: requestId }, data: { status: 'OFFICE_APPROVED', officeApprovedById: by, officeApprovedAt: decided },
    });
  };

  it('kural gelmeden önce kartsız talep edenle geçmiş ofis onayı içerik onayında durur; kart bağlanınca sürer (bayrak kapalıyken de)', async () => {
    const flag = scopeFlag(APPROVAL_IDENTITY_PROOF_FLAG);
    try {
      flag.off();
      const o = await office();
      const fd = await o.disclosure(o.bare);
      await legacyOfficeApproval(fd.requestId, o.card2);
      expect(await fd.requestContent(o.bare)).toBe(201);
      expect(await fd.approveContent(o.card3)).toEqual([403, FD_UNPROVEN, 'CONTENT_APPROVAL_PENDING', null, 0]);
      await db.staffMember.create({
        data: { tenantId: o.tenantId, officeId: o.officeId, userId: o.bare, firstName: 'Test', lastName: 'R05', staffType: 'SEKRETER', tckn: syntheticTckn(1) },
      });
      expect(await fd.approveContent(o.card1)).toEqual([403, FD_SELF, 'CONTENT_APPROVAL_PENDING', null, 0]);
      expect(await fd.approveContent(o.card3)).toEqual([201, undefined, 'CONTENT_APPROVED', o.card3, 1]);
    } finally {
      flag.restore();
    }
  });

  it('kural gelmeden önce aynı kişinin iki hesabıyla geçmiş ofis onayı, kart bağlanıp kişi eşitliği belli olunca içerik onayında geçmez; çıkışı iptal + yeni sürümdür', async () => {
    const flag = scopeFlag(APPROVAL_IDENTITY_PROOF_FLAG);
    try {
      flag.off();
      const o = await office();
      const fd = await o.disclosure(o.bare);
      await legacyOfficeApproval(fd.requestId, o.card1);
      expect(await fd.requestContent(o.bare)).toBe(201);
      flag.on();
      expect(await fd.approveContent(o.card3)).toEqual([403, FD_UNPROVEN, 'CONTENT_APPROVAL_PENDING', null, 0]);
      const staff = await db.staffMember.create({
        data: { tenantId: o.tenantId, officeId: o.officeId, firstName: 'Test', lastName: 'R05', staffType: 'SEKRETER', tckn: syntheticTckn(1) },
      });
      expect((await o.post(o.card2, '/auth/account-card-links', { userId: o.bare, staffMemberId: staff.id })).status).toBe(201);
      const refused = [403, FD_SELF, 'CONTENT_APPROVAL_PENDING', null, 0];
      expect(await fd.approveContent(o.card3)).toEqual(refused);
      flag.off(); // kişi eşitliği kuralı (OFF/OD-11) bayraktan bağımsızdır
      expect(await fd.approveContent(o.card3)).toEqual(refused);
      flag.on();
      const next = await fd.renew(o.card3, o.bare);
      expect(await next.approve(o.card1)).toEqual(officeRefused(FD_SELF));
      expect(await next.approve(o.card2)).toEqual(officeApproved(o.card2));
      expect(await next.requestContent(o.bare)).toBe(201);
      expect(await next.approveContent(o.card3)).toEqual([201, undefined, 'CONTENT_APPROVED', o.card3, 1]);
    } finally {
      flag.restore();
    }
  });
});
