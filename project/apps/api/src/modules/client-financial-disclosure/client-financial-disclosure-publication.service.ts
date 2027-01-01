import { assertDisclosureRecipient } from './client-financial-disclosure-recipient';
import { loadDisclosureDeliveryEvidence } from './client-financial-disclosure-delivery-evidence';
import { loadDisclosureSendClosure } from './client-financial-disclosure-send-closure';
import {
  ClientFinancialDisclosureStatus,
  OfficeApprovalStatus,
  Prisma,
  type PrismaClient,
} from '@prisma/client';
import { domainSeparatedHash } from './client-financial-disclosure-canonical';
import { disclosureParties, findDisclosureApprovalSamePerson, findUnprovenDisclosureParties, hasDisclosureLawyerApproval } from './client-financial-disclosure-approval-separation';
import {
  DISCLOSURE_APPROVER_CANDIDATE_SELECT,
  isDisclosureApproverEligible,
  isDisclosureDecisionRoleDenied,
} from './client-financial-disclosure-approval-eligibility';
import {
  CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE,
  CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE,
  CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION,
} from './client-financial-disclosure-approval.contract';
import { parseClientFinancialDisclosureRenderOutput } from './client-financial-disclosure-renderer.contract';
import {
  type BeginDisclosureSendInput,
  type CancelDisclosureInput,
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS,
  CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
  CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH,
  CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH,
  CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES,
  CLIENT_FINANCIAL_DISCLOSURE_CANCELLED_AUDIT_ACTION,
  CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_RELEASED_AUDIT_ACTION,
  CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION,
  ClientFinancialDisclosurePublicationAuthorizationError,
  ClientFinancialDisclosurePublicationError,
  type CloseDisclosureSendInput,
  type DisclosureNotificationDispatcher,
  type DisclosurePublicationTransitionResult,
  type DisclosureSendClosureResult,
  type DispatchDisclosureInput,
  type ReverseDisclosureInput,
  type RetryDisclosureSendInput,
  type SupersedeDisclosureInput,
  isClientFinancialDisclosureApprovedDispatchReceipt,
  isClientFinancialDisclosureApprovedProvider,
} from './client-financial-disclosure-publication.contract';
import { verifyPersistedDisclosureSnapshot } from './client-financial-disclosure-writer.service';
import { evaluateDisclosureSourceState } from './client-financial-disclosure-source';
import { assertFinanceExecutionInTx, lockFinanceAuthorityInTx } from '../work-scope-permission/second-finance-approver';

/**
 * F09 R03 PR-2 — sağlayıcı kabul etti, ama gönderim sırasında satırın mühür alanları değişti. Kabul kanıtı bu
 * işaretle yazılır; `loadDisclosureDeliveryEvidence` dolu `sendFailureCode` ile kanıtı ACCEPTED saymaz (UNKNOWN).
 */
const SEND_SEAL_CHANGED_FAILURE_CODE = 'DISCLOSURE_SEND_SEAL_CHANGED';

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
  officeApprovalRequestId: true,
  officeApprovedById: true,
  contentApprovedById: true,
  officeApprovedAt: true,
  contentApprovedAt: true,
  notificationContent: true,
  notificationContentHash: true,
  approvedRecipientEmail: true,
  approvedRecipientPortalUserId: true,
  sendRequestedAt: true,
  providerMessageId: true,
  providerAcceptedAt: true,
  sendFailureCode: true,
  publishedAt: true,
  supersedesVersionId: true,
  supersededAt: true,
  reversedAt: true,
  cancelledAt: true,
  correctionReason: true,
} as const;

type LoadedVersion = {
  id: string;
  tenantId: string;
  disclosureId: string;
  version: number;
  status: ClientFinancialDisclosureStatus;
  snapshotHash: string;
  officeApprovalRequestId: string | null;
  officeApprovedById: string | null;
  contentApprovedById: string | null;
  officeApprovedAt: Date | null;
  contentApprovedAt: Date | null;
  notificationContent: string | null;
  notificationContentHash: string | null;
  approvedRecipientEmail: string | null;
  approvedRecipientPortalUserId: string | null;
  sendRequestedAt: Date | null;
  providerMessageId: string | null;
  providerAcceptedAt: Date | null;
  sendFailureCode: string | null;
  publishedAt: Date | null;
  supersedesVersionId: string | null;
  supersededAt: Date | null;
  reversedAt: Date | null;
  cancelledAt: Date | null;
  correctionReason: string | null;
};

/**
 * CLIENT-P2-U03-TRACK-B-I04 — SEND, PUBLICATION AND REVERSAL RUNTIME
 *
 * Canonical sözleşme: charter §35.7 / §35.10 / §35.11 / §35.13 (+ §42 ile kapanan I03 zinciri).
 *
 * DORMANT SINIR (I02/I03 emsali): bu sınıf BİLEREK bir Nest provider DEĞİLDİR ve production
 * call-site'ı YOKTUR. HTTP controller, REST route, GraphQL resolver, portal fetch veya
 * client-visible DTO ÜRETMEZ. Gönderim, provider portu üzerinden yapılır; Nest'in
 * `EmailProviderService`'ine DOĞRUDAN bağlanmaz.
 *
 * §35.11 ZORUNLU SIRA — birebir uygulanır:
 * ```text
 * (1) SEND_PENDING'i KALICI commit et                 -> beginSend()
 * (2) provider cagrisini DB transaction'i DISINDA yap -> dispatchAndPublish() 2. adim
 * (3) gercek-provider kabulu + message ID zorunlu     -> assertProductionProvider + kanit kapisi
 * (4) snapshot / icerik / alici baglamalarini YENIDEN dogrula
 * (5) PUBLISHED'e TEK idempotent, guarded DB gecisi
 * (6) provider-kabul (SENT) ve yayinlama olaylarini AYRI AYRI kaydet
 * ```
 *
 * Sistem ONLER: gönderim kanıtı olmadan yayınlama · kalıcı versiyon olmadan gönderim ·
 * çift gönderim · çift yayınlama · stale onay yayınlaması · değişmiş-alıcı yayınlaması.
 */
export class ClientFinancialDisclosurePublicationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly dispatcher: DisclosureNotificationDispatcher,
  ) {}

  /**
   * §35.11 (1) — `CONTENT_APPROVED → SEND_PENDING`. Provider'a HİÇBİR ŞEY gönderilmeden
   * önce niyet kalıcı olarak commit edilir; böylece "kalıcı disclosure versiyonu olmadan
   * bildirim gönderimi" ve kanıtsız yayınlama yapısal olarak imkânsızdır.
   */
  async beginSend(
    input: BeginDisclosureSendInput,
  ): Promise<DisclosurePublicationTransitionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);

        if (version.status === ClientFinancialDisclosureStatus.SEND_PENDING) {
          await this.assertPublishablePayload(tx, version);
          return this.result(version, version.status, version.status, true);
        }
        this.assertExactStatus(version, ClientFinancialDisclosureStatus.CONTENT_APPROVED);
        await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
        await this.assertPublishablePayload(tx, version);
        await this.assertApprovalPeopleDistinct(tx, version);
        // Tercih 4: kaynağı tutmayan sürüm için gönderim niyeti yazılmaz.
        await this.assertSourceCurrent(tx, version);
        await this.assertClientActive(tx, version);

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.CONTENT_APPROVED,
            publishedAt: null,
          },
          data: { status: ClientFinancialDisclosureStatus.SEND_PENDING },
        });
        this.assertSingleTransition(moved.count);

        return this.result(
          version,
          ClientFinancialDisclosureStatus.CONTENT_APPROVED,
          ClientFinancialDisclosureStatus.SEND_PENDING,
          false,
        );
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * §35.11 (2)–(6). Provider çağrısı BİLEREK transaction DIŞINDADIR. Çift gönderim,
   * `sendRequestedAt` üzerinden koşullu bir SAHİPLENME (claim) ile engellenir: yalnız
   * `sendRequestedAt`i `NULL`dan bugüne çevirebilen çağıran provider'a gider.
   */
  async dispatchAndPublish(
    input: DispatchDisclosureInput,
  ): Promise<DisclosurePublicationTransitionResult> {
    this.assertProductionProvider();
    let claimed: LoadedVersion;
    try {
      claimed = await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        // F09 K10: işlemi yapanın dosya kapsamı YALNIZ burada, sağlayıcı çağrısından önce aranır. Aşağıdaki kanıt / hata /
        // yayın yazımları süzgeç ALMAZ: kabul edilmiş gönderimin sonucu, kişi bu arada dosyadan çıkarılsa da yazılır.
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);
        if (version.publishedAt !== null) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_ALREADY_PUBLISHED');
        }
        this.assertExactStatus(version, ClientFinancialDisclosureStatus.SEND_PENDING);
        await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
        await this.assertPublishablePayload(tx, version);
        const evidence = (await loadDisclosureDeliveryEvidence(tx, [version], this.dispatcher.providerName)).get(version.id);
        if (evidence === 'ACCEPTED') return version;
        if (evidence !== 'NONE') {
          throw new ClientFinancialDisclosurePublicationError(version.sendRequestedAt !== null && version.providerMessageId === null
            ? 'DISCLOSURE_PUBLICATION_SEND_ALREADY_CLAIMED' : 'DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED');
        }
        await this.assertApprovalPeopleDistinct(tx, version);
        // Tercih 4: sağlayıcı çağrısından ÖNCEKİ son nokta. Kaynak tutmuyorsa gönderim sahiplenilmez, e-posta gitmez.
        await this.assertSourceCurrent(tx, version);
        // Gönderim niyetinden sonra pasifleşen müvekkile de gitmez: denetim, sahiplenmeyle aynı işlemde yeniden yapılır.
        await this.assertClientActive(tx, version);
        const sendRequestedAt = new Date();
        const claim = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id, tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.SEND_PENDING,
            sendRequestedAt: null, publishedAt: null, providerMessageId: null, providerAcceptedAt: null,
          },
          data: { sendRequestedAt },
        });
        this.assertSingleTransition(claim.count);
        return { ...version, sendRequestedAt };
      });
    } catch (error) {
      throw this.mapError(error);
    }
    if (claimed.providerMessageId !== null) return this.publishAccepted(input, claimed);

    // The durable claim precedes transport. An interrupted/throwing transport never releases it.
    const approvedContent = parseClientFinancialDisclosureRenderOutput(claimed.notificationContent as string);
    const dispatch = await this.dispatcher.send({
      to: claimed.approvedRecipientEmail as string,
      subject: approvedContent.subject,
      text: approvedContent.text,
    });
    const messageId = typeof dispatch.messageId === 'string' ? dispatch.messageId.trim() : '';
    const providerReceiptApproved = isClientFinancialDisclosureApprovedDispatchReceipt(this.dispatcher.providerName, dispatch.provider);
    const accepted = dispatch.success && messageId.length > 0 && providerReceiptApproved &&
      (dispatch.deliveryOutcome === undefined || dispatch.deliveryOutcome === 'ACCEPTED');
    if (!accepted) {
      const failureCode = !providerReceiptApproved ? 'DISCLOSURE_PROVIDER_IDENTITY_MISMATCH' :
        dispatch.errorCode ?? (messageId.length === 0 ? 'PROVIDER_MESSAGE_ID_MISSING' : 'PROVIDER_OUTCOME_INDETERMINATE');
      const deliveryOutcome = providerReceiptApproved && !dispatch.success &&
        dispatch.deliveryOutcome === 'REJECTED' ? 'REJECTED' : 'INDETERMINATE';
      let closedMeanwhile: boolean;
      try {
        closedMeanwhile = await this.prisma.$transaction(async (tx) => {
          await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
          const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId);
          const closed = this.isSendClosedMeanwhile(claimed, version);
          if (!closed) {
            this.assertExactStatus(version, ClientFinancialDisclosureStatus.SEND_PENDING);
            this.assertSameSend(claimed, version);
            if (version.providerMessageId !== null || version.providerAcceptedAt !== null) {
              throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION');
            }
            const moved = await tx.clientFinancialDisclosureVersion.updateMany({
              where: {
                id: version.id, tenantId: version.tenantId, status: ClientFinancialDisclosureStatus.SEND_PENDING,
                sendRequestedAt: claimed.sendRequestedAt, publishedAt: null, providerMessageId: null, providerAcceptedAt: null,
              },
              data: {
                status: ClientFinancialDisclosureStatus.SEND_FAILED,
                sendFailureCode: failureCode, sendFailureDetail: dispatch.errorMessage ?? null,
              },
            });
            this.assertSingleTransition(moved.count);
          }
          await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SEND_FAILED, {
            provider: this.dispatcher.providerName, failureCode, deliveryOutcome,
            sendRequestedAt: claimed.sendRequestedAt!.toISOString(),
          }, { actorType: 'SYSTEM' });
          return closed;
        });
      } catch (error) {
        throw this.mapError(error);
      }
      if (closedMeanwhile) throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_VERSION_TERMINAL');
      return {
        disclosureVersionId: claimed.id, previousStatus: ClientFinancialDisclosureStatus.SEND_PENDING,
        status: ClientFinancialDisclosureStatus.SEND_FAILED, replayed: false, sendFailureCode: failureCode,
      };
    }

    // F09 R03 PR-2 — KABUL KANITI BAŞKA HİÇBİR KAPIDAN ÖNCE KALICILAŞIR.
    // Sağlayıcı e-postayı kabul etmiştir; bu olgu geri alınamaz. Kanıt (ileti kimliği, kabul zamanı, SENT denetim
    // kaydı) bu işlemde YALNIZ gönderim denemesinin kimliğine bağlı koşullu yazımla yazılır: sürüm hâlâ
    // SEND_PENDING, `sendRequestedAt` bu denemenin değeri, kanıt alanları boş. Alıcı / mühür / snapshot / zincir /
    // güncel kaynak kapıları burada ÇALIŞMAZ; hepsi aşağıda `publishAccepted` içinde çalışır. Kapı düşerse yayın
    // TAMAMLANMAZ ama kanıt kalır; kapı sonradan tutarsa yinelenen komut AYNI kanıtla tamamlar ve e-posta ikinci
    // kez gitmez. (Önceki sırada kapı kanıt yazımından önceydi: kapı düşünce kanıt hiç yazılmıyor, kabul edilmiş
    // gönderim kalıcı olarak "belirsiz" kalıyordu.)
    //
    // Gönderim SIRASINDA satırın mühür alanları (snapshot, alıcı, metin, özet) değişmişse giden e-posta artık
    // satırla tutmaz. Kanıt yine yazılır, ama `sendFailureCode` işaretiyle: türetilen kanıt ACCEPTED OLMAZ →
    // yayın ve yeniden gönderim sonraki BÜTÜN denemelerde bloklu kalır (uzlaştırma gerekir). Bu işaret olmasaydı
    // yinelenen komut değişmiş satırı kendisiyle karşılaştırıp yayımlayabilirdi.
    const sent = claimed;
    let blocked: ClientFinancialDisclosurePublicationError | null;
    try {
      [claimed, blocked] = await this.prisma.$transaction(async (tx): Promise<[LoadedVersion, ClientFinancialDisclosurePublicationError | null]> => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId);
        const providerAcceptedAt = new Date();
        const receipt = {
          provider: dispatch.provider, providerMessageId: messageId,
          providerAcceptedAt: providerAcceptedAt.toISOString(), sendRequestedAt: sent.sendRequestedAt!.toISOString(),
        };
        if (this.isSendClosedMeanwhile(sent, version)) {
          await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT, receipt, { actorType: 'SYSTEM' });
          return [sent, new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_VERSION_TERMINAL')];
        }
        this.assertExactStatus(version, ClientFinancialDisclosureStatus.SEND_PENDING);
        const changed = this.sealChangeSince(sent, version);
        const sendFailureCode = changed ? SEND_SEAL_CHANGED_FAILURE_CODE : null;
        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id, tenantId: version.tenantId, status: ClientFinancialDisclosureStatus.SEND_PENDING,
            sendRequestedAt: sent.sendRequestedAt, publishedAt: null, providerMessageId: null, providerAcceptedAt: null,
          },
          data: { providerMessageId: messageId, providerAcceptedAt, sendFailureCode, sendFailureDetail: null },
        });
        this.assertSingleTransition(moved.count);
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT, receipt, { actorType: 'SYSTEM' });
        // GÖNDERİLEN anlık görüntü (mühürlenen alıcı + metin + snapshot) + kanıt: yayın kapısı bununla karşılaştırır.
        return [{ ...sent, providerMessageId: messageId, providerAcceptedAt, sendFailureCode }, changed];
      });
    } catch (error) {
      throw this.mapError(error);
    }
    if (blocked) throw blocked;
    try {
      return await this.publishAccepted(input, claimed);
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * §35.7 `SEND_FAILED ⟲` — başarısız gönderimi yeniden denenebilir hale getirir.
   * Gönderim sahiplenmesi (`sendRequestedAt`) BİLEREK burada, ayrı ve guarded bir
   * operatör eylemiyle serbest bırakılır; `dispatchAndPublish` kendi kendine sıfırlayamaz.
   */
  async retrySend(input: RetryDisclosureSendInput): Promise<DisclosurePublicationTransitionResult> {
    this.assertProductionProvider();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        this.assertNotTerminal(version);
        if (version.publishedAt !== null) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_ALREADY_PUBLISHED');
        }
        await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
        await this.assertPublishablePayload(tx, version);
        const evidence = (await loadDisclosureDeliveryEvidence(tx, [version], this.dispatcher.providerName)).get(version.id);
        if (version.status === ClientFinancialDisclosureStatus.SEND_PENDING && evidence === 'ACCEPTED') {
          return this.result(version, version.status, version.status, true);
        }
        if (version.status === ClientFinancialDisclosureStatus.SEND_PENDING) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED');
        }
        this.assertExactStatus(version, ClientFinancialDisclosureStatus.SEND_FAILED);
        if (evidence !== 'REJECTED') {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_RECONCILIATION_REQUIRED');
        }
        await this.assertApprovalPeopleDistinct(tx, version);
        // Tercih 4: kaynağı tutmayan sürümün gönderim sahiplenmesi yeniden deneme için serbest bırakılmaz.
        await this.assertSourceCurrent(tx, version);
        await this.assertClientActive(tx, version);
        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id, tenantId: version.tenantId, status: ClientFinancialDisclosureStatus.SEND_FAILED,
            sendRequestedAt: version.sendRequestedAt, publishedAt: null, providerMessageId: null, providerAcceptedAt: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.SEND_PENDING, sendRequestedAt: null,
            sendFailureCode: null, sendFailureDetail: null,
          },
        });
        this.assertSingleTransition(moved.count);
        return this.result(version, ClientFinancialDisclosureStatus.SEND_FAILED, ClientFinancialDisclosureStatus.SEND_PENDING, false);
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * F09 R03 PR-3 (tercih 1 / 3) — GEREKÇELİ İPTAL. Gönderimi HİÇ sahiplenilmemiş sürümü `CANCELLED` yapar.
   *
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.cancel() -> POST /client-financial-disclosures/:disclosureVersionId/cancel
   *
   * İptal edilebilen durumlar: DRAFT, OFFICE_APPROVAL_PENDING, OFFICE_APPROVED, CONTENT_APPROVAL_PENDING,
   * CONTENT_APPROVED ve gönderimi hiç sahiplenilmemiş SEND_PENDING (`sendRequestedAt` boş, sağlayıcı kanıtı yok,
   * bu sürüm için hiç gönderim denetim kaydı yok). Gönderimi bir kez sahiplenilmiş, sağlayıcı kanıtı taşıyan,
   * `SEND_FAILED` ya da yayımlanmış sürüm İPTAL EDİLEMEZ (tercih 3): e-posta gitmiş olabilir. Kesin retten sonra
   * yeniden deneme için serbest bırakılan `SEND_PENDING` de bu yüzden iptal edilemez (sağlayıcı bir kez
   * çağrılmıştır). Bunların çıkışı yeniden gönderim ya da gerekçeli kapatmadır (`closeClaimedSend`, F09 K1).
   *
   * Tek işlem, sıra: kök danışma kilidi (yayın / geri alma / yeni sürüm yazarlarıyla serileşir) → sürüm onay
   * kilidi (onay geçişleriyle serileşir; onay servisi yalnız bu kilidi alır, kök kilidini almaz → döngü yok) →
   * yetki → durum → koşullu yazım → bağlı bekleyen ofis onayı talebinin kapanması → denetim kaydı. Yarışta
   * tek terminal sonuç oluşur; öteki istek 409 alır. Aynı isteğin tekrarı "başarılı" DÖNMEZ (409): iptal
   * yalnız bir kez, tek kişi ve tek gerekçeyle kayda geçer.
   *
   * Düzeltme taslağı iptal edilirken `supersedesVersionId` bağı sürüm satırından KALDIRILIR (iz denetim
   * kaydında `releasedSupersedesVersionId` olarak kalır): `[tenantId, supersedesVersionId]` tekilliği aynı
   * yayımlanmış sürüm için yeni bir düzeltme taslağına yer açar ve geri almayı kilitleyen "gönderimi bekleyen
   * düzeltme" kuralı (PR-1 N9) sahiplenilmemiş kolda çözülür. Önceki yayımlanmış sürüm ve kök işaretçisi DEĞİŞMEZ.
   * F09 R03 PR-3: SEND_FAILED düzeltme iptal EDİLEMEZ ama geri almayı da kilitlemez; geri alma onu bağdan çözer (`reversePublishedVersion`).
   *
   * Gerekçe büro içidir: yalnız denetim kaydına yazılır; müvekkile gösterilen `correctionReason` DOLDURULMAZ.
   */
  async cancelUnsentVersion(
    input: CancelDisclosureInput,
  ): Promise<DisclosurePublicationTransitionResult> {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-financial-disclosure-approval:${input.tenantId}:${input.disclosureVersionId}`}, 0))`;
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);

        await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
        this.assertNotTerminal(version);
        if (reason.length === 0 || reason.length > CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED');
        }
        if (
          !(CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES as readonly string[]).includes(version.status) ||
          version.sendRequestedAt !== null ||
          version.providerMessageId !== null ||
          version.providerAcceptedAt !== null ||
          version.sendFailureCode !== null ||
          version.publishedAt !== null
        ) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED');
        }
        if (version.status === ClientFinancialDisclosureStatus.SEND_PENDING) {
          // "Hiç sahiplenilmedi" kanıtı: bu sürüm için sağlayıcı çağrısının HİÇBİR izi yok. Sahiplenme sonradan
          // serbest bırakılmış olsa bile (kesin ret → yeniden deneme) gönderim denetim kaydı kalır.
          const attempted = await tx.auditLog.findFirst({
            where: {
              tenantId: version.tenantId,
              entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
              entityId: version.id,
              action: { in: [CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SENT, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SEND_FAILED] },
            },
            select: { id: true },
          });
          if (attempted) {
            throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CANCEL_NOT_ALLOWED');
          }
        }
        // Ekranın gördüğü durum kayıttakiyle tutmuyorsa (araya onay / gönderim niyeti girdi) işlem yapılmaz.
        if (input.expectedStatus !== version.status) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION');
        }

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: version.status,
            cancelledAt: null,
            sendRequestedAt: null,
            providerMessageId: null,
            providerAcceptedAt: null,
            publishedAt: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.CANCELLED,
            cancelledAt: new Date(),
            supersedesVersionId: null,
          },
        });
        this.assertSingleTransition(moved.count);

        // Bağlı ofis onayı talebi bekliyorsa AYNI işlemde kapanır (genel onay kutusunda asılı kalmaz). Kararı
        // verilmiş talebe dokunulmaz. Talep yalnız bu sürüme ve bu eyleme aitse kapanır (kiracı süzgeçli).
        const closed = version.officeApprovalRequestId === null ? { count: 0 } : await tx.officeApprovalRequest.updateMany({
          where: {
            id: version.officeApprovalRequestId,
            tenantId: version.tenantId,
            actionCode: CLIENT_FINANCIAL_DISCLOSURE_APPROVE_ACTION_CODE,
            targetType: CLIENT_FINANCIAL_DISCLOSURE_APPROVAL_TARGET_TYPE,
            targetRef: version.id,
            status: OfficeApprovalStatus.PENDING_APPROVAL,
          },
          data: { status: OfficeApprovalStatus.CANCELLED, decidedAt: new Date() },
        });

        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CANCELLED_AUDIT_ACTION, {
          previousStatus: version.status,
          reason,
          approvalRequestClosed: closed.count === 1,
          ...(version.supersedesVersionId ? { releasedSupersedesVersionId: version.supersedesVersionId } : {}),
        }, { actorType: 'USER', userId: input.actorUserId });

        return {
          disclosureVersionId: version.id,
          previousStatus: version.status,
          status: ClientFinancialDisclosureStatus.CANCELLED,
          replayed: false,
        };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * F09 K1 (B) — GÖNDERİMİ GEREKÇEYLE KAPATMA. Gönderimi sahiplenilmiş ama yayımlanamayan sürümü (sonucu belirsiz,
   * kalıcı reddedilmiş ya da yanıt vermeden kesilmiş) `CANCELLED` yapar; büro yeni bildirimi iki yeni onayla ve
   * alıcıyı baştan seçerek hazırlar (`createReissueVersion` / `createCorrectionVersion`, kuralları aynen).
   *
   * Cagrildigi yerler:
   * - ClientFinancialDisclosureController.closeSend() -> POST /client-financial-disclosures/:disclosureVersionId/close-send
   *
   * Sağlayıcı ÇAĞRILMAZ. Gönderim izleri (`sendRequestedAt`, hata kodu / ayrıntısı), mühürlü alıcı ve metin, onaylar ve
   * eski denetim kayıtları DEĞİŞMEZ; tek yeni denetim kaydı kanıt sınıfını ve "müvekkile ulaşmış olabilir" işaretini
   * taşır. "Gönderilmedi" beyanı üretilmez. Neyin kapatılabileceğine `loadDisclosureSendClosure` karar verir: sağlayıcının
   * kabul ettiği sürüm (K2) ve çağrısı hâlâ sürüyor olabilecek sürüm kapatılamaz.
   *
   * Kök danışma kilidi altında çalışır; yayın, yeniden gönderim, geri alma ve yeni sürüm yazarlarıyla serileşir. Onay
   * servisi `SEND_*` durumunda hiçbir şey yazmadığından onay kilidi alınmaz. Düzeltmenin `supersedesVersionId` bağı
   * iptaldeki gibi kaldırılır (iz denetim kaydında); önceki yayımlanmış sürüm ve kök işaretçisi değişmez.
   */
  async closeClaimedSend(input: CloseDisclosureSendInput): Promise<DisclosureSendClosureResult> {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);
        await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
        this.assertNotTerminal(version);
        if (reason.length === 0 || reason.length > CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED');
        }
        const closure = await loadDisclosureSendClosure(tx, version, Date.now());
        if (closure.state === 'SEND_IN_PROGRESS') {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SEND_IN_PROGRESS');
        }
        if (closure.state !== 'AVAILABLE') {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED');
        }
        if (input.expectedStatus !== version.status) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION');
        }
        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id, tenantId: version.tenantId, status: version.status, sendRequestedAt: version.sendRequestedAt,
            cancelledAt: null, publishedAt: null, providerMessageId: null, providerAcceptedAt: null,
          },
          data: { status: ClientFinancialDisclosureStatus.CANCELLED, cancelledAt: new Date(), supersedesVersionId: null },
        });
        this.assertSingleTransition(moved.count);
        const mayHaveReachedClient = closure.deliveryEvidence !== 'REJECTED';
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSED_AUDIT_ACTION, {
          previousStatus: version.status,
          reason,
          deliveryEvidence: closure.deliveryEvidence,
          mayHaveReachedClient,
          ...(version.supersedesVersionId ? { releasedSupersedesVersionId: version.supersedesVersionId } : {}),
        }, { actorType: 'USER', userId: input.actorUserId });
        return { ...this.result(version, version.status, ClientFinancialDisclosureStatus.CANCELLED, false), mayHaveReachedClient };
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * §35.13 — `PUBLISHED → REVERSED`. Geçmiş ASLA silinmez: satır korunur, yalnız
   * `reversedAt` + client-safe `correctionReason` damgalanır.
   */
  async reversePublishedVersion(
    input: ReverseDisclosureInput,
  ): Promise<DisclosurePublicationTransitionResult> {
    const reason = input.correctionReason?.trim() ?? '';
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
        const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId, input.caseFilter);

        await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
        if (version.status === ClientFinancialDisclosureStatus.REVERSED) {
          // Bu düzeltmeden ÖNCE geri alınmış kayıt: önceki kural SEND_FAILED düzeltme varken geri almaya izin veriyor ama
          // bağı çözmüyordu (kök çıkışsız kalıyordu). Tekrar isteği aynı son duruma yakınsar: hâlâ bağlı SEND_FAILED
          // düzeltme varsa aynı koşullu yazımla çözülür. İkinci REVERSED kaydı YAZILMAZ (ofis zaman çizelgesi çiftlenmez);
          // iz ayrı denetim eylemindedir. Bağlı düzeltme yoksa ya da SEND_FAILED değilse hiçbir şey yazılmaz.
          const orphan = await tx.clientFinancialDisclosureVersion.findFirst({
            where: { tenantId: version.tenantId, supersedesVersionId: version.id, status: ClientFinancialDisclosureStatus.SEND_FAILED },
            select: { id: true },
          });
          if (orphan) {
            await this.releaseFailedCorrection(tx, version, orphan.id);
            await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_CORRECTION_RELEASED_AUDIT_ACTION, {
              provider: this.dispatcher.providerName,
              releasedCorrectionVersionId: orphan.id,
            }, { actorType: 'USER', userId: input.actorUserId });
          }
          return this.result(version, version.status, version.status, true);
        }
        this.assertNotTerminal(version);
        // Yalnız PUBLISHED'ten ulaşılabilir (§35.7).
        this.assertExactStatus(version, ClientFinancialDisclosureStatus.PUBLISHED);
        // "Gönderimi bekleyen düzeltme" kuralı (PR-1 N9): YALNIZ SEND_PENDING düzeltme geri almayı kilitler (e-posta
        // yolda olabilir). Gönderimi başarısız kalmış (SEND_FAILED) düzeltme geri almayı KİLİTLEMEZ: büro yanlış
        // yayımlanmış bildirimi her zaman geri çekebilmelidir; o düzeltme aşağıda aynı işlemde bağdan çözülür.
        // `[tenantId, supersedesVersionId]` tekil olduğundan bu sürüme bağlı en çok bir düzeltme vardır.
        const sendingCorrection = await tx.clientFinancialDisclosureVersion.findFirst({
          where: {
            tenantId: version.tenantId,
            supersedesVersionId: version.id,
            status: { in: [ClientFinancialDisclosureStatus.SEND_PENDING, ClientFinancialDisclosureStatus.SEND_FAILED] },
          },
          select: { id: true, status: true },
        });
        if (sendingCorrection?.status === ClientFinancialDisclosureStatus.SEND_PENDING) {
          throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION');
        }
        // F09 R03 PR-4 (tercih 7): geri alma gerekçesi müvekkile gösterilir; üst sınır burada da uygulanır.
        if (reason.length === 0 || reason.length > CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH) {
          throw new ClientFinancialDisclosurePublicationError(
            'DISCLOSURE_PUBLICATION_STATUS_INVALID',
          );
        }

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: version.id,
            tenantId: version.tenantId,
            status: ClientFinancialDisclosureStatus.PUBLISHED,
            reversedAt: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.REVERSED,
            reversedAt: new Date(),
            correctionReason: reason,
          },
        });
        this.assertSingleTransition(moved.count);
        // F09 R03 PR-4: geri alma gerekçesi denetim kaydına yazılır; sürümde daha önce bir düzeltme gerekçesi varsa
        // (bu satırda eziliyor) eski değer de aynı kayıtta korunur. `version` güncellemeden ÖNCE, kilit altında okundu.
        // F09 R03 PR-3: gönderimi başarısız kalmış düzeltme AYNI işlemde bağdan çözülür (iptaldeki bağ kaldırma ile
        // aynı desen; iz denetim kaydında `releasedCorrectionVersionId`). Ebeveyni REVERSED olan bağlı düzeltme hiçbir
        // kapıdan geçemezdi (`assertPublishablePayload`); bağsız sürüm olarak kanıtı kesin ret ise ve mühür / alıcı /
        // güncel kaynak kapıları tutuyorsa yeniden gönderimle yayımlanır, kök işaretçisi ona taşınır
        // (`advanceCurrentPointerPastClosedVersion`). Düzeltmenin durumu, gönderim sahiplenmesi, ret kanıtı ve mühürlü
        // e-posta metni DEĞİŞMEZ; iptal kuralı da değişmez (SEND_FAILED iptal edilemez — tercih 3). Yazım koşulludur:
        // düzeltme bu arada başka duruma geçtiyse geri alma bütünüyle geri sarılır (409). Aynı kök danışma kilidi
        // altında çalışır; yeniden gönderim / yayın yazarlarıyla serileşir.
        if (sendingCorrection) await this.releaseFailedCorrection(tx, version, sendingCorrection.id);
        await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.REVERSED, {
          provider: this.dispatcher.providerName,
          ...(sendingCorrection ? { releasedCorrectionVersionId: sendingCorrection.id } : {}),
        }, { actorType: 'USER', userId: input.actorUserId }, this.reasonChange(version.correctionReason, reason));

        return this.result(
          version,
          ClientFinancialDisclosureStatus.PUBLISHED,
          ClientFinancialDisclosureStatus.REVERSED,
          false,
        );
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * §35.13 — düzeltme zinciri. Yayınlanmış versiyon `SUPERSEDED` olur ve yeni versiyon ona
   * `supersedesVersionId` ile bağlanır. `@@unique([tenantId, supersedesVersionId])` bir
   * versiyonun en fazla BİR kez supersede edilmesini DB seviyesinde garanti eder.
   * Kısayol YOKTUR: yeni versiyonun kendi ofis + içerik onayı tamamlanmış olmalıdır.
   */
  async supersedePublishedVersion(
    input: SupersedeDisclosureInput,
  ): Promise<DisclosurePublicationTransitionResult> {
    const reason = input.correctionReason?.trim() ?? '';
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Deterministik kilit sırası (deadlock önlemi): id'ye göre sıralı.
        for (const id of [input.supersededVersionId, input.supersedingVersionId].sort()) {
          await this.lockVersion(tx, input.tenantId, id);
        }
        const old = await this.loadVersion(tx, input.tenantId, input.supersededVersionId, input.caseFilter);
        const fresh = await this.loadVersion(tx, input.tenantId, input.supersedingVersionId, input.caseFilter);

        await this.assertEligibleActor(tx, input.actorUserId, old.tenantId);
        if (old.status === ClientFinancialDisclosureStatus.SUPERSEDED) {
          if (fresh.supersedesVersionId !== old.id || fresh.disclosureId !== old.disclosureId || !fresh.publishedAt) {
            throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID');
          }
          return this.result(old, old.status, old.status, true);
        }
        if (
          old.id === fresh.id ||
          old.disclosureId !== fresh.disclosureId ||
          old.status !== ClientFinancialDisclosureStatus.PUBLISHED ||
          fresh.version <= old.version ||
          fresh.status !== ClientFinancialDisclosureStatus.PUBLISHED ||
          fresh.publishedAt === null ||
          fresh.contentApprovedById === null ||
          fresh.officeApprovedById === null
        ) {
          throw new ClientFinancialDisclosurePublicationError(
            'DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID',
          );
        }
        const evidence = (await loadDisclosureDeliveryEvidence(tx, [fresh], this.dispatcher.providerName)).get(fresh.id);
        if (evidence !== 'ACCEPTED') throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID');
        if (reason.length === 0) {
          throw new ClientFinancialDisclosurePublicationError(
            'DISCLOSURE_PUBLICATION_STATUS_INVALID',
          );
        }

        const linked = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: fresh.id,
            tenantId: fresh.tenantId,
            OR: [{ supersedesVersionId: null }, { supersedesVersionId: old.id }],
          },
          data: { supersedesVersionId: old.id, correctionReason: reason },
        });
        this.assertSingleTransition(linked.count);

        const moved = await tx.clientFinancialDisclosureVersion.updateMany({
          where: {
            id: old.id,
            tenantId: old.tenantId,
            status: ClientFinancialDisclosureStatus.PUBLISHED,
            supersededAt: null,
          },
          data: {
            status: ClientFinancialDisclosureStatus.SUPERSEDED,
            supersededAt: new Date(),
            correctionReason: reason,
          },
        });
        this.assertSingleTransition(moved.count);
        const current = await tx.clientFinancialDisclosure.updateMany({
          where: { id: old.disclosureId, tenantId: old.tenantId, currentVersionId: old.id },
          data: { currentVersionId: fresh.id },
        });
        this.assertSingleTransition(current.count);
        await this.writeAudit(tx, old, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SUPERSEDED, {
          provider: this.dispatcher.providerName,
          supersedingVersion: fresh.version,
        }, { actorType: 'USER', userId: input.actorUserId });

        return this.result(
          old,
          ClientFinancialDisclosureStatus.PUBLISHED,
          ClientFinancialDisclosureStatus.SUPERSEDED,
          false,
        );
      });
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /**
   * Geri alınan sürüme bağlı SEND_FAILED düzeltmenin `supersedesVersionId` bağını kaldırır. Koşullu yazım (kiracı +
   * kök + bağ + durum + yayımlanmamış): düzeltme bu arada başka duruma geçtiyse çağıran işlem geri sarılır (409).
   * Çağıran kök danışma kilidini tutar.
   */
  private async releaseFailedCorrection(tx: Prisma.TransactionClient, reversed: LoadedVersion, correctionVersionId: string): Promise<void> {
    const released = await tx.clientFinancialDisclosureVersion.updateMany({
      where: {
        id: correctionVersionId,
        tenantId: reversed.tenantId,
        disclosureId: reversed.disclosureId,
        supersedesVersionId: reversed.id,
        status: ClientFinancialDisclosureStatus.SEND_FAILED,
        publishedAt: null,
      },
      data: { supersedesVersionId: null },
    });
    this.assertSingleTransition(released.count);
  }

  // ── Ortak kapılar ────────────────────────────────────────────────────────────

  /** §35.10 production invariant'ı — mock veya onaysız provider fail-closed reddedilir. */
  private assertProductionProvider(): void {
    if (!isClientFinancialDisclosureApprovedProvider(this.dispatcher.providerName)) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError(
        'DISCLOSURE_PUBLICATION_PROVIDER_NOT_PRODUCTION',
      );
    }
  }

  private async lockVersion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    versionId: string,
  ): Promise<void> {
    // Soru 51 (B): mali yetki kilidi öteki kilitlerden önce alınır.
    await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
    const located = await tx.clientFinancialDisclosureVersion.findFirst({
      where: { id: versionId, tenantId }, select: { disclosure: { select: { collectionDispositionId: true } } },
    });
    const key = located ? `client-financial-disclosure:${tenantId}:${located.disclosure.collectionDispositionId}`
      : `client-financial-disclosure-publication:${tenantId}:${versionId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }

  /**
   * F09 K10 — `caseFilter`: işlemi yapanın dosya görünüm süzgeci (yalnız aktör komutlarının ilk okumasında verilir).
   * Yeterlilik ve durum kapılarından ÖNCE çalışır: dosyayı göremeyen kişi, sürüm hiç yokmuş gibi AYNI 404'ü alır.
   */
  private async loadVersion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    versionId: string,
    caseFilter?: Prisma.CaseWhereInput,
  ): Promise<LoadedVersion> {
    const version = await tx.clientFinancialDisclosureVersion.findFirst({
      where: { id: versionId, tenantId, ...(caseFilter ? { disclosure: { case: caseFilter } } : {}) },
      select: VERSION_SELECT,
    });
    if (!version) {
      throw new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND',
      );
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
      throw new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_VERSION_TERMINAL',
      );
    }
  }

  private assertExactStatus(
    version: LoadedVersion,
    expected: ClientFinancialDisclosureStatus,
  ): void {
    if (version.status !== expected) {
      throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_STATUS_INVALID');
    }
  }

  /**
   * §35.11 (4) — yayınlanabilirlik kapısı: snapshot MATCH, içerik hash MATCH ve alıcı
   * bağlaması mevcut. Gönderim öncesinde VE sonrasında ayrı ayrı çalışır.
   */
  private async assertPublishablePayload(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
  ): Promise<void> {
    if (version.supersedesVersionId) {
      const previous = await this.loadVersion(tx, version.tenantId, version.supersedesVersionId);
      const root = await tx.clientFinancialDisclosure.findFirst({
        where: { id: version.disclosureId, tenantId: version.tenantId }, select: { currentVersionId: true },
      });
      if (previous.disclosureId !== version.disclosureId || previous.version >= version.version || previous.status !== ClientFinancialDisclosureStatus.PUBLISHED ||
          root?.currentVersionId !== previous.id) {
        throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SUPERSESSION_INVALID');
      }
    }
    if (
      !version.notificationContent ||
      !version.notificationContentHash ||
      !version.approvedRecipientEmail ||
      !version.contentApprovedById ||
      !version.officeApprovedById
    ) {
      throw new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_RECIPIENT_MISSING',
      );
    }
    const verdict = await verifyPersistedDisclosureSnapshot(tx, {
      tenantId: version.tenantId,
      versionId: version.id,
    });
    if (verdict.verdict !== 'MATCH') {
      throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_STALE_SNAPSHOT');
    }
    const recomputed = domainSeparatedHash(
      CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION,
      {
        contractVersion: CLIENT_FINANCIAL_DISCLOSURE_NOTIFICATION_CONTENT_CONTRACT_VERSION,
        tenantId: version.tenantId,
        disclosureVersionId: version.id,
        snapshotHash: version.snapshotHash,
        notificationContent: version.notificationContent,
        approvedRecipientEmail: version.approvedRecipientEmail,
        approvedRecipientPortalUserId: version.approvedRecipientPortalUserId,
      },
    );
    if (recomputed !== version.notificationContentHash) {
      throw new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH',
      );
    }
    try {
      parseClientFinancialDisclosureRenderOutput(version.notificationContent);
    } catch {
      throw new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH',
      );
    }
    await assertDisclosureRecipient(tx, version.tenantId, version.id, version.approvedRecipientEmail, version.approvedRecipientPortalUserId);
  }

  /**
   * F09 R03 PR-1 — GÜNCEL KAYNAK KAPISI (tercih 4). Dağıtımın POSTED, tahsilatın CONFIRMED olduğunu ve kaynak
   * parmak izini AYNI işlem içinde, işlem anında kaynak kayıttan yeniden okur; sürümde kayıtlı değerle tutmazsa
   * `DISCLOSURE_PUBLICATION_SOURCE_CHANGED` (409) ve hiçbir yazım yok.
   *
   * Cagrildigi yerler (her birinde mevcut kapılardan SONRA, koşullu yazımdan HEMEN ÖNCE):
   * - beginSend()            -> CONTENT_APPROVED → SEND_PENDING
   * - dispatchAndPublish()   -> gönderim sahiplenmesi (sağlayıcı çağrısından önceki son nokta)
   * - retrySend()            -> SEND_FAILED → SEND_PENDING (sahiplenmenin serbest bırakılması)
   * - publishAccepted()      -> SEND_PENDING → PUBLISHED
   *
   * BİLEREK çağrılmayan yerler: idempotent tekrar dalları; sağlayıcı kabul kanıtını ve gönderim hatasını yazan
   * işlemler (gönderim olgusu kaynaktan bağımsız kalıcılaşır; F09 R03 PR-2: kabul kanıtı yazımında HİÇBİR kapı çalışmaz); `reversePublishedVersion` ve
   * `supersedePublishedVersion` (kaynak değiştiğinde bunlar çıkış yoludur).
   *
   * BİLİNEN SINIR (owner kararı, K1 / K2; PR-3 çıkış yolu matrisi): bu kapı bir DÜZELTME sürümünü SEND_PENDING'de
   * tutarsa, `reversePublishedVersion` içindeki mevcut "gönderimi bekleyen düzeltme" kuralı önceki yayımlanmış
   * sürümün geri alınmasını da reddeder. Kural burada GEVŞETİLMEDİ; davranış kaynak kapısı db-gated testinde (N9) kilitli.
   * F09 R03 PR-3: gönderimi HİÇ sahiplenilmemiş düzeltme `cancelUnsentVersion` ile iptal edilince bu kilit çözülür
   * (çıkış yolları db-gated testi R5). Sağlayıcının kabul ettiği düzeltmede kilit KALIR (R6; K1 / K2).
   * F09 R03 PR-3: SEND_FAILED düzeltme geri almayı KİLİTLEMEZ; geri alma onu bağdan çözer (R10a). Bu kapı bağsız kalan
   * düzeltmenin yeniden gönderimini düşürürse ya da kanıtı belirsizse sürüm SEND_FAILED kalır ve kök için yeni bildirim
   * açılamaz (R10b / R10c); çıkışı gerekçeli kapatmadır (`closeClaimedSend`, F09 K1).
   */
  private async assertSourceCurrent(tx: Prisma.TransactionClient, version: LoadedVersion): Promise<void> {
    const state = await evaluateDisclosureSourceState(tx, {
      tenantId: version.tenantId,
      disclosureVersionId: version.id,
    });
    if (state !== 'CURRENT') {
      throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SOURCE_CHANGED');
    }
  }

  /**
   * OFF/OD-11, R06 / S34 — onaylar ayrı kişilerden gelmiyorsa ya da taraflardan birinin kişi kimliği kanıtsızsa e-posta
   * gönderilmez (403). Kişi eşitliği onaydan SONRA bağlanan ya da
   * tamamlanan kartla belli olabilir; bu yüzden onay anındaki kural gönderimden önce, kök kilidi altında yeniden uygulanır.
   *
   * Cagrildigi yerler: beginSend(), dispatchAndPublish() (sahiplenmeden önce), retrySend().
   * publishAccepted() çağırmaz: e-posta gitmiştir ve sağlayıcının kabul ettiği gönderim kapatılamaz (K2); tek çıkışı
   * yayının tamamlanmasıdır.
   */
  private async assertApprovalPeopleDistinct(tx: Prisma.TransactionClient, version: LoadedVersion): Promise<void> {
    const request = version.officeApprovalRequestId === null ? null : await tx.officeApprovalRequest.findFirst({
      where: { id: version.officeApprovalRequestId, tenantId: version.tenantId },
      select: { requesterUserId: true },
    });
    // Onaylayanların varlığı `assertPublishablePayload` ile önceden doğrulanmıştır.
    const parties = {
      requesterUserId: request?.requesterUserId ?? null,
      officeApproverUserId: version.officeApprovedById as string,
      contentApproverUserId: version.contentApprovedById as string,
    };
    if (await findDisclosureApprovalSamePerson(tx, version.tenantId, parties)) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError('DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL');
    }
    if ((await findUnprovenDisclosureParties(tx, version.tenantId, disclosureParties(parties))).length > 0) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError('DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN');
    }
    // Soru 51 (B): iki onayı da verenler hâlâ mali yetki sahibi / ikinci mali yetkili olmalıdır; yetki geri alındıysa e-posta gitmez.
    await assertFinanceExecutionInTx(tx, version.tenantId, [
      { userId: version.officeApprovedById, decidedAt: version.officeApprovedAt }, { userId: version.contentApprovedById, decidedAt: version.contentApprovedAt },
    ]);
    // S34 (A): onaydan sonra kartı kapanan ya da stajyere düşürülen kişinin onayı avukat onayı sayılmaz.
    if (!await hasDisclosureLawyerApproval(tx, version.tenantId, parties)) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError('DISCLOSURE_PUBLICATION_LAWYER_REQUIRED');
    }
  }

  /**
   * Pasif müvekkile mali bildirim gönderilmez ve portalında yayımlanmaz (owner kararı 3, 24.12.2026).
   * Müvekkil satırı `FOR SHARE` ile kilitlenir: eşzamanlı pasifleştirme ya bu işlemi bekler ya da burada görülür.
   *
   * Cagrildigi yerler: beginSend(), dispatchAndPublish(), retrySend(), publishAccepted().
   * publishAccepted() kendi kodunu verir: orada e-posta gitmiştir, "gönderilmedi" denmez.
   */
  private async assertClientActive(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
    code: 'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE' | 'DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE' = 'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE',
  ): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ isActive: boolean }>>`
      SELECT c."isActive" FROM "ClientFinancialDisclosure" d
      JOIN "CaseClient" cc ON cc."id" = d."caseClientId"
      JOIN "Client" c ON c."id" = cc."clientId"
      WHERE d."id" = ${version.disclosureId} AND d."tenantId" = ${version.tenantId} AND c."tenantId" = ${version.tenantId}
      FOR SHARE OF c`;
    if (rows[0]?.isActive !== true) {
      throw new ClientFinancialDisclosurePublicationError(code);
    }
  }

  /**
   * §41.3 canonical yeterlilik — I03 ile AYNI saf predikat; ikinci kural ÜRETİLMEZ.
   *
   * B10 (owner GO 2026-09-27): aktörün `Lawyer` ve `User` satırları ÖNCE `FOR SHARE` ile kilitlenir (sıra, yetki
   * iptali yollarıyla AYNI: Lawyer → User); yeterlilik kilit ALTINDA değerlendirilir ve iptalle serileşir. Kilit
   * mantığı `office-approval-execution-authority.ts` ile aynıdır; bu dormant sınıf office-approval modülüne
   * bağımlı olmasın diye burada yerel tutulur. B4: yürütme anında okunan rol VIEWER ise aktör uygun DEĞİLDİR.
   * Yetkili karar gönderimden ÖNCEKİ talep transaction'ıdır; e-posta geri alınamadığı için PUBLISHED geçişi
   * yeniden kontrol ETMEZ (gönderilmiş bildirimi yarım durumda bırakmamak için bilinçli).
   */
  private async assertEligibleActor(
    tx: Prisma.TransactionClient,
    userId: string,
    tenantId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "userId" = ${userId} FOR SHARE`;
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
    const candidate = await tx.user.findUnique({
      where: { id: userId },
      select: { ...DISCLOSURE_APPROVER_CANDIDATE_SELECT, role: true },
    });
    if (!candidate || candidate.tenantId !== tenantId) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError(
        'DISCLOSURE_PUBLICATION_TENANT_MISMATCH',
      );
    }
    if (isDisclosureDecisionRoleDenied(candidate.role) || !isDisclosureApproverEligible(candidate, tenantId)) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError(
        'DISCLOSURE_PUBLICATION_NOT_ELIGIBLE',
      );
    }
  }

  private assertSingleTransition(count: number): void {
    if (count !== 1) {
      throw new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION',
      );
    }
  }

  /**
   * §35.11 (6) audit izi. Metadata'ya finansal tutar, alıcı e-postası, bildirim içeriği,
   * snapshot/içerik hash'i veya provider hata DETAYI YAZILMAZ (§35.14) — yalnız
   * versiyon kimliği, provider adı ve kalıcı provider message ID tutulur.
   */
  private async publishAccepted(
    input: DispatchDisclosureInput,
    accepted: LoadedVersion,
  ): Promise<DisclosurePublicationTransitionResult> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockVersion(tx, input.tenantId, input.disclosureVersionId);
      const version = await this.loadVersion(tx, input.tenantId, input.disclosureVersionId);
      this.assertNotTerminal(version);
      await this.assertEligibleActor(tx, input.actorUserId, version.tenantId);
      if (version.publishedAt !== null) return this.result(version, version.status, version.status, true);
      this.assertExactStatus(version, ClientFinancialDisclosureStatus.SEND_PENDING);
      await this.assertPublishablePayload(tx, version);
      this.assertSameSend(accepted, version);
      const evidence = (await loadDisclosureDeliveryEvidence(tx, [version], this.dispatcher.providerName)).get(version.id);
      if (evidence !== 'ACCEPTED' || version.providerMessageId !== accepted.providerMessageId ||
          version.providerAcceptedAt?.getTime() !== accepted.providerAcceptedAt?.getTime()) {
        throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_SEND_PROOF_MISSING');
      }
      // Tercih 4: yayın tamamlama kapısı. Sağlayıcı kabul kanıtı bu işlemden ÖNCE, ayrı işlemde kalıcılaşmıştır ve
      // burada geri alınmaz; kaynak tutmuyorsa yayın TAMAMLANMAZ, sürüm kabul kanıtıyla SEND_PENDING kalır ve
      // yinelenen komutlar e-postayı yeniden göndermez (sahiplenme dalı kabul kanıtını görüp buraya döner).
      await this.assertSourceCurrent(tx, version);
      // Sağlayıcı çağrısı sırasında pasifleşen müvekkilin portalında yayımlanmaz; kabul kanıtı korunur, etkinleşince
      // yayın yeniden e-posta gönderilmeden tamamlanabilir.
      await this.assertClientActive(tx, version, 'DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE');
      const moved = await tx.clientFinancialDisclosureVersion.updateMany({
        where: {
          id: version.id, tenantId: version.tenantId, status: ClientFinancialDisclosureStatus.SEND_PENDING,
          publishedAt: null, providerMessageId: version.providerMessageId,
          providerAcceptedAt: version.providerAcceptedAt, sendRequestedAt: version.sendRequestedAt,
        },
        data: { status: ClientFinancialDisclosureStatus.PUBLISHED, publishedAt: new Date() },
      });
      this.assertSingleTransition(moved.count);
      if (version.supersedesVersionId) {
        // F09 R03 PR-4: önceki sürümün gerekçesi aşağıda bu düzeltmenin gerekçesiyle EZİLİR; eski değer ezilmeden
        // önce (kiracı süzgeciyle) okunur ve SUPERSEDED denetim kaydında korunur.
        const replaced = await tx.clientFinancialDisclosureVersion.findFirst({
          where: { id: version.supersedesVersionId, tenantId: version.tenantId, disclosureId: version.disclosureId },
          select: { correctionReason: true },
        });
        const previous = await tx.clientFinancialDisclosureVersion.updateMany({
          where: { id: version.supersedesVersionId, tenantId: version.tenantId, disclosureId: version.disclosureId,
            status: ClientFinancialDisclosureStatus.PUBLISHED, supersededAt: null },
          data: { status: ClientFinancialDisclosureStatus.SUPERSEDED, supersededAt: new Date(), correctionReason: version.correctionReason },
        });
        this.assertSingleTransition(previous.count);
        const current = await tx.clientFinancialDisclosure.updateMany({
          where: { id: version.disclosureId, tenantId: version.tenantId, currentVersionId: version.supersedesVersionId },
          data: { currentVersionId: version.id },
        });
        this.assertSingleTransition(current.count);
        const old = await this.loadVersion(tx, version.tenantId, version.supersedesVersionId);
        await this.writeAudit(tx, old, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.SUPERSEDED,
          { provider: this.dispatcher.providerName, supersedingVersion: version.version }, { actorType: 'USER', userId: input.actorUserId },
          this.reasonChange(replaced?.correctionReason ?? null, version.correctionReason));
      } else {
        await this.advanceCurrentPointerPastClosedVersion(tx, version);
      }
      await this.writeAudit(tx, version, CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ACTIONS.PUBLISHED, {
        provider: this.dispatcher.providerName, providerMessageId: version.providerMessageId!,
      }, { actorType: 'USER', userId: input.actorUserId });
      return this.result(version, ClientFinancialDisclosureStatus.SEND_PENDING, ClientFinancialDisclosureStatus.PUBLISHED, false);
    });
  }

  /**
   * F09 R03 PR-3 (tercih 2) — iptal ya da geri alma sonrası hazırlanan, önceki sürüme BAĞLI OLMAYAN yeni sürüm
   * yayımlanırken kökün "güncel sürüm" işaretçisini ona taşır. Taşınmazsa müvekkil portalı (güncel = PUBLISHED ve
   * kökün işaretçisi) yeni bildirimi hiçbir yüzeyde göstermez, geri alınanı "yerine yenisi gelmemiş" sayar.
   *
   * Cagrildigi yerler:
   * - publishAccepted() -> SEND_PENDING → PUBLISHED geçişiyle AYNI işlemde, bağsız sürüm için.
   *
   * İşaretçi YALNIZ aynı kökte, kapanmış (CANCELLED / REVERSED) bir sürümü gösteriyorsa taşınır. Kendisini
   * gösteriyorsa (ilk sürüm) ya da başka bir açık / yayımlanmış sürümü gösteriyorsa DOKUNULMAZ — o durumların
   * mevcut davranışı (ör. `supersedePublishedVersion` ile sonradan bağlama) aynen kalır. Yazım, okunan işaretçi
   * değerine koşulludur; araya giren başka bir taşıma yayını 409 ile geri sarar.
   */
  private async advanceCurrentPointerPastClosedVersion(tx: Prisma.TransactionClient, version: LoadedVersion): Promise<void> {
    const root = await tx.clientFinancialDisclosure.findFirst({
      where: { id: version.disclosureId, tenantId: version.tenantId },
      select: { currentVersionId: true },
    });
    if (!root?.currentVersionId || root.currentVersionId === version.id) return;
    const pointed = await tx.clientFinancialDisclosureVersion.findFirst({
      where: { id: root.currentVersionId, tenantId: version.tenantId, disclosureId: version.disclosureId },
      select: { status: true },
    });
    if (pointed?.status !== ClientFinancialDisclosureStatus.CANCELLED && pointed?.status !== ClientFinancialDisclosureStatus.REVERSED) return;
    const moved = await tx.clientFinancialDisclosure.updateMany({
      where: { id: version.disclosureId, tenantId: version.tenantId, currentVersionId: root.currentVersionId },
      data: { currentVersionId: version.id },
    });
    this.assertSingleTransition(moved.count);
  }

  /**
   * F09 K1 — sağlayıcı yanıtı, sürüm KAPATILDIKTAN sonra mı geldi? Gönderim sahiplenmesi duran `CANCELLED` sürümü yalnız
   * kapatma üretir (iptal sahiplenilmiş sürümü reddeder). O zaman yanıt denetim kaydına yazılır, kapatılmış satıra
   * dokunulmaz ve sürüm yayımlanmaz: sağlayıcının ne dediği kaybolmaz, kapatma da geri açılmaz.
   */
  private isSendClosedMeanwhile(attempt: LoadedVersion, version: LoadedVersion): boolean {
    return version.status === ClientFinancialDisclosureStatus.CANCELLED &&
      version.sendRequestedAt !== null && version.sendRequestedAt.getTime() === attempt.sendRequestedAt?.getTime();
  }

  private assertSameSend(before: LoadedVersion, after: LoadedVersion): void {
    if (before.sendRequestedAt?.getTime() !== after.sendRequestedAt?.getTime()) {
      throw new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION');
    }
    const sealChange = this.sealChangeSince(before, after);
    if (sealChange) throw sealChange;
  }

  /**
   * Gönderilen anlık görüntü ile satırın mühür alanlarını (snapshot, alıcı, metin, özet) karşılaştırır; fark varsa
   * fırlatılacak hatayı DÖNDÜRÜR (fırlatmaz). Kabul kanıtı yazımı bunu kapı olarak DEĞİL, kanıtı işaretlemek için
   * kullanır; `assertSameSend` aynı karşılaştırmayı kapı olarak uygular.
   */
  private sealChangeSince(before: LoadedVersion, after: LoadedVersion): ClientFinancialDisclosurePublicationError | null {
    if (before.snapshotHash !== after.snapshotHash) {
      return new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_STALE_SNAPSHOT');
    }
    if (before.approvedRecipientEmail !== after.approvedRecipientEmail ||
        before.approvedRecipientPortalUserId !== after.approvedRecipientPortalUserId) {
      return new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_RECIPIENT_CHANGED');
    }
    if (before.notificationContent !== after.notificationContent || before.notificationContentHash !== after.notificationContentHash) {
      return new ClientFinancialDisclosurePublicationError('DISCLOSURE_PUBLICATION_CONTENT_HASH_MISMATCH');
    }
    return null;
  }

  private async writeAudit(
    tx: Prisma.TransactionClient,
    version: LoadedVersion,
    action: string,
    metadata: Record<string, string | number | boolean>,
    actor: { actorType: 'SYSTEM' } | { actorType: 'USER'; userId: string },
    values: { oldValues?: Record<string, string>; newValues?: Record<string, string> } = {},
  ): Promise<void> {
    if (actor.actorType === 'USER' && (typeof actor.userId !== 'string' || actor.userId.trim().length === 0)) {
      throw new ClientFinancialDisclosurePublicationAuthorizationError('DISCLOSURE_PUBLICATION_NOT_ELIGIBLE');
    }
    await tx.auditLog.create({
      data: {
        tenantId: version.tenantId,
        action,
        entityType: CLIENT_FINANCIAL_DISCLOSURE_AUDIT_ENTITY,
        entityId: version.id,
        actorType: actor.actorType,
        userId: actor.actorType === 'USER' ? actor.userId : null,
        decisionResult: 'ALLOWED',
        reasonCode: action,
        metadata: {
          disclosureId: version.disclosureId,
          version: version.version,
          ...metadata,
        } as unknown as Prisma.InputJsonValue,
        ...(values.oldValues ? { oldValues: values.oldValues } : {}),
        ...(values.newValues ? { newValues: values.newValues } : {}),
      },
    });
  }

  /**
   * F09 R03 PR-4 — müvekkile gösterilen gerekçenin (`correctionReason`) değişimi için denetim değerleri. Eski değer
   * yalnız GERÇEKTEN eziliyorsa (dolu ve farklı) yazılır; yeni değer boşsa hiçbir şey yazılmaz. Bu sütunlar ofis
   * yüzeylerine çıkmaz (zaman çizelgesi sorgusu onları okumaz; projeksiyon koruması da yasaklar).
   */
  private reasonChange(
    previous: string | null,
    next: string | null,
  ): { oldValues?: Record<string, string>; newValues?: Record<string, string> } {
    if (typeof next !== 'string' || next.length === 0) return {};
    return {
      ...(typeof previous === 'string' && previous.length > 0 && previous !== next ? { oldValues: { correctionReason: previous } } : {}),
      newValues: { correctionReason: next },
    };
  }

  private result(
    version: LoadedVersion,
    previousStatus: ClientFinancialDisclosureStatus,
    status: ClientFinancialDisclosureStatus,
    replayed: boolean,
  ): DisclosurePublicationTransitionResult {
    return {
      disclosureVersionId: version.id,
      previousStatus,
      status,
      replayed,
      ...(version.providerMessageId ? { providerMessageId: version.providerMessageId } : {}),
    };
  }

  /** Ham Prisma/provider hatası, SQLSTATE veya stack trace consumer'a ASLA sızdırılmaz. */
  private mapError(error: unknown): unknown {
    if (
      error instanceof ClientFinancialDisclosurePublicationError ||
      error instanceof ClientFinancialDisclosurePublicationAuthorizationError
    ) {
      return error;
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2025') {
        return new ClientFinancialDisclosurePublicationError(
          'DISCLOSURE_PUBLICATION_VERSION_NOT_FOUND',
        );
      }
      return new ClientFinancialDisclosurePublicationError(
        'DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION',
      );
    }
    return error;
  }
}
