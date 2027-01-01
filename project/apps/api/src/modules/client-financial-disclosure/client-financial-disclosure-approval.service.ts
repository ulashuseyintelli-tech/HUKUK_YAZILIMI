import { assertDisclosureRecipient } from './client-financial-disclosure-recipient';
import {
  ClientFinancialDisclosureStatus,
  OfficeApprovalStatus,
  Prisma,
  type CollectionDispositionLineType,
  type PrismaClient,
} from '@prisma/client';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import {
  readApprovalPeople,
  isSameApprovalIdentity,
  resolveApprovalIdentityCandidates,
  type ApprovalIdentityParty,
} from '../../common/approval-identity';
import { canonicalMoney, domainSeparatedHash } from './client-financial-disclosure-canonical';
import { findDisclosureApprovalSamePerson, findUnprovenDisclosureParties, hasDisclosureLawyerApproval } from './client-financial-disclosure-approval-separation';
import {
  DISCLOSURE_APPROVER_CANDIDATE_SELECT,
  isDisclosureApproverEligible,
  isDisclosureDecisionRoleDenied,
} from './client-financial-disclosure-approval-eligibility';
import {
  CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_INTENT_CONTRACT_VERSION,
  CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE,
  CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE,
  CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION,
  ClientFinancialDisclosureApprovalAuthorizationError,
  ClientFinancialDisclosureApprovalError,
  type CompleteContentApprovalInput,
  type CompleteOfficeApprovalInput,
  type DisclosureApprovalIntentV1,
  type DisclosureApprovalTransitionResult,
  type RequestContentApprovalInput,
  type RequestOfficeApprovalInput,
} from './client-financial-disclosure-approval.contract';
import {
  createClientFinancialDisclosureRenderInput,
  parseClientFinancialDisclosureRenderOutput,
  serializeClientFinancialDisclosureRenderOutput,
} from './client-financial-disclosure-renderer.contract';
import { renderClientFinancialDisclosure } from './client-financial-disclosure-renderer';
import { verifyPersistedDisclosureSnapshot } from './client-financial-disclosure-writer.service';
import {
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS,
} from './client-financial-disclosure-publication.contract';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { assertFinanceDecisionInTx, assertFinanceExecutionInTx, financeApprovers, lockFinanceAuthorityInTx } from '../work-scope-permission/second-finance-approver';

/** Onaya kapalı terminal yaşam döngüsü durumları (§41.4). */
const TERMINAL_STATUSES: readonly ClientFinancialDisclosureStatus[] = [
  ClientFinancialDisclosureStatus.SUPERSEDED,
  ClientFinancialDisclosureStatus.CANCELLED,
  ClientFinancialDisclosureStatus.REVERSED,
];

const VERSION_SELECT = {
  id: true,
  tenantId: true,
  disclosureId: true,
  version: true,
  status: true,
  snapshotHash: true,
  currency: true,
  totalCollected: true,
  clientNetAmount: true,
  officeApprovalRequestId: true,
  officeApprovedById: true,
  officeApprovedAt: true,
  contentApprovedById: true,
  contentApprovedAt: true,
  notificationContent: true,
  notificationContentHash: true,
  approvedRecipientEmail: true,
  approvedRecipientPortalUserId: true,
  publishedAt: true,
  supersedesVersionId: true,
  supersededAt: true,
  cancelledAt: true,
  reversedAt: true,
  correctionReason: true,
  supersededByVersion: { select: { id: true } },
  lines: { select: { type: true, amount: true, sortOrder: true } },
  disclosure: { select: { caseId: true, currentVersionId: true, case: { select: { fileNumber: true } } } },
} as const;

type LoadedVersion = {
  id: string;
  tenantId: string;
  disclosureId: string;
  version: number;
  status: ClientFinancialDisclosureStatus;
  snapshotHash: string;
  currency: string;
  totalCollected: unknown;
  clientNetAmount: unknown;
  officeApprovalRequestId: string | null;
  officeApprovedById: string | null;
  officeApprovedAt: Date | null;
  contentApprovedById: string | null;
  contentApprovedAt: Date | null;
  notificationContent: string | null;
  notificationContentHash: string | null;
  approvedRecipientEmail: string | null;
  approvedRecipientPortalUserId: string | null;
  publishedAt: Date | null;
  supersedesVersionId: string | null;
  supersededAt: Date | null;
  cancelledAt: Date | null;
  reversedAt: Date | null;
  correctionReason: string | null;
  supersededByVersion: { id: string } | null;
  lines: ReadonlyArray<{
    type: CollectionDispositionLineType;
    amount: unknown;
    sortOrder: number;
  }>;
  disclosure: { caseId: string; currentVersionId: string | null; case: { fileNumber: string } };
};

/**
 * F09 K10 — onaycı sayımının dosya kapsamı bağlantı noktası (üretimde `CaseViewScopeService`). `null` → kişi için süzme
 * yok (kapsam bayrağı kapalı ya da büro geneli dosya görünümü verilmiş).
 */
export interface DisclosureApproverCaseScope {
  scopeWhere(tenantId: string, actorUserId: string, db: Prisma.TransactionClient): Promise<Prisma.CaseWhereInput | null>;
}

/**
 * CLIENT-P2-U03-TRACK-B-I03 — APPROVAL WORKFLOW AND INTEGRITY GATES
 *
 * Canonical sözleşme: charter §35 (mimari) + §41 (owner approval kararları, PR #1761).
 *
 * DORMANT SINIR (§38.4 emsali): bu sınıf BİLEREK bir Nest provider DEĞİLDİR ve production
 * call-site'ı YOKTUR. HTTP controller, REST route, GraphQL resolver, portal fetch veya
 * client-visible DTO ÜRETMEZ; gönderim/yayınlama/bildirim dispatch KAPSAM DIŞIDIR (I04).
 *   APPROVED != PUBLISHED · APPROVAL ELIGIBLE != APPROVAL GRANTED
 *
 * Yaşam döngüsü (§41.5) — YALNIZ bu dört geçiş, atlamalar reddedilir:
 * ```text
 * DRAFT -> OFFICE_APPROVAL_PENDING -> OFFICE_APPROVED
 *       -> CONTENT_APPROVAL_PENDING -> CONTENT_APPROVED
 * ```
 *
 * Her geçiş TEK transaction içindedir ve üç katman birlikte uygulanır (§41.4):
 *   1. `pg_advisory_xact_lock` — aynı versiyonun eşzamanlı yazarlarını serileştirir,
 *   2. application pre-check — yeterlilik, four-eyes, stale-onay, hash doğrulaması,
 *   3. KOŞULLU `updateMany` — beklenen statü + boş approver alanı `where`de; `count !== 1`
 *      ise geçiş REDDEDİLİR. Uygulama pre-check'ine TEK BAŞINA güvenilmez.
 */
export class ClientFinancialDisclosureApprovalService {
  /**
   * F09 R03 PR-4 — `chainVisibility`: onay zinciri görünürlüğü (her geçişin denetim kaydı + içerik onayı talebinde
   * bağımsız onaycı sayımı). Üretimdeki TEK kurulum yeri (`ClientFinancialDisclosureModule`) bunu AÇIK verir; bu,
   * gerçek modül + gerçek PostgreSQL testiyle kilitlidir. Seçenek verilmeden kurulan örnek eski davranışı korur:
   * başka fazın sahipliğindeki test düzenekleri (`office-approval/__tests__`) bu sınıfı `auditLog` /
   * `officeApprovalRequest` / `user.findMany` taşımayan dar sahte istemcilerle kurar ve o dosyalara bu birimde
   * dokunulamaz. Seçenek bir ortam bayrağı DEĞİLDİR; çalışma anında değiştirilemez.
   *
   * F09 K10 — `caseScope`: bağımsız onaycı sayımının dosya görünüm kapsamı; aynı kurulum yeri verir. İşlemi YAPANIN
   * kapsamı bundan ayrıdır: her komut girdisindeki `caseFilter` ile sürüm okunurken uygulanır.
   */
  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: {
      readonly chainVisibility?: boolean;
      readonly caseScope?: DisclosureApproverCaseScope;
    } = {},
  ) {}

  /**
   * `DRAFT → OFFICE_APPROVAL_PENDING` (§5.1). Talep TAM OLARAK bu versiyona ve bu
   * `snapshotHash`e bağlanır; `OfficeApprovalRequest.actionCode` canonical disclosure
   * action'ıdır. Aynı versiyon + aynı hash için ikinci aktif talep ÜRETİLMEZ (idempotent).
   */
  async requestOfficeApproval(
    input: RequestOfficeApprovalInput,
  ): Promise<DisclosureApprovalTransitionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);
        await this.assertActorInTenant(tx, input.requesterUserId, input.tenantId);

        // FINAL-R01 B03-a: içerik onayı talebindeki (requestContentApproval) koşulla AYNI. Talep edenin kişi anahtarı
        // yoksa "ondan bağımsız" kişi sayılamaz; 0 dönmek yanlış "uygun bağımsız onaycı yok" sonucu üretirdi →
        // sayım VERİLMEZ (alan yanıtta yer almaz). Yalnız bilgidir; hiçbir kapıyı açmaz ya da kapatmaz.
        const countIndependent = async () =>
          (await resolveApprovalIdentityCandidates(tx, input.requesterUserId, input.tenantId)).size === 1
            ? await this.countIndependentApprovers(tx, version, input.requesterUserId)
            : {};

        // Idempotent replay: aynı requester + aynı hash için zaten aktif bir talep varsa
        // ikinci talep AÇILMAZ, canonical mevcut sonuç döner.
        if (version.status === ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING) {
          const existing = version.officeApprovalRequestId
            ? await tx.officeApprovalRequest.findFirst({
                where: { id: version.officeApprovalRequestId, tenantId: input.tenantId },
                select: {
                  id: true,
                  actionCode: true,
                  targetType: true,
                  targetRef: true,
                  requesterUserId: true,
                  savedIntent: true,
                },
              })
            : null;
          if (
            existing &&
            existing.actionCode === CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE &&
            existing.targetType === CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE &&
            existing.targetRef === version.id &&
            existing.requesterUserId === input.requesterUserId &&
            this.readIntent(existing.savedIntent)?.snapshotHash === version.snapshotHash
          ) {
            return {
              disclosureVersionId: version.id,
              previousStatus: version.status,
              status: version.status,
              replayed: true,
              approvalRequestId: existing.id,
              ...(await countIndependent()),
            };
          }
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STATUS_INVALID');
        }

        this.assertExactStatus(version, ClientFinancialDisclosureStatus.DRAFT);
        await this.assertSnapshotFresh(tx, version);

        const intent: DisclosureApprovalIntentV1 = {
          contractVersion: CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_INTENT_CONTRACT_VERSION,
          tenantId: version.tenantId,
          disclosureId: version.disclosureId,
          disclosureVersionId: version.id,
          version: version.version,
          snapshotHash: version.snapshotHash,
        };

        const request = await tx.officeApprovalRequest.create({
          data: {
            tenantId: version.tenantId,
            actionCode: CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE,
            targetType: CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE,
            targetRef: version.id,
            requesterUserId: input.requesterUserId,
            status: OfficeApprovalStatus.PENDING_APPROVAL,
            savedIntent: intent as unknown as Prisma.InputJsonValue,
            payloadHash: stableJsonHash(intent),
            // Tenant-scoped `@@unique([tenantId, idempotencyKey])` → aynı versiyon+hash için
            // ikinci talep DB seviyesinde de engellenir (son savunma katmanı).
            idempotencyKey: `${CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE}:${version.id}:${version.snapshotHash}`,
          },
          select: { id: true },
        });

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.DRAFT,
            officeApprovalRequestId: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
            officeApprovalRequestId: request.id,
          },
        });
        this.assertSingleTransition(moved.count);
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.OFFICE_APPROVAL_REQUESTED, input.requesterUserId);

        return {
          disclosureVersionId: version.id,
          previousStatus: ClientFinancialDisclosureStatus.DRAFT,
          status: ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
          replayed: false,
          approvalRequestId: request.id,
          ...(await countIndependent()),
        };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * `OFFICE_APPROVAL_PENDING → OFFICE_APPROVED` (§5.2). Geçiş öncesi ZORUNLU kapılar:
   * approver yeterliliği · requester ≠ approver · aynı tenant · talep TAM OLARAK bu
   * versiyona ait · talebin `snapshotHash`i persist edilen hash ile aynı ·
   * `verifyPersistedSnapshot() === MATCH` · statü TAM OLARAK `OFFICE_APPROVAL_PENDING`.
   */
  /**
   * R06 / S34 (talimat tercihi 26.12.2026) — FD ofis / içerik onayında tarafların kişi kimliği ayardan bağımsız olarak
   * KANITLI olmalı (kart + tek geçerli TCKN); kanıtsız → DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN
   * (403), sürüm yazması YOK. Genel motordaki yüklemle AYNI kaynak (common/approval-identity).
   */
  private async assertDisclosureIdentitiesProven(
    tx: Prisma.TransactionClient,
    tenantId: string,
    parties: ReadonlyArray<{ party: ApprovalIdentityParty; userId: string | null | undefined }>,
  ): Promise<void> {
    const unproven = await findUnprovenDisclosureParties(tx, tenantId, parties);
    if (unproven.length > 0) {
      throw new ClientFinancialDisclosureApprovalAuthorizationError('DISCLOSURE_APPROVAL_IDENTITY_UNPROVEN');
    }
  }

  async completeOfficeApproval(
    input: CompleteOfficeApprovalInput,
  ): Promise<DisclosureApprovalTransitionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);

        // F09 R03 PR-4 — talep kimliği İSTEĞE BAĞLIDIR. Verilmezse talep, kilit altında okunan SÜRÜMÜN KENDİ bağından
        // (`officeApprovalRequestId`) çözülür: sürüm ↔ talep bağı tektir (yalnız DRAFT → OFFICE_APPROVAL_PENDING
        // geçişinde, alan boşken yazılır ve bir daha değişmez). Böylece onaycı talep kimliğini genel Onay Kutusu'ndan
        // taşımak zorunda kalmaz ve kimlik hiçbir FD okuma yüzeyine çıkmaz. Kimlik VERİLİRSE aşağıdaki eşleşme
        // denetimleri aynen çalışır (yanlış / başka sürüme ait kimlik reddedilir). Yeterlilik, kişi ayrılığı, VIEWER
        // sınırı, bayat anlık görüntü ve güncel kaynak kapıları iki yolda da AYNIDIR.
        const approvalRequestId = input.approvalRequestId ?? version.officeApprovalRequestId;

        // Idempotent replay: aynı talep + aynı approver ile zaten onaylanmışsa ikinci geçiş YOK.
        if (
          version.status === ClientFinancialDisclosureStatus.OFFICE_APPROVED &&
          approvalRequestId !== null &&
          version.officeApprovalRequestId === approvalRequestId &&
          version.officeApprovedById === input.approverUserId
        ) {
          return {
            disclosureVersionId: version.id,
            previousStatus: version.status,
            status: version.status,
            replayed: true,
            approvalRequestId,
          };
        }

        this.assertExactStatus(version, ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING);
        if (!approvalRequestId) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND');
        }

        const request = await tx.officeApprovalRequest.findFirst({
          where: { id: approvalRequestId, tenantId: input.tenantId },
          select: {
            id: true,
            actionCode: true,
            targetType: true,
            targetRef: true,
            requesterUserId: true,
            status: true,
            savedIntent: true,
            payloadHash: true,
          },
        });
        if (!request) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND');
        }
        if (
          request.actionCode !== CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE ||
          request.targetType !== CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE ||
          request.targetRef !== version.id ||
          version.officeApprovalRequestId !== request.id
        ) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_MISMATCH');
        }
        if (request.status !== OfficeApprovalStatus.PENDING_APPROVAL) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_CONSUMED');
        }

        const intent = this.readIntent(request.savedIntent);
        if (!intent || intent.disclosureVersionId !== version.id) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_MISMATCH');
        }
        // Stale-onay kapısı: talep TAM OLARAK persist edilen hash'e bağlıdır; savedIntent'in
        // kendisi de payloadHash ile doğrulanır (talep gövdesi sonradan oynanmış olamaz).
        if (
          intent.snapshotHash !== version.snapshotHash ||
          stableJsonHash(intent) !== request.payloadHash
        ) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STALE_SNAPSHOT');
        }

        // §41.2 KARAR 2 — requester kendi talebini ONAYLAYAMAZ (fail-closed). F02-A: karşılaştırma KİŞİ
        // düzeyindedir (OFF/OD-11: aynı hesap VEYA aynı tenant'ta geçerli TCKN kesişimi), yalnız userId değil.
        if (await isSameApprovalIdentity(tx, request.requesterUserId, input.approverUserId, version.tenantId)) {
          throw new ClientFinancialDisclosureApprovalAuthorizationError(
            'DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN',
          );
        }
        // S34: talep eden ve ofis onaylayıcısının kişi kimliği KANITLI olmalı (fail-closed 403).
        await this.assertDisclosureIdentitiesProven(tx, version.tenantId, [
          { party: 'REQUESTER', userId: request.requesterUserId },
          { party: 'OFFICE_APPROVER', userId: input.approverUserId },
        ]);
        // VIEWER ONAY KARARI SINIRI — rol karar anında, sürüm/talep yazmalarından ÖNCE okunur.
        await this.assertDecisionRoleAllowed(tx, input.approverUserId);
        await this.assertApproverEligible(tx, input.approverUserId, version.tenantId);
        await assertFinanceDecisionInTx(tx, version.tenantId, input.approverUserId);
        // Tercih 4: anlık görüntü + işlem anındaki kaynak; ret halinde sürüm de talep de yazılmaz.
        await this.assertSnapshotAndSourceCurrent(tx, version);

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
            officeApprovalRequestId: request.id,
            officeApprovedById: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.OFFICE_APPROVED,
            officeApprovedAt: new Date(),
            officeApprovedById: input.approverUserId,
          },
        });
        this.assertSingleTransition(moved.count);

        const decided = await tx.officeApprovalRequest.updateMany({
          where: {
            id: request.id,
            tenantId: version.tenantId,
            status: OfficeApprovalStatus.PENDING_APPROVAL,
          },
          data: {
            status: OfficeApprovalStatus.APPROVED,
            approverUserId: input.approverUserId,
            decidedAt: new Date(),
          },
        });
        this.assertSingleTransition(decided.count);
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.OFFICE_APPROVED, input.approverUserId);

        return {
          disclosureVersionId: version.id,
          previousStatus: ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
          status: ClientFinancialDisclosureStatus.OFFICE_APPROVED,
          replayed: false,
          approvalRequestId: request.id,
        };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * PR-1.3 — TÜKETİLMİŞ ONAY TALEBİ RECONCILIATION (idempotent).
   *
   * NEDEN: generic Onay Kutusu FD talebini APPROVED yapıp domain geçişini ATLAMIŞTI;
   * `completeOfficeApproval` ise talebin PENDING olmasını şart koştuğu için
   * `DISCLOSURE_APPROVAL_REQUEST_CONSUMED` ile kilitleniyordu. Bu metot KAYITLI KARARI
   * kanıt sayar; kararı YENİDEN VERMEZ, talebi yeniden mutate ETMEZ, yeni kayıt ÜRETMEZ.
   *
   * Kaydedilen `approverUserId` ve `decidedAt` AYNEN taşınır — recovery'nin çalıştığı an
   * onay zamanı gibi yazılmaz.
   *
   * Kanıt sayılabilmesi için TÜMÜ gerekir: talep bu versiyona bağlı · tür FD office
   * approval · versiyon hâlâ OFFICE_APPROVAL_PENDING ve onaysız · snapshot birebir ·
   * karar kaydı tam (approver + decidedAt) · approver eligible · self-approval değil ·
   * talep APPROVED (CANCELLED/REJECTED/APPROVED_WITH_CHANGES kanıt DEĞİLDİR).
   */
  async reconcileConsumedOfficeApproval(input: {
    disclosureVersionId: string;
    tenantId: string;
    /** ZORUNLU: komutu veren kullanıcı. Kayıtlı approver ile AYNI olmak zorundadır. */
    actorUserId: string;
    /** F09 K10: işlemi yapanın dosya görünüm süzgeci (bayrak kapalı → yok). */
    caseFilter?: Prisma.CaseWhereInput;
  }): Promise<DisclosureApprovalTransitionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);

        // IDEMPOTENT: zaten ilerlemişse yeni geçiş/audit ÜRETİLMEZ.
        if (
          version.status === ClientFinancialDisclosureStatus.OFFICE_APPROVED &&
          version.officeApprovedById !== null
        ) {
          return {
            disclosureVersionId: version.id,
            previousStatus: version.status,
            status: version.status,
            replayed: true,
            approvalRequestId: version.officeApprovalRequestId ?? '',
          };
        }

        this.assertExactStatus(version, ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING);
        if (!version.officeApprovalRequestId) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND');
        }

        const request = await tx.officeApprovalRequest.findFirst({
          where: { id: version.officeApprovalRequestId, tenantId: version.tenantId },
          select: {
            id: true,
            actionCode: true,
            targetType: true,
            targetRef: true,
            requesterUserId: true,
            approverUserId: true,
            decidedAt: true,
            savedIntent: true,
            payloadHash: true,
            status: true,
          },
        });
        if (!request) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND');
        }
        if (
          request.actionCode !== CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE ||
          request.targetType !== CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE ||
          request.targetRef !== version.id
        ) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_MISMATCH');
        }

        // YALNIZ düz APPROVED kanıttır. APPROVED_WITH_CHANGES niyeti değiştirir →
        // FD içeriği mühürlü olduğu için kanıt SAYILMAZ. REJECTED/CANCELLED/EXPIRED de değil.
        if (request.status !== OfficeApprovalStatus.APPROVED) {
          throw new ClientFinancialDisclosureApprovalError(
            request.status === OfficeApprovalStatus.PENDING_APPROVAL
              ? 'DISCLOSURE_APPROVAL_STATUS_INVALID'
              : 'DISCLOSURE_APPROVAL_UNSUPPORTED_CONSUMED_DECISION',
          );
        }
        if (!request.approverUserId || !request.decidedAt) {
          throw new ClientFinancialDisclosureApprovalError(
            'DISCLOSURE_APPROVAL_UNSUPPORTED_CONSUMED_DECISION',
          );
        }

        const intent = this.readIntent(request.savedIntent);
        if (!intent || intent.disclosureVersionId !== version.id) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_MISMATCH');
        }
        if (
          intent.snapshotHash !== version.snapshotHash ||
          stableJsonHash(intent) !== request.payloadHash
        ) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STALE_SNAPSHOT');
        }
        // F1 / R05: kayıtlı kararın taşınması da ofis onayıdır; `completeOfficeApproval` ile AYNI kişi kuralları
        // (S34, kimlik kanıtı; OFF/OD-11, kişi düzeyinde ayrılık). Yalnız hesap kimliği yetmez.
        if (await isSameApprovalIdentity(tx, request.requesterUserId, request.approverUserId, version.tenantId)) {
          throw new ClientFinancialDisclosureApprovalAuthorizationError(
            'DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN',
          );
        }
        await this.assertDisclosureIdentitiesProven(tx, version.tenantId, [
          { party: 'REQUESTER', userId: request.requesterUserId },
          { party: 'OFFICE_APPROVER', userId: request.approverUserId },
        ]);

        // ZORUNLU KONTROL 2 — recovery GENEL bir status-advance komutu DEĞİLDİR.
        // Yalnız KARARI VEREN kişi kendi kararını bildirime uygulayabilir; başka bir
        // kullanıcı (yetkili olsa bile) başkasının kararını taşıyamaz.
        if (request.approverUserId !== input.actorUserId) {
          throw new ClientFinancialDisclosureApprovalAuthorizationError(
            'DISCLOSURE_APPROVAL_NOT_ELIGIBLE',
          );
        }

        // Eligibility karar anındaki kayda değil, canonical kurala göre YENİDEN doğrulanır.
        // B4: kayıtlı kararın kurtarılması da YÜRÜTMEDİR — kurtarma anında VIEWER olan aktör kurtaramaz.
        await this.assertDecisionRoleAllowed(tx, request.approverUserId);
        await this.assertApproverEligible(tx, request.approverUserId, version.tenantId);
        await assertFinanceDecisionInTx(tx, version.tenantId, request.approverUserId);
        // Tercih 4: kurtarma da aynı geçişi yapar; kayıtlı karar, kaynağı tutmayan sürüme taşınmaz.
        await this.assertSnapshotAndSourceCurrent(tx, version);

        // KAYITLI karar aynen taşınır; recovery zamani onay zamani DEGILDIR.
        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
            officeApprovalRequestId: request.id,
            officeApprovedById: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.OFFICE_APPROVED,
            officeApprovedAt: request.decidedAt,
            officeApprovedById: request.approverUserId,
          },
        });
        // Eszamanli recovery: yalniz BIR gecis; digeri 0 satir gorur.
        this.assertSingleTransition(moved.count);
        // F09 R03 PR-4: kayıtlı karar sürüme taşındı; karar veren kişi (= komutu veren) denetim kaydına yazılır.
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.OFFICE_APPROVED, request.approverUserId, { recovered: true });

        // Talep YENIDEN MUTATE EDILMEZ — zaten APPROVED.
        return {
          disclosureVersionId: version.id,
          previousStatus: ClientFinancialDisclosureStatus.OFFICE_APPROVAL_PENDING,
          status: ClientFinancialDisclosureStatus.OFFICE_APPROVED,
          replayed: false,
          approvalRequestId: request.id,
        };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * `OFFICE_APPROVED → CONTENT_APPROVAL_PENDING` (§5.3). İçerik onayı İKİNCİ bir
   * `OfficeApprovalRequest` DEĞİLDİR (§41.2 KARAR 5): versiyon üzerinde ayrı, denetlenebilir
   * bir lifecycle transition'dır. Bildirim içeriği serbest metinden ALINMAZ; tenant-scoped
   * versiyon projection'ı deterministik renderer'dan geçirilir. Renderer output'u ve alıcı
   * bağlaması canonical `notificationContentHash` ile mühürlenir; tamamlamada doğrulanır.
   */
  async requestContentApproval(
    input: RequestContentApprovalInput,
  ): Promise<DisclosureApprovalTransitionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);
        await this.assertActorInTenant(tx, input.requesterUserId, input.tenantId);

        const recipientEmail = typeof input.approvedRecipientEmail === 'string' ? input.approvedRecipientEmail.trim() : '';
        if (recipientEmail.length === 0) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_CONTENT_REQUIRED');
        }
        const recipientPortalUserId = input.approvedRecipientPortalUserId ?? null;

        if (version.status !== ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING) {
          this.assertExactStatus(version, ClientFinancialDisclosureStatus.OFFICE_APPROVED);
        }
        await assertDisclosureRecipient(tx, version.tenantId, version.id, recipientEmail, recipientPortalUserId);
        await this.assertSnapshotFresh(tx, version);
        // F09 R03 PR-2 (tercih 6): mühürlenmiş sürüm YENİDEN ÜRETİLMEZ. Yinelemede (durum zaten
        // CONTENT_APPROVAL_PENDING) özet, bugünkü renderer çıktısından değil KALICI metinden hesaplanır; böylece
        // metin biçimi değişmeden önce mühürlenmiş sürümün yinelemesi bozulmaz ve içerik onaycısının onaylayacağı
        // metin değişmez. Kalıcı metin yoksa / bozuksa özet tutmaz → aşağıdaki 409. Renderer yalnız ilk
        // mühürlemede (OFFICE_APPROVED) çalışır.
        const content = version.status === ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING
          ? version.notificationContent ?? ''
          : this.renderNotificationContent(version);
        const contentHash = this.notificationContentHash({
          tenantId: version.tenantId,
          disclosureVersionId: version.id,
          snapshotHash: version.snapshotHash,
          notificationContent: content,
          approvedRecipientEmail: recipientEmail,
          approvedRecipientPortalUserId: recipientPortalUserId,
        });

        // F09 R03 PR-4 (tercih 8): bağımsız onaycı sayımı içerik onayı talebinde de döner. Ölçüt ofis onayı
        // talebindekiyle AYNIDIR (ofis onayını İSTEYEN kişiden bağımsız, yeterli onaycı sayısı); yalnız BİLGİDİR,
        // hiçbir kapıyı açmaz ya da kapatmaz. Talep kaydı okunamazsa sayım verilmez (uydurulmaz).
        // Talep edenin kişi anahtarı yoksa (kart yok / kartta tek ve geçerli kimlik numarası yok) "ondan bağımsız"
        // kişi sayılamaz; ortak okuma bu durumda boş liste verir. Bu aşamada ofis onayı zaten verilmiştir, 0 dönmek
        // ekranda yanlış "uygun bağımsız onaycı yok" sonucu üretirdi → sayım VERİLMEZ (alan yanıtta yer almaz).
        const officeRequest = this.options.chainVisibility === true && version.officeApprovalRequestId
          ? await tx.officeApprovalRequest.findFirst({
              where: { id: version.officeApprovalRequestId, tenantId: version.tenantId },
              select: { requesterUserId: true },
            })
          : null;
        const requesterIdentityKnown = officeRequest
          ? (await resolveApprovalIdentityCandidates(tx, officeRequest.requesterUserId, version.tenantId)).size === 1
          : false;
        const independentApproverCount = officeRequest && requesterIdentityKnown
          ? await this.countIndependentApprovers(tx, version, officeRequest.requesterUserId)
          : {};

        // Idempotent replay: aynı içerik+alıcı ile zaten hazırlanmışsa ikinci geçiş YOK.
        if (version.status === ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING) {
          if (version.notificationContentHash === contentHash) {
            return {
              disclosureVersionId: version.id,
              previousStatus: version.status,
              status: version.status,
              replayed: true,
              ...independentApproverCount,
            };
          }
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STATUS_INVALID');
        }

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.OFFICE_APPROVED,
            contentApprovedById: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING,
            notificationContent: content,
            notificationContentHash: contentHash,
            approvedRecipientEmail: recipientEmail,
            approvedRecipientPortalUserId: recipientPortalUserId,
          },
        });
        this.assertSingleTransition(moved.count);
        // Alıcıyı SEÇEN kişi. Alıcı adresi denetim kaydına YAZILMAZ (sürümde mühürlüdür).
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CONTENT_APPROVAL_REQUESTED, input.requesterUserId);

        return {
          disclosureVersionId: version.id,
          previousStatus: ClientFinancialDisclosureStatus.OFFICE_APPROVED,
          status: ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING,
          replayed: false,
          ...independentApproverCount,
        };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * `CONTENT_APPROVAL_PENDING → CONTENT_APPROVED` (§5.4). Geçiş öncesi ZORUNLU kapılar:
   * content approver yeterliliği · content approver ≠ requester · content approver ≠ office
   * approver (§41.2 KARAR 4 four-eyes) · office approver ≠ requester (kişi düzeyinde, yeniden) · aynı tenant · `verifyPersistedSnapshot() === MATCH` ·
   * `notificationContentHash` MATCH · versiyon superseded/cancelled/reversed DEĞİL ·
   * statü TAM OLARAK `CONTENT_APPROVAL_PENDING`.
   */
  async completeContentApproval(
    input: CompleteContentApprovalInput,
  ): Promise<DisclosureApprovalTransitionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);

        if (
          version.status === ClientFinancialDisclosureStatus.CONTENT_APPROVED &&
          version.contentApprovedById === input.contentApproverUserId
        ) {
          await assertDisclosureRecipient(tx, version.tenantId, version.id, version.approvedRecipientEmail, version.approvedRecipientPortalUserId);
          await this.assertSnapshotFresh(tx, version);
          this.assertSealedRenderedContent(version.notificationContent ?? '');
          const replayHash = this.notificationContentHash({
            tenantId: version.tenantId, disclosureVersionId: version.id, snapshotHash: version.snapshotHash,
            notificationContent: version.notificationContent ?? '', approvedRecipientEmail: version.approvedRecipientEmail ?? '',
            approvedRecipientPortalUserId: version.approvedRecipientPortalUserId,
          });
          if (replayHash !== version.notificationContentHash) {
            throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_CONTENT_HASH_MISMATCH');
          }
          return {
            disclosureVersionId: version.id,
            previousStatus: version.status,
            status: version.status,
            replayed: true,
          };
        }

        this.assertExactStatus(version, ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING);

        if (
          !version.notificationContent ||
          !version.notificationContentHash ||
          !version.approvedRecipientEmail
        ) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_CONTENT_REQUIRED');
        }
        // İçerik bütünlüğü: persist edilen içerik+alıcı bağlaması yeniden hash'lenir. İçerik veya
        // alıcı onaydan SONRA değişmiş olamaz — değişmişse geçiş fail-closed reddedilir (§41.4).
        const recomputedContentHash = this.notificationContentHash({
          tenantId: version.tenantId,
          disclosureVersionId: version.id,
          snapshotHash: version.snapshotHash,
          notificationContent: version.notificationContent,
          approvedRecipientEmail: version.approvedRecipientEmail,
          approvedRecipientPortalUserId: version.approvedRecipientPortalUserId,
        });
        if (recomputedContentHash !== version.notificationContentHash) {
          throw new ClientFinancialDisclosureApprovalError(
            'DISCLOSURE_APPROVAL_CONTENT_HASH_MISMATCH',
          );
        }
        this.assertSealedRenderedContent(version.notificationContent);
        await assertDisclosureRecipient(tx, version.tenantId, version.id, version.approvedRecipientEmail, version.approvedRecipientPortalUserId);

        if (!version.officeApprovalRequestId || !version.officeApprovedById) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND');
        }
        const request = await tx.officeApprovalRequest.findFirst({
          where: { id: version.officeApprovalRequestId, tenantId: version.tenantId },
          select: { id: true, requesterUserId: true, savedIntent: true },
        });
        if (!request) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_REQUEST_NOT_FOUND');
        }
        // Ofis onayından sonra finansal içerik değişmiş olamaz.
        if (this.readIntent(request.savedIntent)?.snapshotHash !== version.snapshotHash) {
          throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STALE_SNAPSHOT');
        }

        // §41.2 KARAR 2/4 — üç taraf ayrı KİŞİ olmalı (OFF/OD-11): talep eden hiçbir aşamayı onaylayamaz, ofis onaylayıcısı
        // içerik onaylayıcısı olamaz. F1 / R05: dayanılan ofis onayı da denetlenir; ofis onayından SONRA bağlanan kart,
        // talep eden ile ofis onaylayıcısının aynı kişi olduğunu gösterebilir. Çıkış: iptal + yeni sürüm.
        const samePerson = await findDisclosureApprovalSamePerson(tx, version.tenantId, {
          requesterUserId: request.requesterUserId,
          officeApproverUserId: version.officeApprovedById,
          contentApproverUserId: input.contentApproverUserId,
        });
        if (samePerson) {
          throw new ClientFinancialDisclosureApprovalAuthorizationError(samePerson === 'SAME_APPROVER'
            ? 'DISCLOSURE_APPROVAL_FOUR_EYES_VIOLATION' : 'DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN');
        }
        // S34: talep eden, ofis onaylayıcısı ve içerik onaylayıcısı KANITLI olmalı (fail-closed 403).
        await this.assertDisclosureIdentitiesProven(tx, version.tenantId, [
          { party: 'REQUESTER', userId: request.requesterUserId },
          { party: 'OFFICE_APPROVER', userId: version.officeApprovedById },
          { party: 'CONTENT_APPROVER', userId: input.contentApproverUserId },
        ]);
        // VIEWER ONAY KARARI SINIRI — rol karar anında, sürüm yazmasından ÖNCE okunur.
        await this.assertDecisionRoleAllowed(tx, input.contentApproverUserId);
        await this.assertApproverEligible(tx, input.contentApproverUserId, version.tenantId);
        await assertFinanceDecisionInTx(tx, version.tenantId, input.contentApproverUserId);
        await assertFinanceExecutionInTx(tx, version.tenantId, [{ userId: version.officeApprovedById, decidedAt: version.officeApprovedAt }]);
        // S34 (A): son onayla birlikte en az bir onay stajyer olmayan etkin avukattan gelmiş olmalı.
        if (!await hasDisclosureLawyerApproval(tx, version.tenantId, { officeApproverUserId: version.officeApprovedById, contentApproverUserId: input.contentApproverUserId })) {
          throw new ClientFinancialDisclosureApprovalAuthorizationError('DISCLOSURE_APPROVAL_LAWYER_REQUIRED');
        }
        // Tercih 4: anlık görüntü + işlem anındaki kaynak.
        await this.assertSnapshotAndSourceCurrent(tx, version);

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING,
            contentApprovedById: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.CONTENT_APPROVED,
            contentApprovedAt: new Date(),
            contentApprovedById: input.contentApproverUserId,
          },
        });
        this.assertSingleTransition(moved.count);
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CONTENT_APPROVED, input.contentApproverUserId);

        return {
          disclosureVersionId: version.id,
          previousStatus: ClientFinancialDisclosureStatus.CONTENT_APPROVAL_PENDING,
          status: ClientFinancialDisclosureStatus.CONTENT_APPROVED,
          replayed: false,
        };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  // ── Ortak kapılar ────────────────────────────────────────────────────────────

  /** Aynı versiyonun eşzamanlı geçiş yazarlarını serileştirir (I02 advisory-lock emsali). */
  private async lockVersion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    versionId: string,
  ): Promise<void> {
    // Soru 51 (B): mali yetki kilidi öteki kilitlerden önce alınır.
    await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-financial-disclosure-approval:${tenantId}:${versionId}`}, 0))`;
  }

  /**
   * F09 K10 — `caseFilter`: işlemi yapanın dosya görünüm süzgeci. Yeterlilik, öz-onay, durum ve yineleme kapılarından
   * ÖNCE çalışır: dosyayı göremeyen kişi (onay yetkisi olsa da olmasa da) sürüm hiç yokmuş gibi AYNI 404'ü alır.
   */
  private async loadVersion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    versionId: string,
    caseFilter: Prisma.CaseWhereInput | undefined,
  ): Promise<LoadedVersion> {
    const version = await tx.clientFinancialDisclosureVersion.findFirst({
      where: { id: versionId, tenantId, ...(caseFilter ? { disclosure: { case: caseFilter } } : {}) },
      select: VERSION_SELECT,
    });
    if (!version) {
      throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_VERSION_NOT_FOUND');
    }
    return version;
  }

  private assertNotTerminal(version: LoadedVersion): void {
    if (
      version.supersededAt !== null ||
      version.cancelledAt !== null ||
      version.reversedAt !== null ||
      TERMINAL_STATUSES.includes(version.status)
    ) {
      throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_VERSION_TERMINAL');
    }
  }

  /** §41.5: geçersiz atlamalar reddedilir — statü TAM OLARAK beklenen değer olmalıdır. */
  private assertExactStatus(
    version: LoadedVersion,
    expected: ClientFinancialDisclosureStatus,
  ): void {
    if (version.status !== expected) {
      throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STATUS_INVALID');
    }
  }

  /** §41.4: her geçişten HEMEN ÖNCE snapshot bütünlüğü; MISMATCH → hiçbir mutasyon YOK. */
  private async assertSnapshotFresh(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
  ): Promise<void> {
    const verdict = await verifyPersistedDisclosureSnapshot(tx, {
      tenantId: version.tenantId,
      versionId: version.id,
    });
    if (verdict.verdict !== 'MATCH') {
      throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STALE_SNAPSHOT');
    }
  }

  /**
   * F09 R03 PR-1 — GÜNCEL KAYNAK KAPISI (tercih 4). Onay TAMAMLAMA geçişlerinden (ofis onayı, tüketilmiş ofis
   * onayının kurtarılması, içerik onayı) HEMEN ÖNCE, diğer bütün kapılardan sonra çalışır: kalıcı anlık görüntü
   * MATCH olmalı VE dağıtım POSTED, tahsilat CONFIRMED, kaynak parmak izi sürümde kayıtlı değerle aynı olmalıdır.
   * Kaynak aynı işlem içinde, işlem anında yeniden okunur; tutmazsa `DISCLOSURE_APPROVAL_SOURCE_CHANGED` (409)
   * ve hiçbir yazım yok. Mevcut ret kodlarının önceliği korunur (anlık görüntü bozuksa yine STALE_SNAPSHOT).
   *
   * Idempotent tekrar dalları bu kapıya GİRMEZ: verilmiş karar yeniden yargılanmaz. Onay TALEBİ geçişleri
   * (`requestOfficeApproval`, `requestContentApproval`) kapsam dışıdır; onlar `assertSnapshotFresh` ile kalır.
   */
  private async assertSnapshotAndSourceCurrent(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
  ): Promise<void> {
    const verdict = await verifyPersistedDisclosureSnapshot(tx, {
      tenantId: version.tenantId,
      versionId: version.id,
      requireCurrentSource: true,
    });
    if (verdict.verdict === 'SOURCE_CHANGED') {
      throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_SOURCE_CHANGED');
    }
    if (verdict.verdict !== 'MATCH') {
      throw new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_STALE_SNAPSHOT');
    }
  }

  /**
   * F09 R03 PR-4 — onay zinciri adımının denetim kaydı. KOŞULLU yazım başarıyla doğrulandıktan SONRA ve AYNI
   * işlemde çağrılır: kayıt yazılamazsa geçiş de geri sarılır; reddedilen ya da yinelenen komut kayıt üretmez.
   * Metadata yalnız kök kimliği ve sürüm numarasıdır — tutar, alıcı adresi, bildirim metni, özet ve talep kimliği
   * YAZILMAZ (§35.14). Kişi `userId` sütunundadır; ofis yüzeylerine kişi sınıfı dışında bir şey çıkmaz (KI-230).
   */
  private async writeAudit(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
    action: (typeof CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS)[keyof typeof CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS],
    userId: string,
    extra: Record<string, boolean> = {},
  ): Promise<void> {
    if (this.options.chainVisibility !== true) return;
    if (typeof userId !== 'string' || userId.trim().length === 0) {
      throw new ClientFinancialDisclosureApprovalAuthorizationError('DISCLOSURE_APPROVAL_NOT_ELIGIBLE');
    }
    await tx.auditLog.create({
      data: {
        tenantId: version.tenantId,
        action,
        entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
        entityId: version.id,
        actorType: 'USER',
        userId,
        decisionResult: 'ALLOWED',
        reasonCode: action,
        metadata: { disclosureId: version.disclosureId, version: version.version, ...extra },
      },
    });
  }

  /**
   * Talep edenden KİŞİ düzeyinde bağımsız, yeterli (VIEWER olmayan) onaycı sayısı. Ofis onayı talebinde öteden beri
   * dönen sayımın aynısıdır; F09 R03 PR-4 ile içerik onayı talebi de aynı ölçütü kullanır. Yalnız bilgidir.
   *
   * F09 K10: onaylayacak kişinin dosyayı da görmesi gerektiğinden yalnız bu dosyayı görebilenler sayılır; yeterli olup
   * dosyayı göremeyenler `approversWithoutCaseAccess` ile (yalnız varsa) ayrıca bildirilir.
   *
   * Owner kararı 27.12.2026, soru 51 (B) ve 17 (B): onayı yalnız mali yetki sahibi ile ikinci mali yetkili verebilir ve dosyanın mali
   * iznini taşımalıdır. Onay kutusu (`readApprovalAvailability`) aynı kuralla sayar; ikinci yetkili yoksa sayı 0'dır.
   */
  private async countIndependentApprovers(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
    requesterUserId: string,
  ): Promise<Pick<DisclosureApprovalTransitionResult, 'independentApproverCount' | 'approversWithoutCaseAccess' | 'blockedReason'>> {
    const people = await readApprovalPeople(tx, version.tenantId, new Set([requesterUserId]));
    const finance = await financeApprovers(tx, version.tenantId);
    if (!finance.size) return { independentApproverCount: 0, blockedReason: 'NO_SECOND_FINANCE_APPROVER' };
    const candidates = people.independent(requesterUserId).filter(user => finance.has(user.id) &&
      !isDisclosureDecisionRoleDenied(user.role) && isDisclosureApproverEligible(user, version.tenantId));
    const visible = new Set<number>();
    const withoutCaseAccess = new Set<number>();
    let withoutFinanceAccess = false;
    // Sorgular SIRALIDIR: interaktif transaction istemcisi eşzamanlı sorgu çalıştırmaz.
    for (const user of candidates) {
      if (!(await this.canSeeCase(tx, version, user.id))) withoutCaseAccess.add(user.person);
      else if (await isClientFinanceHidden(tx, version.tenantId, user.id, { cases: { id: version.disclosure.caseId } })) withoutFinanceAccess = true;
      else visible.add(user.person);
    }
    return {
      independentApproverCount: visible.size,
      ...(withoutCaseAccess.size > 0 ? { approversWithoutCaseAccess: withoutCaseAccess.size } : {}),
      ...(!visible.size && !withoutCaseAccess.size && withoutFinanceAccess ? { blockedReason: 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS' } : {}),
    };
  }

  /** F09 K10 — kişi sürümün dosyasını görebiliyor mu (kapsam verilmemişse ya da kişi için süzme yoksa: evet). */
  private async canSeeCase(tx: Prisma.TransactionClient, version: LoadedVersion, userId: string): Promise<boolean> {
    const scope = await this.options.caseScope?.scopeWhere(version.tenantId, userId, tx);
    if (!scope) return true;
    return (await tx.case.findFirst({
      where: { id: version.disclosure.caseId, tenantId: version.tenantId, AND: [scope] },
      select: { id: true },
    })) !== null;
  }

  /** Aktör tenant kapsamı (requester için; onay yetkisi ARAMAZ). */
  private async assertActorInTenant(
    tx: Prisma.TransactionClient,
    userId: string,
    tenantId: string,
  ): Promise<void> {
    const actor = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, isActive: true, tenantId: true },
    });
    if (!actor || !actor.isActive || actor.tenantId !== tenantId) {
      throw new ClientFinancialDisclosureApprovalAuthorizationError(
        'DISCLOSURE_APPROVAL_TENANT_MISMATCH',
      );
    }
  }

  /**
   * VIEWER ONAY KARARI SINIRI (owner GO 2026-09-10, AK-1a eki) — YALNIZ yeni karar yolları (`completeOfficeApproval`,
   * `completeContentApproval`) çağırır. Rol aynı transaction içinde, karar anında ve sürüm/talep yazmalarından ÖNCE
   * okunur; VIEWER, bağlı avukatının rütbesi/delegasyonu ne olursa olsun `DISCLOSURE_APPROVAL_NOT_ELIGIBLE` alır.
   * Kayıtlı kararın kurtarılması (`reconcileConsumedOfficeApproval`) ve idempotent tekrarlar bu kapıya girmez.
   */
  private async assertDecisionRoleAllowed(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const actor = await tx.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (isDisclosureDecisionRoleDenied(actor?.role)) {
      throw new ClientFinancialDisclosureApprovalAuthorizationError('DISCLOSURE_APPROVAL_NOT_ELIGIBLE');
    }
  }

  /**
   * §41.3 canonical yeterlilik — saf predikat tek kaynaktır, burada kopyalanmaz.
   *
   * B10 (owner GO 2026-09-27): aktörün `Lawyer` ve `User` satırları ÖNCE `FOR SHARE` ile kilitlenir (sıra yetki
   * iptali yollarıyla AYNI: Lawyer → User) → karar/kurtarma yazması, yetki iptaliyle serileşir. Kilit mantığı
   * `office-approval-execution-authority.ts` ile aynıdır; dormant sınıf office-approval modülüne bağımlı olmasın
   * diye yerel tutulur.
   */
  private async assertApproverEligible(
    tx: Prisma.TransactionClient,
    userId: string,
    tenantId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "userId" = ${userId} FOR SHARE`;
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
    const candidate = await tx.user.findUnique({
      where: { id: userId },
      select: DISCLOSURE_APPROVER_CANDIDATE_SELECT,
    });
    if (!candidate || candidate.tenantId !== tenantId) {
      throw new ClientFinancialDisclosureApprovalAuthorizationError(
        'DISCLOSURE_APPROVAL_TENANT_MISMATCH',
      );
    }
    if (!isDisclosureApproverEligible(candidate, tenantId)) {
      throw new ClientFinancialDisclosureApprovalAuthorizationError(
        'DISCLOSURE_APPROVAL_NOT_ELIGIBLE',
      );
    }
  }

  /**
   * Koşullu `updateMany` sonucunu doğrular. `count !== 1` → başka bir yazar bu versiyonu
   * zaten ilerletmiş demektir; geçiş REDDEDİLİR ve transaction geri alınır (kısmi yazma YOK).
   */
  private assertSingleTransition(count: number): void {
    if (count !== 1) {
      throw new ClientFinancialDisclosureApprovalError(
        'DISCLOSURE_APPROVAL_CONCURRENT_TRANSITION',
      );
    }
  }

  private notificationContentHash(input: {
    readonly tenantId: string;
    readonly disclosureVersionId: string;
    readonly snapshotHash: string;
    readonly notificationContent: string;
    readonly approvedRecipientEmail: string;
    readonly approvedRecipientPortalUserId: string | null;
  }): string {
    return domainSeparatedHash(CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION, {
      contractVersion: CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION,
      tenantId: input.tenantId,
      disclosureVersionId: input.disclosureVersionId,
      snapshotHash: input.snapshotHash,
      notificationContent: input.notificationContent,
      approvedRecipientEmail: input.approvedRecipientEmail,
      approvedRecipientPortalUserId: input.approvedRecipientPortalUserId,
    });
  }

  /**
   * Builds the approval candidate only from this tenant-scoped persisted version. Publication
   * stores and later consumes the serialized result; it never invokes the renderer again.
   */
  private renderNotificationContent(version: LoadedVersion): string {
    const output = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({
        disclosureId: version.id,
        version: version.version,
        fileNumber: version.disclosure.case.fileNumber,
        currency: version.currency,
        totalCollected: canonicalMoney(version.totalCollected as never),
        clientNetAmount: canonicalMoney(version.clientNetAmount as never),
        lines: [...version.lines]
          .sort((left, right) => left.sortOrder - right.sortOrder)
          .map((line) => ({
            type: line.type,
            amount: canonicalMoney(line.amount as never),
          })),
        approvedAt: (version.contentApprovedAt ?? version.officeApprovedAt)?.toISOString() ?? null,
        notifiedAt: version.publishedAt?.toISOString() ?? null,
        publishedAt: version.publishedAt?.toISOString() ?? null,
        isCurrentEffective:
          version.status === ClientFinancialDisclosureStatus.PUBLISHED &&
          version.disclosure.currentVersionId === version.id,
        supersedesDisclosureId: version.supersedesVersionId,
        supersededByDisclosureId: version.supersededByVersion?.id ?? null,
        isReversed:
          version.reversedAt !== null ||
          version.status === ClientFinancialDisclosureStatus.REVERSED,
        correctionReason: version.correctionReason,
        remittanceStatus:
          version.reversedAt !== null ||
          version.status === ClientFinancialDisclosureStatus.REVERSED
            ? 'REVERSED'
            : version.status === ClientFinancialDisclosureStatus.SUPERSEDED
              ? 'CORRECTED'
              : 'PUBLISHED',
      }),
    );
    return serializeClientFinancialDisclosureRenderOutput(output);
  }

  private assertSealedRenderedContent(content: string): void {
    try {
      parseClientFinancialDisclosureRenderOutput(content);
    } catch {
      throw new ClientFinancialDisclosureApprovalError(
        'DISCLOSURE_APPROVAL_CONTENT_HASH_MISMATCH',
      );
    }
  }

  /** `savedIntent` JSON'ını güvenli okur — biçim beklenmedikse `null` (fail-closed). */
  private readIntent(value: Prisma.JsonValue | null): DisclosureApprovalIntentV1 | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const candidate = value as Record<string, unknown>;
    if (
      candidate.contractVersion !== CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_INTENT_CONTRACT_VERSION ||
      typeof candidate.tenantId !== 'string' ||
      typeof candidate.disclosureId !== 'string' ||
      typeof candidate.disclosureVersionId !== 'string' ||
      typeof candidate.version !== 'number' ||
      typeof candidate.snapshotHash !== 'string'
    ) {
      return null;
    }
    return candidate as unknown as DisclosureApprovalIntentV1;
  }

  /**
   * Ham Prisma hatası, SQLSTATE veya stack trace consumer'a ASLA sızdırılmaz; finansal
   * payload, alıcı e-postası ve bildirim içeriği hata gövdesine YAZILMAZ (I02 `mapError` emsali).
   */
  private mapError(error: unknown): unknown {
    if (
      error instanceof ClientFinancialDisclosureApprovalError ||
      error instanceof ClientFinancialDisclosureApprovalAuthorizationError
    ) {
      return error;
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        // Aynı versiyon+hash için ikinci aktif talep veya ikinci onay bağlaması.
        return new ClientFinancialDisclosureApprovalError(
          'DISCLOSURE_APPROVAL_CONCURRENT_TRANSITION',
        );
      }
      if (error.code === 'P2025') {
        return new ClientFinancialDisclosureApprovalError('DISCLOSURE_APPROVAL_VERSION_NOT_FOUND');
      }
      return new ClientFinancialDisclosureApprovalError(
        'DISCLOSURE_APPROVAL_CONCURRENT_TRANSITION',
      );
    }

    return error;
  }
}
