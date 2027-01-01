import { createHash } from 'node:crypto';
import { loadDisclosureDeliveryEvidence, type DisclosureDeliveryEvidence } from './client-financial-disclosure-delivery-evidence';
import { loadDisclosureSendClosure } from './client-financial-disclosure-send-closure';
import { disclosureRecipientSelection } from './client-financial-disclosure-recipient';
import type { OfficeDisclosureRecipientSelection } from './client-financial-disclosure-office-contract';
import {
  buildPreparationReference,
  preparationReferenceEquals,
} from './client-financial-disclosure-preparation-reference';
import {
  PREPARE_ELIGIBILITY_SELECT,
  isPrepareEligibleUser,
} from './client-financial-disclosure-prepare-eligibility';
import {
  ClientFinancialDisclosureStatus,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';
import { canonicalMoney } from './client-financial-disclosure-canonical';
import {
  isDisclosurePublicationEnabled,
  isDisclosureWriteEnabled,
} from './client-financial-disclosure-activation';
import { disclosureParties, findDisclosureApprovalSamePerson, findUnprovenDisclosureParties, hasDisclosureLawyerApproval } from './client-financial-disclosure-approval-separation';
import {
  DISCLOSURE_APPROVER_CANDIDATE_SELECT,
  isDisclosureApproverEligible,
} from './client-financial-disclosure-approval-eligibility';
import { CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE } from './client-financial-disclosure-approval.contract';
import {
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES,
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_CHAIN_TIMELINE_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
} from './client-financial-disclosure-publication.contract';
import {
  createClientFinancialDisclosureRenderInput,
  parseClientFinancialDisclosureRenderOutput,
} from './client-financial-disclosure-renderer.contract';
import { renderClientFinancialDisclosure } from './client-financial-disclosure-renderer';
import { evaluateDisclosureSourceState } from './client-financial-disclosure-source';
import {
  OFFICE_DISCLOSURE_STATUSES,
  OfficeDisclosureProjectionForbiddenError,
  OfficeDisclosureProjectionNotFoundError,
  assertOfficeDisclosureProjectionSafe,
  type OfficeDisclosureActionCapabilities,
  type OfficeDisclosureDeliveryEvidence,
  type OfficeDisclosureDetail,
  type OfficeDisclosureHistorySurface,
  type OfficeDisclosureListSurface,
  type OfficeDisclosurePreparationSurface,
  type OfficeDisclosurePreviewSurface,
  type OfficeDisclosureReadScope,
  type OfficeDisclosureSendClosure,
  type OfficeDisclosureSourceStatus,
  type OfficeDisclosureStatus,
  type OfficeDisclosureSummary,
  type OfficeDisclosureTimelineEvent,
  type OfficeDisclosureTimelineEventType,
  type OfficeDisclosureTimelineSurface,
} from './client-financial-disclosure-office-contract';
import { financeApprovers } from '../work-scope-permission/second-finance-approver';
import { financeClientIds } from '../work-scope-permission/client-finance-scope';
import { isClientObjectInScope } from '../client/client-object-scope';

const CLIENT_NAME_SELECT = {
  displayName: true,
  firstName: true,
  lastName: true,
  companyName: true,
  name: true,
  isActive: true,
} as const;

const OFFICE_SUMMARY_SELECT = {
  id: true,
  tenantId: true,
  sendRequestedAt: true,
  providerMessageId: true,
  providerAcceptedAt: true,
  sendFailureCode: true,
  disclosureId: true,
  version: true,
  status: true,
  currency: true,
  totalCollected: true,
  clientNetAmount: true,
  officeApprovalRequestId: true,
  officeApprovedAt: true,
  officeApprovedById: true,
  contentApprovedById: true,
  publishedAt: true,
  supersededByVersion: { select: { id: true, status: true } },
  updatedAt: true,
  disclosure: {
    select: {
      currentVersionId: true,
      case: {
        select: { fileNumber: true },
      },
      caseClient: {
        select: { client: { select: CLIENT_NAME_SELECT } },
      },
    },
  },
} as const;

const OFFICE_VERSION_SELECT = {
  ...OFFICE_SUMMARY_SELECT,
  contentApprovedAt: true,
  sendRequestedAt: true,
  providerMessageId: true,
  providerAcceptedAt: true,
  supersedesVersionId: true,
  reversedAt: true,
  correctionReason: true,
  cancelledAt: true,
  createdAt: true,
  // F09 R03 PR-2: YALNIZ `getPreview` mühürlü metni göstermek için okur; hiçbir yüzeye ham hâliyle çıkmaz
  // (`assertOfficeDisclosureProjectionSafe` bu anahtarı zaten reddeder).
  notificationContent: true,
  lines: {
    select: { type: true, amount: true, sortOrder: true },
  },
  supersededByVersion: { select: { id: true, status: true } },
} as const;

type OfficeSummaryVersion = Prisma.ClientFinancialDisclosureVersionGetPayload<{
  select: typeof OFFICE_SUMMARY_SELECT;
}>;

type ApprovalRequestProjection = {
  readonly id: string;
  readonly targetRef: string;
  readonly requesterUserId: string;
  readonly createdAt: Date;
  /** PR-1.3 — tüketilmiş karar tespiti için (UI'a ham hâliyle RENDER EDİLMEZ). */
  readonly status: string;
  readonly approverUserId: string | null;
};

/** Bildirim metninde yer alan tutarların tamamı. */
const VISIBLE_AMOUNTS_SELECT = {
  currency: true,
  totalCollected: true,
  clientNetAmount: true,
  lines: { select: { type: true, amount: true } },
} as const;

type VisibleAmounts = Prisma.ClientFinancialDisclosureVersionGetPayload<{ select: typeof VISIBLE_AMOUNTS_SELECT }>;

/** İki sürümün görünen tutarlarını karşılaştırma anahtarı; kalem sırası fark sayılmaz. */
const visibleAmountsKey = (version: VisibleAmounts): string => JSON.stringify([
  version.currency,
  canonicalMoney(version.totalCollected),
  canonicalMoney(version.clientNetAmount),
  version.lines.map((line) => `${line.type}:${canonicalMoney(line.amount)}`).sort(),
]);

type PeopleBlock = 'SAME_PERSON' | 'IDENTITY_UNPROVEN' | 'FINANCE_AUTHORITY' | 'LAWYER_MISSING';

type ResolvedOfficeScope = {
  readonly approverEligible: boolean;
  /** Soru 51 (B): mali onayı verebilecek hesaplar; boş = ikinci mali yetkili yok. */
  readonly financeApprovers: ReadonlySet<string>;
  /** PR-1.2 — X1 create aksiyonunun GÖRÜNÜRLÜK bayrağı (nihai yetki komut yolunda). */
  readonly prepareEligible: boolean;
  readonly caseClientIds: readonly string[];
};

/**
 * PRE01 office projection. Tüm sorgular JWT tenant'ından başlar ve disclosure/version
 * selector'larını Client -> CaseClient -> Case zinciriyle yeniden doğrular.
 */
export class ClientFinancialDisclosureOfficeService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.getOfficeList() -> ofis liste yuzeyi
   */
  async getList(scope: OfficeDisclosureReadScope): Promise<OfficeDisclosureListSurface> {
    const resolved = await this.resolveScope(scope);
    const versions = await this.loadVersions(scope, resolved.caseClientIds);
    const requests = await this.loadApprovalRequests(scope.tenantId, versions);
    const evidence = await loadDisclosureDeliveryEvidence(this.prisma, versions);
    const reissuable = await this.loadReissuableVersionIds(scope.tenantId, versions);
    const closedSends = await this.loadClosedSends(scope.tenantId, versions);
    const peopleBlocks = await this.loadApprovalPeopleBlocks(scope.tenantId, versions, requests, evidence);
    const seenRoots = new Set<string>();
    const items: OfficeDisclosureSummary[] = [];

    for (const version of versions) {
      if (seenRoots.has(version.disclosureId)) continue;
      seenRoots.add(version.disclosureId);
      items.push(
        this.summary(
          version,
          requests.get(version.officeApprovalRequestId ?? ''),
          resolved,
          scope.actorUserId,
          evidence.get(version.id),
          reissuable.has(version.id),
          closedSends.has(version.id),
          peopleBlocks.has(version.id),
        ),
      );
    }

    return this.safe({ surface: 'OFFICE_LIST', items });
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.getOfficePreparationSources() -> POSTED-only hazirlik listesi
   */
  async getPreparationSources(
    scope: OfficeDisclosureReadScope,
  ): Promise<OfficeDisclosurePreparationSurface> {
    const resolved = await this.resolveScope(scope);
    if (resolved.caseClientIds.length === 0) {
      return { surface: 'OFFICE_PREPARATION_SOURCES', items: [] };
    }

    const sources = await this.prisma.collectionDisposition.findMany({
      where: {
        tenantId: scope.tenantId,
        status: 'POSTED',
        beneficiaryScope: 'SINGLE_CASE_CLIENT',
        caseClientId: { in: [...resolved.caseClientIds] },
        ...(scope.caseId ? { caseId: scope.caseId } : {}),
      },
      select: {
        id: true,
        postedAt: true,
        currency: true,
        totalAmount: true,
        caseId: true,
        clientFinancialDisclosures: {
          select: {
            id: true,
            currentVersionId: true,
            currentVersion: { select: {
              id: true, tenantId: true, disclosureId: true, version: true, status: true, sendRequestedAt: true,
              providerMessageId: true, providerAcceptedAt: true, sendFailureCode: true, publishedAt: true,
            } },
          },
          take: 1,
        },
      },
      orderBy: [{ postedAt: 'desc' }, { createdAt: 'desc' }],
    });

    const officeFileNumbers = await this.loadOfficeFileNumbers(
      scope.tenantId,
      sources.map((source) => source.caseId),
    );

    // PR-1.2: capability SUNUCU TARAFINDA hesaplanır; UI rol string'i tahmin etmez.
    // Bu yalnız GÖRÜNÜRLÜK bayrağıdır — nihai yetki kararı komut yolundaki
    // `createFromDisposition` içindedir (defense-in-depth).
    // Aktör ZATEN resolveScope() içinde okundu; İKİNCİ sorgu açılmaz.
    const canCreateFinancialDisclosure = resolved.prepareEligible;

    const evidence = await loadDisclosureDeliveryEvidence(this.prisma, sources.flatMap((source) => {
      const current = source.clientFinancialDisclosures[0]?.currentVersion;
      return current ? [current] : [];
    }));

    const items = sources.map((source) => {
      if (source.postedAt === null) throw new OfficeDisclosureProjectionForbiddenError();
      const officeFileNumber = officeFileNumbers.get(source.caseId);
      if (!officeFileNumber) throw new OfficeDisclosureProjectionForbiddenError();
      const existing = source.clientFinancialDisclosures[0] ?? null;
      return {
        preparationReference: this.preparationReference(scope.tenantId, source.id),
        canCreateFinancialDisclosure,
        officeFileNumber,
        postedAt: this.isoRequired(source.postedAt),
        currency: source.currency,
        totalAmount: canonicalMoney(source.totalAmount),
        existingDisclosure: existing
          ? {
              disclosureId: existing.id,
              currentVersionId: existing.currentVersionId,
              status: existing.currentVersion
                ? this.status(existing.currentVersion.status)
                : null,
              ...(existing.currentVersion
                ? this.deliveryUnverified(existing.currentVersion.status, evidence.get(existing.currentVersion.id)) : {}),
            }
          : null,
      };
    });

    return this.safe({ surface: 'OFFICE_PREPARATION_SOURCES', items });
  }

  /** Existing FD approval UI -> purpose-bound recipients for this scoped version only. */
  async getRecipientSelection(
    scope: OfficeDisclosureReadScope,
    disclosureVersionId: string,
  ): Promise<OfficeDisclosureRecipientSelection> {
    const resolved = await this.resolveScope(scope);
    const version = await this.loadVersion(scope, resolved.caseClientIds, disclosureVersionId);
    const request = await this.loadApprovalRequest(scope.tenantId, version.officeApprovalRequestId, version.id);
    const evidence = (await loadDisclosureDeliveryEvidence(this.prisma, [version])).get(version.id);
    const actions = this.actions(this.status(version.status), request, version, resolved, scope.actorUserId, evidence);
    if (!actions.canRequestContentApproval && !actions.canCompleteContentApproval && !actions.canPublish) {
      throw new OfficeDisclosureProjectionForbiddenError();
    }
    const selection = await disclosureRecipientSelection(this.prisma, scope.tenantId, version.id);
    return this.safe({
      surface: 'OFFICE_RECIPIENT_SELECTION',
      options: selection.options,
      selectedRecipient: selection.selectedRecipient,
    });
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.getOfficeDetail() -> curated versiyon detayi
   */
  async getDetail(
    scope: OfficeDisclosureReadScope,
    disclosureVersionId: string,
  ): Promise<OfficeDisclosureDetail> {
    const resolved = await this.resolveScope(scope);
    const version = await this.loadVersion(scope, resolved.caseClientIds, disclosureVersionId);
    const request = await this.loadApprovalRequest(
      scope.tenantId,
      version.officeApprovalRequestId,
      version.id,
    );
    const evidences = await loadDisclosureDeliveryEvidence(this.prisma, [version]);
    const evidence = evidences.get(version.id);
    const peopleBlock = (await this.loadApprovalPeopleBlocks(
      scope.tenantId, [version], new Map(request ? [[request.id, request]] : []), evidences,
    )).get(version.id);
    const reissuable = await this.loadReissuableVersionIds(scope.tenantId, [version]);
    const closedSends = await this.loadClosedSends(scope.tenantId, [version]);
    const sendClosure = await this.sendClosure(version, resolved, closedSends.get(version.id));
    const summary = this.summary(version, request, resolved, scope.actorUserId, evidence, reissuable.has(version.id), closedSends.has(version.id), peopleBlock !== undefined);
    const approvalStage = version.status === 'OFFICE_APPROVAL_PENDING' || version.status === 'CONTENT_APPROVAL_PENDING';
    const financeBlock = resolved.financeApprovers.size === 0 && (approvalStage || peopleBlock === 'FINANCE_AUTHORITY') ? 'SECOND_APPROVER_MISSING' as const
      : peopleBlock === 'FINANCE_AUTHORITY' ? 'APPROVAL_SUPERSEDED' as const : undefined;
    const detail: OfficeDisclosureDetail = {
      ...summary,
      // Gönderimi bir kez denenmiş sürüm iptal edilmez, kapatılır; ekranda ikisi birlikte sunulmaz.
      actions: sendClosure ? { ...summary.actions, canCancel: false } : summary.actions,
      lines: [...version.lines]
        .sort((left, right) => left.sortOrder - right.sortOrder)
        .map((line) => ({ type: line.type, amount: canonicalMoney(line.amount) })),
      approval: {
        officeRequestedAt: this.iso(request?.createdAt ?? null),
        officeApprovedAt: this.iso(version.officeApprovedAt),
        contentApprovedAt: this.iso(version.contentApprovedAt),
      },
      delivery: this.delivery(version, evidence, closedSends.has(version.id)),
      supersedesVersionId: version.supersedesVersionId,
      supersededByVersionId: version.supersededByVersion?.id ?? null,
      correctionReason: version.correctionReason,
      reversedAt: this.iso(version.reversedAt),
      cancelledAt: this.iso(version.cancelledAt),
      sourceStatus: await this.sourceStatus(scope.tenantId, version),
      ...(this.clientInactive(version) ? { clientInactive: true as const } : {}),
      ...(peopleBlock === 'SAME_PERSON' ? { samePersonApproval: true as const } : {}),
      ...(peopleBlock === 'IDENTITY_UNPROVEN' ? { approvalIdentityUnproven: true as const } : {}),
      ...(financeBlock ? { financeAuthorityBlock: financeBlock } : {}),
      ...(peopleBlock === 'LAWYER_MISSING' ? { approvalLawyerMissing: true as const } : {}),
      sendClosure,
      correctionAmountsUnchanged: await this.correctionAmountsUnchanged(scope.tenantId, version),
    };
    return this.safe(detail);
  }

  /**
   * F09 K5 — "tutarlar değişmedi" uyarısının tek kaynağı. Kaynak parmak izi değil, müvekkile görünen tutarlar
   * karşılaştırılır: tahsilat tarihi değişip tutarlar aynı kaldıysa da uyarılır. Önceki sürüm okunamazsa
   * "değişmedi" denmez.
   */
  private async correctionAmountsUnchanged(
    tenantId: string,
    version: VisibleAmounts & {
      readonly disclosureId: string;
      readonly supersedesVersionId: string | null;
      readonly publishedAt: Date | null;
    },
  ): Promise<boolean | null> {
    if (version.supersedesVersionId === null || version.publishedAt !== null) return null;
    const previous = await this.prisma.clientFinancialDisclosureVersion.findFirst({
      where: { id: version.supersedesVersionId, tenantId, disclosureId: version.disclosureId },
      select: VISIBLE_AMOUNTS_SELECT,
    });
    return previous && visibleAmountsKey(previous) === visibleAmountsKey(version);
  }

  /**
   * F09 K1 / K2 — ekranın kapatma bilgisi. Karar komutla AYNI kuraldan gelir (`loadDisclosureSendClosure`); burada yalnız
   * görünürlük eklenir. Kapsam `loadVersion` ile önceden doğrulanmıştır.
   */
  private async sendClosure(
    version: Parameters<typeof loadDisclosureSendClosure>[1],
    resolved: ResolvedOfficeScope,
    closed: { readonly mayHaveReachedClient: boolean } | undefined,
  ): Promise<OfficeDisclosureSendClosure | null> {
    if (closed) return { state: 'CLOSED', canClose: false, availableAt: null, mayHaveReachedClient: closed.mayHaveReachedClient };
    const verdict = await loadDisclosureSendClosure(this.prisma, version, Date.now());
    if (verdict.state === 'NOT_APPLICABLE') return null;
    return {
      state: verdict.state,
      canClose: verdict.state === 'AVAILABLE' && isDisclosureWriteEnabled() && resolved.approverEligible,
      availableAt: verdict.state === 'SEND_IN_PROGRESS' ? this.isoRequired(verdict.availableAt) : null,
      mayHaveReachedClient: verdict.state !== 'AVAILABLE' || verdict.deliveryEvidence !== 'REJECTED',
    };
  }

  /**
   * F09 K1 — `CANCELLED` sürümlerden hangisinin iptal değil gönderim kapatma olduğu; ayrımın tek kaynağı denetim
   * kaydıdır. Yalnız iptal / kapatma görmüş sürüm varsa sorgu atılır; sürümlerin kapsamı önceden doğrulanmıştır.
   */
  private async loadClosedSends(
    tenantId: string,
    versions: readonly { id: string; status: ClientFinancialDisclosureStatus }[],
  ): Promise<Map<string, { readonly mayHaveReachedClient: boolean }>> {
    const cancelled = versions.filter((version) => version.status === ClientFinancialDisclosureStatus.CANCELLED).map((version) => version.id);
    if (cancelled.length === 0) return new Map();
    const audits = await this.prisma.auditLog.findMany({
      where: {
        tenantId,
        entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
        entityId: { in: cancelled },
        action: CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
      },
      select: { entityId: true, metadata: true },
    });
    return new Map(audits.map((audit) => [audit.entityId!, {
      mayHaveReachedClient: (audit.metadata as Prisma.JsonObject | null)?.mayHaveReachedClient !== false,
    }]));
  }

  /**
   * F09 R03 PR-1 (tercih 5) — kaynağın okuma anındaki hâli. Kapsam (kiracı + müvekkil + dosya) `loadVersion`
   * ile ÖNCEDEN doğrulanmıştır; burada yalnız o sürümün kaynağı kiracı süzgeciyle yeniden okunur. Yazım YOK,
   * otomatik geri alma YOK, portal yüzeyine taşınmaz. Kapanmış sürümlerde (yerine geçilmiş / geri alınmış /
   * iptal) uyarı anlamsızdır → `null`.
   */
  private async sourceStatus(
    tenantId: string,
    version: { readonly id: string; readonly status: ClientFinancialDisclosureStatus },
  ): Promise<OfficeDisclosureSourceStatus | null> {
    if (
      version.status === ClientFinancialDisclosureStatus.SUPERSEDED ||
      version.status === ClientFinancialDisclosureStatus.REVERSED ||
      version.status === ClientFinancialDisclosureStatus.CANCELLED
    ) {
      return null;
    }
    return evaluateDisclosureSourceState(this.prisma, { tenantId, disclosureVersionId: version.id });
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.getOfficePreview() -> X2 renderer kaynakli onizleme
   *
   * F09 R03 PR-2 (tercih 6): sürümün KALICI (mühürlenmiş) metni varsa önizleme O metni gösterir; canlı üretim
   * yalnız henüz mühürlenmemiş sürümde yapılır. Böylece içerik onaycısının ekranda gördüğü metin, onayladığı ve
   * müvekkile giden metinle AYNIDIR; metin biçimi sonradan değişse de eski mühürlü sürüm yeniden üretilmez.
   * Kalıcı metin ayrıştırılamıyorsa başka bir metin UYDURULMAZ (fail-closed).
   */
  async getPreview(
    scope: OfficeDisclosureReadScope,
    disclosureVersionId: string,
  ): Promise<OfficeDisclosurePreviewSurface> {
    const resolved = await this.resolveScope(scope);
    const version = await this.loadVersion(scope, resolved.caseClientIds, disclosureVersionId);
    if (typeof version.notificationContent === 'string') {
      try {
        const sealed = parseClientFinancialDisclosureRenderOutput(version.notificationContent);
        return this.safe({ surface: 'OFFICE_PREVIEW', rendered: sealed });
      } catch {
        throw new OfficeDisclosureProjectionForbiddenError();
      }
    }
    const rendered = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({
        disclosureId: version.id,
        version: version.version,
        fileNumber: version.disclosure.case.fileNumber,
        currency: version.currency,
        totalCollected: canonicalMoney(version.totalCollected),
        clientNetAmount: canonicalMoney(version.clientNetAmount),
        lines: [...version.lines]
          .sort((left, right) => left.sortOrder - right.sortOrder)
          .map((line) => ({
            type: line.type,
            amount: canonicalMoney(line.amount),
          })),
        approvedAt: this.iso(version.contentApprovedAt ?? version.officeApprovedAt),
        notifiedAt: this.iso(version.publishedAt),
        publishedAt: this.iso(version.publishedAt),
        isCurrentEffective: this.isCurrentEffective(version),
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
    return this.safe({ surface: 'OFFICE_PREVIEW', rendered });
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.getOfficeHistory() -> ayri versiyon gecmisi
   */
  async getHistory(
    scope: OfficeDisclosureReadScope,
    disclosureId: string,
  ): Promise<OfficeDisclosureHistorySurface> {
    const resolved = await this.resolveScope(scope);
    const versions = await this.loadVersions(scope, resolved.caseClientIds, disclosureId);
    if (versions.length === 0) throw new OfficeDisclosureProjectionNotFoundError();
    const requests = await this.loadApprovalRequests(scope.tenantId, versions);
    const current = versions.find((version) => this.isCurrentEffective(version));
    const evidence = await loadDisclosureDeliveryEvidence(this.prisma, versions);
    const reissuable = await this.loadReissuableVersionIds(scope.tenantId, versions);
    const closedSends = await this.loadClosedSends(scope.tenantId, versions);
    const peopleBlocks = await this.loadApprovalPeopleBlocks(scope.tenantId, versions, requests, evidence);
    return this.safe({
      surface: 'OFFICE_HISTORY',
      disclosureId,
      currentEffectiveVersionId: current?.id ?? null,
      items: versions.map((version) =>
        this.summary(
          version,
          requests.get(version.officeApprovalRequestId ?? ''),
          resolved,
          scope.actorUserId,
          evidence.get(version.id),
          reissuable.has(version.id),
          closedSends.has(version.id),
          peopleBlocks.has(version.id),
        ),
      ),
    });
  }

  /**
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.getOfficeTimeline() -> curated audit zaman cizgisi
   */
  async getTimeline(
    scope: OfficeDisclosureReadScope,
    disclosureVersionId: string,
  ): Promise<OfficeDisclosureTimelineSurface> {
    const resolved = await this.resolveScope(scope);
    const version = await this.loadVersion(scope, resolved.caseClientIds, disclosureVersionId);
    const request = await this.loadApprovalRequest(
      scope.tenantId,
      version.officeApprovalRequestId,
      version.id,
    );
    const audits = await this.prisma.auditLog.findMany({
      where: {
        tenantId: scope.tenantId,
        entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
        entityId: version.id,
        // F09 R03 PR-4: sürümü / taslağı açan ve içerik onayını isteyen kişi SINIFI için zincir eylemlerinin dar alt
        // kümesi de okunur. Ofis onayı talebi, ofis onayı ve içerik onayı sürümün / talebin kendi damgalarından
        // üretilmeye devam eder (çift olay olmasın diye o eylemler süzgece girmez).
        action: { in: [
          ...Object.values(CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS),
          ...CLIENT_FINANCIAL_DISCLOSURE_CHAIN_TIMELINE_AUDIT_ACTIONS,
          CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
        ] },
      },
      select: { action: true, createdAt: true, actorType: true, userId: true },
      orderBy: { createdAt: 'asc' },
    });
    const isOfficeUser = (audit: { actorType: string | null; userId: string | null }) =>
      audit.actorType === 'USER' && typeof audit.userId === 'string' && audit.userId.trim().length > 0;

    // Sürümün açılış olayı TEK kalır ve zamanı sürümün kendi damgasıdır. Açılışın denetim kaydı varsa yalnız iki şey
    // ondan gelir: kişi sınıfı (büro kullanıcısı / sistem) ve olayın düzeltme taslağı olup olmadığı. Kişi adı ya da
    // kimliği yüzeye ÇIKMAZ (KI-230). Denetim kaydı olmayan (eski) sürüm bugünkü gibi `SYSTEM` görünür.
    const creationActions: readonly string[] = [
      CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.VERSION_CREATED,
      CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CORRECTION_CREATED,
      CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.REISSUE_CREATED,
    ];
    const creation = audits.find((audit) => creationActions.includes(audit.action));
    const events: OfficeDisclosureTimelineEvent[] = [
      {
        type: creation?.action === CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CORRECTION_CREATED
          ? 'CORRECTION_DRAFT_CREATED' : 'VERSION_CREATED',
        occurredAt: this.isoRequired(version.createdAt),
        actor: creation && isOfficeUser(creation) ? 'OFFICE_USER' : 'SYSTEM',
      },
    ];
    if (request) {
      events.push({
        type: 'OFFICE_APPROVAL_REQUESTED',
        occurredAt: this.isoRequired(request.createdAt),
        actor: 'OFFICE_USER',
      });
    }
    this.pushTimestamp(events, 'OFFICE_APPROVED', version.officeApprovedAt, 'OFFICE_USER');
    this.pushTimestamp(events, 'CONTENT_APPROVED', version.contentApprovedAt, 'OFFICE_USER');
    this.pushTimestamp(events, 'SEND_REQUESTED', version.sendRequestedAt, 'SYSTEM');
    // F09 K1: kapatılan gönderim iptal gibi gösterilmez; olayı kendi denetim kaydından gelir.
    if (!audits.some((audit) => audit.action === CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION)) {
      this.pushTimestamp(events, 'CANCELLED', version.cancelledAt, 'OFFICE_USER');
    }

    for (const audit of audits) {
      const type = this.auditEventType(audit.action);
      if (type) {
        events.push({ type, occurredAt: this.isoRequired(audit.createdAt), actor: isOfficeUser(audit) ? 'OFFICE_USER' : 'SYSTEM' });
      }
    }
    events.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
    return this.safe({ surface: 'OFFICE_TIMELINE', versionId: version.id, events });
  }

  private async resolveScope(scope: OfficeDisclosureReadScope): Promise<ResolvedOfficeScope> {
    const actor = await this.prisma.user.findFirst({
      where: { id: scope.actorUserId, tenantId: scope.tenantId, isActive: true },
      // PR-1.2: prepare-eligibility AYNI sorgudan türetilir (ek round-trip yok).
      select: { ...DISCLOSURE_APPROVER_CANDIDATE_SELECT, ...PREPARE_ELIGIBILITY_SELECT },
    });
    if (!actor) throw new OfficeDisclosureProjectionForbiddenError();

    const client = await this.prisma.client.findFirst({
      where: { id: scope.clientId, tenantId: scope.tenantId },
      select: { id: true },
    });
    if (!client) throw new OfficeDisclosureProjectionNotFoundError();

    const caseClients = await this.prisma.caseClient.findMany({
      where: {
        clientId: client.id,
        case: {
          // F02 P3 tarama S3: bildirimler dosya başınadır; kapsam dışı dosyanın bildirimi var olmayan bildirimle aynı yanıtı alır.
          ...(scope.caseFilter ?? {}),
          tenantId: scope.tenantId,
          ...(scope.caseId ? { id: scope.caseId } : {}),
        },
      },
      select: { id: true },
    });
    if (scope.caseId && caseClients.length === 0) {
      throw new OfficeDisclosureProjectionNotFoundError();
    }
    // Boş liste müvekkilin var olduğunu söyler: müvekkil kartını göremeyen ve mali izni olmayan kişi, olmayan müvekkille aynı yanıtı alır.
    if (caseClients.length === 0
      && !(await isClientObjectInScope(this.prisma, scope.tenantId, scope.actorUserId, client.id))
      && !(await financeClientIds(this.prisma, scope.tenantId, scope.actorUserId)).includes(client.id)) {
      throw new OfficeDisclosureProjectionNotFoundError();
    }
    return {
      approverEligible: isDisclosureApproverEligible(actor, scope.tenantId),
      financeApprovers: await financeApprovers(this.prisma, scope.tenantId),
      prepareEligible: isPrepareEligibleUser(actor as never, scope.tenantId),
      caseClientIds: caseClients.map((entry) => entry.id),
    };
  }

  private async loadVersions(
    scope: OfficeDisclosureReadScope,
    caseClientIds: readonly string[],
    disclosureId?: string,
  ) {
    if (caseClientIds.length === 0) return [];
    return this.prisma.clientFinancialDisclosureVersion.findMany({
      where: {
        tenantId: scope.tenantId,
        ...(disclosureId ? { disclosureId } : {}),
        disclosure: {
          tenantId: scope.tenantId,
          caseClientId: { in: [...caseClientIds] },
          ...(scope.caseId ? { caseId: scope.caseId } : {}),
          case: { tenantId: scope.tenantId },
        },
      },
      select: OFFICE_SUMMARY_SELECT,
      orderBy: [{ disclosureId: 'asc' }, { version: 'desc' }],
    });
  }

  private async loadVersion(
    scope: OfficeDisclosureReadScope,
    caseClientIds: readonly string[],
    disclosureVersionId: string,
  ) {
    if (caseClientIds.length === 0) throw new OfficeDisclosureProjectionNotFoundError();
    const version = await this.prisma.clientFinancialDisclosureVersion.findFirst({
      where: {
        id: disclosureVersionId,
        tenantId: scope.tenantId,
        disclosure: {
          tenantId: scope.tenantId,
          caseClientId: { in: [...caseClientIds] },
          ...(scope.caseId ? { caseId: scope.caseId } : {}),
          case: { tenantId: scope.tenantId },
        },
      },
      select: OFFICE_VERSION_SELECT,
    });
    if (!version) throw new OfficeDisclosureProjectionNotFoundError();
    return version;
  }

  private async loadApprovalRequests(
    tenantId: string,
    versions: ReadonlyArray<{ id: string; officeApprovalRequestId: string | null }>,
  ): Promise<Map<string, ApprovalRequestProjection>> {
    const expectedTargets = new Map(
      versions
        .filter(
          (version): version is { id: string; officeApprovalRequestId: string } =>
            version.officeApprovalRequestId !== null,
        )
        .map((version) => [version.officeApprovalRequestId, version.id]),
    );
    const ids = versions
      .map((version) => version.officeApprovalRequestId)
      .filter((id): id is string => id !== null);
    if (ids.length === 0) return new Map();
    const requests = await this.prisma.officeApprovalRequest.findMany({
      where: {
        tenantId,
        id: { in: ids },
        targetType: CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE,
      },
      select: {
        id: true,
        targetRef: true,
        requesterUserId: true,
        createdAt: true,
        status: true,
        approverUserId: true,
      },
    });
    return new Map(
      requests
        .filter((request) => expectedTargets.get(request.id) === request.targetRef)
        .map((request) => [request.id, request]),
    );
  }

  private async loadApprovalRequest(
    tenantId: string,
    approvalRequestId: string | null,
    disclosureVersionId: string,
  ): Promise<ApprovalRequestProjection | undefined> {
    if (!approvalRequestId) return undefined;
    const requests = await this.loadApprovalRequests(tenantId, [
      { id: disclosureVersionId, officeApprovalRequestId: approvalRequestId },
    ]);
    return requests.get(approvalRequestId);
  }

  private async loadOfficeFileNumbers(
    tenantId: string,
    caseIds: readonly string[],
  ): Promise<Map<string, string>> {
    if (caseIds.length === 0) return new Map();
    const cases = await this.prisma.case.findMany({
      where: { tenantId, id: { in: [...new Set(caseIds)] } },
      select: { id: true, fileNumber: true },
    });
    return new Map(cases.map((entry) => [entry.id, entry.fileNumber]));
  }

  private summary(
    version: OfficeSummaryVersion,
    request: ApprovalRequestProjection | undefined,
    resolved: ResolvedOfficeScope,
    actorUserId: string,
    evidence: DisclosureDeliveryEvidence = 'UNKNOWN',
    reissuable = false,
    sendClosed = false,
    peopleBlocked = false,
  ): OfficeDisclosureSummary {
    const status = this.status(version.status);
    return {
      disclosureId: version.disclosureId,
      versionId: version.id,
      version: version.version,
      status,
      clientName: this.clientName(version.disclosure.caseClient.client),
      officeFileNumber: version.disclosure.case.fileNumber,
      currency: version.currency,
      totalCollected: canonicalMoney(version.totalCollected),
      clientNetAmount: canonicalMoney(version.clientNetAmount),
      updatedAt: this.isoRequired(version.updatedAt),
      publishedAt: this.iso(version.publishedAt),
      isCurrentEffective: this.isCurrentEffective(version),
      actions: this.actions(status, request, version, resolved, actorUserId, evidence, reissuable, peopleBlocked),
      ...(sendClosed ? { sendClosed: true as const } : {}),
      ...this.deliveryUnverified(version.status, evidence),
    };
  }

  /** Owner kararı 3: açık sürümün müvekkili pasif mi? Yetki değildir; nihai kapı yayın servisindedir. */
  private clientInactive(version: Pick<OfficeSummaryVersion, 'status' | 'disclosure'>): boolean {
    const closed: readonly ClientFinancialDisclosureStatus[] = ['PUBLISHED', 'SUPERSEDED', 'REVERSED', 'CANCELLED'];
    return version.disclosure.caseClient.client.isActive === false && !closed.includes(version.status);
  }

  /** F09 Y-37: detaydaki `RECONCILIATION_REQUIRED` ayrımının `SEND_FAILED` karşılığı; yetenek üretmez, yalnız rozet içindir. */
  private deliveryUnverified(status: ClientFinancialDisclosureStatus, evidence: DisclosureDeliveryEvidence | undefined) {
    return status === ClientFinancialDisclosureStatus.SEND_FAILED && evidence === 'UNKNOWN' ? { deliveryUnverified: true as const } : {};
  }

  /**
   * F09 R03 PR-3 (tercih 2) — "yeni bildirim hazırlanabilir" sürümler: kökünün EN YÜKSEK numaralı sürümü olup
   * durumu CANCELLED ya da REVERSED olan ve kökünde açık / yayımlanmış sürüm bulunmayanlar. Yalnız kapanmış aday
   * varsa sorgu atılır; sorgu kiracı süzgeçlidir ve kökler, kapsamı ÖNCEDEN doğrulanmış sürümlerden gelir.
   * Yazarın (`createReissueVersion`) kök kilidi altındaki kapısının GÖRÜNÜRLÜK karşılığıdır; nihai kapı odur.
   */
  private async loadReissuableVersionIds(
    tenantId: string,
    versions: readonly { id: string; disclosureId: string; status: ClientFinancialDisclosureStatus }[],
  ): Promise<Set<string>> {
    const isClosedLeaf = (status: ClientFinancialDisclosureStatus) =>
      status === ClientFinancialDisclosureStatus.CANCELLED || status === ClientFinancialDisclosureStatus.REVERSED;
    const rootIds = [...new Set(versions.filter((version) => isClosedLeaf(version.status)).map((version) => version.disclosureId))];
    if (rootIds.length === 0) return new Set();
    const siblings = await this.prisma.clientFinancialDisclosureVersion.findMany({
      where: { tenantId, disclosureId: { in: rootIds } },
      select: { id: true, disclosureId: true, version: true, status: true },
    });
    const result = new Set<string>();
    for (const rootId of rootIds) {
      const ofRoot = siblings.filter((sibling) => sibling.disclosureId === rootId);
      if (ofRoot.length === 0) continue;
      const latest = ofRoot.reduce((left, right) => (right.version > left.version ? right : left));
      const allClosed = ofRoot.every(
        (sibling) => isClosedLeaf(sibling.status) || sibling.status === ClientFinancialDisclosureStatus.SUPERSEDED,
      );
      if (allClosed && isClosedLeaf(latest.status)) result.add(latest.id);
    }
    return result;
  }

  /**
   * OFF/OD-11, R06 / S34 — onayları ayrı kişilerden gelmediği ya da bir tarafın kişi kimliği kanıtsız olduğu için gönderilemeyen açık sürümler. Yayın servisinin gönderim öncesi
   * denetiminin GÖRÜNÜRLÜK karşılığıdır (aynı yardımcı); nihai kapı odur. Servis gibi yalnız gönderilmemiş (`NONE`) ya da
   * kesin reddedilmiş (`REJECTED`) sürüme bakar: kabul edilmiş gönderimin yayını yeni e-posta olmadan tamamlanır, sonucu
   * belirsiz gönderim zaten kapalıdır. Aynı üç hesap için bir kez sorgulanır.
   */
  private async loadApprovalPeopleBlocks(
    tenantId: string,
    versions: readonly Pick<OfficeSummaryVersion, 'id' | 'status' | 'officeApprovalRequestId' | 'officeApprovedById' | 'contentApprovedById'>[],
    requests: ReadonlyMap<string, ApprovalRequestProjection>,
    evidence: ReadonlyMap<string, DisclosureDeliveryEvidence>,
  ): Promise<Map<string, PeopleBlock>> {
    const finance = await financeApprovers(this.prisma, tenantId);
    const sendable: readonly ClientFinancialDisclosureStatus[] = ['CONTENT_APPROVED', 'SEND_PENDING', 'SEND_FAILED'];
    const checked = new Map<string, PeopleBlock | null>();
    const result = new Map<string, PeopleBlock>();
    for (const version of versions) {
      const { officeApprovedById, contentApprovedById } = version;
      const delivery = evidence.get(version.id);
      if (!sendable.includes(version.status) || !officeApprovedById || !contentApprovedById || (delivery !== 'NONE' && delivery !== 'REJECTED')) continue;
      const requesterUserId = requests.get(version.officeApprovalRequestId ?? '')?.requesterUserId ?? null;
      const key = JSON.stringify([requesterUserId, officeApprovedById, contentApprovedById]);
      let block = checked.get(key);
      if (block === undefined) {
        const parties = { requesterUserId, officeApproverUserId: officeApprovedById, contentApproverUserId: contentApprovedById };
        block = await findDisclosureApprovalSamePerson(this.prisma, tenantId, parties) ? 'SAME_PERSON'
          : (await findUnprovenDisclosureParties(this.prisma, tenantId, disclosureParties(parties))).length ? 'IDENTITY_UNPROVEN'
          : !(finance.has(officeApprovedById) && finance.has(contentApprovedById)) ? 'FINANCE_AUTHORITY'
          : !await hasDisclosureLawyerApproval(this.prisma, tenantId, parties) ? 'LAWYER_MISSING' : null;
        checked.set(key, block);
      }
      if (block) result.set(version.id, block);
    }
    return result;
  }

  private actions(
    status: OfficeDisclosureStatus,
    request: ApprovalRequestProjection | undefined,
    version: Pick<OfficeSummaryVersion, 'status' | 'disclosure'> & {
      officeApprovedById: string | null;
      supersededByVersion?: { id: string; status?: string } | null;
      sendRequestedAt: Date | null;
      providerMessageId: string | null;
      providerAcceptedAt: Date | null;
      sendFailureCode: string | null;
    },
    resolved: ResolvedOfficeScope,
    actorUserId: string,
    evidence: DisclosureDeliveryEvidence = 'UNKNOWN',
    reissuable = false,
    peopleBlocked = false,
  ): OfficeDisclosureActionCapabilities {
    const write = isDisclosureWriteEnabled();
    const publish = write && isDisclosurePublicationEnabled();
    const eligible = resolved.approverEligible;
    const financeApprover = eligible && resolved.financeApprovers.has(actorUserId);
    const clientActive = !this.clientInactive(version);
    return {
      canRequestOfficeApproval: write && status === 'DRAFT',
      canCompleteOfficeApproval:
        write &&
        financeApprover &&
        status === 'OFFICE_APPROVAL_PENDING' &&
        request !== undefined &&
        request.requesterUserId !== actorUserId,
      canRequestContentApproval: write && status === 'OFFICE_APPROVED',
      canCompleteContentApproval:
        write &&
        financeApprover &&
        status === 'CONTENT_APPROVAL_PENDING' &&
        request !== undefined &&
        request.requesterUserId !== actorUserId &&
        version.officeApprovedById !== actorUserId,
      // PR-1.3 — tüketilmiş karar kurtarma. Generic onay kutusu talebi APPROVED yapıp
      // domain geçişini atladığında versiyon kilitlenir. Komut YALNIZ kararı VEREN
      // kişiye gösterilir; nihai kapı domain servisindedir.
      canReconcileConsumedApproval:
        write &&
        status === 'OFFICE_APPROVAL_PENDING' &&
        version.officeApprovedById === null &&
        request !== undefined &&
        request.status === 'APPROVED' &&
        request.approverUserId !== null &&
        financeApprover &&
        request.approverUserId === actorUserId,
      canPublish: publish && eligible && clientActive && !peopleBlocked &&
        (status === 'CONTENT_APPROVED' || (status === 'SEND_PENDING' && evidence === 'NONE')),
      canRetryPublication: publish && eligible && clientActive && !peopleBlocked &&
        ((status === 'SEND_FAILED' && evidence === 'REJECTED') || (status === 'SEND_PENDING' && evidence === 'ACCEPTED')),
      // F09 R03 PR-3: yalnız gönderimi bekleyen (SEND_PENDING) düzeltme varken geri alma gösterilmez; servis aynı
      // durumda 409 verir (PR-1 N9). Gönderimi başarısız kalmış (SEND_FAILED) düzeltme geri almayı kilitlemez:
      // servis geri alırken o düzeltmeyi bağdan çözer.
      canReverse: publish && eligible && status === 'PUBLISHED' && version.supersededByVersion?.status !== 'SEND_PENDING',
      canSupersede: publish && eligible && status === 'PUBLISHED',
      canCreateCorrection: write && resolved.prepareEligible && status === 'PUBLISHED' && !version.supersededByVersion,
      // F09 R03 PR-3 — iptal yayın bayrağına bağlı DEĞİL (gönderim yapmaz); gönderimi sahiplenilmiş ya da sağlayıcı
      // kanıtı taşıyan sürümde gösterilmez (tercih 3).
      canCancel: write && eligible &&
        (CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES as readonly string[]).includes(status) &&
        version.sendRequestedAt === null && version.providerMessageId === null &&
        version.providerAcceptedAt === null && version.sendFailureCode === null &&
        (status !== 'SEND_PENDING' || evidence === 'NONE'),
      canPrepareNew: write && resolved.prepareEligible && reissuable,
    };
  }

  private delivery(version: {
    status: ClientFinancialDisclosureStatus;
    sendRequestedAt: Date | null;
    providerMessageId: string | null;
    providerAcceptedAt: Date | null;
    publishedAt: Date | null;
  }, evidence: DisclosureDeliveryEvidence = 'UNKNOWN', sendClosed = false): OfficeDisclosureDeliveryEvidence {
    const accepted = version.providerMessageId !== null && version.providerAcceptedAt !== null &&
      (evidence === 'ACCEPTED' || version.publishedAt !== null);
    const state =
      version.status === ClientFinancialDisclosureStatus.PUBLISHED
        ? 'PUBLISHED'
        : evidence === 'UNKNOWN' && (version.status === 'SEND_FAILED' || version.status === 'SEND_PENDING')
          ? 'RECONCILIATION_REQUIRED'
          : evidence === 'REJECTED'
            ? 'FAILED_RETRY_AVAILABLE'
            : accepted
            ? 'PROVIDER_ACCEPTED'
            : version.status === ClientFinancialDisclosureStatus.SEND_PENDING
              ? 'PENDING'
              : 'NOT_REQUESTED';
    return {
      state: sendClosed ? 'SEND_CLOSED' : state,
      sendRequestedAt: this.iso(version.sendRequestedAt),
      providerAcceptedAt: accepted ? this.iso(version.providerAcceptedAt) : null,
      publishedAt: this.iso(version.publishedAt),
    };
  }

  private status(status: ClientFinancialDisclosureStatus): OfficeDisclosureStatus {
    if (!(OFFICE_DISCLOSURE_STATUSES as readonly string[]).includes(status)) {
      throw new OfficeDisclosureProjectionForbiddenError();
    }
    return status as OfficeDisclosureStatus;
  }

  private isCurrentEffective(version: {
    id: string;
    status: ClientFinancialDisclosureStatus;
    disclosure: { currentVersionId: string | null };
  }): boolean {
    return (
      version.status === ClientFinancialDisclosureStatus.PUBLISHED &&
      version.disclosure.currentVersionId === version.id
    );
  }

  private clientName(client: {
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
    name: string | null;
  }): string {
    return (
      client.displayName?.trim() ||
      [client.firstName, client.lastName].filter(Boolean).join(' ').trim() ||
      client.companyName?.trim() ||
      client.name?.trim() ||
      'Unnamed client'
    );
  }

  /** PR-1.2: tek kanonik üretece delege — algoritma burada KOPYALANMAZ. */
  private preparationReference(tenantId: string, dispositionId: string): string {
    return buildPreparationReference(tenantId, dispositionId);
  }

  /**
   * PR-1.2 — KOMUT YOLU İÇİN GÜVENLİ ÇÖZÜM.
   *
   * Tek yönlü `preparationReference`'tan disposition'a dönüş; referans TERSİNE
   * ÇEVRİLMEZ. Yalnız bu aktörün/tenant'ın GERÇEKTEN hazırlamaya uygun adayları
   * yeniden hash'lenip sabit-zamanlı karşılaştırılır. Böylece:
   *   - başka tenant/client referansı,
   *   - kurcalanmış/biçimsiz referans,
   *   - artık uygun olmayan (POSTED değil / kapsam dışı) kaynak
   * hepsi AYNI generic NotFound ile fail-closed olur; varlık bilgisi sızmaz ve
   * global bir hash-oracle oluşmaz.
   */
  async resolvePreparationSourceDispositionId(
    scope: OfficeDisclosureReadScope,
    preparationReference: string,
  ): Promise<string> {
    if (typeof preparationReference !== 'string' || preparationReference.length === 0) {
      throw new OfficeDisclosureProjectionNotFoundError();
    }
    const resolved = await this.resolveScope(scope);
    if (resolved.caseClientIds.length === 0) {
      throw new OfficeDisclosureProjectionNotFoundError();
    }
    const candidates = await this.prisma.collectionDisposition.findMany({
      where: {
        tenantId: scope.tenantId,
        status: 'POSTED',
        beneficiaryScope: 'SINGLE_CASE_CLIENT',
        caseClientId: { in: [...resolved.caseClientIds] },
        ...(scope.caseId ? { caseId: scope.caseId } : {}),
      },
      select: { id: true },
    });

    let matched: string | null = null;
    for (const candidate of candidates) {
      // Erken çıkış YOK: tüm adaylar taranır, eşleşme sabit-zamanlı karşılaştırılır.
      if (preparationReferenceEquals(this.preparationReference(scope.tenantId, candidate.id), preparationReference)) {
        matched = candidate.id;
      }
    }
    if (!matched) throw new OfficeDisclosureProjectionNotFoundError();
    return matched;
  }

  private auditEventType(action: string): OfficeDisclosureTimelineEventType | null {
    const map: Record<string, OfficeDisclosureTimelineEventType> = {
      [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT]: 'PROVIDER_ACCEPTED',
      [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SEND_FAILED]: 'SEND_FAILED',
      [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.PUBLISHED]: 'PUBLISHED',
      [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.REVERSED]: 'REVERSED',
      [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SUPERSEDED]: 'SUPERSEDED',
      [CLIENT_FINANCIAL_DISCLOSURE_CHAIN_AUDIT_ACTIONS.CONTENT_APPROVAL_REQUESTED]: 'CONTENT_APPROVAL_REQUESTED',
      [CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION]: 'SEND_CLOSED',
    };
    return map[action] ?? null;
  }

  private pushTimestamp(
    events: OfficeDisclosureTimelineEvent[],
    type: OfficeDisclosureTimelineEventType,
    value: Date | null,
    actor: 'OFFICE_USER' | 'SYSTEM',
  ): void {
    if (value) events.push({ type, occurredAt: this.isoRequired(value), actor });
  }

  private iso(value: Date | null): string | null {
    return value?.toISOString() ?? null;
  }

  private isoRequired(value: Date): string {
    return value.toISOString();
  }

  private safe<T>(value: T): T {
    assertOfficeDisclosureProjectionSafe(value);
    return value;
  }
}
