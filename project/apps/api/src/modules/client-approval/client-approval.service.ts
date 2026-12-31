import { assertClientObjectScope, clientObjectScope } from '../client/client-object-scope';
import { assertOwnedObjectClientScope } from '../client/client-owned-object-scope';
import { refuseOutOfScopeFinanceRecord } from '../work-scope-permission/client-finance-scope';
import { approvalRequestMessageKey, CLIENT_APPROVAL_MESSAGE_TYPE } from '../work-scope-permission/notification-finance-scope';
import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import {
  ClientApprovalStatus,
  ClientApprovalEventType,
  ClientApprovalDecision,
  ClientApprovalSubjectType,
  Prisma,
} from '@prisma/client';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { OfficeService } from '@/modules/office/office.service';
import {
  CreateClientApprovalRequestDto,
  DecisionClientApprovalDto,
} from './dto/client-approval.dto';

const TERMINAL: ClientApprovalStatus[] = [
  ClientApprovalStatus.APPROVED,
  ClientApprovalStatus.REJECTED,
  ClientApprovalStatus.EXPIRED,
  ClientApprovalStatus.CANCELLED,
];

/** Var olmayan ve kapsam dışındaki onay talebinin ortak 404 metni (K-EK-09). */
const APPROVAL_NOT_FOUND = 'Onay talebi bulunamadı';

/**
 * Müvekkil Onay Defteri servisi (PR-2).
 *
 * DEFTER, karar motoru DEĞİL: CPE (policy-engine) hâlâ tek karar otoritesi.
 * Bu servis CPE'yi çağırmaz, CPE kararını veya ExpenseRequest state'ini DEĞİŞTİRMEZ.
 *
 * İLKELER:
 * - subjectId POLİMORFİK (FK yok). EXPENSE_REQUEST tipinde talep aynı dosya + müvekkilde aranır; etiket daima talepten üretilir.
 * - Terminal kararlar (APPROVED/REJECTED/EXPIRED/CANCELLED) değişmez; düzeltme = yeni request.
 * - Her geçiş tek transaction'da: request update + ClientApprovalEvent (append-only) create.
 * - Multitenant: tüm okuma/yazma tenantId ile filtrelenir; FK hedefleri aynı tenant doğrulanır.
 * - update/delete + PATCH/PUT/DELETE route SUNULMAZ (immutability).
 */
@Injectable()
export class ClientApprovalService {
  private readonly logger = new Logger(ClientApprovalService.name);

  constructor(
    private prisma: PrismaService,
    private dispatcher: NotificationDispatcherService,
    private office: OfficeService,
  ) {}

  /**
   * Onay talebi oluştur (DRAFT) + CREATED event.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.create() → POST /client-approvals/case/:caseId
   * </remarks>
   */
  async create(tenantId: string, caseId: string, userId: string, dto: CreateClientApprovalRequestDto) {
    await assertClientObjectScope(this.prisma, tenantId, userId, dto.clientId, caseId);
    const caseItem = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });
    if (!caseItem) throw new NotFoundException('Takip bulunamadı');

    return this.prisma.$transaction(async (tx) => {
      await assertClientObjectScope(tx, tenantId, userId, dto.clientId, caseId);
      // F08 R03 PR-3 (§3.1): pasif müvekkile onay kaydı açılmaz. Kayıtla AYNI işlemde okunur.
      await this.assertActiveClient(tx, tenantId, dto.clientId);

      // F08 R03 PR-3 (§3.15): konu masraf talebi ise AYNI dosyaya ve müvekkile ait olmalıdır
      // (eski "gevşek bağ" kalktı); etiketteki para birimi talebin kendi para birimidir.
      // Boş / yalnız boşluk konu kimliği "konu yok" sayılır ve NULL saklanır (boş dize ile doğrulama atlanamaz).
      const subjectId = typeof dto.subjectId === 'string' && dto.subjectId.trim() ? dto.subjectId.trim() : null;
      // F08 EK-3: konu masraf talebiyse çağıranın etiketi YOK SAYILIR (talep kimliği verilmediyse etiket boş kalır).
      const isExpense = dto.subjectType === ClientApprovalSubjectType.EXPENSE_REQUEST;
      let subjectLabel = isExpense ? null : (dto.subjectLabel ?? null);
      if (isExpense && subjectId) {
        const er = await tx.expenseRequest.findFirst({
          where: { id: subjectId, tenantId, caseId, clientId: dto.clientId },
          select: { id: true, totalAmount: true, currency: true },
        });
        if (!er) throw new NotFoundException('Masraf talebi bulunamadı');
        subjectLabel = `Masraf talebi #${er.id.slice(0, 8)} (${er.totalAmount} ${er.currency})`;
      }

      const request = await tx.clientApprovalRequest.create({
        data: {
          tenantId,
          caseId,
          clientId: dto.clientId,
          subjectType: dto.subjectType,
          subjectId,
          subjectLabel,
          title: dto.title ?? null,
          description: dto.description ?? null,
          channel: dto.channel ?? undefined,
          expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
          status: ClientApprovalStatus.DRAFT,
          requestedById: userId,
        },
      });
      await this.writeEvent(tx, request.id, {
        eventType: ClientApprovalEventType.CREATED,
        fromStatus: null,
        toStatus: ClientApprovalStatus.DRAFT,
        byUserId: userId,
      });
      return request;
    });
  }

  /**
   * Müvekkile gönderildi olarak işaretle (DRAFT → SENT), ardından ileti. Avukat olmayan kişinin iletisi hemen gitmez, dosyanın sorumlu
   * avukatının onayını bekler (S34-A); kaydın durumu bundan etkilenmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.send() → POST /client-approvals/:id/send
   * </remarks>
   */
  async send(tenantId: string, id: string, userId: string, note?: string) {
    const updated = await this.transition(tenantId, id, userId, {
      allowedFrom: [ClientApprovalStatus.DRAFT],
      to: ClientApprovalStatus.SENT,
      eventType: ClientApprovalEventType.SENT,
      extra: { sentAt: new Date() },
      note,
      requireActiveClient: true,
    });
    // State commit edildi → mail BEST-EFFORT (başarısızlık state'i değiştirmez)
    await this.notify(tenantId, userId, updated, 'APPROVAL_REQUEST');
    return updated;
  }

  /**
   * Müvekkil kararı (SENT → APPROVED/REJECTED).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.decision() → POST /client-approvals/:id/decision
   * </remarks>
   */
  async decision(tenantId: string, id: string, userId: string, dto: DecisionClientApprovalDto) {
    const approve = dto.decision === ClientApprovalDecision.APPROVE;
    const updated = await this.transition(tenantId, id, userId, {
      allowedFrom: [ClientApprovalStatus.SENT],
      to: approve ? ClientApprovalStatus.APPROVED : ClientApprovalStatus.REJECTED,
      eventType: approve ? ClientApprovalEventType.APPROVED : ClientApprovalEventType.REJECTED,
      extra: { decidedAt: new Date(), decision: dto.decision, decisionNote: dto.note ?? null },
      note: dto.note,
      requireActiveClient: true,
    });
    // State commit edildi → onay sonucu maili BEST-EFFORT
    await this.notify(tenantId, userId, updated, 'APPROVAL_RESULT');
    return updated;
  }

  /**
   * İptal et (DRAFT|SENT → CANCELLED). Kayıt silinmez.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.cancel() → POST /client-approvals/:id/cancel
   * </remarks>
   */
  async cancel(tenantId: string, id: string, userId: string, note?: string) {
    return this.transition(tenantId, id, userId, {
      allowedFrom: [ClientApprovalStatus.DRAFT, ClientApprovalStatus.SENT],
      to: ClientApprovalStatus.CANCELLED,
      eventType: ClientApprovalEventType.CANCELLED,
      note,
    });
  }

  /**
   * Süresi doldu (SENT → EXPIRED) — MANUEL tetik (cron yok, M2-2).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.expire() → POST /client-approvals/:id/expire
   * </remarks>
   */
  async expire(tenantId: string, id: string, userId: string, note?: string) {
    return this.transition(tenantId, id, userId, {
      allowedFrom: [ClientApprovalStatus.SENT],
      to: ClientApprovalStatus.EXPIRED,
      eventType: ClientApprovalEventType.EXPIRED,
      note,
    });
  }

  /**
   * Dosya bazlı liste (opsiyonel status filtresi; default: tümü).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.listByCase() → GET /client-approvals/case/:caseId?status=
   * </remarks>
   */
  async listByCase(tenantId: string, caseId: string, status?: ClientApprovalStatus, actorUserId?: string) {
    const scope = await clientObjectScope(this.prisma, tenantId, actorUserId, caseId);
    const parent = await this.prisma.client.findFirst({ where: { tenantId, AND: [scope] }, select: { id: true } });
    if (!parent) throw new NotFoundException('Takip/müvekkil ilişkisi bulunamadı');
    return this.prisma.clientApprovalRequest.findMany({
      where: { tenantId, caseId, client: { AND: [scope] }, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Tek kayıt + event geçmişi (append-only defter).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientApprovalController.findOne() → GET /client-approvals/:id
   * </remarks>
   */
  async findOne(tenantId: string, id: string, actorUserId?: string) {
    const record = await this.prisma.clientApprovalRequest.findFirst({
      where: { id, tenantId },
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!record) throw new NotFoundException(APPROVAL_NOT_FOUND);
    await this.assertApprovalScope(this.prisma, tenantId, actorUserId, record.clientId, record.caseId);
    return record;
  }

  // ==================== mail tetiği (Faz 3.4) ====================

  /**
   * Onay maili — BEST-EFFORT. Token derleme + dispatch tamamen try/catch içinde:
   * mail (veya token okuması) başarısız olsa bile commit'li state DEĞİŞMEZ, throw etmez.
   * templateCode: APPROVAL_REQUEST (send) | APPROVAL_RESULT (decision).
   */
  private async notify(
    tenantId: string,
    userId: string,
    req: { id: string; clientId: string; caseId: string; subjectLabel: string | null; decision: ClientApprovalDecision | null },
    templateCode: 'APPROVAL_REQUEST' | 'APPROVAL_RESULT',
  ): Promise<void> {
    try {
      const [client, kase, office] = await Promise.all([
        this.prisma.client.findFirst({
          where: { id: req.clientId, tenantId },
          select: { displayName: true, name: true, firstName: true, lastName: true },
        }),
        this.prisma.case.findFirst({
          where: { id: req.caseId, tenantId },
          select: { fileNumber: true, executionFileNumber: true },
        }),
        this.office.getOfficeIdentity(tenantId),
      ]);

      const tokens: Record<string, string> = {
        clientName: client?.displayName || client?.name || [client?.firstName, client?.lastName].filter(Boolean).join(' ') || 'Müvekkil',
        caseFileNumber: kase?.fileNumber ?? '',
        executionFileNumber: kase?.executionFileNumber ?? '',
        subjectLabel: req.subjectLabel ?? '',
        officeName: office?.name ?? '',
      };
      if (templateCode === 'APPROVAL_RESULT') {
        tokens.decision = req.decision === ClientApprovalDecision.APPROVE ? 'Onaylandı' : 'Reddedildi';
      }

      await this.dispatcher.dispatch(tenantId, userId, {
        clientId: req.clientId,
        caseId: req.caseId,
        templateCode,
        type: 'CLIENT_APPROVAL',
        tokens,
        refType: 'ClientApprovalRequest',
        refId: req.id,
      });
    } catch (e: any) {
      this.logger.warn(`Onay maili tetiklenemedi (${templateCode}, ${req.id}): ${e.message}`);
    }
  }

  // ==================== iç yardımcılar ====================

  /** Kapsam dışındaki onay talebi, var olmayan taleple aynı yanıtı alır; mali izni eksik kişide bu yanıt uç kapısının 403'üdür (soru 17-B). */
  private async assertApprovalScope(
    db: Prisma.TransactionClient, tenantId: string, userId: string | undefined, clientId: string, caseId: string,
  ): Promise<void> {
    await assertOwnedObjectClientScope(APPROVAL_NOT_FOUND, db, tenantId, userId, clientId, caseId).catch((error) => {
      if (error instanceof NotFoundException) return refuseOutOfScopeFinanceRecord(db, tenantId, userId, APPROVAL_NOT_FOUND);
      throw error;
    });
  }

  /**
   * Ortak geçiş: tenant-sahipli kaydı bul, terminal/izin kontrolü, atomik update + event.
   *
   * <remarks>Çağrıldığı yerler: send, decision, cancel, expire. Son üçü bekleyen "Onayınız Gerekiyor" iletisini aynı işlemde geri çeker.</remarks>
   */
  private async transition(
    tenantId: string,
    id: string,
    userId: string,
    opts: {
      allowedFrom: ClientApprovalStatus[];
      to: ClientApprovalStatus;
      eventType: ClientApprovalEventType;
      extra?: Prisma.ClientApprovalRequestUpdateInput;
      note?: string;
      /** F08 R03 PR-3 (§3.1): yalnız gönder ve karar; iptal / süre dolumu pasif müvekkilde de açık kalır. */
      requireActiveClient?: true;
    },
  ) {
    const existing = await this.prisma.clientApprovalRequest.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true, clientId: true, caseId: true },
    });
    if (!existing) throw new NotFoundException(APPROVAL_NOT_FOUND);
    await this.assertApprovalScope(this.prisma, tenantId, userId, existing.clientId, existing.caseId);

    if (TERMINAL.includes(existing.status)) {
      throw new BadRequestException(
        `Terminal kayıt değiştirilemez (durum: ${existing.status}). Düzeltme için yeni onay talebi açın.`,
      );
    }
    if (!opts.allowedFrom.includes(existing.status)) {
      throw new BadRequestException(
        `Geçersiz geçiş: ${existing.status} → ${opts.to}`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.clientApprovalRequest.findFirst({ where: { id, tenantId }, select: { clientId: true, caseId: true } });
      if (!current) throw new NotFoundException(APPROVAL_NOT_FOUND);
      await this.assertApprovalScope(tx, tenantId, userId, current.clientId, current.caseId);
      // Durum yazımından ve olaydan ÖNCE, aynı işlemde: ret halinde olay 0, e-posta 0.
      if (opts.requireActiveClient) await this.assertActiveClient(tx, tenantId, current.clientId);
      const updated = await tx.clientApprovalRequest.update({
        where: { id, tenantId, status: existing.status },
        data: { status: opts.to, ...(opts.extra ?? {}) },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new ConflictException('Onay talebi başka bir işlem tarafından değiştirildi. Kaydı yenileyin.');
        }
        throw error;
      });
      await this.writeEvent(tx, id, {
        eventType: opts.eventType,
        fromStatus: existing.status,
        toStatus: opts.to,
        byUserId: userId,
        note: opts.note,
      });
      if (existing.status === ClientApprovalStatus.SENT) await this.withdrawPendingRequestMessage(tx, tenantId, id);
      return updated;
    });
  }

  /**
   * F08 R03 PR-3 (§3.1): pasif müvekkilde onay kaydı oluşturma / gönderme / karar reddedilir.
   * Çağıran nesne kapsamını aynı işlemde zaten doğrulamıştır; burada yalnız aktiflik ayrılır.
   */
  private async assertActiveClient(tx: Prisma.TransactionClient, tenantId: string, clientId: string): Promise<void> {
    // Satır `FOR SHARE` ile tutulur (emsal: client-bank-account.service): eşzamanlı pasifleştirme ya bu
    // işlemin bitmesini bekler ya da burada güncel (pasif) değer okunur; okuma ile yazım arasında pencere kalmaz.
    await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${clientId} AND "tenantId" = ${tenantId} FOR SHARE`;
    const client = await tx.client.findFirst({ where: { id: clientId, tenantId }, select: { isActive: true } });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
    if (!client.isActive) {
      throw new ConflictException({
        message: 'Pasif müvekkil için onay kaydı işlemi yapılamaz.',
        reasonCode: 'CLIENT_APPROVAL_CLIENT_INACTIVE',
      });
    }
  }

  /**
   * S34 (A) — kapanan talebin (karar, iptal, süre dolumu) avukat onayı bekleyen ya da kesin gönderilememiş "Onayınız Gerekiyor" iletisi
   * artık gönderilemez. Gönderimi başlamış (`PENDING`) ve gönderilmiş satıra dokunulmaz; sonuç iletisi ayrı satırdır.
   *
   * <remarks>Çağrıldığı yer: transition. Kilit sırası talep satırı → bildirim satırıdır (HeldClientMessageService.send ile aynı).</remarks>
   */
  private async withdrawPendingRequestMessage(tx: Prisma.TransactionClient, tenantId: string, id: string): Promise<void> {
    await tx.clientNotification.updateMany({
      where: {
        tenantId, type: CLIENT_APPROVAL_MESSAGE_TYPE, status: { in: ['QUEUED', 'FAILED'] }, dedupeKey: approvalRequestMessageKey(id),
      },
      data: { status: 'CANCELLED', errorMessage: null },
    });
  }

  private async writeEvent(
    tx: Prisma.TransactionClient,
    approvalRequestId: string,
    data: {
      eventType: ClientApprovalEventType;
      fromStatus: ClientApprovalStatus | null;
      toStatus: ClientApprovalStatus;
      byUserId?: string | null;
      note?: string | null;
    },
  ) {
    return tx.clientApprovalEvent.create({
      data: {
        approvalRequestId,
        eventType: data.eventType,
        fromStatus: data.fromStatus,
        toStatus: data.toStatus,
        byUserId: data.byUserId ?? null,
        note: data.note ?? null,
      },
    });
  }
}
