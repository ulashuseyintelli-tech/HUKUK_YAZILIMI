import { assertClientObjectScope, clientObjectScope } from '../client/client-object-scope';
import { assertOwnedObjectClientScope } from '../client/client-owned-object-scope';
import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes, createHash } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { ClientIntakeLinkDeliveryStatus, ClientIntakeLinkStatus, Prisma } from '@prisma/client';
import { DispatchResult, NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { OfficeService } from '@/modules/office/office.service';
import { CreateClientIntakeLinkDto, CreateClientWorkspaceIntakeLinkDto } from './dto/client-intake-link.dto';
import { AuditService } from '../audit/audit.service';

type IntakeLinkEmailDispatchStatus = 'sent' | 'failed' | 'skipped' | 'unknown';

// Liste/detayda DÖNDÜRÜLECEK alanlar — tokenHash ASLA dışa verilmez.
const PUBLIC_SELECT = {
  id: true,
  tenantId: true,
  caseId: true,
  clientId: true,
  status: true,
  scope: true,
  expiresAt: true,
  maxUses: true,
  useCount: true,
  createdById: true,
  createdAt: true,
} as const;

const DELIVERY_SELECT = {
  id: true,
  tenantId: true,
  clientId: true,
  caseId: true,
  intakeLinkId: true,
  idempotencyKey: true,
  dedupeKey: true,
  channel: true,
  status: true,
  notificationId: true,
  attemptCount: true,
  lastError: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} as const;

const DELIVERY_WITH_LINK_SELECT = {
  ...DELIVERY_SELECT,
  intakeLink: { select: PUBLIC_SELECT },
} as const;

const REDACTED_INTAKE_URL = '[REDACTED_INTAKE_LINK]';
/** Var olmayan ve kapsam dışındaki bağlantının ortak 404 metni (K-EK-09). */
const INTAKE_LINK_NOT_FOUND = 'İntake linki bulunamadı';
/** F08 R03 PR-6: dağıtıcı gönderimi atladığında teslim kaydına yazılan sabit, veri taşımayan açıklama. */
export const INTAKE_LINK_DELIVERY_NOT_SENT_ERROR =
  'E-posta bu işlemde gönderilmedi: bildirim atlandı. Önceki bildirim kaydını kontrol edin.';

/**
 * K-EK-16: `ClientNotificationService.sendEmail` iletiyi alıcı sunucusuna HİÇ vermeden kapattığı talebe bu sabit nedenleri
 * yazar. Böyle bir talep e-posta sunucusunca reddedilmiş DEĞİLDİR: adres ya da büro e-posta ayarı eksiktir, büronun e-posta
 * sunucusuna ulaşılamamıştır (K-EK-21), gönderim kapalıdır (K-EK-23) ya da müvekkil pasiftir (F09 K20).
 */
const EMAIL_NOT_ATTEMPTED_REASONS: ReadonlySet<string> = new Set([
  'client-not-found', 'recipient-missing', 'smtp-not-configured', 'smtp-temporarily-unavailable', 'outbound-disabled', 'client-inactive',
  'pre-send-check-incomplete',
]);
/** K-EK-16: iptal denetim kaydına yazılan, veri taşımayan neden. */
type IntakeLinkRevokeReason = 'EMAIL_NOT_DELIVERED';

type IntakeLinkWriteDb = Pick<PrismaService, 'clientIntakeLink'> | Prisma.TransactionClient;

/**
 * Müvekkil İntake Linki servisi (Faz 4.3) — personel/JWT.
 *
 * Yalnız LİNK ÜRETİMİ + best-effort INTAKE_LINK maili. Public submit/review/promote DEĞİL.
 *
 * GÜVENLİK (kilitli kararlar):
 * - Ham token = 32 byte random → base64url. DB'ye YALNIZ sha256(token) = tokenHash yazılır.
 *   Ham token ASLA saklanmaz; yalnız create yanıtında + mailde TEK sefer döner.
 * - Liste/detay tokenHash'i DÖNDÜRMEZ (PUBLIC_SELECT).
 * - Mail best-effort: sonucu BELİRSİZ kalan gönderimde link ACTIVE kalır (Faz 3 omurgası).
 * - K-EK-16: e-posta KESİN reddedilirse link iptal edilir (bilgi talebindeki davranışla aynı).
 * - Multitenant: case/client aynı tenant doğrulanır.
 */
@Injectable()
export class ClientIntakeLinkService {
  private readonly logger = new Logger(ClientIntakeLinkService.name);

  constructor(
    private prisma: PrismaService,
    private dispatcher: NotificationDispatcherService,
    private office: OfficeService,
    private audit: AuditService,
  ) {}

  /**
   * Link üret (ACTIVE) + best-effort INTAKE_LINK maili. rawToken + intakeUrl TEK sefer döner.
   *
   * K-EK-16: e-posta sunucusu iletiyi kesin reddederse link iptal edilir ve komut 503 + neden koduyla biter; ölü
   * adres dönmez (emsal: bilgi talebi). Ret alıcı adresinden de büronun kendi SMTP oturumundan da (535) gelebilir;
   * ileti bu yüzden iki nedeni de söyler. Sonuç belirsizse ya da e-posta hiç denenmediyse link etkin kalır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeLinkController.create() → POST /client-intake-links/case/:caseId
   * </remarks>
   */
  async create(tenantId: string, caseId: string, userId: string, dto: CreateClientIntakeLinkDto) {
    // F08 R03 PR-11 (§3.1): nesne kapsamı, aktiflik sınırı ve bağlantı yazımı TEK işlemdedir. Müvekkil satırı
    // `FOR SHARE` ile tutulur (emsal: client-approval.service assertActiveClient): eşzamanlı pasifleştirme ya bu
    // işlemin bitmesini bekler ya da burada güncel (pasif) değer okunur. Denetim sırası ve ret yanıtları aynıdır.
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${dto.clientId} AND "tenantId" = ${tenantId} FOR SHARE`;
      await assertClientObjectScope(tx, tenantId, userId, dto.clientId, caseId);
      await this.assertLegacyCreateBoundary(tx, tenantId, caseId, dto.clientId);
      return this.createLinkRecord(tx, tenantId, dto.clientId, caseId, userId, dto);
    });

    // best-effort mail (state'i bozmaz)
    const emailDispatchStatus = await this.notifyLink(tenantId, userId, result.link.id, dto.clientId, caseId, result.intakeUrl, result.link.expiresAt);
    if (emailDispatchStatus === 'rejected') {
      const link = await this.revokeUndeliveredLink(tenantId, userId, result.link);
      const intakeLinkRevoked = link.status !== ClientIntakeLinkStatus.ACTIVE;
      throw new ServiceUnavailableException({
        message: intakeLinkRevoked
          ? 'Form bağlantısının e-postası gönderilemedi: e-posta sunucusu tarafından reddedildi; bağlantı iptal edildi. Müvekkilin e-posta adresini ve büronun e-posta ayarlarını kontrol edip yeni bağlantı oluşturun.'
          : 'Form bağlantısının e-postası gönderilemedi: e-posta sunucusu tarafından reddedildi, ancak bağlantı iptal edilemedi; bağlantıyı listeden elle iptal edin.',
        reasonCode: 'CLIENT_INTAKE_LINK_EMAIL_REJECTED',
        intakeLinkRevoked,
      });
    }

    // rawToken + intakeUrl YALNIZ burada (tek sefer) döner; sonra erişilemez.
    return { ...result, emailDispatchStatus };
  }

  /**
   * Client Workspace Action Center create command: link üretir, dispatch yapmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientController.createIntakeLink() -> POST /clients/:clientId/cases/:caseId/intake-links
   * - ClientInfoRequestService.createRequestInTransaction() -> form bağlantılı elle bilgi talebi (kendi `tx`'i ile)
   * </remarks>
   *
   * FINAL-R01 G-1: `outerTx` verilirse yeni işlem AÇILMAZ; aynı kilit + denetim + yazım çağıranın işleminde yürür
   * (çağıran bir havuz bağlantısını tutarken ikinci bağlantı istenmez). Verilmezse davranış aynıdır.
   */
  async createForClientWorkspace(
    tenantId: string,
    clientId: string,
    caseId: string,
    userId: string,
    dto: CreateClientWorkspaceIntakeLinkDto,
    outerTx?: Prisma.TransactionClient,
  ) {
    // FINAL-R01 B15-1 (§3.1): eski uç `create` ile AYNI desen — müvekkil satırı `FOR SHARE` + 1b + sınır denetimi +
    // bağlantı yazımı TEK işlemdedir. Eşzamanlı pasifleştirme ya bu işlemin bitmesini bekler ya da burada güncel
    // (pasif) değer okunur. Denetim sırası, ret yanıtları ve dönüş değeri aynıdır.
    const write = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${clientId} AND "tenantId" = ${tenantId} FOR SHARE`;
      await assertClientObjectScope(tx, tenantId, userId, clientId, caseId);
      await this.assertClientWorkspaceCreateBoundary(tx, tenantId, clientId, caseId);
      return this.createLinkRecord(tx, tenantId, clientId, caseId, userId, dto);
    };
    return outerTx ? write(outerTx) : this.prisma.$transaction(write);
  }

  /**
   * FINAL-R01 G-1: çağıranın işleminde (`outerTx`) üretilen ama o işlem GERİ ALINDIĞI için kaybolan bağlantıyı,
   * adresi alıcıya ulaşmış olabileceğinden, doğrudan REVOKED olarak ve iptal denetim kaydıyla yazar. Bağlantı hiçbir
   * anda ACTIVE olmaz. Kimlik aynıdır: satır aslında duruyorsa yazım çakışır ve hata döner (üzerine yazılmaz).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientInfoRequestService.revokeAttemptIntakeLink() -> yalnız `revoke()` satırı bulamadığında
   * </remarks>
   */
  async recordRolledBackLinkAsRevoked(
    tenantId: string,
    userId: string,
    created: Awaited<ReturnType<ClientIntakeLinkService['createForClientWorkspace']>>,
  ): Promise<void> {
    const { link, rawToken } = created;
    await this.prisma.$transaction(async (tx) => {
      await tx.clientIntakeLink.create({
        data: {
          ...link,
          tenantId,
          tokenHash: createHash('sha256').update(rawToken).digest('hex'),
          status: ClientIntakeLinkStatus.REVOKED,
        },
        select: { id: true },
      });
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_INTAKE_LINK_REVOKE',
        entityType: 'CLIENT_INTAKE_LINK',
        entityId: link.id,
        userId,
        oldValues: { id: link.id, status: link.status, clientId: link.clientId, caseId: link.caseId },
        newValues: { status: ClientIntakeLinkStatus.REVOKED },
      });
    });
  }

  /**
   * Client Workspace Action Center create-and-deliver command: link üretir ve aynı request içinde delivery dener.
   * Response raw token veya public form URL dönmez; persisted notification body redacted kalır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientController.createAndDeliverIntakeLink() -> POST /clients/:clientId/cases/:caseId/intake-links/create-and-deliver
   * </remarks>
   */
  async createAndDeliverForClientWorkspace(
    tenantId: string,
    clientId: string,
    caseId: string,
    userId: string,
    idempotencyKey: string | undefined,
    dto: CreateClientWorkspaceIntakeLinkDto,
  ) {
    const normalizedIdempotencyKey = this.normalizeIdempotencyKey(idempotencyKey);
    await assertClientObjectScope(this.prisma, tenantId, userId, clientId, caseId);
    await this.assertClientWorkspaceCreateBoundary(this.prisma, tenantId, clientId, caseId);

    const existing = await this.findDeliveryByIdempotencyKey(tenantId, normalizedIdempotencyKey);
    if (existing) {
      this.assertDeliveryCommandMatches(existing, tenantId, clientId, caseId, dto);
      return { link: existing.intakeLink, delivery: this.toDeliveryResponse(existing) };
    }

    const dedupeKey = this.buildDeliveryDedupeKey(clientId, caseId, normalizedIdempotencyKey);
    let created: { link: any; rawToken: string; intakeUrl: string; delivery: any };
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // FINAL-R01 B15-1 (§3.1): müvekkil satırı `FOR SHARE` ile tutulur ve aktiflik / ilişki sınırı AYNI işlemde
        // yeniden okunur (emsal: `create`). Yukarıdaki işlem dışı ön denetim yalnız erken rettir.
        await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${clientId} AND "tenantId" = ${tenantId} FOR SHARE`;
        await assertClientObjectScope(tx, tenantId, userId, clientId, caseId);
        await this.assertClientWorkspaceCreateBoundary(tx, tenantId, clientId, caseId);
        const result = await this.createLinkRecord(tx, tenantId, clientId, caseId, userId, dto);
        const delivery = await tx.clientIntakeLinkDelivery.create({
          data: {
            tenantId,
            clientId,
            caseId,
            intakeLinkId: result.link.id,
            idempotencyKey: normalizedIdempotencyKey,
            dedupeKey,
            channel: 'EMAIL',
            status: ClientIntakeLinkDeliveryStatus.PENDING,
            attemptCount: 0,
            createdById: userId,
          },
          select: DELIVERY_SELECT,
        });
        return { ...result, delivery };
      });
    } catch (error: any) {
      if (this.isUniqueConstraintError(error)) {
        const concurrent = await this.findDeliveryByIdempotencyKey(tenantId, normalizedIdempotencyKey);
        if (concurrent) {
          this.assertDeliveryCommandMatches(concurrent, tenantId, clientId, caseId, dto);
          return { link: concurrent.intakeLink, delivery: this.toDeliveryResponse(concurrent) };
        }
      }
      throw error;
    }

    await this.prisma.clientIntakeLinkDelivery.update({
      where: { id: created.delivery.id },
      data: {
        status: ClientIntakeLinkDeliveryStatus.SENDING,
        attemptCount: { increment: 1 },
        lastError: null,
      },
      select: DELIVERY_SELECT,
    });

    const dispatch = await this.notifyLinkForCreateAndDeliver(
      tenantId,
      userId,
      created.delivery.id,
      created.delivery.dedupeKey,
      clientId,
      caseId,
      created.intakeUrl,
      created.link.expiresAt,
    );
    // F08 R03 PR-6 (§3.14): yalnız sağlayıcının kabul ettiği gönderim SENT yazılır. Dağıtıcının
    // "atlandı" sonucu (aynı bildirim için önceki kayıt, gönderim koşulunun oluşmaması) bu işlemde
    // e-posta gitmediği anlamına gelir; "gönderildi" diye kaydedilmez. Enum değeri eklenmez (§9-K8):
    // kayıt FAILED + sabit, veri taşımayan açıklama alır.
    const failed = dispatch.status === 'failed';
    const sent = dispatch.status === 'sent';
    // K-EK-16: e-postanın gitmediği KESİNSE bağlantı da yaşamaz; adres yanıtta dönmediği için kimsede yoktur.
    // Sonuç belirsizse (e-posta ulaşmış olabilir) bağlantı etkin kalır. İptal, teslim kaydından ÖNCE yazılır.
    const undelivered = failed && (await this.emailFailureKind(tenantId, clientId, created.delivery.dedupeKey)) !== 'uncertain';
    const link = undelivered ? await this.revokeUndeliveredLink(tenantId, userId, created.link) : created.link;
    const finalDelivery = await this.prisma.clientIntakeLinkDelivery.update({
      where: { id: created.delivery.id },
      data: {
        status: sent ? ClientIntakeLinkDeliveryStatus.SENT : ClientIntakeLinkDeliveryStatus.FAILED,
        notificationId: dispatch.notificationId,
        lastError: sent ? null : failed ? this.sanitizeDeliveryError(dispatch.error) : INTAKE_LINK_DELIVERY_NOT_SENT_ERROR,
      },
      select: DELIVERY_SELECT,
    });

    return { link, delivery: this.toDeliveryResponse(finalDelivery) };
  }

  /**
   * Linki iptal et (ACTIVE → REVOKED). Submit kapanır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeLinkController.revoke() → POST /client-intake-links/:id/revoke
   * - ClientInfoRequestService.revokeAttemptIntakeLink() → talep kaydı oluşmayan girişim
   * - ClientIntakeLinkService.revokeUndeliveredLink() → e-postası teslim edilemeyen bağlantı (`reason` ile)
   * </remarks>
   */
  async revoke(tenantId: string, id: string, userId: string, reason?: IntakeLinkRevokeReason) {
    const existing = await this.prisma.clientIntakeLink.findFirst({ where: { id, tenantId }, select: { id: true, status: true, clientId: true, caseId: true } });
    if (!existing) throw new NotFoundException(INTAKE_LINK_NOT_FOUND);
    await assertOwnedObjectClientScope(INTAKE_LINK_NOT_FOUND, this.prisma, tenantId, userId, existing.clientId, existing.caseId);
    if (existing.status !== ClientIntakeLinkStatus.ACTIVE) {
      throw new BadRequestException(`Yalnız ACTIVE link iptal edilebilir (durum: ${existing.status})`);
    }

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.clientIntakeLink.findFirst({ where: { id, tenantId }, select: { clientId: true, caseId: true } });
      if (!current) throw new NotFoundException(INTAKE_LINK_NOT_FOUND);
      await assertOwnedObjectClientScope(INTAKE_LINK_NOT_FOUND, tx, tenantId, userId, current.clientId, current.caseId);
      const updated = await tx.clientIntakeLink.update({
        where: { id },
        data: { status: ClientIntakeLinkStatus.REVOKED },
        select: PUBLIC_SELECT,
      });

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'CLIENT_INTAKE_LINK_REVOKE',
        entityType: 'CLIENT_INTAKE_LINK',
        entityId: id,
        userId,
        oldValues: existing,
        newValues: { status: ClientIntakeLinkStatus.REVOKED, ...(reason ? { reason } : {}) },
      });

      return updated;
    });
  }

  /**
   * Dosya bazlı link listesi — tokenHash DÖNDÜRMEZ.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeLinkController.listByCase() → GET /client-intake-links/case/:caseId?status=
   * </remarks>
   */
  async listByCase(tenantId: string, caseId: string, status?: ClientIntakeLinkStatus, actorUserId?: string) {
    const scope = await clientObjectScope(this.prisma, tenantId, actorUserId, caseId);
    const parent = await this.prisma.client.findFirst({ where: { tenantId, AND: [scope] }, select: { id: true } });
    if (!parent) throw new NotFoundException('Takip/müvekkil ilişkisi bulunamadı');
    return this.prisma.clientIntakeLink.findMany({
      where: { tenantId, caseId, client: { AND: [scope] }, ...(status ? { status } : {}) },
      select: PUBLIC_SELECT,
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Tek link (metadata) — tokenHash DÖNDÜRMEZ.
   * F09 Y-19: aktör (rol) denetimi satırdan ÖNCE yapılır; salt okuma rolü var olan ve olmayan kimlikte aynı 403ü alır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ClientIntakeLinkController.findOne() → GET /client-intake-links/:id
   * </remarks>
   */
  async findOne(tenantId: string, id: string, actorUserId?: string) {
    await clientObjectScope(this.prisma, tenantId, actorUserId);
    const record = await this.prisma.clientIntakeLink.findFirst({ where: { id, tenantId }, select: PUBLIC_SELECT });
    if (!record) throw new NotFoundException(INTAKE_LINK_NOT_FOUND);
    await assertOwnedObjectClientScope(INTAKE_LINK_NOT_FOUND, this.prisma, tenantId, actorUserId, record.clientId, record.caseId);
    return record;
  }

  private normalizeIdempotencyKey(idempotencyKey?: string): string {
    if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') throw new BadRequestException('Idempotency-Key metin olmalıdır');
    const normalized = (idempotencyKey || '').trim();
    if (!normalized) throw new BadRequestException('Idempotency-Key header zorunludur');
    if (normalized.length > 200) throw new BadRequestException('Idempotency-Key en fazla 200 karakter olabilir');
    return normalized;
  }

  private buildDeliveryDedupeKey(clientId: string, caseId: string, idempotencyKey: string): string {
    const keyHash = createHash('sha256').update(idempotencyKey).digest('hex');
    return `INTAKE_LINK_DELIVERY:${clientId}:${caseId}:${keyHash}`;
  }

  private async findDeliveryByIdempotencyKey(tenantId: string, idempotencyKey: string) {
    return this.prisma.clientIntakeLinkDelivery.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
      select: DELIVERY_WITH_LINK_SELECT,
    });
  }

  /** Callers: createAndDeliverForClientWorkspace early replay and concurrent unique-key recovery. */
  private assertDeliveryCommandMatches(
    existing: Prisma.ClientIntakeLinkDeliveryGetPayload<{ select: typeof DELIVERY_WITH_LINK_SELECT }>,
    tenantId: string,
    clientId: string,
    caseId: string,
    dto: CreateClientWorkspaceIntakeLinkDto,
  ): void {
    const link = existing.intakeLink;
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && !Number.isFinite(expiresAt.getTime())) throw new BadRequestException('expiresAt geçerli bir tarih olmalıdır');
    if (
      existing.tenantId !== tenantId || existing.clientId !== clientId || existing.caseId !== caseId || existing.channel !== 'EMAIL' ||
      !link || existing.intakeLinkId !== link.id || link.tenantId !== tenantId || link.clientId !== clientId || link.caseId !== caseId ||
      // Public getForm exposes the stored scope array; keep its content and order intact.
      JSON.stringify(link.scope) !== JSON.stringify(dto.scope) || link.maxUses !== (dto.maxUses ?? 1) ||
      (link.expiresAt?.getTime() ?? null) !== (expiresAt?.getTime() ?? null)
    ) {
      throw new ConflictException('Idempotency-Key farklı bir intake komutuna bağlıdır');
    }
  }

  private toDeliveryResponse(delivery: any) {
    return {
      id: delivery.id,
      status: String(delivery.status).toLowerCase(),
      channel: delivery.channel,
      notificationId: delivery.notificationId ?? undefined,
      attemptCount: delivery.attemptCount,
      error: delivery.lastError ?? undefined,
    };
  }

  private isUniqueConstraintError(error: any): boolean {
    return error?.code === 'P2002' || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002');
  }

  private async assertLegacyCreateBoundary(db: Prisma.TransactionClient, tenantId: string, caseId: string, clientId: string): Promise<void> {
    const caseItem = await db.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!caseItem) throw new NotFoundException('Takip bulunamadı');

    // F08 R03 PR-3 (§3.1): pasif müvekkile eski uçtan da bağlantı üretilmez (çalışma alanı sınırıyla aynı).
    const client = await db.client.findFirst({ where: { id: clientId, tenantId, isActive: true }, select: { id: true } });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');
  }

  private async assertClientWorkspaceCreateBoundary(db: Prisma.TransactionClient, tenantId: string, clientId: string, caseId: string): Promise<void> {
    const caseItem = await db.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!caseItem) throw new NotFoundException('Takip bulunamadı');

    const client = await db.client.findFirst({ where: { id: clientId, tenantId, isActive: true }, select: { id: true } });
    if (!client) throw new NotFoundException('Müvekkil bulunamadı');

    const caseClient = await db.caseClient.findFirst({ where: { caseId, clientId }, select: { id: true } });
    if (!caseClient) throw new NotFoundException('Takip/müvekkil ilişkisi bulunamadı');
  }

  private assertFutureExpiresAt(expiresAt?: string): void {
    if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt gelecekte olmalı');
    }
  }

  private async createLinkRecord(
    db: IntakeLinkWriteDb,
    tenantId: string,
    clientId: string,
    caseId: string,
    userId: string,
    dto: Pick<CreateClientIntakeLinkDto, 'scope' | 'expiresAt' | 'maxUses'>,
  ) {
    this.assertFutureExpiresAt(dto.expiresAt);

    // Ham token + hash (ham token DB'de YOK)
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');

    const link = await db.clientIntakeLink.create({
      data: {
        tenantId,
        caseId,
        clientId,
        tokenHash,
        status: ClientIntakeLinkStatus.ACTIVE,
        scope: dto.scope,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        maxUses: dto.maxUses ?? 1,
        createdById: userId,
      },
      select: PUBLIC_SELECT,
    });

    const intakeUrl = this.buildUrl(rawToken);
    return { link, rawToken, intakeUrl };
  }
  // ==================== iç yardımcılar ====================

  private buildUrl(rawToken: string): string {
    const base = (process.env.PUBLIC_INTAKE_BASE_URL || '').replace(/\/+$/, '');
    return `${base}/intake/${rawToken}`;
  }

  private async buildLinkNotificationTokens(
    tenantId: string,
    clientId: string,
    caseId: string,
    intakeUrl: string,
    expiresAt: Date | null,
  ): Promise<Record<string, string>> {
    const [client, kase, office] = await Promise.all([
      this.prisma.client.findFirst({ where: { id: clientId, tenantId }, select: { displayName: true, name: true, firstName: true, lastName: true } }),
      this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { fileNumber: true, executionFileNumber: true } }),
      this.office.getOfficeIdentity(tenantId),
    ]);

    return {
      clientName: client?.displayName || client?.name || [client?.firstName, client?.lastName].filter(Boolean).join(' ') || 'Müvekkil',
      caseFileNumber: kase?.fileNumber ?? '',
      executionFileNumber: kase?.executionFileNumber ?? '',
      intakeUrl,
      expiresAt: expiresAt ? expiresAt.toISOString().slice(0, 10) : 'süresiz',
      officeName: office?.name ?? '',
    };
  }

  private redactedTokens(tokens: Record<string, string>): Record<string, string> {
    return { ...tokens, intakeUrl: REDACTED_INTAKE_URL };
  }

  private async notifyLinkForCreateAndDeliver(
    tenantId: string,
    userId: string,
    deliveryId: string,
    dedupeKey: string,
    clientId: string,
    caseId: string,
    intakeUrl: string,
    expiresAt: Date | null,
  ): Promise<DispatchResult> {
    try {
      const tokens = await this.buildLinkNotificationTokens(tenantId, clientId, caseId, intakeUrl, expiresAt);

      return this.dispatcher.dispatch(tenantId, userId, {
        clientId,
        caseId,
        templateCode: 'INTAKE_LINK',
        type: 'CLIENT_INFO',
        tokens,
        persistedTokens: this.redactedTokens(tokens),
        refType: 'ClientIntakeLinkDelivery',
        refId: deliveryId,
        dedupeKey,
      });
    } catch (error: any) {
      return { status: 'failed', dedupeKey, error: this.sanitizeDeliveryError(error?.message) };
    }
  }

  /**
   * K-EK-16: dağıtıcının `failed` sonucu kesin reddi belirsizden AYIRMAZ. Kesinlik yalnız kalıcı bildirim satırından
   * okunur (ClientNotificationService.sendEmail): FAILED = kalıcı SMTP reddi (5xx) ya da iletinin sunucuya hiç verilmemesi;
   * PENDING = sonuç belirsiz (ileti verildi, yanıt gelmedi ya da koptu). Satır hiç yoksa hata gönderimden önce oluşmuştur
   * (şablon). Okuma hatasında kesinlik İDDİA EDİLMEZ.
   */
  private async emailFailureKind(tenantId: string, clientId: string, dedupeKey: string): Promise<'rejected' | 'not_attempted' | 'uncertain'> {
    try {
      const notification = await this.prisma.clientNotification.findFirst({
        where: { tenantId, clientId, dedupeKey },
        orderBy: { createdAt: 'desc' },
        select: { status: true, errorMessage: true },
      });
      if (!notification) return 'not_attempted';
      if (notification.status !== 'FAILED') return 'uncertain';
      return EMAIL_NOT_ATTEMPTED_REASONS.has(notification.errorMessage ?? '') ? 'not_attempted' : 'rejected';
    } catch {
      return 'uncertain';
    }
  }

  /** K-EK-16: iptal hatası asıl sonucu maskelemez; dönen `status` bağlantının gerçekten iptal edilip edilmediğini gösterir. */
  private async revokeUndeliveredLink<T extends { id: string; status: ClientIntakeLinkStatus }>(tenantId: string, userId: string, link: T) {
    try {
      return await this.revoke(tenantId, link.id, userId, 'EMAIL_NOT_DELIVERED');
    } catch (error: any) {
      this.logger.error(`Teslim edilemeyen form bağlantısı iptal edilemedi (link=${link.id}): ${error?.name ?? 'Error'}`);
      return link;
    }
  }

  private sanitizeDeliveryError(message?: string): string {
    return (message || 'Intake link delivery failed').toString().replace(/https?:\/\/\S+/g, REDACTED_INTAKE_URL).slice(0, 500);
  }

  /**
   * INTAKE_LINK maili — BEST-EFFORT. Token/URL app-log'una yazılmaz; tamamen try/catch.
   * Mail (veya token okuması) başarısız olsa bile throw etmez; kesin ret (K-EK-16) `rejected` olarak döner.
   */
  private async notifyLink(
    tenantId: string,
    userId: string,
    linkId: string,
    clientId: string,
    caseId: string,
    intakeUrl: string,
    expiresAt: Date | null,
  ): Promise<IntakeLinkEmailDispatchStatus | 'rejected'> {
    try {
      const tokens = await this.buildLinkNotificationTokens(tenantId, clientId, caseId, intakeUrl, expiresAt);

      const result = await this.dispatcher.dispatch(tenantId, userId, {
        clientId,
        caseId,
        templateCode: 'INTAKE_LINK',
        type: 'CLIENT_INFO',
        tokens,
        persistedTokens: this.redactedTokens(tokens),
        refType: 'ClientIntakeLink',
        refId: linkId,
      });
      if (result?.status === 'failed' && (await this.emailFailureKind(tenantId, clientId, result.dedupeKey)) === 'rejected') return 'rejected';
      // Dispatch failure can include an uncertain provider outcome. Do not expose its raw error.
      return result?.status === 'sent' || result?.status === 'failed' || result?.status === 'skipped'
        ? result.status : 'unknown';
    } catch (e: any) {
      // Token/URL HATA MESAJINA KOYULMAZ (sızıntı önleme).
      this.logger.warn(`Intake link maili tetiklenemedi (link=${linkId}): ${this.sanitizeDeliveryError(e.message)}`);
      return 'unknown';
    }
  }
}
