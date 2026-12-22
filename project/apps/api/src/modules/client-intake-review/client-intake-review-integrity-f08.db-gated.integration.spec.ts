/**
 * F08 R03 PR-4 — inceleme bütünlüğü (§3.7–§3.11), gerçek PostgreSQL.
 *
 * Denetleyici gerçek servislerle kurulur (HTTP katmanı ve rol koruması bu testin konusu değildir):
 * - §3.7  karar + denetim tek işlem; denetim hatası kararı geri alır; denetimde ham beyan yok
 * - §3.8  izin kararla aynı işlemde yeniden okunur; geri alma ile yarışan karar reddedilir
 * - §3.9  eşzamanlı zıt kararda kaybeden 409; toplu kararda eşleşmeyen alan ayrı sayılır
 * - §3.10 gönderim reddinin gerekçesi saklanır (alan notu; alan yoksa denetim kaydı)
 * - §3.11 ilk aktarım incelemeyi dondurmaz; durum ortak kuralla hesaplanır
 *
 * Veri sentetiktir. Canlı kabul iddiası taşımaz.
 */
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { CaseDebtorLifecycleGuardService } from '../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { ClientIntakePromotionService } from '../client-intake-promotion/client-intake-promotion.service';
import { ClientIntakeReviewController } from './client-intake-review.controller';
import {
  CLIENT_INTAKE_REVIEW_PERMISSION_KEY,
  ClientIntakeReviewAuthorizationService,
} from './client-intake-review-authorization.service';
import { ClientIntakeReviewPermissionService } from './client-intake-review-permission.service';
import { ClientIntakeReviewService } from './client-intake-review.service';

const url = resolveTestDatabaseUrl(process.env);
const dbDescribe = url ? describe : describe.skip;

const RAW_VALUES = ['sentetik gelir beyani', 'sentetik strateji beyani', 'sentetik diger beyan'];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  for (let waited = 0; !condition(); waited += 20) {
    if (waited >= timeoutMs) throw new Error(`beklenen durum oluşmadı: ${label}`);
    await sleep(20);
  }
}
const settle = <T>(promise: Promise<T>) =>
  promise.then(value => ({ ok: true as const, value }), reason => ({ ok: false as const, reason }));

dbDescribe('F08 PR-4 — intake inceleme bütünlüğü (gerçek PostgreSQL)', () => {
  let db: PrismaService;
  let other: PrismaService;
  let tenantId: string;
  let clientId: string;
  let caseId: string;
  let debtorId: string;
  let reviewerA: string;
  let reviewerB: string;
  let submissionId: string;
  let fields: string[];
  let audit: AuditService;
  let controller: ClientIntakeReviewController;
  let reviewService: ClientIntakeReviewService;

  const req = (userId: string) => ({ user: { id: userId, tenantId, role: 'USER' } }) as any;

  beforeAll(async () => {
    db = new PrismaService({ datasources: { db: { url } } });
    other = new PrismaService({ datasources: { db: { url } } });
    await Promise.all([db.$connect(), other.$connect()]);
  });
  afterAll(async () => { await Promise.all([db.$disconnect(), other.$disconnect()]); });

  async function reviewer(label: string): Promise<string> {
    const id = (await db.user.create({ data: { tenantId, email: `${label}-${tenantId}@test.invalid`, name: 'Sentetik', surname: label, role: 'USER' } })).id;
    await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: label, userId: id, lawyerRank: 'PARTNER' } });
    await db.permissionGrant.create({ data: { tenantId, subjectUserId: id, permissionKey: CLIENT_INTAKE_REVIEW_PERMISSION_KEY, scope: 'GLOBAL' } });
    return id;
  }

  beforeEach(async () => {
    tenantId = `f08p4-${randomUUID()}`;
    await db.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Sentetik F08 PR-4' } });
    reviewerA = await reviewer('a');
    reviewerB = await reviewer('b');
    clientId = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Muvekkil' } })).id;
    caseId = (await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION' } })).id;
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: 'Sentetik Borclu', firstName: 'Sentetik', lastName: 'Borclu' } })).id;
    await db.caseDebtor.create({ data: { caseId, debtorId } });
    const link = await db.clientIntakeLink.create({ data: { tenantId, clientId, caseId, tokenHash: randomUUID(), scope: ['INCOME_SOURCE', 'STRATEGY', 'PAYMENT_HISTORY'], createdById: reviewerA } });
    const sub = await db.clientIntakeSubmission.create({
      data: {
        tenantId, clientId, caseId, intakeLinkId: link.id, status: 'IN_REVIEW',
        fields: { create: [
          { category: 'INCOME_SOURCE', value: RAW_VALUES[0], reviewStatus: 'PENDING' },
          { category: 'STRATEGY', value: RAW_VALUES[1], reviewStatus: 'PENDING' },
          { category: 'PAYMENT_HISTORY', value: RAW_VALUES[2], reviewStatus: 'PENDING' },
        ] },
      },
      include: { fields: { orderBy: { createdAt: 'asc' } } },
    });
    submissionId = sub.id;
    fields = sub.fields.map(field => field.id);
    audit = new AuditService(db);
    reviewService = new ClientIntakeReviewService(db);
    controller = new ClientIntakeReviewController(reviewService, new ClientIntakeReviewAuthorizationService(db), audit);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.auditLog.deleteMany({ where: { tenantId } });
    await db.permissionGrant.deleteMany({ where: { tenantId } });
    await db.clientIntakeSubmission.deleteMany({ where: { tenantId } });
    await db.clientIntakeLink.deleteMany({ where: { tenantId } });
    await db.clientIntelStatement.deleteMany({ where: { tenantId } });
    await db.caseDebtor.deleteMany({ where: { case: { tenantId } } });
    await db.case.deleteMany({ where: { tenantId } });
    await db.client.deleteMany({ where: { tenantId } });
    await db.debtor.deleteMany({ where: { tenantId } });
    await db.lawyer.deleteMany({ where: { tenantId } });
    await db.user.deleteMany({ where: { tenantId } });
    await db.tenant.delete({ where: { id: tenantId } });
  });

  const fieldRow = (id: string) => db.clientIntakeField.findUniqueOrThrow({ where: { id } });
  const submission = () => db.clientIntakeSubmission.findUniqueOrThrow({ where: { id: submissionId } });
  const reviewAudits = () => db.auditLog.findMany({ where: { tenantId, action: 'CLIENT_INTAKE_REVIEW_COMMAND' }, orderBy: { createdAt: 'asc' } });

  describe('§3.7 karar ve denetim aynı işlemde', () => {
    it('alan kararı: denetim kaydı gönderim ve alan kimliğini taşır, ham beyan değerini taşımaz', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE', note: 'uygun' } as any);
      expect((await fieldRow(fields[0])).reviewStatus).toBe('APPROVED');
      const rows = await reviewAudits();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: reviewerA, entityType: 'Client', entityId: clientId });
      expect(rows[0].metadata).toMatchObject({
        commandType: 'INTAKE_REVIEW_FIELD_DECIDE', submissionId, fieldId: fields[0], decision: 'APPROVE', status: 'IN_REVIEW',
      });
      const serialized = JSON.stringify(rows[0]);
      for (const raw of RAW_VALUES) expect(serialized).not.toContain(raw);
    });

    it('denetim yazımı hata verirse karar GERİ ALINIR (alan ve damga değişmez, denetim satırı yok)', async () => {
      jest.spyOn(audit, 'logInTransaction').mockImplementation(async (tx, input) => {
        await tx.auditLog.create({ data: { tenantId: input.tenantId, action: input.action, entityType: input.entityType, entityId: input.entityId, userId: input.userId } });
        throw new Error('enjekte-denetim-hatasi');
      });
      await expect(controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any)).rejects.toThrow('enjekte-denetim-hatasi');
      expect((await fieldRow(fields[0])).reviewStatus).toBe('PENDING');
      expect((await submission()).reviewedById).toBeNull();
      expect(await reviewAudits()).toHaveLength(0);
    });

    it('üstlenme ve gönderim reddi de aynı işlemde denetlenir; ret denetimi hata verirse gönderim reddedilmiş kalmaz', async () => {
      await db.clientIntakeSubmission.update({ where: { id: submissionId }, data: { status: 'CLIENT_SUBMITTED' } });
      await controller.claim(req(reviewerA), submissionId);
      expect(await submission()).toMatchObject({ status: 'IN_REVIEW', claimedById: reviewerA });
      expect((await reviewAudits())[0].metadata).toMatchObject({ commandType: 'INTAKE_REVIEW_CLAIM', submissionId });

      jest.spyOn(audit, 'logInTransaction').mockRejectedValue(new Error('enjekte-denetim-hatasi'));
      await expect(controller.reject(req(reviewerA), submissionId, { note: 'eksik' } as any)).rejects.toThrow('enjekte-denetim-hatasi');
      expect((await submission()).status).toBe('IN_REVIEW');
      expect((await fieldRow(fields[0])).reviewStatus).toBe('PENDING');
    });
  });

  describe('F08 R03 PR-11 — §3.7 gönderim reddi denetimi alan kimliğini taşır', () => {
    it('ret denetim satırı YALNIZ bu kararla reddedilen alanların kimliklerini taşır; ham beyan değeri taşımaz', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any); // onaylı: ret dokunmaz
      await controller.reviewField(req(reviewerA), fields[1], { decision: 'REJECT' } as any); // önceki ayrı kararla reddedildi
      await controller.reject(req(reviewerA), submissionId, { note: 'Belgeler eksik' } as any);
      expect((await fieldRow(fields[2])).reviewStatus).toBe('REJECTED');
      const row = (await reviewAudits()).at(-1)!;
      expect(row.metadata).toMatchObject({
        commandType: 'INTAKE_REVIEW_SUBMISSION_REJECT', submissionId, decision: 'REJECT',
        rejectedFieldCount: 1, rejectedFieldIds: [fields[2]],
      });
      const serialized = JSON.stringify(row);
      for (const raw of RAW_VALUES) expect(serialized).not.toContain(raw);
    });

    it('üç bekleyen alanın tamamı reddedilince denetim üç alan kimliğini de taşır', async () => {
      await controller.reject(req(reviewerA), submissionId, {} as any);
      const meta: any = (await reviewAudits()).at(-1)!.metadata;
      expect(meta.rejectedFieldCount).toBe(3);
      expect([...meta.rejectedFieldIds].sort()).toEqual([...fields].sort());
    });
  });

  describe('§3.8 izin kararla aynı işlemde yeniden okunur', () => {
    it('izni geri alınmış aktörün kararı 403; alan değişmez, denetim satırı yok', async () => {
      await db.permissionGrant.updateMany({ where: { tenantId, subjectUserId: reviewerA }, data: { validUntil: new Date(Date.now() - 1000) } });
      await expect(controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any)).rejects.toMatchObject({ status: 403 });
      expect((await fieldRow(fields[0])).reviewStatus).toBe('PENDING');
      expect(await reviewAudits()).toHaveLength(0);
    });

    it('geri alma ile yarışan karar: geri alma işlemi bitene kadar BEKLER, sonra reddedilir', async () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const lockTaken = new Promise<void>(resolve => { locked = resolve; });
      // GERÇEK izin yönetimi servisi (#3076) ikinci bağlantıda geri almayı yapar; işlem, servisin
      // kendi denetim yazımında (kilit + geri alma yazıldıktan SONRA, commit'ten ÖNCE) açık tutulur.
      // Böylece kilit anahtarı ve sırası testte kopyalanmaz, servisin kendisinden gelir.
      const admin = (await db.user.create({ data: { tenantId, email: `admin-${tenantId}@test.invalid`, name: 'Sentetik', surname: 'Yonetici', role: 'ADMIN' } })).id;
      const otherAudit = new AuditService(other);
      const heldAudit = {
        logInTransaction: async (tx: any, input: any) => {
          await otherAudit.logInTransaction(tx, input);
          locked();
          await held;
        },
      };
      const permissions = new ClientIntakeReviewPermissionService(other, heldAudit as any, new ClientIntakeReviewAuthorizationService(other));
      const revoke = permissions.revoke(tenantId, admin, reviewerA, {});
      await lockTaken;
      let done = false;
      const decision = settle(controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any)).then(result => { done = true; return result; });
      await sleep(500);
      expect(done).toBe(false); // karar, geri almanın kilidini bekliyor
      release();
      expect(await revoke).toMatchObject({ subjectUserId: reviewerA, revoked: 1 });
      const result = await decision;
      expect(result.ok).toBe(false);
      expect((result as any).reason.getStatus()).toBe(403);
      expect((await fieldRow(fields[0])).reviewStatus).toBe('PENDING');
      expect(await reviewAudits()).toHaveLength(0);
    });

    // Yazım yolunun GERÇEK kapısı (isAuthorizedForWrite): rol sormaz, DENY kazanır, pasif aktör geçemez.
    it.each([
      ['ADMIN unvanı var, izin yok', async () => {
        const id = (await db.user.create({ data: { tenantId, email: `izinsiz-${tenantId}@test.invalid`, name: 'Sentetik', surname: 'Izinsiz', role: 'ADMIN' } })).id;
        await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: 'Izinsiz', userId: id, lawyerRank: 'PARTNER' } });
        return { user: { id, tenantId, role: 'ADMIN' } } as any;
      }],
      ['ALLOW yanında geçerli DENY var', async () => {
        await db.permissionGrant.create({ data: { tenantId, subjectUserId: reviewerA, permissionKey: CLIENT_INTAKE_REVIEW_PERMISSION_KEY, scope: 'GLOBAL', effect: 'DENY' } });
        return req(reviewerA);
      }],
      ['kullanıcı hesabı pasif', async () => {
        await db.user.update({ where: { id: reviewerA }, data: { isActive: false } });
        return req(reviewerA);
      }],
      ['avukat profili pasif', async () => {
        await db.lawyer.updateMany({ where: { tenantId, userId: reviewerA }, data: { isActive: false } });
        return req(reviewerA);
      }],
    ])('%s → alan kararı, toplu karar, üstlenme ve ret 403; kayıt ve denetim değişmez', async (_label, arrange) => {
      const actor = await arrange();
      await expect(controller.reviewField(actor, fields[0], { decision: 'APPROVE' } as any)).rejects.toMatchObject({ status: 403 });
      await expect(controller.bulkReview(actor, submissionId, { fieldIds: fields, decision: 'REJECT' } as any)).rejects.toMatchObject({ status: 403 });
      await expect(controller.reject(actor, submissionId, { note: 'x' } as any)).rejects.toMatchObject({ status: 403 });
      for (const id of fields) expect((await fieldRow(id)).reviewStatus).toBe('PENDING');
      expect(await submission()).toMatchObject({ status: 'IN_REVIEW', reviewedById: null });
      expect(await reviewAudits()).toHaveLength(0);
    });
  });

  // F08 R03 PR-11 (§7.16): rol ve yeterlilik ayrımı. İstek kimliği, kimlik doğrulamanın yaptığı gibi
  // VERİTABANINDAKİ kullanıcı satırından kurulur (JwtStrategy.validate → AuthService.validateUser).
  describe('F08 R03 PR-11 — §7.16 VIEWER ve inceleme / aktarım ayrımı', () => {
    const dbReq = async (userId: string) => {
      const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, tenantId: true, role: true } });
      return { user } as any;
    };

    it('veritabanında VIEWER: geçerli izin satırı olsa da alan kararı, toplu karar, üstlenme ve ret 403; kayıt ve denetim değişmez', async () => {
      const viewer = await reviewer('izleyici'); // geçerli GLOBAL ALLOW satırı + aktif avukat profili
      await db.user.update({ where: { id: viewer }, data: { role: 'VIEWER' } });
      expect(await db.permissionGrant.count({ where: { tenantId, subjectUserId: viewer, permissionKey: CLIENT_INTAKE_REVIEW_PERMISSION_KEY, effect: 'ALLOW' } })).toBe(1);
      const actor = await dbReq(viewer);
      expect(actor.user.role).toBe('VIEWER');
      await expect(controller.reviewField(actor, fields[0], { decision: 'APPROVE' } as any)).rejects.toMatchObject({ status: 403 });
      await expect(controller.bulkReview(actor, submissionId, { fieldIds: fields, decision: 'REJECT' } as any)).rejects.toMatchObject({ status: 403 });
      await expect(controller.reject(actor, submissionId, { note: 'x' } as any)).rejects.toMatchObject({ status: 403 });
      await db.clientIntakeSubmission.update({ where: { id: submissionId }, data: { status: 'CLIENT_SUBMITTED' } });
      await expect(controller.claim(actor, submissionId)).rejects.toMatchObject({ status: 403 });
      for (const id of fields) expect((await fieldRow(id)).reviewStatus).toBe('PENDING');
      expect(await submission()).toMatchObject({ status: 'CLIENT_SUBMITTED', reviewedById: null, claimedById: null });
      expect(await reviewAudits()).toHaveLength(0);
    });

    it('inceleme izni olup aktarım yeterliliği olmayan aktör inceler ama AKTARAMAZ (403); kanonik kayıt ve alan değişmez', async () => {
      const onlyReviewer = await reviewer('yalniz-inceleme');
      await db.lawyer.updateMany({ where: { tenantId, userId: onlyReviewer }, data: { lawyerRank: 'LAWYER', canApproveOfficeActions: false } });
      const actor = await dbReq(onlyReviewer);
      await controller.reviewField(actor, fields[0], { decision: 'APPROVE' } as any); // inceleme izni çalışır
      expect((await fieldRow(fields[0])).reviewStatus).toBe('APPROVED');
      const promotionService = new ClientIntakePromotionService(db, audit, new OfficeApprovalService(db, audit), new CaseDebtorLifecycleGuardService(db));
      expect(await promotionService.getPromotionCapability(tenantId, submissionId, onlyReviewer)).toEqual({ canPromote: false });
      await expect(promotionService.promoteSoftField(tenantId, fields[0], onlyReviewer, debtorId)).rejects.toMatchObject({ status: 403 });
      await expect(promotionService.promote(tenantId, submissionId, onlyReviewer, debtorId)).rejects.toMatchObject({ status: 403 });
      expect((await fieldRow(fields[0])).promotedRefId).toBeNull();
      expect(await db.clientIntelStatement.count({ where: { tenantId } })).toBe(0);
      expect((await submission()).status).toBe('IN_REVIEW');
    });

    it('tersi: aktarım yeterliliği olup inceleme izni olmayan aktör İNCELEYEMEZ (403)', async () => {
      const id = (await db.user.create({ data: { tenantId, email: `yalniz-aktarim-${tenantId}@test.invalid`, name: 'Sentetik', surname: 'Aktarim', role: 'USER' } })).id;
      await db.lawyer.create({ data: { tenantId, name: 'Sentetik', surname: 'Aktarim', userId: id, lawyerRank: 'PARTNER' } });
      const promotionService = new ClientIntakePromotionService(db, audit, new OfficeApprovalService(db, audit), new CaseDebtorLifecycleGuardService(db));
      expect(await promotionService.getPromotionCapability(tenantId, submissionId, id)).toEqual({ canPromote: true });
      await expect(controller.reviewField(await dbReq(id), fields[0], { decision: 'APPROVE' } as any)).rejects.toMatchObject({ status: 403 });
      expect((await fieldRow(fields[0])).reviewStatus).toBe('PENDING');
      expect(await reviewAudits()).toHaveLength(0);
    });
  });

  describe('§3.9 alan kararında sessiz ezme yok', () => {
    it('aynı alana eşzamanlı zıt karar: biri yazılır, kaybeden 409; tek denetim satırı', async () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const lockTaken = new Promise<void>(resolve => { locked = resolve; });
      const holder = other.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "ClientIntakeSubmission" WHERE "id" = ${submissionId} FOR UPDATE`;
        locked();
        await held;
      }, { timeout: 20_000 });
      await lockTaken;
      // İki ayrı inceleyici: ikisi de alanı BEKLİYOR görür ve gönderim kilidinde bekler.
      const snapshot = jest.spyOn(reviewService, 'snapshotFieldReviewStatuses');
      const approve = settle(controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any));
      const reject = settle(controller.reviewField(req(reviewerB), fields[0], { decision: 'REJECT' } as any));
      // Sabit bekleme yok: iki istek de işlem öncesi anlık görüntüsünü ALDIKTAN sonra kilit bırakılır.
      await waitFor(() => snapshot.mock.results.length === 2, 'iki anlık görüntü çağrısı');
      await Promise.all(snapshot.mock.results.map(result => result.value));
      release();
      await holder;
      const results = await Promise.all([approve, reject]);
      expect(results.filter(result => result.ok)).toHaveLength(1);
      const loser = results.find(result => !result.ok) as any;
      expect(loser.reason.getStatus()).toBe(409);
      expect(loser.reason.getResponse()).toMatchObject({ reasonCode: 'CLIENT_INTAKE_FIELD_REVIEW_CONFLICT' });
      const winner = results[0].ok ? 'APPROVED' : 'REJECTED';
      expect((await fieldRow(fields[0])).reviewStatus).toBe(winner);
      expect(await reviewAudits()).toHaveLength(1);
    });

    it.each([
      ['tekil + tekil', (actor: any) => controller.reviewField(actor, fields[0], { decision: 'REJECT' } as any)],
      ['tekil + toplu', (actor: any) => controller.bulkReview(actor, submissionId, { fieldIds: [fields[0]], decision: 'REJECT' } as any)],
    ])('AYNI inceleyicinin eşzamanlı zıt kararı (%s): kişi kilidi sıraya sokar, kaybeden yine 409', async (_label, opposite) => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const lockTaken = new Promise<void>(resolve => { locked = resolve; });
      const holder = other.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "ClientIntakeSubmission" WHERE "id" = ${submissionId} FOR UPDATE`;
        locked();
        await held;
      }, { timeout: 20_000 });
      await lockTaken;
      const snapshot = jest.spyOn(reviewService, 'snapshotFieldReviewStatuses');
      const approve = settle(controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any));
      const reject = settle(opposite(req(reviewerA)));
      await waitFor(() => snapshot.mock.results.length === 2, 'iki anlık görüntü çağrısı');
      await Promise.all(snapshot.mock.results.map(result => result.value));
      release();
      await holder;
      const results = await Promise.all([approve, reject]);
      expect(results.filter(result => result.ok)).toHaveLength(1);
      expect((results.find(result => !result.ok) as any).reason.getStatus()).toBe(409);
      expect((await fieldRow(fields[0])).reviewStatus).toBe(results[0].ok ? 'APPROVED' : 'REJECTED');
      expect(await reviewAudits()).toHaveLength(1);
    });

    it('görülen durum uyuşmuyorsa 409; uyuşuyorsa karar değişir; belirteçsiz sıralı değişiklik açık kalır', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any);
      // B ekranında alanı hâlâ BEKLİYOR görüyor ve reddetmek istiyor.
      await expect(
        controller.reviewField(req(reviewerB), fields[0], { decision: 'REJECT', expectedReviewStatus: 'PENDING' } as any),
      ).rejects.toMatchObject({ status: 409 });
      expect((await fieldRow(fields[0])).reviewStatus).toBe('APPROVED');
      // Güncel durumu görerek verilen karar değişikliği geçerlidir.
      await controller.reviewField(req(reviewerB), fields[0], { decision: 'REJECT', expectedReviewStatus: 'APPROVED' } as any);
      expect((await fieldRow(fields[0])).reviewStatus).toBe('REJECTED');
      // Belirteç gönderilmeyen sıralı karar değişikliği (mevcut sözleşme) açık kalır.
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any);
      expect((await fieldRow(fields[0])).reviewStatus).toBe('APPROVED');
    });

    it('toplu karar: uygulanan ve reddedilen alan ayrı sayılır; denetim yalnız uygulanan alanları listeler', async () => {
      const foreign = randomUUID();
      const result: any = await controller.bulkReview(req(reviewerA), submissionId, {
        fieldIds: [fields[0], fields[1], foreign, fields[0]], decision: 'APPROVE',
      } as any);
      expect(result.bulkResult).toEqual({ requested: 3, applied: 2, rejected: 1, rejectedFields: [{ fieldId: foreign, reason: 'NOT_IN_SUBMISSION' }] });
      // Gönderimde bulunmayan kimlik çağıranın serbest girdisidir: denetime kimliği değil sayısı yazılır.
      expect(((await reviewAudits())[0].metadata as any)).toMatchObject({ rejectedFields: [], notInSubmissionCount: 1 });
      expect(JSON.stringify((await reviewAudits())[0])).not.toContain(foreign);
      expect((await fieldRow(fields[0])).reviewStatus).toBe('APPROVED');
      expect((await fieldRow(fields[1])).reviewStatus).toBe('APPROVED');
      expect((await fieldRow(fields[2])).reviewStatus).toBe('PENDING');
      const rows = await reviewAudits();
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata).toMatchObject({ submissionId, decision: 'APPROVE', requested: 3, applied: 2, rejected: 1 });
      expect(((rows[0].metadata as any).fieldIds as string[]).sort()).toEqual([fields[0], fields[1]].sort());
      for (const raw of RAW_VALUES) expect(JSON.stringify(rows[0])).not.toContain(raw);
    });

    it('toplu karar: VAR OLAN yabancı alan (başka gönderim / başka büro) uygulanmaz, değişmez, içeriği dönmez', async () => {
      const link = await db.clientIntakeLink.findFirstOrThrow({ where: { tenantId } });
      const sibling = await db.clientIntakeSubmission.create({
        data: { tenantId, clientId, caseId, intakeLinkId: link.id, status: 'IN_REVIEW', fields: { create: [{ category: 'STRATEGY', value: 'kardes gonderim beyani', reviewStatus: 'PENDING' }] } },
        include: { fields: true },
      });
      const otherTenant = `f08p4-diger-${randomUUID()}`;
      await db.tenant.create({ data: { id: otherTenant, slug: otherTenant, name: 'Sentetik diger buro' } });
      try {
        const otherUser = (await db.user.create({ data: { tenantId: otherTenant, email: `x-${otherTenant}@test.invalid`, name: 'Sentetik', surname: 'Diger', role: 'USER' } })).id;
        const otherClient = (await db.client.create({ data: { tenantId: otherTenant, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Diger' } })).id;
        const otherCase = (await db.case.create({ data: { tenantId: otherTenant, fileNumber: otherTenant, type: 'GENERAL_EXECUTION' } })).id;
        const otherLink = await db.clientIntakeLink.create({ data: { tenantId: otherTenant, clientId: otherClient, caseId: otherCase, tokenHash: randomUUID(), scope: ['STRATEGY'], createdById: otherUser } });
        const alien = await db.clientIntakeSubmission.create({
          data: { tenantId: otherTenant, clientId: otherClient, caseId: otherCase, intakeLinkId: otherLink.id, status: 'IN_REVIEW', fields: { create: [{ category: 'STRATEGY', value: 'diger buro beyani', reviewStatus: 'PENDING' }] } },
          include: { fields: true },
        });
        const strangers = [sibling.fields[0].id, alien.fields[0].id];
        const result: any = await controller.bulkReview(req(reviewerA), submissionId, { fieldIds: [fields[0], ...strangers], decision: 'REJECT', note: 'gerekce' } as any);
        expect(result.bulkResult).toMatchObject({ requested: 3, applied: 1, rejected: 2 });
        expect(result.bulkResult.rejectedFields).toEqual(strangers.map(fieldId => ({ fieldId, reason: 'NOT_IN_SUBMISSION' })));
        for (const id of strangers) expect(await fieldRow(id)).toMatchObject({ reviewStatus: 'PENDING', reviewNote: null });
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('kardes gonderim beyani');
        expect(serialized).not.toContain('diger buro beyani');
        // Hiçbiri bu gönderime ait değilse 409 ve yabancı alanlar yine değişmez.
        await expect(controller.bulkReview(req(reviewerA), submissionId, { fieldIds: strangers, decision: 'APPROVE' } as any)).rejects.toMatchObject({ status: 409 });
        for (const id of strangers) expect((await fieldRow(id)).reviewStatus).toBe('PENDING');
      } finally {
        await db.clientIntakeSubmission.deleteMany({ where: { tenantId: otherTenant } });
        await db.clientIntakeLink.deleteMany({ where: { tenantId: otherTenant } });
        await db.case.deleteMany({ where: { tenantId: otherTenant } });
        await db.client.deleteMany({ where: { tenantId: otherTenant } });
        await db.user.deleteMany({ where: { tenantId: otherTenant } });
        await db.tenant.delete({ where: { id: otherTenant } });
      }
    });

    it('toplu karar: görülen durumla uyuşmayan alan reddedilenlere yazılır; hiçbiri uygulanamazsa 409 ve denetim yok', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any);
      const mixed: any = await controller.bulkReview(req(reviewerB), submissionId, {
        fieldIds: [fields[0], fields[1]], decision: 'REJECT', expectedReviewStatus: 'PENDING',
      } as any);
      expect(mixed.bulkResult).toMatchObject({ requested: 2, applied: 1, rejected: 1, rejectedFields: [{ fieldId: fields[0], reason: 'STATUS_CONFLICT' }] });
      expect((await fieldRow(fields[0])).reviewStatus).toBe('APPROVED');
      expect((await fieldRow(fields[1])).reviewStatus).toBe('REJECTED');

      const before = (await reviewAudits()).length;
      await expect(
        controller.bulkReview(req(reviewerB), submissionId, { fieldIds: [fields[0]], decision: 'REJECT', expectedReviewStatus: 'PENDING' } as any),
      ).rejects.toMatchObject({ status: 409, response: { reasonCode: 'CLIENT_INTAKE_FIELD_REVIEW_CONFLICT', bulkResult: { requested: 1, applied: 0, rejected: 1 } } });
      expect(await reviewAudits()).toHaveLength(before);
    });
  });

  describe('§3.10 ret gerekçesi saklanır', () => {
    it('gerekçe reddedilen (bekleyen) alanların notuna yazılır; onaylı alanın notuna dokunulmaz', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE', note: 'uygun' } as any);
      const rejected: any = await controller.reject(req(reviewerA), submissionId, { note: 'Belgeler eksik' } as any);
      expect((await submission()).status).toBe('REJECTED');
      // Gerekçe OKUNUR: hem ret yanıtında hem ekranın kullandığı ayrıntı okumasında alan notu olarak döner.
      const read: any = await controller.getOne(req(reviewerB), submissionId);
      for (const view of [rejected, read]) {
        expect(view.fields.filter((field: any) => field.reviewStatus === 'REJECTED').map((field: any) => field.reviewNote)).toEqual(['Belgeler eksik', 'Belgeler eksik']);
      }
      expect(await fieldRow(fields[0])).toMatchObject({ reviewStatus: 'APPROVED', reviewNote: 'uygun' });
      expect(await fieldRow(fields[1])).toMatchObject({ reviewStatus: 'REJECTED', reviewNote: 'Belgeler eksik' });
      expect(await fieldRow(fields[2])).toMatchObject({ reviewStatus: 'REJECTED', reviewNote: 'Belgeler eksik' });
      const meta: any = (await reviewAudits()).at(-1)!.metadata;
      expect(meta).toMatchObject({ commandType: 'INTAKE_REVIEW_SUBMISSION_REJECT', submissionId, rejectedFieldCount: 2, rejectionNoteStoredOn: 'FIELDS' });
      expect(meta).not.toHaveProperty('rejectionNote');
    });

    it('gerekçeyi taşıyacak bekleyen alan yoksa gerekçe denetim kaydına yazılır', async () => {
      await controller.bulkReview(req(reviewerA), submissionId, { fieldIds: fields, decision: 'APPROVE' } as any);
      await controller.reject(req(reviewerA), submissionId, { note: 'Yanlis dosya' } as any);
      const meta: any = (await reviewAudits()).at(-1)!.metadata;
      expect(meta).toMatchObject({ rejectedFieldCount: 0, rejectionNoteStoredOn: 'AUDIT', rejectionNote: 'Yanlis dosya' });
    });
  });

  describe('§3.11 ilk aktarım incelemeyi dondurmaz', () => {
    function promotion() {
      return new ClientIntakePromotionService(db, audit, new OfficeApprovalService(db, audit), new CaseDebtorLifecycleGuardService(db));
    }

    it('bekleyen alanı olan gönderim ilk aktarımda "tamamlandı" olmaz; kalan alanlar kararlanır; ortak kural COMPLETED hesaplar', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any);
      const promoted = await promotion().promoteSoftField(tenantId, fields[0], reviewerA, debtorId);
      // Eski kural burada COMPLETED yazıyor ve inceleme donuyordu (iki alan hâlâ bekliyor).
      expect(promoted.submissionStatus).toBe('PARTIALLY_PROMOTED');
      expect((await submission()).status).toBe('PARTIALLY_PROMOTED');

      // Kısmen aktarılmış gönderimde kalan alan reddedilebilir / onaylanabilir.
      await controller.reviewField(req(reviewerA), fields[1], { decision: 'REJECT' } as any);
      expect((await submission()).status).toBe('PARTIALLY_PROMOTED'); // bir alan hâlâ bekliyor
      await controller.reviewField(req(reviewerA), fields[2], { decision: 'APPROVE' } as any);
      expect((await submission()).status).toBe('PARTIALLY_PROMOTED'); // onaylı ama aktarılmamış alan var
      // Onaylanmış ama aktarılmamış alan reddedilebilir; bekleyen kalmadı ve onaylıların tamamı aktarılmış.
      await controller.reviewField(req(reviewerA), fields[2], { decision: 'REJECT' } as any);
      expect((await submission()).status).toBe('COMPLETED');
    });

    // F08 R03 PR-11 (§7.10): BEŞ alanlı gönderim — biri aktarıldıktan sonra kalan DÖRT bekleyen alan kararlanabilir.
    it('beş alandan biri aktarıldıktan sonra kalan dört bekleyen alan kararlanır; bekleyen varken gönderim "tamamlandı" değildir', async () => {
      const extra = await Promise.all((['COMMERCIAL_RELATION', 'FAMILY_CIRCLE'] as const).map(category =>
        db.clientIntakeField.create({ data: { submissionId, category, value: `sentetik ek beyan ${category}`, reviewStatus: 'PENDING' }, select: { id: true } })));
      const all = [...fields, ...extra.map(field => field.id)];
      expect(all).toHaveLength(5);

      await controller.reviewField(req(reviewerA), all[0], { decision: 'APPROVE' } as any);
      const promoted = await promotion().promoteSoftField(tenantId, all[0], reviewerA, debtorId);
      expect(promoted.submissionStatus).toBe('PARTIALLY_PROMOTED');
      expect(await db.clientIntakeField.count({ where: { submissionId, reviewStatus: 'PENDING' } })).toBe(4);

      // Kalan dört bekleyen alanın her biri ayrı ayrı kararlanır (tek alan + toplu yol); her adımda bekleyen kaldıkça COMPLETED değildir.
      await controller.reviewField(req(reviewerA), all[1], { decision: 'APPROVE' } as any);
      expect((await fieldRow(all[1])).reviewStatus).toBe('APPROVED');
      expect((await submission()).status).toBe('PARTIALLY_PROMOTED');
      await controller.reviewField(req(reviewerB), all[2], { decision: 'REJECT' } as any);
      expect((await fieldRow(all[2])).reviewStatus).toBe('REJECTED');
      expect((await submission()).status).toBe('PARTIALLY_PROMOTED');
      const bulk: any = await controller.bulkReview(req(reviewerA), submissionId, { fieldIds: [all[3], all[4]], decision: 'REJECT' } as any);
      expect(bulk.bulkResult).toMatchObject({ requested: 2, applied: 2, rejected: 0 });
      expect((await fieldRow(all[3])).reviewStatus).toBe('REJECTED');
      expect((await fieldRow(all[4])).reviewStatus).toBe('REJECTED');
      expect(await db.clientIntakeField.count({ where: { submissionId, reviewStatus: 'PENDING' } })).toBe(0);
      // Bekleyen kalmadı ama onaylı + aktarılmamış alan (all[1]) var: gönderim hâlâ "tamamlandı" değildir.
      expect((await submission()).status).toBe('PARTIALLY_PROMOTED');
      // Aktarılmış alan değişmemiştir.
      expect(await fieldRow(all[0])).toMatchObject({ reviewStatus: 'APPROVED' });
      expect((await fieldRow(all[0])).promotedRefId).not.toBeNull();
    });

    it('aktarılmış alan değiştirilemez (aktarım kapısı gevşemez) ve tamamlanmış gönderimde karar verilemez', async () => {
      await controller.bulkReview(req(reviewerA), submissionId, { fieldIds: [fields[0]], decision: 'APPROVE' } as any);
      await controller.bulkReview(req(reviewerA), submissionId, { fieldIds: [fields[1], fields[2]], decision: 'REJECT' } as any);
      const promoted = await promotion().promoteSoftField(tenantId, fields[0], reviewerA, debtorId);
      expect(promoted.submissionStatus).toBe('COMPLETED'); // bekleyen yok, onaylıların tamamı aktarıldı
      await expect(controller.reviewField(req(reviewerA), fields[0], { decision: 'REJECT' } as any)).rejects.toMatchObject({ status: 400 });
      await expect(controller.reviewField(req(reviewerA), fields[1], { decision: 'APPROVE' } as any)).rejects.toMatchObject({ status: 400 });
      const first = await fieldRow(fields[0]);
      expect(first.reviewStatus).toBe('APPROVED');
      expect(first.promotedRefId).not.toBeNull();
    });

    it('kısmen aktarılmış gönderimde aktarılmış alan toplu kararda reddedilenlere yazılır', async () => {
      await controller.reviewField(req(reviewerA), fields[0], { decision: 'APPROVE' } as any);
      await promotion().promoteSoftField(tenantId, fields[0], reviewerA, debtorId);
      const result: any = await controller.bulkReview(req(reviewerA), submissionId, { fieldIds: fields, decision: 'REJECT' } as any);
      expect(result.bulkResult).toMatchObject({ requested: 3, applied: 2, rejected: 1, rejectedFields: [{ fieldId: fields[0], reason: 'PROMOTED' }] });
      expect((await submission()).status).toBe('COMPLETED');
    });
  });
});
