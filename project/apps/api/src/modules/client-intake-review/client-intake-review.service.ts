import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { ClientIntakeSubmissionStatus, ClientIntakeFieldReviewStatus, Prisma } from '@prisma/client';
import { CLIENT_INTAKE_WRITE_TX, lockClientIntakeFieldSubmission, lockClientIntakeSubmission } from '../../common/client-intake-submission-lock';
import { computeClientIntakeSubmissionStatus } from '../../common/client-intake-submission-status';

export interface ClientIntakeReviewCommandTarget {
  submissionId: string;
  clientId: string;
}

type ReviewDecision = 'APPROVE' | 'REJECT';
type ExpectedReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

/** İnceleme yazımı seçenekleri (F08 R03 PR-4). */
export interface ClientIntakeReviewWriteOptions {
  /** Çağıranın açtığı işlem: yetki okuması + karar + denetim kaydı AYNI işlemde (§3.7, §3.8). */
  tx?: Prisma.TransactionClient;
  /** Çağıranın ekranda gördüğü alan durumu (§3.9); uyuşmazlıkta 409. */
  expectedReviewStatus?: ExpectedReviewStatus;
  /**
   * İşlem AÇILMADAN önce okunan alan durumları (§3.9). Yetki aşaması kişi başına kilit beklettiği
   * için, aynı kişinin eşzamanlı iki zıt isteğinde işlem içi okuma kazananın yazdığını görür;
   * işlem öncesi anlık görüntü bu durumu da yakalar. Verilmezse işlem içinde okunur.
   */
  seenBeforeTransaction?: ReadonlyMap<string, ClientIntakeFieldReviewStatus>;
}

/** Toplu kararda reddedilen alanın nedeni (ham beyan değeri taşımaz). */
export type ClientIntakeBulkRejectReason = 'NOT_IN_SUBMISSION' | 'PROMOTED' | 'STATUS_CONFLICT';

export interface ClientIntakeBulkReviewResult {
  requested: number;
  applied: number;
  rejected: number;
  rejectedFields: Array<{ fieldId: string; reason: ClientIntakeBulkRejectReason }>;
}

/** Alan kararı çakışması / eşleşmeyen toplu karar için sabit neden kodu. */
export const CLIENT_INTAKE_FIELD_REVIEW_CONFLICT = 'CLIENT_INTAKE_FIELD_REVIEW_CONFLICT';

/** Alan kararının verilebildiği gönderim durumları (§3.11: ilk aktarım incelemeyi dondurmaz). */
const FIELD_DECIDABLE_STATUSES: readonly ClientIntakeSubmissionStatus[] = [
  ClientIntakeSubmissionStatus.IN_REVIEW,
  ClientIntakeSubmissionStatus.PARTIALLY_PROMOTED,
];

/**
 * Client Intake Review Queue servisi (Faz 4.5) — personel/JWT.
 *
 * ⛔ MİMARİ SINIR (kritik): 4.5 KANONİĞE YAZMAZ. Bu servis YALNIZ PrismaService'e
 * bağlıdır; ClientIntelStatement/DebtorAddress/Asset/DebtorCommunication veya promote
 * servisi INJECT EDİLMEZ. Yalnız ClientIntakeSubmission/Field lifecycle'ını işaretler.
 * Promote (kanoniğe yazım) AYRI faz/modüldür (4.6). Sınır kaybolursa review anlamsızlaşır.
 *
 * KURALLAR:
 * - claim ZORUNLU (review öncesi IN_REVIEW + claimedById/claimedAt).
 * - field review tek tek + aynı submission içinde toplu (submission'lar arası YOK).
 * - IN_REVIEW'de karar değişebilir; PROMOTED (promotedRefId dolu) alan DEĞİŞTİRİLEMEZ.
 * - reject-submission: PENDING alanları REJECTED yapar, APPROVED'a DOKUNMAZ.
 *
 * F08 R03 PR-4:
 * - §3.9: alan kararı koşullu yazılır; eşzamanlı zıt karar ve görülen durumla uyuşmayan karar 409.
 *   Toplu kararda eşleşmeyen alan sessizce atlanmaz, `bulkResult` içinde ayrı sayılır.
 * - §3.10: gönderim reddinin gerekçesi reddedilen alanların `reviewNote` alanına yazılır.
 * - §3.11: kısmen aktarılmış gönderimde kalan alanlar kararlanabilir; durum ortak kuralla hesaplanır.
 * - §3.7 / §3.8: yazım yöntemleri çağıranın işlemini (`opts.tx`) kabul eder.
 */
@Injectable()
export class ClientIntakeReviewService {
  constructor(private prisma: PrismaService) {}

  /**
   * İnceleme kuyruğu (default CLIENT_SUBMITTED + IN_REVIEW).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.listQueue() → GET /client-intake-submissions?status=&caseId=
   * </remarks>
   */
  async listQueue(tenantId: string, params: { status?: ClientIntakeSubmissionStatus; caseId?: string }, caseFilter?: Prisma.CaseWhereInput) {
    // caseFilter (F02 P3 tarama S5): verilirse yalnız bu dosya süzgecine uyan dosyaların gönderimleri döner.
    return this.prisma.clientIntakeSubmission.findMany({
      where: {
        tenantId,
        ...(caseFilter ? { case: caseFilter } : {}),
        ...(params.caseId ? { caseId: params.caseId } : {}),
        ...(params.status
          ? { status: params.status }
          : { status: { in: [ClientIntakeSubmissionStatus.CLIENT_SUBMITTED, ClientIntakeSubmissionStatus.IN_REVIEW] } }),
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Tek gönderim + alanlar.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.getOne() → GET /client-intake-submissions/:id
   * </remarks>
   */
  async getOne(tenantId: string, id: string, db: Prisma.TransactionClient = this.prisma) {
    const sub = await db.clientIntakeSubmission.findFirst({
      where: { id, tenantId },
      include: { fields: { orderBy: { createdAt: 'asc' } } },
    });
    if (!sub) throw new NotFoundException('Gönderim bulunamadı');
    return sub;
  }

  /**
   * Review mutation gate'i için tenant-bound, PII içermeyen güvenilir hedef bağlamı.
   *
   * @remarks Çağrıldığı yerler: ClientIntakeReviewController.claim/bulkReview/reject.
   */
  async getCommandTargetBySubmission(
    tenantId: string,
    submissionId: string,
  ): Promise<ClientIntakeReviewCommandTarget> {
    const submission = await this.prisma.clientIntakeSubmission.findFirst({
      where: { id: submissionId, tenantId },
      select: { id: true, clientId: true },
    });
    if (!submission) throw new NotFoundException('Gönderim bulunamadı');
    return { submissionId: submission.id, clientId: submission.clientId };
  }

  /**
   * Field review gate'i için field → submission → tenant zincirinden güvenilir hedef bağlamı.
   *
   * @remarks Çağrıldığı yer: ClientIntakeReviewController.reviewField().
   */
  async getCommandTargetByField(
    tenantId: string,
    fieldId: string,
  ): Promise<ClientIntakeReviewCommandTarget> {
    const field = await this.prisma.clientIntakeField.findFirst({
      where: { id: fieldId, submission: { tenantId } },
      select: { submission: { select: { id: true, clientId: true } } },
    });
    if (!field) throw new NotFoundException('Alan bulunamadı');
    return { submissionId: field.submission.id, clientId: field.submission.clientId };
  }

  /**
   * İnceleme yazımının işlemi: yetki okuması, karar ve denetim kaydı bu işlemin içinde koşar.
   *
   * @remarks Çağrıldığı yer: ClientIntakeReviewController.runReviewCommand().
   */
  runInReviewTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, CLIENT_INTAKE_WRITE_TX);
  }

  /**
   * Alan durumlarının işlem ÖNCESİ anlık görüntüsü (§3.9; yalnız durum, ham değer okunmaz).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.reviewField() / bulkReview() — işlem açılmadan önce
   * </remarks>
   */
  async snapshotFieldReviewStatuses(
    tenantId: string,
    fieldIds: string[],
  ): Promise<ReadonlyMap<string, ClientIntakeFieldReviewStatus>> {
    const rows = await this.prisma.clientIntakeField.findMany({
      where: { id: { in: Array.from(new Set(fieldIds)) }, submission: { tenantId } },
      select: { id: true, reviewStatus: true },
    });
    return new Map((rows ?? []).map(row => [row.id, row.reviewStatus]));
  }

  /**
   * İncelemeyi üstlen (CLIENT_SUBMITTED → IN_REVIEW + claimedById/claimedAt). ZORUNLU.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.claim() → POST /client-intake-submissions/:id/claim
   * </remarks>
   */
  async claim(tenantId: string, id: string, userId: string, opts: ClientIntakeReviewWriteOptions = {}) {
    return this.inTx(opts.tx, async tx => {
      await lockClientIntakeSubmission(tx, tenantId, id);
      const sub = await this.findOwned(tenantId, id, tx);
      if (sub.status !== ClientIntakeSubmissionStatus.CLIENT_SUBMITTED) {
        throw new BadRequestException(`Yalnız CLIENT_SUBMITTED üstlenilebilir (durum: ${sub.status})`);
      }
      return tx.clientIntakeSubmission.update({
        where: { id, tenantId },
        data: { status: ClientIntakeSubmissionStatus.IN_REVIEW, claimedById: userId, claimedAt: new Date() },
      });
    });
  }

  /**
   * Tek alan review (APPROVE/REJECT). Submission IN_REVIEW ya da PARTIALLY_PROMOTED olmalı;
   * promote edilmiş alan dokunulamaz. Eşzamanlı zıt karar / görülen durumla uyuşmayan karar 409.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.reviewField() → POST /client-intake-fields/:fieldId/review
   * </remarks>
   */
  async reviewField(
    tenantId: string,
    fieldId: string,
    userId: string,
    decision: ReviewDecision,
    note?: string,
    opts: ClientIntakeReviewWriteOptions = {},
  ) {
    return this.inTx(opts.tx, async tx => {
      // Kilit beklemeden ÖNCEKİ durum: kilit beklerken başka karar yazıldıysa fark buradan anlaşılır.
      const seen = opts.seenBeforeTransaction
        ? { reviewStatus: opts.seenBeforeTransaction.get(fieldId) }
        : await tx.clientIntakeField.findFirst({
            where: { id: fieldId, submission: { tenantId } },
            select: { reviewStatus: true },
          });
      const submissionId = await lockClientIntakeFieldSubmission(tx, tenantId, fieldId);
      const field = await tx.clientIntakeField.findFirst({
        where: { id: fieldId, submissionId, submission: { tenantId } },
        select: { id: true, promotedRefId: true, reviewStatus: true, submission: { select: { id: true, status: true } } },
      });
      if (!field) throw new NotFoundException('Alan bulunamadı');
      this.assertReviewable(field.submission.status, field.promotedRefId);
      const reviewStatus = decision === 'APPROVE' ? ClientIntakeFieldReviewStatus.APPROVED : ClientIntakeFieldReviewStatus.REJECTED;
      if (this.isConflicting(field.reviewStatus, reviewStatus, seen?.reviewStatus, opts.expectedReviewStatus)) {
        throw this.fieldConflict();
      }
      // Koşullu yazım: okunan durum hâlâ aynıysa yazılır (kilit altında her zaman 1; savunma katmanı).
      const written = await tx.clientIntakeField.updateMany({
        where: { id: fieldId, submissionId, promotedRefId: null, reviewStatus: field.reviewStatus },
        data: { reviewStatus, reviewNote: note ?? null },
      });
      if (written.count !== 1) throw this.fieldConflict();
      await this.stampReviewed(tx, tenantId, submissionId, userId, field.submission.status);
      return this.getOne(tenantId, submissionId, tx);
    });
  }

  /**
   * Toplu field review — YALNIZ aynı submission içindeki seçili alanlar (promote edilmemiş).
   * Eşleşmeyen alan sessizce atlanmaz: yanıt `bulkResult` ile uygulanan ve reddedileni ayrı sayar;
   * hiçbir alan uygulanamadıysa 409.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.bulkReview() → POST /client-intake-submissions/:id/fields/bulk-review
   * </remarks>
   */
  async bulkReviewFields(
    tenantId: string,
    submissionId: string,
    userId: string,
    fieldIds: string[],
    decision: ReviewDecision,
    note?: string,
    opts: ClientIntakeReviewWriteOptions = {},
  ) {
    return this.inTx(opts.tx, async tx => {
      const requestedIds = Array.from(new Set(fieldIds));
      const seenRows = opts.seenBeforeTransaction
        ? []
        : await tx.clientIntakeField.findMany({
            where: { id: { in: requestedIds }, submissionId, submission: { tenantId } },
            select: { id: true, reviewStatus: true },
          });
      const seen: ReadonlyMap<string, ClientIntakeFieldReviewStatus> =
        opts.seenBeforeTransaction ?? new Map((seenRows ?? []).map(row => [row.id, row.reviewStatus]));
      await lockClientIntakeSubmission(tx, tenantId, submissionId);
      const sub = await this.findOwned(tenantId, submissionId, tx);
      if (!FIELD_DECIDABLE_STATUSES.includes(sub.status)) {
        throw new BadRequestException(`Toplu review için submission IN_REVIEW olmalı (durum: ${sub.status})`);
      }
      const reviewStatus = decision === 'APPROVE' ? ClientIntakeFieldReviewStatus.APPROVED : ClientIntakeFieldReviewStatus.REJECTED;
      const rows = await tx.clientIntakeField.findMany({
        where: { id: { in: requestedIds }, submissionId, submission: { tenantId } },
        select: { id: true, reviewStatus: true, promotedRefId: true },
      });
      const current = new Map((rows ?? []).map(row => [row.id, row]));
      const applicable: string[] = [];
      const rejectedFields: ClientIntakeBulkReviewResult['rejectedFields'] = [];
      for (const fieldId of requestedIds) {
        const row = current.get(fieldId);
        if (!row) rejectedFields.push({ fieldId, reason: 'NOT_IN_SUBMISSION' });
        else if (row.promotedRefId) rejectedFields.push({ fieldId, reason: 'PROMOTED' });
        else if (this.isConflicting(row.reviewStatus, reviewStatus, seen.get(fieldId), opts.expectedReviewStatus)) {
          rejectedFields.push({ fieldId, reason: 'STATUS_CONFLICT' });
        } else applicable.push(fieldId);
      }
      const bulkResult: ClientIntakeBulkReviewResult = {
        requested: requestedIds.length,
        applied: 0,
        rejected: rejectedFields.length,
        rejectedFields,
      };
      if (applicable.length === 0) {
        throw new ConflictException({
          message: 'Seçilen alanların hiçbirine karar uygulanamadı. Sayfayı yenileyip yeniden deneyin.',
          reasonCode: CLIENT_INTAKE_FIELD_REVIEW_CONFLICT,
          bulkResult,
        });
      }
      const written = await tx.clientIntakeField.updateMany({
        where: { id: { in: applicable }, submissionId, promotedRefId: null },
        data: { reviewStatus, reviewNote: note ?? null },
      });
      if (written.count !== applicable.length) throw this.fieldConflict();
      bulkResult.applied = written.count;
      await this.stampReviewed(tx, tenantId, submissionId, userId, sub.status);
      const submission = await this.getOne(tenantId, submissionId, tx);
      return { ...submission, bulkResult };
    });
  }

  /**
   * Gönderimi reddet (→ REJECTED). PENDING alanlar REJECTED olur; APPROVED'a DOKUNMAZ (45-4).
   * Gerekçe reddedilen alanların `reviewNote` alanına yazılır; reddedilecek alan yoksa çağıran
   * gerekçeyi denetim kaydına koyar (`rejection.noteStoredOn`). Şema eklenmez (§3.10).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeReviewController.reject() → POST /client-intake-submissions/:id/reject
   * </remarks>
   */
  async rejectSubmission(tenantId: string, id: string, userId: string, note?: string, opts: ClientIntakeReviewWriteOptions = {}) {
    return this.inTx(opts.tx, async tx => {
      await lockClientIntakeSubmission(tx, tenantId, id);
      const sub = await this.findOwned(tenantId, id, tx);
      if (sub.status !== ClientIntakeSubmissionStatus.CLIENT_SUBMITTED && sub.status !== ClientIntakeSubmissionStatus.IN_REVIEW) {
        throw new BadRequestException(`Bu gönderim reddedilemez (durum: ${sub.status})`);
      }
      await tx.clientIntakeSubmission.update({
        where: { id, tenantId },
        data: { status: ClientIntakeSubmissionStatus.REJECTED, reviewedById: userId, reviewedAt: new Date() },
      });
      const reason = typeof note === 'string' && note.trim() ? note.trim() : null;
      // YALNIZ PENDING → REJECTED; APPROVED alanlara dokunma.
      const pendingWhere = { submissionId: id, reviewStatus: ClientIntakeFieldReviewStatus.PENDING, promotedRefId: null };
      // F08 R03 PR-11 (§3.7): bu kararla reddedilen alanların kimlikleri denetim kaydı için okunur (yalnız kimlik;
      // ham beyan değeri okunmaz). Gönderim satırı yukarıda kilitlidir: okuma ile yazım arasında alan durumu değişmez.
      const pendingFields = await tx.clientIntakeField.findMany({ where: pendingWhere, select: { id: true }, orderBy: { createdAt: 'asc' } });
      const rejectedFields = await tx.clientIntakeField.updateMany({
        where: pendingWhere,
        data: { reviewStatus: ClientIntakeFieldReviewStatus.REJECTED, ...(reason ? { reviewNote: reason } : {}) },
      });
      const rejectedFieldCount = rejectedFields?.count ?? 0;
      const rejectedFieldIds = (pendingFields ?? []).map(field => field.id);
      const submission = await this.getOne(tenantId, id, tx);
      const noteStoredOn: 'FIELDS' | 'AUDIT' | 'NONE' = !reason ? 'NONE' : rejectedFieldCount > 0 ? 'FIELDS' : 'AUDIT';
      return { ...submission, rejection: { rejectedFieldCount, noteStoredOn, rejectedFieldIds } };
    });
  }

  // ==================== iç yardımcılar ====================

  private inTx<T>(tx: Prisma.TransactionClient | undefined, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : this.prisma.$transaction(fn, CLIENT_INTAKE_WRITE_TX);
  }

  private fieldConflict(): ConflictException {
    return new ConflictException({
      message: 'Bu alanın inceleme durumu siz karar verirken değişti. Sayfayı yenileyip yeniden deneyin.',
      reasonCode: CLIENT_INTAKE_FIELD_REVIEW_CONFLICT,
    });
  }

  /**
   * Zıt karar çakışması (§3.9). Aynı karar zaten yazılıysa çakışma yoktur.
   * - Çağıran gördüğü durumu verdiyse: güncel durum ondan farklıysa çakışma.
   * - Vermediyse: yalnız kilit beklerken (aynı anda) değişen durum çakışmadır; sırayla verilen
   *   karar değişikliği serbest kalır ("IN_REVIEW'de karar değişebilir").
   */
  private isConflicting(
    current: ClientIntakeFieldReviewStatus,
    target: ClientIntakeFieldReviewStatus,
    seenBeforeLock: ClientIntakeFieldReviewStatus | undefined,
    expected: ExpectedReviewStatus | undefined,
  ): boolean {
    if (current === target) return false;
    if (expected) return current !== expected;
    return seenBeforeLock !== undefined && seenBeforeLock !== current;
  }

  /** Karar damgası + (kısmen aktarılmış gönderimde) ortak kuralla durum hesabı (§3.11). */
  private async stampReviewed(
    tx: Prisma.TransactionClient,
    tenantId: string,
    submissionId: string,
    userId: string,
    currentStatus: ClientIntakeSubmissionStatus,
  ): Promise<void> {
    let status = currentStatus;
    if (currentStatus === ClientIntakeSubmissionStatus.PARTIALLY_PROMOTED) {
      const [pending, approved, promoted] = await Promise.all([
        tx.clientIntakeField.count({ where: { submissionId, reviewStatus: ClientIntakeFieldReviewStatus.PENDING } }),
        tx.clientIntakeField.count({ where: { submissionId, reviewStatus: ClientIntakeFieldReviewStatus.APPROVED } }),
        tx.clientIntakeField.count({
          where: { submissionId, reviewStatus: ClientIntakeFieldReviewStatus.APPROVED, promotedRefId: { not: null } },
        }),
      ]);
      status = computeClientIntakeSubmissionStatus({ pending, approved, promoted }, currentStatus);
    }
    await tx.clientIntakeSubmission.update({
      where: { id: submissionId, tenantId },
      data: { reviewedById: userId, reviewedAt: new Date(), ...(status !== currentStatus ? { status } : {}) },
    });
  }

  /** Review yapılabilir mi: submission IN_REVIEW / PARTIALLY_PROMOTED + alan promote edilmemiş. */
  private assertReviewable(submissionStatus: ClientIntakeSubmissionStatus, promotedRefId: string | null) {
    if (!FIELD_DECIDABLE_STATUSES.includes(submissionStatus)) {
      throw new BadRequestException(`Önce claim gerekli / uygun durum değil (durum: ${submissionStatus})`);
    }
    if (promotedRefId) {
      throw new BadRequestException('Promote edilmiş alan 4.5 ile değiştirilemez');
    }
  }

  private async findOwned(tenantId: string, id: string, db: Prisma.TransactionClient = this.prisma) {
    const sub = await db.clientIntakeSubmission.findFirst({ where: { id, tenantId }, select: { id: true, status: true } });
    if (!sub) throw new NotFoundException('Gönderim bulunamadı');
    return sub;
  }
}
