import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  Optional,
} from "@nestjs/common";
import { Prisma, ServiceOccurrence, Tebligat } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { limited } from "@/common/f03-boundary";
import { DebtorService } from "../debtor/debtor.service";
import { addressFullText } from "../debtor/address-edit";
import { AuditService } from "../audit/audit.service";
import { COMPANY_NEXT_STEP, COMPANY_TK21_2_CLOSED } from "../debtor/address-legal-rules";
import { addressVerificationFields } from "../debtor/address-verification-basis";
import { ADDRESS_ORIGIN_SELECT, AddressJustificationInput, foreignSelectionAudit, justifyForeignAddress } from "../debtor/foreign-address-selection";
import { CARD_FOLLOWED, CARD_KEPT, correctionNote, DATE_REMOVED, DATE_UNKNOWN_NOTE, DELIVERY_STATUSES, lockServiceStatus, THIRD_PARTY_NOTE, writesDebtorCard } from "../debtor/service-status-history";
import { AWAITING_TK21_2_REVIEW, awaitsTk212Review, describeTk212Review, isCompanyTebligat, separateReviewOf, tk212Closed, tk212DecisionOf } from "../debtor/tk212-review";
import { isServed, legalServiceDayOf, NOT_CALCULATED, NOT_STOPPED, type Notice, noticeTerm, type ServiceTerm, withheldTermOf } from "../debtor/service-term";
import { addCalendarDays, calendarDay, showDay } from "../legal-deadline/execution-period";
import { type NoticeRecord, noticeRecordOf, withNoticeRecord } from "../legal-deadline/notice-record";
import { CALCULATION_VERSION, ServiceOccurrenceDeadlineCalculationService } from "../legal-deadline/service-occurrence-deadline-calculation.service";
import { serviceDateConflicts, type ServiceDateConflict } from "../debtor/service-date-conflict";
import { CHOOSE_DEBTOR, debtorLinkOf, isThirdPartyNotice, TO_DEBTOR_TYPES } from "../debtor/tebligat-debtor-link";
import { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { refreshServiceTerm, usableServiceDay } from "./service-term-refresh";
import { taskWarningNote, warnTasksOfServiceDate } from "../task/service-date-warning";
import { closeTk212ReviewTask, openTk212ReviewTask } from "./tk212-review-task";
import { correctedNotice, enteredDay, entersOwnDay, isoDay, occurrenceTypeOf, recordedDays, sameNoticeDay, serviceFactsOf } from "./service-date-correction";
import { foldField } from "@/common/address-hash.util";
import { hasAssignedLawyer, isAssignedLawyer } from "../debtor/assigned-lawyer";
import { ActingLawyerResolverService } from "../lawyer/acting-lawyer-resolver.service";
import { decideRecipient, isElectronic, isOneHeirNotice, NO_ASSIGNED_LAWYER, ONLY_ASSIGNED_LAWYER, recipientAudit, sameHeir, storedDecision, withDecision, withoutReview, type RecipientDecision } from "./recipient-decision";
import { UetsService } from "./uets.service"; // PR-S1: UETS/KEP teslim durumu sorgulama
import { CaseDebtorLifecycleGuardService } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service";
import { ServiceOccurrenceService } from "./service-occurrence/service-occurrence.service";
import { IdempotencyMode } from "./service-occurrence/service-occurrence.types";
import { ServiceOccurrenceServiceDateRole } from "@prisma/client"; // DEBTOR-OF01-HISTORY-P04-A1
import { ServiceOccurrenceRegimeCode } from "@prisma/client"; // DEBTOR-OF01-HISTORY-P04-A1-R1
import { ServiceCompletionMode } from "@prisma/client"; // DEBTOR-OF01-HISTORY-P04-A1-R2
import { SubstituteRecipientBasis as PrismaSubstituteRecipientBasis } from "@prisma/client"; // DEBTOR-OF01-HISTORY-P04-A1-R2
import { DomainEventIngestService } from "../icrabot/domain-event-ingest/domain-event-ingest.service";
import { DomainEvent } from "../icrabot/domain-event-ingest/domain-event-ingest.types";
import {
  CloseRecipientReviewDto,
  CorrectServiceDateDto,
  CreateTebligatDto,
  RecordPttResultDto,
  UpdateTebligatDto,
  TebligatAddressType,
  TebligatStatus,
  TebligatPttResult,
  TebligatNextAction,
  Tk21Type,
  Tk20CompletionMode,
  AddressPriorityCheck,
  TebligatSummary,
} from "./dto/tebligat.dto";

/** Kayıtlı muhtar / yapıştırma günü bu rejimin sonucunda da geçerli mi: önceki sonuç aynı rejimde ya da (TK 20 dışında) incelemede bekliyorsa. */
const carriesDays = (row: { status: string; tk21Type?: string | null }, regime: Tk21Type | undefined): boolean =>
  !!regime && row.status === "MUHTARLIGA_BIRAKILDI" && (row.tk21Type ? row.tk21Type === regime : regime !== Tk21Type.TK_20);

const REGIME_LABEL: Record<Tk21Type, string> = { TK_20: "TK 20", TK_21_1: "TK 21/1", TK_21_2: "TK 21/2" };

// PR-D5-b-1: TebligatStatus → CaseDebtor ServiceStatus eşleme (O-b). Tebligat=entegrasyon/evrak,
// CaseDebtor.serviceStatus=KANONİK canlı durum. Tek yönlü (Tebligat → CaseDebtor).
export const TEBLIGAT_TO_SERVICE_STATUS: Record<string, string> = {
  HAZIRLANDI: "READY",
  GONDERILDI: "SENT",
  TESLIM_EDILDI: "DELIVERED",
  IADE_GELDI: "RETURNED",
  MUHTARLIGA_BIRAKILDI: "MUHTAR",
  TEBLIG_EDILMIS_SAYILDI: "DELIVERED",
  IPTAL: "FAILED",
};
// O-c: ilk sürümde yalnız SONUÇ olayları senkronlanır (DELIVERED/RETURNED/MUHTAR).
export const SYNC_SERVICE_STATUSES = new Set(["DELIVERED", "RETURNED", "MUHTAR"]);
// PTT sonucu → ServiceReturnReason (istihbarat [C] MOVED/ADDRESS_NOT_FOUND tetiği için).
export const PTT_RESULT_TO_RETURN_REASON: Record<string, string> = {
  TASINMIS: "MOVED",
  ADRESTE_BULUNAMADI: "ADDRESS_NOT_FOUND",
  ADRES_YETERSIZ: "ADDRESS_NOT_FOUND",
  BINA_YIKILMIS: "ADDRESS_NOT_FOUND",
  ADRES_KAPALI: "ADDRESS_NOT_FOUND",
  TANIMIYOR: "OTHER",
  VEFAT: "DECEASED",
};

// PR-S1: UETS/KEP teslim durumu (UetsDeliveryStatus) → TebligatStatus eşleme.
// Yalnız TERMİNAL sonuçlar eşlenir; ara durumlar (GONDERILDI/OKUNAMADI) → undefined = no-op
// (durum değiştirilmez, senkron tetiklenmez). TESLIM_EDILDI → DELIVERED (sync set'inde),
// HATA → IPTAL/FAILED (sync set'i DIŞINDA, CaseDebtor'a yansımaz = güvenli).
export const ELECTRONIC_DELIVERY_TO_TEBLIGAT_STATUS: Record<string, TebligatStatus> = {
  TESLIM_EDILDI: TebligatStatus.TESLIM_EDILDI,
  HATA: TebligatStatus.IPTAL,
};

const RESULT_ENTERED = "Posta sonucu girilmiş tebligatın durumu ve teslim tarihi buradan değiştirilemez. Düzeltmek için posta sonucunu yeniden girin.";
const RESULT_ONLY = "Tebliğ sonucu ve günü buradan yazılmaz. Evrakın posta sonucunu, elektronik ya da ilanen tebliğde tebliğ gününü girin.";
const RESULT_STATUSES: readonly string[] = ["TESLIM_EDILDI", "MUHTARLIGA_BIRAKILDI", "TEBLIG_EDILMIS_SAYILDI", "IADE_GELDI"];

const ONE_HEIR = "Sonuç yalnız bu mirasçı içindir; borçlu kartındaki tebliğ durumu değişmedi."; // soru 26/A
const THIRD_PARTY = "Evrakın muhatabı üçüncü kişidir; borçlu kartındaki tebliğ durumu değişmedi.";
/** Sonucu borçlu kartına geçmeyen evrakta (writesDebtorCard) kullanıcıya söylenen neden. */
const cardKeptReason = (row: Parameters<typeof writesDebtorCard>[0]) => (isOneHeirNotice(row) ? ONE_HEIR : writesDebtorCard(row) ? "" : THIRD_PARTY);

@Injectable()
export class TebligatService {
  private readonly logger = new Logger(TebligatService.name);

  constructor(
    private prisma: PrismaService,
    private debtorService: DebtorService, // PR-D5-b-1: CaseDebtor senkronu
    private uetsService: UetsService, // PR-S1: UETS/KEP teslim durumu
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
    private serviceOccurrenceService: ServiceOccurrenceService, // DEBTOR-OF01-HISTORY-P03
    private domainEventIngestService: DomainEventIngestService, // DEBTOR-OF01-HISTORY-P03
    @Optional() private readonly audit?: AuditService, // yoksa borçluya ait sayılmayan adrese tebligat yazılamaz (R06b S21 K6)
    @Optional() private readonly legalPeriods?: LegalPeriodCalculationService, // yoksa süre "hesaplanamadı" diye söylenir (R06b S21 K7)
    @Optional() private readonly deadlines?: ServiceOccurrenceDeadlineCalculationService, // kayıtlı süreyi sonuçla aynı işlemde geçersiz kılar / yeniler (soru 71)
    @Optional() private readonly actingLawyer?: ActingLawyerResolverService, // yoksa muhatap kararı yazılamaz (soru 26/A)
  ) {}

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatService.findById() → GET /tebligat/:id (tebligat detay geçmişi)
  /// - TebligatService.findByCaseId() → GET /tebligat/case/:caseId (dosya tebligat geçmişi)
  /// - TebligatService.findByCaseDebtorId() → GET /tebligat/case-debtor/:caseDebtorId (borçlu tebligat geçmişi)
  /// - TebligatService.getPendingActions() → GET /tebligat/pending-actions (bekleyen tebligat aksiyonları)
  /// </remarks>
  private async withCaseDebtorLifecycleMetadata<T extends { caseDebtorId?: string | null }>(
    tenantId: string,
    records: T[],
  ): Promise<Array<T & {
    caseDebtorLifecycleStatus?: "ACTIVE" | "PASSIVE";
    caseDebtorLifecycleLabel?: string;
  }>> {
    const caseDebtorIds = Array.from(
      new Set(
        records
          .map((record) => record.caseDebtorId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    );

    if (caseDebtorIds.length === 0) {
      return records;
    }

    const caseDebtorDelegate = (this.prisma as any).caseDebtor;
    if (!caseDebtorDelegate?.findMany) {
      return records;
    }

    const caseDebtors = await caseDebtorDelegate.findMany({
      where: { id: { in: caseDebtorIds }, case: { tenantId } },
      select: { id: true, lifecycleStatus: true },
    });
    const lifecycleById = new Map<string, "ACTIVE" | "PASSIVE">(
      caseDebtors.map((cd: any) => [cd.id, cd.lifecycleStatus]),
    );

    return records.map((record) => {
      const lifecycleStatus = record.caseDebtorId
        ? lifecycleById.get(record.caseDebtorId)
        : undefined;
      return {
        ...record,
        caseDebtorLifecycleStatus: lifecycleStatus,
        caseDebtorLifecycleLabel: lifecycleStatus,
      };
    });
  }

  /**
   * Liste satırına `tk21_2ReviewRequired` ekler: posta sonucu "TK 21/2 uygulanamaz" kararıyla çelişiyor, ekran sonucu yeniden girdirir.
   * İki hâl: rejim karar yüzünden hiç yazılmadı, ya da rejim yazıldıktan sonra bu karar verildi. İkincisi kararı okur; özel hukuk tüzel
   * kişisine eskiden yazılmış TK 21/2 sonucu da işaretlenir, kaydı değişmez (soru 25/B). Kısıtlı profil kararı okuyamaz ve posta sonucu da
   * yazamaz, orada yalnız birincisi işaretlenir. İşaretli satır inceleme nedenini, öteki satır tebliğ gününü ve süresini (`serviceTerm`)
   * taşır; günü düzeltilmiş evrakta eski ve yeni değerler `serviceDateCorrections` içindedir.
   */
  private async withTk212Review<T extends object>(tenantId: string, rows: T[]) {
    return Promise.all(rows.map(async (row) => {
      const tebligat = row as unknown as Tebligat;
      const awaiting = awaitsTk212Review(tebligat);
      const contradicted = !limited && tebligat.status === "MUHTARLIGA_BIRAKILDI" && tebligat.tk21Type === "TK_21_2" && !noticeRecordOf(tebligat.metadata).irregular;
      const required = awaiting || (contradicted && !!(await tk212Closed(this.prisma, tenantId, tebligat)));
      // Muhatap ve gerekçeyle kapatılabilen inceleme (soru 26/A): yalnız tereke / kamu kurumu borçlusunun evrakı.
      const separate = awaiting && !limited ? await separateReviewOf(this.prisma, tenantId, tebligat) : null;
      return {
        ...row,
        recipientReviewOpen: !!separate && !separate.mixed,
        tk21_2ReviewRequired: required,
        tk21_2Review: required ? await describeTk212Review(this.prisma, tenantId, tebligat) : undefined,
        serviceTerm: required ? undefined : (await noticeTerm(this.prisma, this.legalPeriods, tenantId, tebligat)) ?? undefined,
        serviceDateCorrections: noticeRecordOf(tebligat.metadata).corrections,
      };
    }));
  }

  /** Borçlu kartındaki tebliğ günü bu tebligatın gününden farklıysa satıra uyarıyı ekler; kayıtlar değişmez. Yalnız liste okumaları çağırır. */
  private async withServiceDateConflict<T extends { id: string; caseDebtorId?: string | null }>(
    tenantId: string, rows: T[],
  ): Promise<Array<T & { serviceDateConflict?: ServiceDateConflict }>> {
    const ids = [...new Set(rows.map((row) => row.caseDebtorId).filter((id): id is string => !!id))];
    if (!ids.length) return rows;
    const cards = await this.prisma.caseDebtor?.findMany({ where: { id: { in: ids }, case: { tenantId } }, select: { id: true, serviceStatus: true, deliveredAt: true } });
    const conflicts = await serviceDateConflicts(this.prisma, tenantId, cards ?? []);
    return rows.map((row) => {
      const conflict = row.caseDebtorId ? conflicts.get(row.caseDebtorId) : undefined;
      return conflict?.tebligatId === row.id ? { ...row, serviceDateConflict: conflict } : row;
    });
  }

  // ==================== CRUD İŞLEMLERİ ====================

  /**
   * Yeni tebligat oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.create() → POST /tebligat (tebligat oluşturma)
  /// </remarks>
  async create(tenantId: string, dto: CreateTebligatDto, actorUserId?: string) {
    // Dosya kontrolü
    const caseData = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const decided = [dto.recipientHeirId, dto.recipientReason, dto.electronicNotPossibleReason].some((value) => value !== undefined)
      ? await this.decideRecipientForNew(tenantId, dto, actorUserId)
      : undefined;

    await this.validateCreateCaseDebtorAddress(
      tenantId,
      dto.caseId,
      dto.tebligatType,
      decided?.caseDebtorId ?? dto.caseDebtorId,
      dto.addressId,
      !!decided
    );
    // Ekran borçlu göndermediyse ve evrakın muhatabı borçluysa bağ, tek etkin borçluyla kurulur; birden çoksa seçim istenir (R06b S21 K7).
    const caseDebtorId = decided?.caseDebtorId ?? dto.caseDebtorId ?? (await this.soleActiveDebtor(tenantId, dto.caseId, dto.tebligatType));

    // Adres öncelik kontrolü
    const priorityCheck = await this.checkAddressPriority(
      tenantId,
      dto.caseId,
      caseDebtorId,
      dto.addressType,
      decided?.decision.kind === "ESTATE" ? decided.decision : undefined
    );
    // Kamu kurumunun elektronik adresi TK 10 sırasına girmez: elektronik tebligat esastır (soru 26/A).
    const electronicToInstitution = decided?.decision.kind === "PUBLIC_INSTITUTION" && isElectronic(dto.channel);

    if (!electronicToInstitution && priorityCheck.mustUseBilinen && dto.addressType !== TebligatAddressType.BILINEN) {
      throw new BadRequestException(
        "Önce bilinen adrese tebligat çıkarılmalıdır. " + priorityCheck.message
      );
    }

    return this.createToAddress(tenantId, dto, actorUserId, {
      tenantId,
      caseId: dto.caseId,
      caseDebtorId,
      tebligatType: dto.tebligatType,
      addressType: dto.addressType,
      addressId: dto.addressId,
      addressText: dto.addressText,
      city: dto.city,
      district: dto.district,
      recipientName: decided?.decision.recipientName ?? dto.recipientName,
      recipientTcVkn: decided?.decision.kind === "ESTATE" ? decided.tckn : dto.recipientTcVkn,
      channel: dto.channel,
      status: TebligatStatus.HAZIRLANDI,
      notes: dto.notes,
    }, decided?.decision);
  }

  // ==================== MUHATAP KARARI (owner kararı 27.12.2026, soru 26/A) ====================

  private async assertAssignedLawyer(db: Prisma.TransactionClient, tenantId: string, caseId: string, userId: string | undefined): Promise<string> {
    if (!userId || limited || !(await isAssignedLawyer(db, this.actingLawyer, tenantId, userId, { id: caseId }))) {
      throw new ForbiddenException(limited || (await hasAssignedLawyer(db, tenantId, caseId)) ? ONLY_ASSIGNED_LAWYER : NO_ASSIGNED_LAWYER);
    }
    return userId;
  }

  /** Tereke / kamu kurumu borçlusuna yeni evrakın muhatap kararı. Öteki borçluda karar alanları kabul edilmez. */
  private async decideRecipientForNew(tenantId: string, dto: CreateTebligatDto, actorUserId?: string) {
    const caseDebtorId = dto.caseDebtorId ?? (await this.soleActiveDebtor(tenantId, dto.caseId, dto.tebligatType));
    const link = caseDebtorId ? await this.prisma.caseDebtor.findFirst({ where: { id: caseDebtorId, caseId: dto.caseId, case: { tenantId } }, select: { id: true, debtorId: true } }) : null;
    const separate = link && (await separateReviewOf(this.prisma, tenantId, { caseId: dto.caseId, tebligatType: dto.tebligatType, caseDebtorId: link.id }));
    if (!link || !separate || isThirdPartyNotice(dto.tebligatType)) throw new BadRequestException("Muhatap kararı yalnız tereke ya da kamu kurumu borçlusunun tebligatında yazılır.");
    const userId = await this.assertAssignedLawyer(this.prisma as unknown as Prisma.TransactionClient, tenantId, dto.caseId, actorUserId);
    const given = { ...dto, reason: dto.recipientReason };
    const { decision, tckn } = await decideRecipient(this.prisma, { kind: separate.type, debtorId: link.debtorId, channel: dto.channel }, given, userId);
    if (separate.type === "ESTATE" && dto.addressId) throw new BadRequestException("Mirasçıya çıkan tebligat terekenin adres kaydına bağlanmaz; mirasçının adresini yazın.");
    if (separate.type === "PUBLIC_INSTITUTION" && isElectronic(dto.channel) && dto.addressType !== TebligatAddressType.KEP) {
      throw new BadRequestException("Elektronik tebligatta kurumun elektronik tebligat adresini yazın.");
    }
    return { decision, tckn, caseDebtorId: link.id };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.getRecipientOptions() → GET /tebligat/recipient-options/:caseId (yeni tebligat ve inceleme formu)
  /// </remarks>
  async getRecipientOptions(tenantId: string, caseId: string, userId: string, caseDebtorId?: string) {
    const none = { kind: null, canDecide: false, caseDebtorId: null, heirs: [] };
    const links = await this.prisma.caseDebtor.findMany({
      where: { caseId, case: { tenantId }, ...(caseDebtorId ? { id: caseDebtorId } : { lifecycleStatus: "ACTIVE" }) },
      select: { id: true, debtorId: true, debtor: { select: { type: true } } },
      take: 2,
    });
    const [link] = links;
    const kind = link?.debtor.type;
    if (links.length !== 1 || (kind !== "ESTATE" && kind !== "PUBLIC_INSTITUTION")) return none;
    const canDecide = !limited && (await isAssignedLawyer(this.prisma as unknown as Prisma.TransactionClient, this.actingLawyer, tenantId, userId, { id: caseId }));
    const heirs = canDecide && kind === "ESTATE" ? await this.prisma.estateHeir.findMany({ where: { debtorId: link.debtorId }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }) : [];
    return {
      kind, canDecide, caseDebtorId: link.id,
      heirs: heirs.map(({ id, name, address, district, city }) => ({ id, name, addressText: [address, district, city].filter(Boolean).join(" "), city })),
    };
  }

  /**
   * Muhtara bırakılıp incelemede bekleyen tereke / kamu kurumu evrakında görevli avukat muhatabı ve gerekçesini yazar; inceleme ve görevi
   * kapanır. Tebliğ rejimi, tarihi, süre ve borçlu kartı DEĞİŞMEZ. Yeni posta sonucu girilirse inceleme yeniden açılır.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.closeRecipientReview() → POST /tebligat/:id/recipient-review
  /// </remarks>
  async closeRecipientReview(tenantId: string, id: string, dto: CloseRecipientReviewDto, actorUserId: string) {
    const stored: Tebligat = await this.findById(tenantId, id);
    const separate = await separateReviewOf(this.prisma, tenantId, stored);
    if (!separate) throw new BadRequestException("Bu yol yalnız tereke ya da kamu kurumu borçlusunun tebligatında kullanılır.");
    const link = separate.mixed ? null : await debtorLinkOf(this.prisma, tenantId, stored);
    if (!link) throw new BadRequestException("Tebligatın hangi borçluya çıkarıldığı kayıtlı değil. Önce posta sonucunu borçlusunu seçerek yeniden girin.");
    if (!this.audit) throw new Error("Muhatap kararı kayda geçirilemiyor");
    const { audit } = this;
    const tebligat = await this.prisma.$transaction(async (tx) => {
      const userId = await this.assertAssignedLawyer(tx, tenantId, stored.caseId, actorUserId);
      await tx.$queryRaw`SELECT "id" FROM "Tebligat" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
      const current = await tx.tebligat.findFirstOrThrow({ where: { id, tenantId } });
      if (!awaitsTk212Review(current)) throw new ConflictException("Bu tebligatta bekleyen inceleme yok. Listeyi yenileyip güncel duruma bakın.");
      const earlier = storedDecision(current.metadata, "recipientDecision");
      const { decision } = await decideRecipient(tx, { kind: separate.type, debtorId: link.debtorId, channel: current.channel, earlier }, dto, userId);
      const updated = await tx.tebligat.update({ where: { id }, data: { metadata: withDecision(current.metadata, "recipientReview", decision) } });
      await closeTk212ReviewTask(tx, tenantId, id, userId);
      await audit.logInTransaction(tx, recipientAudit("TEBLIGAT_RECIPIENT_REVIEW_CLOSED", tenantId, id, decision));
      return updated;
    });
    return { tebligat, message: "Muhatap ve gerekçe kaydedildi, inceleme kapandı. Tebliğ tarihi yazılmadı ve süre bu kararla başlamadı; süreyi ayrıca izleyin." };
  }

  /**
   * Tebligat satırını yazar (iki oluşturma yolunun ortak yeri). Bağlı adres ya da metni aynı olan kayıtlı adres borçluya ait sayılmıyorsa
   * gerekçe ve dayanak ister, aynı işlemde kayda geçirir (R06b S21 K6). Metin borçlunun kendi adresiyle de aynıysa metin için istenmez.
   * Evrak yazılan metne gittiği için bağlı adres kendisinin olsa da metin ayrıca aranır. Borçlusu yazılmamış evrakta dosyanın etkin
   * borçlularının adreslerine bakılır; 89 ihbarnamesinin muhatabı borçlu olmadığı için orada bu soru sorulmaz.
   */
  private async createToAddress(
    tenantId: string, given: AddressJustificationInput, actorUserId: string | undefined, input: Prisma.TebligatUncheckedCreateInput, decision?: RecipientDecision,
  ): Promise<Tebligat> {
    const data = decision ? { ...input, metadata: withDecision(undefined, "recipientDecision", decision) } : input;
    const links =
      !data.caseDebtorId && isThirdPartyNotice(data.tebligatType)
        ? []
        : await this.prisma.caseDebtor.findMany({
            where: { case: { tenantId }, ...(data.caseDebtorId ? { id: data.caseDebtorId } : { caseId: data.caseId, lifecycleStatus: "ACTIVE" }) },
            select: { debtorId: true },
          });
    const addresses = links.length
      ? await this.prisma.debtorAddress.findMany({ where: { debtorId: { in: links.map((link) => link.debtorId) } }, select: { id: true, street: true, district: true, city: true, ...ADDRESS_ORIGIN_SELECT } })
      : [];
    const isForeign = (row: (typeof addresses)[number]) => !!addressVerificationFields(row).responseOrigin;
    const written = addresses.filter((row) => foldField(addressFullText(row)) === foldField(data.addressText));
    const bound = addresses.find((row) => row.id === data.addressId);
    const foreign = justifyForeignAddress(bound && isForeign(bound) ? bound : written.every(isForeign) ? written[0] : undefined, given);
    if (!foreign && !decision) return this.prisma.tebligat.create({ data });
    if (!this.audit) throw new Error("Gerekçe kayda geçirilemiyor");
    const { audit } = this;
    return this.prisma.$transaction(async (tx) => {
      const tebligat = await tx.tebligat.create({ data });
      if (foreign) await audit.logInTransaction(tx, foreignSelectionAudit(tenantId, "TEBLIGAT", tebligat.id, actorUserId, foreign));
      if (decision) await audit.logInTransaction(tx, recipientAudit("TEBLIGAT_RECIPIENT_DECIDED", tenantId, tebligat.id, decision));
      return tebligat;
    });
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatService.create() → tebligat oluşturma öncesi CaseDebtor ve adres sahiplik kontrolü
  /// </remarks>
  private async validateCreateCaseDebtorAddress(
    tenantId: string,
    caseId: string,
    tebligatType: string,
    caseDebtorId?: string | null,
    addressId?: string | null,
    recipientDecided = false // muhatap kararı yazıldı: ayrı inceleme bu istekle yapıldı (soru 26/A)
  ) {
    const hasCaseDebtorId = caseDebtorId !== undefined && caseDebtorId !== null;
    const hasAddressId = addressId !== undefined && addressId !== null;

    if (!hasCaseDebtorId && !hasAddressId) {
      return this.assertNoSeparateReview(tenantId, { caseId, tebligatType });
    }

    if (hasAddressId && !hasCaseDebtorId) {
      throw new BadRequestException("Adres bağlantısı için borçlu bağlantısı zorunludur");
    }

    let caseDebtor: {
      id: string;
      caseId: string;
      debtorId: string;
      case?: { tenantId: string } | null;
    } | null = null;

    if (hasCaseDebtorId) {
      if (caseDebtorId.trim() === "") {
        throw new BadRequestException("Tebligat borçlu bağlantısı geçersiz");
      }

      try {
        caseDebtor =
          await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(
            tenantId,
            caseDebtorId,
            { expectedCaseId: caseId }
          );
      } catch (error) {
        if (error instanceof NotFoundException) {
          throw new BadRequestException("Tebligat borçlu bağlantısı geçersiz");
        }
        throw error;
      }

      if (!recipientDecided) await this.assertNoSeparateReview(tenantId, { caseId, tebligatType, caseDebtorId: caseDebtor.id });
    }

    if (!hasAddressId) {
      return;
    }

    if (addressId.trim() === "") {
      throw new BadRequestException("Tebligat adres bağlantısı geçersiz");
    }

    const debtorAddress = await (this.prisma as any).debtorAddress.findUnique({
      where: { id: addressId },
      select: {
        id: true,
        debtorId: true,
      },
    });

    if (!debtorAddress) {
      throw new BadRequestException("Tebligat adres bağlantısı geçersiz");
    }

    if (debtorAddress.debtorId !== caseDebtor?.debtorId) {
      throw new BadRequestException("Tebligat adres bağlantısı bu borçluya ait değil");
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatService.validateCreateCaseDebtorAddress() → POST /tebligat (DBND-D3A tereke; R06b S21 K8 kamu kurumu ve borçlu bağı olmayan istek)
  /// - TebligatService.createMernisTebligat() → POST /tebligat/:id/create-mernis
  /// </remarks>
  private async assertNoSeparateReview(tenantId: string, tebligat: { caseId: string; tebligatType: string; caseDebtorId?: string | null }): Promise<void> {
    const review = await separateReviewOf(this.prisma, tenantId, tebligat);
    if (!review) return;
    throw new BadRequestException(
      review.mixed
        ? "Dosyada tereke ya da kamu kurumu borçlu var. Tebligatın hangi borçluya çıkarılacağını seçin."
        : `${review.to} tebligat buradan oluşturulamaz; ayrı inceleme gerekir. Muhatabı ve tebligat yolunu görevli avukat belirlesin.`
    );
  }

  /** Muhatabı borçlu olan evrakta dosyanın tek etkin borçlusu. Birden çoksa seçim istenir; öteki evrakta bağ kurulmaz. */
  private async soleActiveDebtor(tenantId: string, caseId: string, tebligatType: string): Promise<string | undefined> {
    if (!TO_DEBTOR_TYPES.includes(tebligatType)) return undefined;
    const links = await this.prisma.caseDebtor.findMany({ where: { caseId, case: { tenantId }, lifecycleStatus: "ACTIVE" }, select: { id: true }, take: 2 });
    if (links.length > 1) throw new BadRequestException(CHOOSE_DEBTOR);
    return links[0]?.id;
  }

  /**
   * Kayıtlı tebligatın dosya borçlusu: kayıtlı bağ, yoksa kullanıcının seçtiği, o da yoksa kendiliğinden belli olan (debtorLinkOf). Kayıtlı bağ
   * değiştirilemez; seçilen borçlu tebligatın dosyasında olmalıdır.
   */
  private async debtorOf(tenantId: string, tebligat: Pick<Tebligat, "caseId" | "caseDebtorId" | "tebligatType">, chosen?: string | null): Promise<string | null> {
    if (!chosen || chosen === tebligat.caseDebtorId) return tebligat.caseDebtorId ?? (await debtorLinkOf(this.prisma, tenantId, tebligat))?.id ?? null;
    if (tebligat.caseDebtorId) throw new BadRequestException("Tebligat dosyadaki başka bir borçluya bağlı; borçlusu buradan değiştirilemez.");
    const link = typeof chosen === "string" && (await this.prisma.caseDebtor.findFirst({ where: { id: chosen, caseId: tebligat.caseId, case: { tenantId } }, select: { id: true } }));
    if (!link) throw new BadRequestException("Tebligat borçlu bağlantısı geçersiz");
    return link.id;
  }

  /**
   * Tebligat getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.findById() → GET /tebligat/:id (tebligat detayı)
  /// </remarks>
  async findById(tenantId: string, id: string) {
    const tebligat = await (this.prisma as any).tebligat.findFirst({
      where: { id, tenantId },
      include: {
        case: {
          select: { id: true, fileNumber: true, executionFileNumber: true },
        },
      },
    });

    if (!tebligat) {
      throw new NotFoundException("Tebligat bulunamadı");
    }

    const [withLifecycle] = await this.withCaseDebtorLifecycleMetadata(tenantId, [tebligat]);
    return withLifecycle;
  }

  /**
   * Dosya için tebligatları getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.findByCaseId() → GET /tebligat/case/:caseId (dosya tebligat geçmişi)
  /// </remarks>
  async findByCaseId(tenantId: string, caseId: string) {
    const tebligatlar = await (this.prisma as any).tebligat.findMany({
      where: { tenantId, caseId },
      orderBy: { createdAt: "desc" },
    });

    return this.withTk212Review(tenantId, await this.withCaseDebtorLifecycleMetadata(tenantId, await this.withServiceDateConflict(tenantId, tebligatlar)));
  }

  /**
   * Borçlu için tebligatları getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.findByCaseDebtorId() → GET /tebligat/case-debtor/:caseDebtorId (borçlu tebligat geçmişi)
  /// </remarks>
  /// `caseFilter` (F02 P3): yalnız bayrak açıkken denetleyiciden gelir — satırın DOSYASI bu süzgece uymalı. Yoksa davranış aynı.
  async findByCaseDebtorId(tenantId: string, caseDebtorId: string, caseFilter?: Prisma.CaseWhereInput) {
    const tebligatlar = await (this.prisma as any).tebligat.findMany({
      where: { tenantId, caseDebtorId, ...(caseFilter ? { case: caseFilter } : {}) },
      orderBy: { createdAt: "desc" },
    });

    return this.withTk212Review(tenantId, await this.withCaseDebtorLifecycleMetadata(tenantId, await this.withServiceDateConflict(tenantId, tebligatlar)));
  }

  /**
   * Tebligat güncelle
   *
   * P1-I13 (R02-A, owner "NO-NEW-WORK-FOR-PASSIVE" kararının ikizi: burada
   * "GENERIC-UPDATE-DENIED-FOR-PASSIVE"): bu metod caller'ın status dahil
   * HERHANGİ bir alanı serbestçe yazdığı genel/geniş bir düzeltme yüzeyidir —
   * markAsSent/recordPttResult/recordElectronicResult gibi dar, tek yönlü
   * bir "harici sonucu kaydet" operasyonu DEĞİLDİR. PASSIVE CaseDebtor'a bağlı
   * bir tebligatı bu genel yüzeyden değiştirmek reddedilir; geç gelen dış
   * sonuçlar zaten markAsSent/recordPttResult/recordElectronicResult üzerinden
   * (guard'sız, ratified late-result kanalları) kaydedilebilir.
   *
   * R06d: sonucu girilmiş tebligatın durumu ve teslim tarihi buradan değişmez; değişirse sonuç inceleme listesinden düşer ya da borçluya
   * yazılan tebliğle çelişir. Düzeltme posta sonucu yeniden girilerek yapılır. Not, barkod ve gönderim tarihi düzenlenebilir.
   */
  async update(tenantId: string, id: string, dto: UpdateTebligatDto, actorUserId?: string) {
    const tebligat = await this.findById(tenantId, id);

    if (tebligat.caseDebtorId) {
      await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(
        tenantId,
        tebligat.caseDebtorId,
        { expectedCaseId: tebligat.caseId }
      );
    }

    const deliveredAt = dto.deliveredAt ? new Date(dto.deliveredAt) : undefined;
    const hasResult = !!(tebligat.pttResult || tebligat.deliveredAt || tebligat.tk21Type);
    const changesResult = (!!dto.status && dto.status !== tebligat.status) || (!!deliveredAt && deliveredAt.getTime() !== tebligat.deliveredAt?.getTime());
    if (hasResult && changesResult) throw new ConflictException(RESULT_ENTERED);
    if (deliveredAt || (dto.status !== tebligat.status && RESULT_STATUSES.includes(dto.status ?? ""))) throw new ConflictException(RESULT_ONLY);

    const write = (db: Prisma.TransactionClient) => this.updateIfStill(
      db,
      { id, ...(changesResult && { pttResult: null, deliveredAt: null, tk21Type: null }) },
      {
        status: changesResult ? dto.status : undefined,
        sentAt: dto.sentAt ? new Date(dto.sentAt) : undefined,
        notes: dto.notes,
        barcodeNo: dto.barcodeNo,
      },
      RESULT_ENTERED,
    );
    if (limited || !dto.sentAt || !isServed(tebligat)) return write(this.prisma);
    // Gönderim günü tebliğ gününden sonraya düşerse kayıtlı süre kalmaz.
    return this.prisma.$transaction(async (tx) => {
      // Önceki gün kilitli satırdan okunur: aynı anda yazılan posta sonucu ya da düzeltme gözden kaçmaz
      await tx.$queryRaw`SELECT "id" FROM "Tebligat" WHERE "id" = ${id} FOR NO KEY UPDATE`;
      const { day: previousDay } = await usableServiceDay(tx, tenantId, await tx.tebligat.findFirstOrThrow({ where: { id, tenantId } }));
      const updated = await write(tx);
      await refreshServiceTerm(tx, { periods: this.legalPeriods, deadlines: this.deadlines }, tenantId, updated, actorUserId ? { previousDay, actorUserId } : undefined);
      return updated;
    });
  }

  /** Koşulu yazma anında arar: okumayla yazma arasında başka istek satırı değiştirdiyse hiçbir şey yazılmaz. */
  private async updateIfStill(db: Prisma.TransactionClient, where: Prisma.TebligatWhereUniqueInput, data: Prisma.TebligatUncheckedUpdateInput, refusal: string): Promise<Tebligat> {
    try {
      return await db.tebligat.update({ where, data });
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "P2025") throw new ConflictException(refusal);
      throw error;
    }
  }

  /**
   * Tebligatı gönderildi olarak işaretle
   *
   * P1-I13 (R02-A "ACCEPT-AS-HISTORICAL-EVIDENCE"): bilinçli olarak guard'sız
   * bırakılır — update()'in aksine caller keyfi bir status değeri VEREMEZ;
   * bu metod her zaman yalnız status=GONDERILDI (hardcoded) + sentAt + barcodeNo
   * yazar. Yapısal olarak dar/tek yönlü bir "gönderildi bilgisini kaydet"
   * işlemidir — recordPttResult/recordElectronicResult ile aynı sınıfta.
   *
   * R06d: yalnız HAZIRLANDI durumunda işler; gönderilmiş, sonucu girilmiş ya da iptal edilmiş tebligatı "gönderildi"ye döndürmez.
   */
  async markAsSent(tenantId: string, id: string, barcodeNo?: string) {
    await this.findById(tenantId, id);

    return this.updateIfStill(
      this.prisma,
      { id, status: TebligatStatus.HAZIRLANDI },
      { status: TebligatStatus.GONDERILDI, sentAt: new Date(), barcodeNo },
      "Yalnız hazırlanmış tebligat gönderildi olarak işaretlenir. Listeyi yenileyip güncel duruma bakın.",
    );
  }

  // ==================== PTT SONUCU İŞLEME ====================

  /**
   * PTT sonucunu kaydet ve sonraki adımı belirle
   */
  async recordPttResult(tenantId: string, id: string, input: RecordPttResultDto, actorUserId: string) {
    const stored = await this.findById(tenantId, id);
    if (entersOwnDay(stored.channel)) {
      throw new BadRequestException("Elektronik ya da ilanen tebligata posta sonucu girilmez; tebliğ gününü evraktaki tebliğ günü alanından yazın.");
    }
    const dto = this.withEnteredDays(input);
    // Eski ekranın açtığı bağsız tebligat, borçlusu belliyse ya da seçildiyse bu sonuçla birlikte borçluya bağlanır (R06b S21 K7).
    const caseDebtorId = await this.debtorOf(tenantId, stored, dto.caseDebtorId);
    const tebligat = { ...stored, caseDebtorId };

    const updateData: any = {
      ...(caseDebtorId && !stored.caseDebtorId && { caseDebtorId }),
      pttResult: dto.pttResult,
      // Girilmemiş tarih bugünün tarihiyle doldurulmaz: aynı sonucun kayıtlı tarihi kalır, yoksa boştur (Sırada maddesi, soru 57).
      pttResultDate: dto.pttResultDate ? new Date(dto.pttResultDate) : tebligat.pttResult === dto.pttResult ? tebligat.pttResultDate ?? null : null,
      pttResultNote: dto.pttResultNote,
      barcodeNo: dto.barcodeNo || tebligat.barcodeNo,
    };

    // PTT sonucuna göre durum ve sonraki adım belirle
    const action = this.determinePttResultAction(tebligat, dto);
    const {
      status,
      tk21Type,
      tebligSayilmaDate,
      serviceRegimeCode,
      serviceCompletionMode,
      substituteRecipientBasis,
      serviceOccurredOnOverride,
    } = action;
    // Önceki girişin muhtar ve yapıştırma günü yalnız aynı rejimin sonucunda kalır; başka rejimin günü yeni sonuca geçmez (soru 57).
    const staleDays = carriesDays(stored, tk21Type) ? {} : { ...(stored.muhtarlikDate && { muhtarlikDate: null }), ...(stored.ilanDate && { ilanDate: null }) };
    Object.assign(tebligat, staleDays);
    Object.assign(updateData, staleDays);

    // Özel hukuk tüzel kişisinde MERNİS / TK 21/2 yolu önerilmez; satır, yolu avukatın belirleyeceği işler arasında bekler (soru 25/B).
    const company = action.nextAction === TebligatNextAction.MERNIS_TEBLIGAT && (await isCompanyTebligat(this.prisma, tenantId, tebligat));
    const nextAction = company ? TebligatNextAction.ILANEN_TEBLIGAT : action.nextAction;

    // TK 21/2 rejimi ve tebliğ sayılma tarihi yalnız "uygulanabilir" kararı ve girilmiş ihbar tarihi varken kesin yazılır; yoksa yalnız olgu
    // kaydedilir, sonuç insan incelemesine düşer (R06b S21 K7). İhbar tarihi önceki girişte yazılmış olabilir.
    // TK 21/1 ve 21/2 kapıya yapıştırma günü olmadan yazılmaz; muhtara bırakma ya da posta sonucu günü onun yerine geçmez (soru 57).
    // Tereke / kamu kurumu borçlusunda karar bulunsa da rejim (TK 21/1 ve TK 20 dahil) yazılmaz ve sonraki adım önerilmez (R06b S21 K8).
    const suggestsPath = !!tk21Type || nextAction === TebligatNextAction.MERNIS_TEBLIGAT || nextAction === TebligatNextAction.ILANEN_TEBLIGAT;
    const separate = suggestsPath ? await separateReviewOf(this.prisma, tenantId, tebligat) : null;
    const reviewRequired =
      !!tk21Type &&
      (!!separate ||
        !tebligSayilmaDate ||
        (tk21Type === Tk21Type.TK_21_2 && (await tk212DecisionOf(this.prisma, tenantId, tebligat)) !== "APPLICABLE"));
    // Önceki girişin yazdığı rejim (21/1, 21/2, TK 20) ve tebliğ günü, sonuç incelemeye düşünce ya da başka bir sonuç girilince kalmaz.
    const dropsRegimeFrom = (previous: Tk21Type | null | undefined) => reviewRequired || (!!previous && previous !== tk21Type);

    updateData.status = status;
    updateData.nextAction = reviewRequired ? null : nextAction;
    if (reviewRequired && !dto.pttResultDate) updateData.pttResultDate = tebligat.pttResultDate ?? null; // önce girilmiş posta tarihi kaybolmaz

    if (tk21Type && !reviewRequired) {
      updateData.tk21Type = tk21Type;
    }

    if (dto.muhtarlikDate) {
      updateData.muhtarlikDate = new Date(dto.muhtarlikDate);
    }

    if (dto.ilanDate) {
      updateData.ilanDate = new Date(dto.ilanDate);
    }

    if (tebligSayilmaDate && !reviewRequired) {
      updateData.tebligSayilmaDate = tebligSayilmaDate;
    }

    // Yeni sonuç önceki teslim ya da iade tarihini taşımaz.
    updateData.deliveredAt = status === TebligatStatus.TESLIM_EDILDI ? updateData.pttResultDate : null;
    updateData.returnedAt = status === TebligatStatus.IADE_GELDI ? updateData.pttResultDate : null;

    // PR-D5-b-1: Tebligat sonucu + CaseDebtor senkronu AYNI TRANSACTION (atomik; sync başarısızsa
    // Tebligat de yazılmaz → divergence yok, kullanıcı retry eder). caseDebtorId yoksa NO-OP.
    const serviceStatus = TEBLIGAT_TO_SERVICE_STATUS[status];
    // Bir mirasçıya yapılan tebliğ ötekilere yapılmış sayılmaz: borçlu kartı terekenin tamamı için değişmez (soru 26/A).
    const oneHeir = isOneHeirNotice(stored);
    const shouldSync = writesDebtorCard(stored) && !reviewRequired && !!tebligat.caseDebtorId && SYNC_SERVICE_STATUSES.has(serviceStatus);
    const returnReason = status === TebligatStatus.IADE_GELDI ? (PTT_RESULT_TO_RETURN_REASON[dto.pttResult] || "OTHER") : null;
    // Karta hukuki tebliğ günü yazılır; posta sonucu günü onun yerine geçmez (soru 57). İadede posta sonucu günüdür.
    const actionDate: Date | undefined = (reviewRequired ? undefined : tebligSayilmaDate) ?? updateData.pttResultDate ?? undefined;

    let syncResult: { debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null } | null = null;

    // DEBTOR-OF01-HISTORY-P03: manuel PTT sonucu = USER_DECLARED occurredAtConfidence (operatör elle
    // giriyor; SYSTEM_VERIFIED/EXTERNAL_SIGNED değil — bkz. owner brief §7-8). sourceNote bounded
    // (500 karakter — ServiceOccurrence şema/CHECK sınırı) ve sanitize edilmiş (raw payload/PII yok).
    const resolvedBarcodeNo: string | null = dto.barcodeNo || tebligat.barcodeNo || null;
    // İncelemedeki olgu "muhtara bırakıldı" koduyla yazılır (tebliğ geçmişi ve süre tüketicisi onu böyle tanır); posta sonucu ve TK 20 beyanı nota geçer.
    const declared = reviewRequired
      ? [
          dto.pttResult !== TebligatPttResult.MUHTARLIGA_BIRAKILDI && `Posta sonucu: ${dto.pttResult}`,
          tk21Type === Tk21Type.TK_20 && `Beyan edilen TK m.20 bilgisi: ${[dto.tk20CompletionMode, dto.tk20CompletionDate?.slice(0, 10), dto.substituteRecipientBasis].filter(Boolean).join(", ")}`,
        ]
      : [];
    // Olgu kaydı günsüz yazılamaz: incelemedeki sonuçta elde hiçbir gün yoksa kayıt günü yazılır ve bu söylenir; süre bu olgudan hesaplanmaz.
    const observedDay: Date | undefined = updateData.pttResultDate ?? updateData.ilanDate ?? updateData.muhtarlikDate ?? tebligat.ilanDate ?? tebligat.muhtarlikDate ?? undefined;
    const cardKept = cardKeptReason(stored);
    if (!writesDebtorCard(stored) && !oneHeir) declared.unshift(THIRD_PARTY_NOTE);
    if (reviewRequired && !observedDay) declared.push("Mazbata günü girilmedi; yazılan gün kayıt günüdür");
    const boundedSourceNote: string | null = [...declared, dto.pttResultNote].filter(Boolean).join(". ").slice(0, 500) || null;

    // DEBTOR-OF01-HISTORY-P04-A1: deadline-hesabı için gerekli immutable context/raw fact'ler.
    // addressTypeAtOccurrence Tebligat'ın (transaction-öncesi, doğrulanmış) addressType'ından
    // HER ZAMAN türetilir — mutable Tebligat'a deadline-consumer aşamasında GERİ DÖNMEYE gerek
    // bırakmaz (owner brief §7). serviceDateRole belirsiz/desteklenmeyen bir pttResult için
    // uydurma üretilmez — deriveServiceDateRole fail-closed throw eder (owner brief §7/STOP-03).
    const addressTypeAtOccurrence = tebligat.addressType as any;
    const serviceDateRole = reviewRequired ? null : this.deriveServiceDateRole(dto.pttResult, dto.tk21Type);

    // Olgu, tebliği doğuran olayın gününü taşır: TK 20'de tamamlanma, TK 21'de yapıştırma, teslim ve iadede posta sonucu günü.
    const serviceOccurrenceOccurredOn: Date = reviewRequired ? observedDay ?? calendarDay(new Date()) : serviceOccurredOnOverride ?? actionDate ?? calendarDay(new Date());

    const review = reviewRequired ? await describeTk212Review(this.prisma, tenantId, { ...tebligat, ...updateData }) : undefined;
    const tk20Record: NoticeRecord["tk20"] =
      tk21Type === Tk21Type.TK_20 && !reviewRequired
        ? { mode: dto.tk20CompletionMode!, day: dto.tk20CompletionDate!, basis: dto.substituteRecipientBasis ?? null }
        : undefined;
    const draft: Tebligat = {
      ...tebligat, ...updateData, tk21Type: reviewRequired ? null : tk21Type ?? null, metadata: withNoticeRecord(null, { tk20: tk20Record }) as Prisma.JsonObject,
    };
    const withheld = (await withheldTermOf(this.prisma, tenantId, draft))?.reason;
    const term = await noticeTerm(this.prisma, this.legalPeriods, tenantId, draft);
    const nextDay = isServed(draft) ? isoDay(legalServiceDayOf(draft)) : null;
    let withdrawal: Awaited<ReturnType<DebtorService["withdrawTk212StatusInTx"]>> = { withdrawn: false };
    let dropsRegime = false;
    let previousRegime: string | undefined;
    let warnedTasks = 0;
    let hadResult = false; // sonuç girilmemiş tebligat borçluya hiçbir şey yazmamıştır

    const updated = await this.prisma.$transaction(async (tx) => {
      // Aynı tebligata eşzamanlı girilen iki sonuç sıraya girer: önceki rejim, ötekinin yazımı bittikten sonra okunur.
      type Stored = Notice & Pick<Tebligat, "pttResult" | "pttResultDate"> & { hadResult: boolean };
      const [current] = await tx.$queryRaw<Stored[]>`
        SELECT "id", "caseId", "caseDebtorId", "tebligatType"::text AS "tebligatType", "channel"::text AS "channel", "status"::text AS "status",
          "tk21Type"::text AS "tk21Type", "addressId", "addressText", "deliveredAt", "ilanDate", "tebligSayilmaDate", "metadata", "createdAt",
          "pttResult"::text AS "pttResult", "pttResultDate", "muhtarlikDate", "sentAt",
          ("pttResult" IS NOT NULL OR "deliveredAt" IS NOT NULL OR "tk21Type" IS NOT NULL) AS "hadResult"
        FROM "Tebligat" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
      if (current?.caseDebtorId && current.caseDebtorId !== caseDebtorId) {
        throw new ConflictException("Tebligat bu sırada başka bir borçluya bağlandı. Listeyi yenileyip sonucu yeniden girin.");
      }
      if (term) await this.assertTermBasisCurrent(tx, tenantId, draft, withheld);
      const record = noticeRecordOf(current?.metadata);
      if (record.irregular) throw new ConflictException('Evrak usulsüz tebliğ olarak işaretli. Yeni sonuç girmeden önce "Tebliğ tarihini düzelt" ile bu işareti kaldırın.');
      const servedDay = current && isServed(current) ? legalServiceDayOf(current) : null;
      // Aynı sonuçta gün yalnız düzeltmeyle değişir; başka sonuç günü değiştiriyor ya da kaldırıyorsa gerekçe ister (soru 71).
      if (servedDay && nextDay !== isoDay(servedDay)) {
        if (nextDay && current!.pttResult === dto.pttResult && (current!.tk21Type ?? null) === (tk21Type ?? null)) {
          throw new ConflictException(`Evrakta tebliğ günü ${showDay(servedDay)} kayıtlı. Günü değiştirmek için "Tebliğ tarihini düzelt" düğmesini kullanın; gerekçe istenir ve eski gün geçmişte kalır.`);
        }
        if (!dto.pttResultNote?.trim()) {
          throw new BadRequestException(`Bu sonuç evrakta kayıtlı tebliğ gününü (${showDay(servedDay)}) değiştiriyor. Gerekçeyi açıklama alanına yazın; eski gün geçmişte kalır.`);
        }
      }
      // Türsüz "teslim edildi" de rejim gibi geri alınır; borçludaki tebliğ günü sessizce kalmaz (Sırada maddesi).
      const dropsDelivery = current?.status === "TESLIM_EDILDI" && !current.tk21Type && status !== TebligatStatus.TESLIM_EDILDI;
      dropsRegime = dropsRegimeFrom(current?.tk21Type as Tk21Type | null | undefined) || dropsDelivery;
      previousRegime = current?.tk21Type ? REGIME_LABEL[current.tk21Type as Tk21Type] : dropsDelivery ? "Teslim" : undefined;
      hadResult = !!current?.hadResult;
      const next = { ...current, ...updateData, tk21Type: reviewRequired ? null : tk21Type ?? null, metadata: withNoticeRecord(null, { tk20: tk20Record }) };
      const [from, to] = [current && recordedDays(current), recordedDays(next)];
      const corrected = hadResult && JSON.stringify(from) !== JSON.stringify(to);
      const nextRecord: NoticeRecord = {
        ...(tk20Record && { tk20: tk20Record }),
        ...((record.corrections || corrected) && {
          corrections: [
            ...(record.corrections ?? []),
            ...(corrected ? [{ at: new Date().toISOString(), by: actorUserId, reason: ["Posta sonucu yeniden girildi", dto.pttResultNote].filter(Boolean).join(": "), from: from!, to }] : []),
          ],
        }),
      };
      // Muhatap kararı evrakla kalır; incelemeyi kapatan karar yeni sonuca geçmez (soru 26/A).
      const kept = withoutReview(current?.metadata);
      const metadata = Object.keys(nextRecord).length || Object.keys(record).length
        ? { metadata: withNoticeRecord(kept, nextRecord) }
        : storedDecision(current?.metadata, "recipientReview") ? { metadata: kept } : {};
      const upd = await (tx as any).tebligat.update({ where: { id }, data: { ...(dropsRegime && { tk21Type: null, tebligSayilmaDate: null }), ...updateData, ...metadata } });
      if (hadResult && (!term || term.status === "REVIEW")) await this.deadlines?.supersedeInTransaction(tx, tenantId, id);
      if (dropsRegime && !oneHeir && tebligat.caseDebtorId) {
        withdrawal = await this.debtorService.withdrawTk212StatusInTx(tx, { tenantId, caseDebtorId: tebligat.caseDebtorId, tebligatId: id, userId: actorUserId, regime: previousRegime });
        // 89 ihbarnamesi karta ancak eski kayıtta yazmıştır; yazmadıysa kartta duran bilgi onunla ilgisizdir ve söylenmez.
        if (!writesDebtorCard(stored) && !withdrawal.withdrawn) withdrawal = { withdrawn: false };
      }
      if (shouldSync) {
        syncResult = await this.debtorService.syncServiceStatusInTx(tx, {
          tenantId,
          caseDebtorId: tebligat.caseDebtorId,
          newStatus: serviceStatus,
          channel: "NORMAL", // PTT fiziksel
          returnReason,
          addressId: tebligat.addressId || null,
          addressText: tebligat.addressText,
          actionDate,
          ...(term && !term.serviceDay && { withoutDate: true, note: DATE_UNKNOWN_NOTE }), // çelişkili gün karta tebliğ günü diye geçmez
        });
      }

      // DEBTOR-OF01-HISTORY-P03: immutable ServiceOccurrence + outbox event AYNI transaction'da
      // (owner brief §5 — atomik: Tebligat + CaseDebtor + ServiceOccurrence + outbox). Herhangi bir
      // adım başarısız olursa TÜM transaction rollback olur (Tebligat de yazılmaz).
      const occurrenceResult = await this.serviceOccurrenceService.createWithinTransaction(tx, {
        tenantId,
        sourceTebligatId: tebligat.id,
        occurrenceType: "POSTAL_DELIVERY_RESULT",
        sourceSystemCode: "MANUAL", // owner brief §7: canlı PTT entegrasyonu gelmeden sourceSystemCode=PTT YAZILMAZ
        sourceCode: reviewRequired ? TebligatPttResult.MUHTARLIGA_BIRAKILDI : dto.pttResult,
        occurredOn: serviceOccurrenceOccurredOn,
        occurredAt: null,
        timePrecision: "DATE_ONLY",
        addressTypeAtOccurrence,
        serviceDateRole,
        serviceRegimeCode: reviewRequired ? undefined : serviceRegimeCode,
        serviceCompletionMode: reviewRequired ? undefined : serviceCompletionMode, // rejimsiz olgu tamamlanma biçimi taşımaz (şema kısıtı)
        substituteRecipientBasis: reviewRequired ? undefined : substituteRecipientBasis,
        barcodeNo: resolvedBarcodeNo,
        sourceNote: boundedSourceNote,
        evidenceReference: null,
        actor: { userId: actorUserId },
        idempotencyMode: IdempotencyMode.NONE, // owner brief §8: güçlü dış-kaynak anahtarı yok, heuristic dedup YASAK
      });

      // owner brief §10: aggregateType kapalı union'da ('Case'|'Debtor'|'Client'|'Lawyer'|'Tenant')
      // ServiceOccurrence YOK; bu paylaşılan tipi genişletmek Collection/Bank modüllerini de etkiler
      // (bounded-context dışı). Repository'nin KENDİ konvansiyonuna uyulur: tüm case-scoped event'ler
      // aggregateType='Case'+aggregateId=caseId kullanır (bkz. PAYMENT_REVERSED emsali); occurrence'a
      // özgü alanlar (serviceOccurrenceId dahil) payload'da taşınır.
      await this.appendOccurrenceEvent(tx, occurrenceResult.occurrence, actorUserId, serviceOccurrenceOccurredOn);

      if (review) await openTk212ReviewTask(tx, { tenantId, caseId: tebligat.caseId, tebligatId: id, kind: separate ? "SEPARATE" : tk21Type === Tk21Type.TK_21_1 && !tebligSayilmaDate ? "TK_21_1_DATE" : "TK_21_2", description: [review.text, ...declared].filter(Boolean).join(" ") });
      else if (term?.status === "REVIEW") await openTk212ReviewTask(tx, { tenantId, caseId: tebligat.caseId, tebligatId: id, kind: "TERM", description: term.text });
      else if (hadResult) await closeTk212ReviewTask(tx, tenantId, id);
      // İlk sonuçta önceki gün de duran uyarı da olamaz
      if (hadResult) warnedTasks = await warnTasksOfServiceDate(tx, {
        tenantId, caseId: tebligat.caseId, caseDebtorId: tebligat.caseDebtorId, tebligatId: id, from: isoDay(servedDay), to: term?.serviceDay ?? null, actorUserId,
      });

      return upd;
    });

    // Commit sonrası: istihbarat tetiği — ORTAK method (Tebligat sonuçlarında KAÇMAZ). best-effort.
    if (syncResult) {
      const sr = syncResult as { debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null };
      await this.debtorService.runServiceResultIntelligence(tenantId, sr.debtorId, sr.addressId, sr.newStatus, sr.channel, sr.returnReason);
    }

    if (review) {
      const { withdrawn, remaining, statusSourceKnown, dateSourceKnown } = withdrawal;
      const sourceUnknown = hadResult && !(statusSourceKnown && dateSourceKnown);
      const regime = tk21Type === Tk21Type.TK_21_2 ? "TK 21/2" : "tebliğ";
      return {
        tebligat: updated,
        synced: false,
        reviewRequired: true,
        message:
          (separate && !separate.mixed
            ? `Muhtara bırakıldı sonucu kaydedildi, ancak ${separate.of} tebligatı ayrı inceleme gerektirir: ${regime} rejimi ve tarihi yazılmadı`
            : `Muhtara bırakıldı sonucu kaydedildi, ancak ${regime} rejimi ve ${tk21Type === Tk21Type.TK_21_2 ? "tebliğ " : ""}tarihi yazılmadı`) +
          (withdrawn ? ", borçlunun önceki tebliğ durumu ve tarihi geri alındı" : "") +
          (!remaining
            ? ""
            : sourceUnknown
              ? `; borçludaki tebliğ durumunun (${remaining}) hangi kayda dayandığı doğrulanamadı${withdrawn ? "" : ", bu yüzden geri alınmadı"}`
              : withdrawn
                ? `; borçluda önceki kayda dayanan durum var: ${remaining}`
                : `; borçludaki tebliğ durumu (${remaining}) bu sonuca bağlı olmadığı için değişmedi`) +
          `. ${review.text}${taskWarningNote(warnedTasks)}`,
      };
    }

    // Yeni sonuç borçluya tebliğ tarihi yazmıyorsa, geri almadan sonra borçluda duran tarih söylenir.
    const keptDate = shouldSync && DELIVERY_STATUSES.includes(serviceStatus) ? undefined : withdrawal.remainingDate;
    const dateUnknown = !!keptDate && hadResult && !withdrawal.dateSourceKnown;
    return {
      tebligat: updated,
      nextAction,
      serviceTerm: term ?? undefined,
      message:
        (separate?.mixed
          ? "Sonuç kaydedildi. Tebligatın hangi borçluya çıkarıldığı kayıtlı değil; sonraki tebligatı oluştururken borçluyu seçin."
          : separate
          ? `Sonuç kaydedildi. ${separate.of[0].toLocaleUpperCase("tr")}${separate.of.slice(1)} tebligatı ayrı inceleme gerektirir; sonraki adımı görevli avukat belirlesin.`
          : company
          ? `Bilinen adrese tebligat başarısız oldu. ${COMPANY_NEXT_STEP}`
          : this.getNextActionMessage(nextAction, tk21Type)) +
        (caseDebtorId && cardKept ? ` ${cardKept}` : "") +
        (term ? ` ${term.text}` : "") +
        (dropsRegime ? ` ${dateUnknown || (cardKept && !withdrawal.withdrawn) ? "Tebligattaki önceki" : "Önceki"} ${previousRegime === "Teslim" ? "teslim" : previousRegime} sonucu ve tarihi geri alındı.` : "") +
        (dateUnknown ? ` Dikkat: borçludaki tebliğ tarihinin (${keptDate}) hangi kayda dayandığı doğrulanamadı; bu tarih geri alınmadı, kontrol edin.` : "") +
        (keptDate && !dateUnknown ? ` Borçluda bu tebligata bağlı olmayan tebliğ tarihi duruyor: ${keptDate}.` : "") +
        taskWarningNote(warnedTasks),
    };
  }

  private async appendOccurrenceEvent(
    tx: Prisma.TransactionClient, occurrence: Pick<ServiceOccurrence, "id" | "caseId" | "tenantId" | "sourceTebligatId" | "recordedAt" | "occurrenceType">, actorUserId: string, occurredOn: Date,
  ): Promise<void> {
    const event: DomainEvent = {
      header: {
        eventId: randomUUID(),
        aggregateType: "Case",
        aggregateId: occurrence.caseId,
        eventType: "SERVICE_OCCURRENCE_RECORDED",
        occurredAt: occurredOn.toISOString(),
        occurredAtConfidence: "USER_DECLARED",
        actor: { type: "HUMAN", userId: actorUserId },
        tenantId: occurrence.tenantId,
      },
      payload: {
        serviceOccurrenceId: occurrence.id,
        sourceTebligatId: occurrence.sourceTebligatId,
        occurrenceType: occurrence.occurrenceType,
        occurredOn: occurredOn.toISOString(),
        recordedAt: occurrence.recordedAt.toISOString(),
      },
    };
    await this.domainEventIngestService.appendInTransaction(tx, event);
  }

  /** Süre işlemden önce hesaplanır; satır kilidi beklenirken borçlunun türü ya da adres kararı değiştiyse eski dayanakla süre yazılmaz (soru 71). */
  private async assertTermBasisCurrent(tx: Prisma.TransactionClient, tenantId: string, row: Notice, withheld: string | undefined): Promise<void> {
    if ((await withheldTermOf(tx, tenantId, row))?.reason === withheld) return;
    throw new ConflictException("Borçlunun türü ya da adres kararı bu sırada değişti. Listeyi yenileyip yeniden deneyin.");
  }

  /**
   * Tebliğ tarihinin evrakta düzeltilmesi (owner kararı 27.12.2026, soru 71). Evrak, düzeltme geçmişi, borçlu kartı, olgu kaydı, kayıtlı süre,
   * inceleme görevi ve denetim kaydı aynı işlemde yazılır. Elektronik ve ilanen tebligatta ilk giriş de buradandır; postada sonuç önce girilir.
   * Kartın günü başka tebliğ edilmiş evraka aitse kart değişmez, bu yanıtta söylenir. Elektronik tebligatın sonucunu yalnız dosyada görevli
   * avukat, dayanak belgesi ve gerekçesiyle yazar; program sonuç sorgulamaz, gönderim ya da posta gününden gün türetmez (soru 26/A).
   */
  async correctServiceDate(tenantId: string, id: string, dto: CorrectServiceDateDto, actorUserId: string) {
    const { audit, deadlines } = this;
    if (limited || !audit || !deadlines) throw new ConflictException("Bu kurulumda tebliğ tarihi düzeltilemez.");
    const stored = (await this.findById(tenantId, id)) as unknown as Tebligat;
    const served = isServed(stored);
    if (!served && (!entersOwnDay(stored.channel) || stored.status === "IPTAL")) {
      throw new ConflictException(
        stored.status === "IPTAL" ? "İptal edilmiş evraka tebliğ günü yazılmaz." : "Bu evrakta tebliğ kaydı yok; günler posta sonucu girilirken yazılır. Önce posta sonucunu girin.",
      );
    }
    const reason = dto.reason?.trim() ?? "";
    const evidence = dto.evidence?.trim() ?? "";
    const electronic = isElectronic(stored.channel);
    if (electronic) await this.assertAssignedLawyer(this.prisma as unknown as Prisma.TransactionClient, tenantId, stored.caseId, actorUserId);
    if (served && !reason) throw new BadRequestException("Tebliğ tarihini düzeltmek için gerekçe yazın.");
    if (electronic && !reason) throw new BadRequestException("Elektronik tebligatın sonucunu yazarken gerekçe yazın.");
    if (electronic && (dto.deliveredDate || dto.notDeliveredDate) && !evidence) throw new BadRequestException("Sonucun dayandığı belgeyi yazın (teslim kaydı ya da delil numarası).");
    if (dto.notDeliveredDate) return this.recordElectronicNotDelivered(tenantId, stored, dto, { actorUserId, reason, evidence });
    const closed = !dto.irregular && stored.tk21Type === "TK_21_2" ? await tk212Closed(this.prisma, tenantId, stored) : null;
    if (closed) {
      const why = closed === "COMPANY" ? "Özel hukuk tüzel kişisine TK 21/2 uygulanmaz." : "Bu adres için TK 21/2 uygulanamaz kararı kayıtlı.";
      throw new ConflictException(`${why} Tarihi düzeltmek yerine sonucu yeniden girin ya da tebliği usulsüz olarak işaretleyin.`);
    }

    const { data, record } = correctedNotice(stored, dto);
    if (!served) Object.assign(data, { status: stored.channel === "ILANEN" ? "TEBLIG_EDILMIS_SAYILDI" : "TESLIM_EDILDI", returnedAt: null });
    const draft = { ...stored, ...data, metadata: withNoticeRecord(stored.metadata, record) as Prisma.JsonObject };
    const newDay = legalServiceDayOf(draft);
    const kepArrived = stored.channel === "KEP" && !!draft.deliveredAt; // ulaşma günü yazılır, tebliğ günü avukat incelemesindedir
    if (!served && !newDay && !kepArrived) throw new BadRequestException(stored.channel === "ILANEN" ? "Son ilan gününü yazın." : "Evrakın elektronik adrese ulaştığı günü yazın.");
    if (served && !newDay && !record.irregular && !kepArrived) throw new BadRequestException("Bu günlerle tebliğ günü belirlenemiyor. Mazbatadaki günleri eksiksiz yazın.");
    // Rejimli evrakta ve elektronik tebligatta hukuki gün ayrıca durur; beyan günü mazbatadaki günün üstüne yazılmaz.
    if (!record.irregular && (stored.tk21Type || entersOwnDay(stored.channel))) draft.tebligSayilmaDate = data.tebligSayilmaDate = newDay;
    const [from, to] = [recordedDays(stored), recordedDays(draft)];
    const changed = !served || JSON.stringify(from) !== JSON.stringify(to) || isoDay(stored.tebligSayilmaDate) !== isoDay(draft.tebligSayilmaDate);
    const at = new Date().toISOString();
    const nextRecord: NoticeRecord = {
      ...record,
      ...(changed && served && { corrections: [...(record.corrections ?? []), { at, by: actorUserId, reason, from, to }] }),
      ...(changed && electronic && data.deliveredAt && {
        electronicResults: [...(record.electronicResults ?? []), { at, by: actorUserId, outcome: "DELIVERED" as const, day: isoDay(data.deliveredAt)!, evidence, reason }],
      }),
    };
    const withheld = (await withheldTermOf(this.prisma, tenantId, draft))?.reason;
    const term = (await noticeTerm(this.prisma, this.legalPeriods, tenantId, draft))!;
    const cardDay = term.serviceDay ? newDay : null; // çelişkili gün karta tebliğ günü diye geçmez
    const objectionDays = term.status === "OK" && newDay ? (await this.legalPeriods?.termFor(tenantId, stored.caseId, newDay))?.objectionDays : null;
    const caseDebtorId = stored.caseDebtorId ?? (await debtorLinkOf(this.prisma, tenantId, stored))?.id ?? null;
    const [oldText, newText] = [isoDay(legalServiceDayOf(stored)), isoDay(newDay)].map((day) => (day ? showDay(new Date(day)) : "yok"));
    let card: { followed: boolean; note: string } = { followed: false, note: "" };
    let synced: Awaited<ReturnType<DebtorService["syncServiceStatusInTx"]>> = null;
    let warnedTasks = 0;

    const tebligat = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Tebligat" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
      const current = await tx.tebligat.findFirst({ where: { id, tenantId }, select: { updatedAt: true } });
      if (current?.updatedAt.getTime() !== stored.updatedAt.getTime()) throw new ConflictException("Evrak bu sırada değişti. Listeyi yenileyip yeniden deneyin.");
      await this.assertTermBasisCurrent(tx, tenantId, draft, withheld);

      const status = TEBLIGAT_TO_SERVICE_STATUS[draft.status];
      card = !writesDebtorCard(stored) ? { followed: false, note: caseDebtorId ? cardKeptReason(stored) : "" } : await this.cardFollows(tx, tenantId, caseDebtorId, id, cardDay);
      if (!changed && !card.followed) throw new BadRequestException("Yazılan günler evraktakiyle aynı; değişiklik yok.");
      const updated = await tx.tebligat.update({
        where: { id },
        data: {
          ...data, ...(caseDebtorId && !stored.caseDebtorId && { caseDebtorId }), metadata: withNoticeRecord(stored.metadata, nextRecord),
        } as Prisma.TebligatUncheckedUpdateInput,
      });
      if (card.followed) {
        synced = await this.debtorService.syncServiceStatusInTx(tx, {
          tenantId, caseDebtorId: caseDebtorId!, newStatus: status, channel: stored.channel === "PTT" ? "NORMAL" : stored.channel,
          addressId: stored.addressId, addressText: stored.addressText, userId: actorUserId,
          ...(cardDay ? { actionDate: cardDay } : { withoutDate: true, note: DATE_UNKNOWN_NOTE }),
          ...(served && { note: correctionNote(`${cardDay ? "Tebliğ tarihi evrakta düzeltildi" : DATE_REMOVED}: ${oldText} → ${newText}. ${reason}`) }),
        });
      }

      const facts = serviceFactsOf(draft);
      if (facts) await this.replaceOccurrence(tx, draft, facts, { actorUserId, evidence: evidence || record.publication?.evidence || "", note: `${served ? "Tebliğ tarihi düzeltildi" : "Tebliğ günü girildi"}${reason && `: ${reason}`}`, cardWritten: card.followed, objectionDays: objectionDays ?? null });
      else await deadlines.supersedeInTransaction(tx, tenantId, id);

      if (term.status === "REVIEW") await openTk212ReviewTask(tx, { tenantId, caseId: stored.caseId, tebligatId: id, kind: "TERM", description: term.text });
      else await closeTk212ReviewTask(tx, tenantId, id);
      warnedTasks = await warnTasksOfServiceDate(tx, {
        tenantId, caseId: stored.caseId, caseDebtorId, tebligatId: id, from: served ? isoDay(legalServiceDayOf(stored)) : null, to: term.serviceDay, actorUserId,
      });
      await audit.logInTransaction(tx, {
        tenantId, action: served ? "TEBLIGAT_SERVICE_DATE_CORRECTED" : "TEBLIGAT_SERVICE_DATE_ENTERED", entityType: "TEBLIGAT", entityId: id, userId: actorUserId,
        oldValues: from, newValues: to, metadata: { reason: reason || null, evidence: evidence || null, caseDebtorId, cardFollowed: card.followed, warnedTasks },
      });
      return updated;
    });

    if (!served && synced) {
      const { debtorId, addressId, newStatus, channel, returnReason } = synced as NonNullable<typeof synced>;
      await this.debtorService.runServiceResultIntelligence(tenantId, debtorId, addressId, newStatus, channel, returnReason);
    }
    return {
      tebligat, serviceTerm: term, cardFollowed: card.followed,
      message: `${served ? "Tebliğ tarihi düzeltildi; eski gün geçmişte." : newDay ? "Tebliğ günü kaydedildi." : "Sonuç kaydedildi."} ${term.text}${card.note ? ` ${card.note}` : ""}${taskWarningNote(warnedTasks)}`,
    };
  }

  /**
   * Elektronik tebligat adrese ulaşmadı: evrak ve borçlu kartı bunu gösterir; tebliğ günü, olgu ve süre yazılmaz. Kart tebliğ edilmiş bir evrakı
   * ya da yalnız bir mirasçının evrakını gösteriyorsa değişmez. Ulaşma günü sonradan yazılabilir; iki sonuç da evrakta kalır.
   */
  private async recordElectronicNotDelivered(
    tenantId: string, stored: Tebligat, dto: CorrectServiceDateDto, by: { actorUserId: string; reason: string; evidence: string },
  ) {
    if (!isElectronic(stored.channel)) throw new BadRequestException("Bu sonuç yalnız elektronik tebligatta yazılır.");
    if (isServed(stored)) throw new ConflictException("Bu evrak tebliğ edilmiş kayıtlı. Günü düzeltin ya da tebliği usulsüz olarak işaretleyin.");
    const { reason: _reason, evidence: _evidence, notDeliveredDate, ...others } = dto;
    if (Object.values(others).some((value) => value !== undefined)) throw new BadRequestException("Ulaşmadı sonucuyla birlikte başka gün yazılmaz.");
    const { id } = stored;
    const day = enteredDay("Sonuç günü", notDeliveredDate)!;
    const record = noticeRecordOf(stored.metadata);
    const result = { at: new Date().toISOString(), by: by.actorUserId, outcome: "NOT_DELIVERED" as const, day, evidence: by.evidence, reason: by.reason };
    const caseDebtorId = stored.caseDebtorId ?? (await debtorLinkOf(this.prisma, tenantId, stored))?.id ?? null;
    let cardFollowed = false;
    const tebligat = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Tebligat" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
      const current = await tx.tebligat.findFirst({ where: { id, tenantId }, select: { updatedAt: true } });
      if (current?.updatedAt.getTime() !== stored.updatedAt.getTime()) throw new ConflictException("Evrak bu sırada değişti. Listeyi yenileyip yeniden deneyin.");
      const updated = await tx.tebligat.update({
        where: { id },
        data: {
          status: "IADE_GELDI", returnedAt: new Date(day), ...(caseDebtorId && !stored.caseDebtorId && { caseDebtorId }),
          metadata: withNoticeRecord(stored.metadata, { ...record, electronicResults: [...(record.electronicResults ?? []), result] }),
        } as Prisma.TebligatUncheckedUpdateInput,
      });
      if (caseDebtorId && writesDebtorCard(stored) && (await lockServiceStatus(tx, caseDebtorId))) {
        const card = await tx.caseDebtor.findFirst({ where: { id: caseDebtorId, case: { tenantId } }, select: { serviceStatus: true } });
        if (card && !DELIVERY_STATUSES.includes(card.serviceStatus ?? "")) {
          cardFollowed = true;
          await this.debtorService.syncServiceStatusInTx(tx, {
            tenantId, caseDebtorId, newStatus: "RETURNED", channel: stored.channel, returnReason: "OTHER", addressId: stored.addressId, addressText: stored.addressText,
            actionDate: new Date(day), userId: by.actorUserId,
          });
        }
      }
      await closeTk212ReviewTask(tx, tenantId, id);
      await this.audit!.logInTransaction(tx, {
        tenantId, action: "TEBLIGAT_ELECTRONIC_NOT_DELIVERED", entityType: "TEBLIGAT", entityId: id, userId: by.actorUserId,
        oldValues: { status: stored.status }, newValues: { status: "IADE_GELDI", day }, metadata: { reason: by.reason, evidence: by.evidence, caseDebtorId, cardFollowed },
      });
      return updated;
    });
    return {
      tebligat, serviceTerm: null, cardFollowed,
      message: "Elektronik tebligatın ulaşmadığı kaydedildi. Tebliğ yapılmış sayılmaz, süre başlamaz. Elektronik yol zorunlu bir sebeple işlemiyorsa öteki usullerle tebligat çıkarılır (TK 7/a).",
    };
  }

  /** Kart evrakı izler mi: kartın günü borçlunun başka tebliğ edilmiş evrakına aitse ya da zaten aynıysa yazılmaz. Kart satırını kilitler. */
  private async cardFollows(
    tx: Prisma.TransactionClient, tenantId: string, caseDebtorId: string | null, tebligatId: string, newDay: Date | null,
  ): Promise<{ followed: boolean; note: string }> {
    if (!caseDebtorId || !(await lockServiceStatus(tx, caseDebtorId))) return { followed: false, note: "" };
    const card = await tx.caseDebtor.findFirst({ where: { id: caseDebtorId, case: { tenantId } }, select: { serviceStatus: true, deliveredAt: true } });
    if (!card) return { followed: false, note: "" };
    const cardDay = DELIVERY_STATUSES.includes(card.serviceStatus ?? "") ? isoDay(card.deliveredAt) : null;
    if (DELIVERY_STATUSES.includes(card.serviceStatus ?? "") && cardDay === isoDay(newDay)) return { followed: false, note: "" };
    const others = cardDay ? await tx.tebligat.findMany({ where: { tenantId, caseDebtorId, id: { not: tebligatId } } }) : [];
    if (others.some((row) => isServed(row) && writesDebtorCard(row) && isoDay(legalServiceDayOf(row)) === cardDay)) {
      return { followed: false, note: `Borçlu kartındaki tebliğ günü (${showDay(new Date(cardDay!))}) başka bir evraka ait; değişmedi.` };
    }
    return { followed: true, note: newDay ? "Borçlu kartı da bu güne alındı." : "Borçlu kartındaki tebliğ günü kaldırıldı." };
  }

  /**
   * Düzeltilen günün olgu kaydını eskisinin yerine yazar ve kayıtlı süreyi aynı işlemde yeniler. Olgusu olmayan eski posta evrakında, karta
   * satır yazılmadıysa olgu üretilmez: borçludaki eski satırın bu evraka ait olduğu kanıtlanamaz. Elektronik ve ilanen tebliğin olgusu kart
   * satırıyla eşlenmediği için her zaman yazılır.
   */
  private async replaceOccurrence(
    tx: Prisma.TransactionClient, row: Tebligat, facts: NonNullable<ReturnType<typeof serviceFactsOf>>,
    by: { actorUserId: string; note: string; evidence: string; cardWritten: boolean; objectionDays: number | null },
  ): Promise<void> {
    const { tenantId, id: sourceTebligatId } = row;
    const occurrenceType = occurrenceTypeOf(row.channel);
    const previous = await tx.serviceOccurrence.findFirst({
      where: { tenantId, sourceTebligatId, status: "ACTIVE", occurrenceType }, orderBy: { recordedAt: "desc" },
    });
    const fields = {
      ...facts, occurrenceType, sourceSystemCode: "MANUAL", occurredAt: null, timePrecision: "DATE_ONLY" as const,
      addressTypeAtOccurrence: row.addressType, barcodeNo: row.barcodeNo, sourceNote: by.note.slice(0, 500), evidenceReference: by.evidence || null,
    };
    const actor = { userId: by.actorUserId };
    const occurrence = previous
      ? (await this.serviceOccurrenceService.supersedeWithinTransaction(tx, {
          tenantId, previousOccurrenceId: previous.id, correctionReasonCode: by.cardWritten ? CARD_FOLLOWED : CARD_KEPT, idempotencyMode: IdempotencyMode.NONE, actor, replacement: fields,
        })).newOccurrence
      : by.cardWritten || entersOwnDay(row.channel)
        ? (await this.serviceOccurrenceService.createWithinTransaction(tx, { ...fields, tenantId, sourceTebligatId, actor, idempotencyMode: IdempotencyMode.NONE })).occurrence
        : null;
    if (occurrence && by.objectionDays) {
      await this.deadlines!.calculateInTransaction(tx, { tenantId, serviceOccurrenceId: occurrence.id, calculationVersion: CALCULATION_VERSION, objectionPeriodDays: by.objectionDays }, sourceTebligatId);
    } else await this.deadlines!.supersedeInTransaction(tx, tenantId, sourceTebligatId);
    if (occurrence) await this.appendOccurrenceEvent(tx, occurrence, by.actorUserId, facts.occurredOn);
  }

  /**
   * PR-S1: UETS/KEP elektronik tebligat sonucunu kanonik duruma akıtır (ölü-uç kapatma).
   * recordPttResult'ın elektronik ikizi: UETS/KEP teslim durumu sorgulanır → TebligatStatus +
   * CaseDebtor.serviceStatus AYNI TRANSACTION'da (atomik) güncellenir, commit sonrası istihbarat
   * tetiklenir. Kanal UETS/KEP olarak korunur (D4e-2 [B] e-tebligat fiziksel-teyit tetiği için ŞART).
   * Yalnız terminal sonuçlar (TESLIM_EDILDI→DELIVERED) CaseDebtor'a yansır; ara durumlar no-op.
   * caseDebtorId yoksa sync NO-OP. NOT: UETS/KEP bağlantısı yoktur, checkDeliveryStatus BILINMIYOR döner; gerçek API ile
   * çalışınca aynı yol kullanılır. Cron entegrasyonu PR-S2'de (burada YOK).
   * <remarks>
   * Çağrıldığı yerler:
   * - TebligatController.recordElectronicResult() → POST /tebligat/:id/electronic-result (UETS/KEP teslim senkronu)
   * </remarks>
   */
  async recordElectronicResult(tenantId: string, id: string) {
    const tebligat = await this.findById(tenantId, id);

    if (tebligat.channel !== "UETS" && tebligat.channel !== "KEP") {
      throw new BadRequestException("Bu tebligat elektronik kanaldan (UETS/KEP) gönderilmemiş");
    }
    if (!tebligat.barcodeNo) {
      throw new BadRequestException("Elektronik tebligat numarası (UETS/KEP No) bulunamadı");
    }

    // UETS/KEP teslim durumu; bağlantı yokken BILINMIYOR (sonuç uydurulmaz).
    const delivery = await this.uetsService.checkDeliveryStatus(tebligat.barcodeNo);

    const tebligatStatus = ELECTRONIC_DELIVERY_TO_TEBLIGAT_STATUS[delivery.status];
    if (!tebligatStatus) {
      // Ara durum (GONDERILDI/OKUNAMADI) ya da sorgulanamayan durum (BILINMIYOR) → terminal sonuç değil, durumu değiştirme.
      return { tebligat, synced: false, message: (delivery.status === "BILINMIYOR" && delivery.errorMessage) || "Elektronik tebligat henüz sonuçlanmadı" };
    }

    const alreadyDelivered = tebligat.status === TebligatStatus.TESLIM_EDILDI && !!tebligat.deliveredAt;
    if (alreadyDelivered) return { tebligat, synced: false, message: "Elektronik tebligatın teslim günü zaten kayıtlı; değiştirilmedi." };
    const deliveredAt = delivery.deliveredAt ? new Date(delivery.deliveredAt) : null;
    if (tebligatStatus === TebligatStatus.TESLIM_EDILDI && !(deliveredAt && deliveredAt <= new Date())) {
      // Teslim günü bildirilmedi ya da geçersiz: bugünün tarihi yazılmaz, sonuç kaydedilmez, inceleme görevi açılır (Sırada maddesi).
      const text = `${NOT_CALCULATED} Elektronik tebligat teslim edilmiş görünüyor, ancak elektronik adrese ulaştığı gün bildirilmedi. Teslim kaydındaki günü evrakta yazın. ${NOT_STOPPED}`;
      await this.prisma.$transaction((tx) => openTk212ReviewTask(tx, { tenantId, caseId: tebligat.caseId, tebligatId: id, kind: "TERM", description: text }));
      return { tebligat, synced: false, reviewRequired: true, message: text };
    }
    const updateData: any = { status: tebligatStatus };
    let actionDate: Date | undefined;
    let term: ServiceTerm | null = null;
    if (tebligatStatus === TebligatStatus.TESLIM_EDILDI) {
      updateData.deliveredAt = deliveredAt;
      // Kart ve süre hukuki tebliğ gününü izler: ulaşma gününü (Türkiye takvimi) izleyen beşinci gün (UETS, TK 7/a); KEP'te gün belirlenmez. Ulaşma anı evrakta ayrı kalır.
      const legal = legalServiceDayOf({ ...tebligat, deliveredAt });
      actionDate = legal ?? undefined;
      updateData.tebligSayilmaDate = legal;
      term = await noticeTerm(this.prisma, this.legalPeriods, tenantId, { ...tebligat, ...updateData });
      updateData.notes = `${tebligat.channel} teslim edildi. No: ${tebligat.barcodeNo}`;
    } else if (tebligatStatus === TebligatStatus.IPTAL) {
      updateData.notes = `${tebligat.channel} hata: ${delivery.errorMessage || "bilinmeyen"}`;
    }

    const serviceStatus = TEBLIGAT_TO_SERVICE_STATUS[tebligatStatus];
    const shouldSync = !!tebligat.caseDebtorId && SYNC_SERVICE_STATUSES.has(serviceStatus);

    let syncResult: { debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null } | null = null;

    const updated = await this.prisma.$transaction(async (tx) => {
      const upd = await (tx as any).tebligat.update({ where: { id }, data: updateData });
      if (shouldSync && writesDebtorCard(tebligat)) {
        syncResult = await this.debtorService.syncServiceStatusInTx(tx, {
          tenantId,
          caseDebtorId: tebligat.caseDebtorId,
          newStatus: serviceStatus,
          channel: tebligat.channel, // UETS | KEP — KORUNUR (istihbarat [B] tetiği için kritik)
          returnReason: null,
          addressId: tebligat.addressId || null,
          addressText: tebligat.addressText,
          actionDate,
          ...(term && !term.serviceDay && { withoutDate: true, note: DATE_UNKNOWN_NOTE }),
        });
      }
      if (term?.status === "REVIEW") await openTk212ReviewTask(tx, { tenantId, caseId: tebligat.caseId, tebligatId: id, kind: "TERM", description: term.text });
      else if (term) await closeTk212ReviewTask(tx, tenantId, id);
      return upd;
    });

    // Commit sonrası: istihbarat tetiği — ORTAK method. E-tebligat DELIVERED + UETS/KEP + adres →
    // fiziksel teyit eksikse istihbarat görevi açar (D4e-2 [B]). best-effort.
    if (syncResult) {
      const sr = syncResult as { debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null };
      await this.debtorService.runServiceResultIntelligence(tenantId, sr.debtorId, sr.addressId, sr.newStatus, sr.channel, sr.returnReason);
    }

    return { tebligat: updated, synced: !!syncResult, ...(term && { serviceTerm: term, message: term.text }) };
  }

  /**
   * Girilen günler Türkiye takvimine göre tek tek okunur; hiçbiri ötekinden doldurulmaz (soru 57). Tek istisna kullanıcının açık "aynı gün"
   * işaretidir. Teslim ve iade sonucu günsüz kaydedilmez.
   */
  private withEnteredDays(input: RecordPttResultDto): RecordPttResultDto {
    const dto: RecordPttResultDto = {
      ...input,
      pttResultDate: enteredDay("Posta sonucu günü", input.pttResultDate),
      muhtarlikDate: enteredDay("Muhtara bırakılma günü", input.muhtarlikDate),
      ilanDate: enteredDay("Kapıya yapıştırma günü", input.ilanDate),
      tk20CompletionDate: enteredDay("TK 20 tamamlanma günü", input.tk20CompletionDate),
    };
    if (dto.noticeSameDay) dto.ilanDate = sameNoticeDay(dto.muhtarlikDate, dto.ilanDate);
    if (dto.tk21Type === Tk21Type.TK_20) {
      if (dto.tk20CompletionMode === Tk20CompletionMode.NOTICE_POSTED) dto.ilanDate ??= dto.tk20CompletionDate;
      return dto;
    }
    const left = dto.pttResult === TebligatPttResult.MUHTARLIGA_BIRAKILDI || dto.pttResult === TebligatPttResult.IMTINA;
    if (!left && !dto.pttResultDate) throw new BadRequestException("Posta sonucunun günü girilmedi. Mazbatadaki günü yazın; tarihsiz sonuca bugünün tarihi yazılmaz.");
    return dto;
  }

  /**
   * PTT sonucuna göre durum ve sonraki adımı belirle
   */
  private determinePttResultAction(
    tebligat: any,
    dto: RecordPttResultDto
  ): {
    status: TebligatStatus;
    nextAction: TebligatNextAction;
    tk21Type?: Tk21Type;
    tebligSayilmaDate?: Date;
    /**
     * DEBTOR-OF01-HISTORY-P04-A1-R1: bu metodun ZATEN hesapladığı hukukî rejim sonucunun
     * (tk21Type ile aynı dallarda, İKİNCİ bir yorumlama yapmadan) typed, immutable-persist
     * edilebilir kopyası. serviceDateRole (deriveServiceDateRole) ile AYNI amaç için
     * kullanılmaz — bkz. schema.prisma ServiceOccurrence.serviceRegimeCode yorumu.
     */
    serviceRegimeCode?: ServiceOccurrenceRegimeCode;
    /**
     * DEBTOR-OF01-HISTORY-P04-A1-R2 (owner "STOP-03 RESOLUTION"): serviceRegimeCode'dan
     * BAĞIMSIZ ikinci boyut — fiilen hangi teslim/tevdi TAMAMLANMA mekanizması gerçekleşti.
     * TK_20 için operatörün AÇIKÇA seçtiği tk20CompletionMode'dan, IMMEDIATE_SERVICE için
     * mevcut pttResult ayrımından (TESLIM_EDILDI vs AYNI_KONUTTA_TESLIM/ISYERINDE_TESLIM)
     * türetilir. TK_21_1/TK_21_2 için BİLİNÇLİ OLARAK undefined bırakılır — bkz. ilgili dal
     * yorumu (owner: "Sırf tk21Type değerinden completion mode uydurulmayacak").
     */
    serviceCompletionMode?: ServiceCompletionMode;
    /**
     * Yalnız serviceCompletionMode=DELIVERED_TO_AUTHORIZED_PERSON olduğunda anlamlıdır.
     * Bu görevde YALNIZ TK_20 dalı için doldurulur (owner brief: "NARROW ... ONLY") —
     * IMMEDIATE_SERVICE'in kendi DELIVERED_TO_AUTHORIZED_PERSON alt durumu (AYNI_KONUTTA_TESLIM/
     * ISYERINDE_TESLIM) için bilinçli olarak undefined bırakılır (kapsam genişletmesi YOK).
     */
    substituteRecipientBasis?: PrismaSubstituteRecipientBasis;
    /**
     * DEBTOR-OF01-HISTORY-P04-A1-R2 (owner "STOP-03 RESOLUTION": "tk20CompletionDate
     * occurrence.occurredOn'a taşınmalı"): yalnız TK_20 dalı için dolar ve recordPttResult'ta
     * ServiceOccurrence.occurredOn'un actionDate (pttResultDate) yerine BU değeri kullanmasını
     * sağlar; hukuki tebliğ günü (tebligSayilmaDate) bu günden ve tamamlanma biçiminden aynı çekirdekle hesaplanır.
     */
    serviceOccurredOnOverride?: Date;
  } {
    const {
      pttResult,
      tk21Type,
      ilanDate,
      tk20CompletionMode,
      tk20CompletionDate,
      substituteRecipientBasis: dtoSubstituteRecipientBasis,
    } = dto;

    // DEBTOR-OF01-HISTORY-P04-A1-R2 (owner "STOP-03 RESOLUTION" — "Kesin yasaklar"): TK_20'ye
    // özgü alanlar başka hiçbir rejimde GÖNDERİLEMEZ — sessizce yok sayılmaz, fail-closed reddedilir.
    if (tk21Type !== Tk21Type.TK_20) {
      if (tk20CompletionMode !== undefined) {
        throw new BadRequestException(
          "tk20CompletionMode yalnız tk21Type=TK_20 olduğunda gönderilebilir"
        );
      }
      if (tk20CompletionDate !== undefined) {
        throw new BadRequestException(
          "tk20CompletionDate yalnız tk21Type=TK_20 olduğunda gönderilebilir"
        );
      }
      if (dtoSubstituteRecipientBasis !== undefined) {
        throw new BadRequestException(
          "substituteRecipientBasis yalnız TK m.20 + tk20CompletionMode=DELIVERED_TO_AUTHORIZED_PERSON için gönderilebilir"
        );
      }
    }

    // MPB-028(a) PR-2 blocker resolution (Decision B): TK m.20 yalnız operatörün AÇIKÇA
    // seçtiği bir hukuki rejimdir; PTT sonucundan (pttResult) hiçbir zaman otomatik
    // çıkarılmaz. Operatör tk21Type=TK_20 gönderdiğinde bu override PTT-bazlı çıkarımın
    // ÖNÜNE geçer (pttResult ne olursa olsun); eksik bilgide varsayılan tarih ÜRETİLMEZ.
    if (tk21Type === Tk21Type.TK_20) {
      // DEBTOR-OF01-HISTORY-P04-A1-R2 STOP-03 çözümü (owner "STOP-03 RESOLUTION"): m.20'nin
      // hangi alt-sonuçla tamamlandığı hiçbir mevcut PTT sinyalinden türetilemez — operatörün
      // AÇIKÇA seçtiği tk20CompletionMode ZORUNLUDUR. pttResultNote/muhtarlikDate/ilanDate'ten
      // TAHMİN edilmez (owner "Kesin yasaklar").
      if (!tk20CompletionMode) {
        throw new BadRequestException(
          "TK m.20 (muvakkaten başka yere gitme) seçimi için tk20CompletionMode zorunludur"
        );
      }
      if (!tk20CompletionDate) {
        throw new BadRequestException(
          "TK m.20 (muvakkaten başka yere gitme) seçimi için tk20CompletionDate zorunludur"
        );
      }
      if (
        tk20CompletionMode === Tk20CompletionMode.DELIVERED_TO_AUTHORIZED_PERSON &&
        !dtoSubstituteRecipientBasis
      ) {
        throw new BadRequestException(
          "tk20CompletionMode=DELIVERED_TO_AUTHORIZED_PERSON için substituteRecipientBasis zorunludur"
        );
      }

      // Kapıya yapıştırılan ihbarda tamamlanma günü yapıştırma günüdür; başka gün yazılmışsa hangisinin doğru olduğu seçilmez.
      if (tk20CompletionMode === Tk20CompletionMode.NOTICE_POSTED && ilanDate && ilanDate !== tk20CompletionDate) {
        throw new BadRequestException("TK 20'de ihbarnamenin kapıya yapıştırıldığı gün iki yerde farklı yazılmış. Mazbatadaki günü yazın.");
      }
      const tebligSayilmaDate = legalServiceDayOf({
        tk21Type: Tk21Type.TK_20, channel: tebligat.channel, ilanDate: null, deliveredAt: null,
        metadata: withNoticeRecord(null, { tk20: { mode: tk20CompletionMode, day: tk20CompletionDate } }) as Prisma.JsonObject,
      })!;

      return {
        status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
        nextAction: TebligatNextAction.BEKLE,
        tk21Type: Tk21Type.TK_20,
        tebligSayilmaDate,
        serviceRegimeCode: ServiceOccurrenceRegimeCode.TK_20_TEMPORARY_ABSENCE,
        serviceCompletionMode:
          tk20CompletionMode === Tk20CompletionMode.NOTICE_POSTED
            ? ServiceCompletionMode.NOTICE_POSTED
            : ServiceCompletionMode.DELIVERED_TO_AUTHORIZED_PERSON,
        substituteRecipientBasis: dtoSubstituteRecipientBasis
          ? (dtoSubstituteRecipientBasis as unknown as PrismaSubstituteRecipientBasis)
          : undefined,
        serviceOccurredOnOverride: new Date(tk20CompletionDate),
      };
    }

    // Başarılı teslim durumları
    if (
      pttResult === TebligatPttResult.TESLIM_EDILDI ||
      pttResult === TebligatPttResult.AYNI_KONUTTA_TESLIM ||
      pttResult === TebligatPttResult.ISYERINDE_TESLIM
    ) {
      return {
        status: TebligatStatus.TESLIM_EDILDI,
        nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI,
        serviceRegimeCode: ServiceOccurrenceRegimeCode.IMMEDIATE_SERVICE,
        // DEBTOR-OF01-HISTORY-P04-A1-R2: bu ayrım YENİ bir yorumlama DEĞİLDİR — TESLIM_EDILDI
        // (bizzat muhataba) ile AYNI_KONUTTA_TESLIM/ISYERINDE_TESLIM (yetkili/aynı konuttaki
        // kişiye) arasındaki fark zaten pttResult enum'unun kendi anlamıdır.
        serviceCompletionMode:
          pttResult === TebligatPttResult.TESLIM_EDILDI
            ? ServiceCompletionMode.DIRECT_RECIPIENT_DELIVERY
            : ServiceCompletionMode.DELIVERED_TO_AUTHORIZED_PERSON,
      };
    }

    // DEBTOR-OF01-HISTORY-P04-A1-R2 (owner "STOP-03 RESOLUTION" — TK 21/1 ve TK 21/2 notu):
    // serviceCompletionMode aşağıdaki TK_21_1/TK_21_2 dallarında BİLİNÇLİ OLARAK undefined
    // bırakılır. TK m.21 prosedürü fiziksel olarak muhtara tevdi + kapıya ihbarname yapıştırma
    // gerektirir, ancak mevcut pttResult=MUHTARLIGA_BIRAKILDI/IMTINA sinyali bunu AYRICA
    // doğrulayan bağımsız bir veri TAŞIMAZ — yalnız genel hukuki bilgiden (tk21Type değerinin
    // KENDİSİNDEN) çıkarım yapmak owner'ın açıkça yasakladığı bir uydurmadır ("Sırf tk21Type
    // değerinden completion mode uydurulmayacak"). Bu HARD STOP, işlemi durdurmaz (CHECK
    // constraint serviceCompletionMode=NULL'ı bu iki rejim için kabul eder, bkz. migration
    // occ_p04a1r2_completion_mode_consistent_with_regime_check) — yalnız bu alanı doldurmaz;
    // bulgu final raporda ayrıca owner'a bildirilir.
    // TK 21/1 ve 21/2'nin günü ihbarnamenin kapıya yapıştırıldığı gündür (soru 57). Girilmemişse muhtara bırakma günü, posta sonucu günü ya da
    // bugün onun yerine yazılmaz, sonuç incelemeye düşer (recordPttResult). Önceki girişte yazılmış olabilir.
    const servedOn = (regime: Tk21Type) => {
      const day = ilanDate ?? (carriesDays(tebligat, regime) ? tebligat.ilanDate : null);
      return day ? new Date(day) : undefined;
    };

    // Almaktan imtina, adresin türüne bakılmaksızın TK 21/1'dir: evrak muhtara bırakılır, ihbarname kapıya yapıştırılır, yapıştırma günü
    // tebliğ günüdür (Tebligat Kanunu m.21/1, Yönetmelik m.31/1-b ve m.32/1).
    if (pttResult === TebligatPttResult.IMTINA) {
      return {
        status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
        nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI,
        tk21Type: Tk21Type.TK_21_1,
        tebligSayilmaDate: servedOn(Tk21Type.TK_21_1),
        serviceRegimeCode: ServiceOccurrenceRegimeCode.TK_21_1,
      };
    }

    // Muhtarlığa bırakıldı
    if (pttResult === TebligatPttResult.MUHTARLIGA_BIRAKILDI) {
      // MERNİS adresinde muhtarlığa bırakıldı = 21/2 (gecikmesiz — MPB-028(a) düzeltmesi:
      // TK m.21/2 kapıya yapıştırma tarihi doğrudan tebliğ tarihidir, +15 gün TK m.20'ye
      // ait bir kuraldır ve buraya YANLIŞLIKLA uygulanıyordu; bkz. legal-time-authority-rebase.md §1.2)
      if (tebligat.addressType === TebligatAddressType.MERNIS) {
        return {
          status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
          nextAction: TebligatNextAction.BEKLE,
          tk21Type: Tk21Type.TK_21_2,
          tebligSayilmaDate: servedOn(Tk21Type.TK_21_2),
          serviceRegimeCode: ServiceOccurrenceRegimeCode.TK_21_2,
        };
      }

      // Bilinen adreste muhtarlığa bırakıldı = 21/1 (aynı gün)
      return {
        status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
        nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI,
        tk21Type: Tk21Type.TK_21_1,
        tebligSayilmaDate: servedOn(Tk21Type.TK_21_1),
        serviceRegimeCode: ServiceOccurrenceRegimeCode.TK_21_1,
      };
    }

    // Başarısız teslim durumları - MERNİS'e yönlendir
    if (
      pttResult === TebligatPttResult.ADRESTE_BULUNAMADI ||
      pttResult === TebligatPttResult.TASINMIS ||
      pttResult === TebligatPttResult.ADRES_YETERSIZ ||
      pttResult === TebligatPttResult.BINA_YIKILMIS ||
      pttResult === TebligatPttResult.ADRES_KAPALI ||
      pttResult === TebligatPttResult.TANIMIYOR
    ) {
      // Bilinen adreste başarısız = MERNİS'e git
      if (tebligat.addressType === TebligatAddressType.BILINEN) {
        return {
          status: TebligatStatus.IADE_GELDI,
          nextAction: TebligatNextAction.MERNIS_TEBLIGAT,
        };
      }

      // MERNİS'te de başarısız = İlanen tebligat
      if (tebligat.addressType === TebligatAddressType.MERNIS) {
        return {
          status: TebligatStatus.IADE_GELDI,
          nextAction: TebligatNextAction.ILANEN_TEBLIGAT,
        };
      }
    }

    // Vefat durumu
    if (pttResult === TebligatPttResult.VEFAT) {
      return {
        status: TebligatStatus.IADE_GELDI,
        nextAction: TebligatNextAction.YENI_ADRES_ARA,
      };
    }

    // Diğer durumlar
    return {
      status: TebligatStatus.IADE_GELDI,
      nextAction: TebligatNextAction.YENI_ADRES_ARA,
    };
  }

  /**
   * DEBTOR-OF01-HISTORY-P04-A1: pttResult (+ operatörün açıkça seçtiği TK m.20
   * override'ı) konfigürasyonundan deterministik serviceDateRole türetir. determinePttResultAction'ın
   * KENDİ dallanma mantığıyla (input sinyalleri üzerinden, tk21Type ÇIKTISI üzerinden DEĞİL)
   * birebir hizalıdır — yeni bir hukuki sınıflandırma İCAT ETMEZ, yalnız "hangi teslim/tevdi
   * MEKANİZMASI gözlemlendi" sorusuna cevap verir. Gerçek bir mekanizma gerçekleşmediği
   * durumlarda (başarısız/yönlendirme sonuçları — ör. adres bulunamadı, vefat) bilinçli olarak
   * null döner; bu "eksik veri" DEĞİLDİR (bkz. ServiceOccurrence migration CHECK constraint'i).
   * TypeScript'in kapalı pttResult enum'u normal koşullarda tüm dalları zorunlu kılar; ileride
   * enum'a yeni bir değer eklenip bu eşleme güncellenmezse fail-closed durur — belirsiz/
   * desteklenmeyen sonuç için uydurma role ÜRETİLMEZ (owner brief §7, TEST-14).
   */
  private deriveServiceDateRole(
    pttResult: TebligatPttResult,
    explicitTk21Type?: Tk21Type,
  ): ServiceOccurrenceServiceDateRole | null {
    if (explicitTk21Type === Tk21Type.TK_20) {
      // TK m.20 override, pttResult'tan BAĞIMSIZ önceliklidir (determinePttResultAction ile
      // aynı öncelik sırası) — status her zaman MUHTARLIGA_BIRAKILDI.
      return ServiceOccurrenceServiceDateRole.MUHTAR_DELIVERY;
    }

    switch (pttResult) {
      case TebligatPttResult.TESLIM_EDILDI:
      case TebligatPttResult.AYNI_KONUTTA_TESLIM:
      case TebligatPttResult.ISYERINDE_TESLIM:
        return ServiceOccurrenceServiceDateRole.DIRECT_DELIVERY;

      case TebligatPttResult.MUHTARLIGA_BIRAKILDI:
        // TK 21/1 (bilinen adres) veya TK 21/2 (MERNİS) — ikisi de fiziksel olarak muhtara
        // tevdi'dir (status=MUHTARLIGA_BIRAKILDI, determinePttResultAction'da her iki dal da).
        return ServiceOccurrenceServiceDateRole.MUHTAR_DELIVERY;

      case TebligatPttResult.IMTINA:
        // İmtina her adreste TK 21/1'dir (determinePttResultAction ile aynı).
        return ServiceOccurrenceServiceDateRole.MUHTAR_DELIVERY;

      // Başarısız/yönlendirme sonuçları (İADE_GELDI ailesi) — hiçbir teslim/tevdi mekanizması
      // GERÇEKLEŞMEDİ; addressTypeAtOccurrence yine de dolar (context fact, sonuçtan bağımsız
      // her zaman gözlemlenebilir), serviceDateRole bilinçli olarak null kalır.
      case TebligatPttResult.ADRESTE_BULUNAMADI:
      case TebligatPttResult.TASINMIS:
      case TebligatPttResult.ADRES_YETERSIZ:
      case TebligatPttResult.BINA_YIKILMIS:
      case TebligatPttResult.ADRES_KAPALI:
      case TebligatPttResult.TANIMIYOR:
      case TebligatPttResult.VEFAT:
      case TebligatPttResult.DIGER:
        return null;

      default: {
        const exhaustiveCheck: never = pttResult;
        throw new BadRequestException(
          `serviceDateRole belirlenemedi: bilinmeyen/desteklenmeyen pttResult (${String(exhaustiveCheck)})`,
        );
      }
    }
  }

  /**
   * Sonraki adım mesajını getir
   */
  private getNextActionMessage(
    nextAction: TebligatNextAction,
    tk21Type?: Tk21Type
  ): string {
    switch (nextAction) {
      case TebligatNextAction.MERNIS_TEBLIGAT:
        return "Bilinen adrese tebligat başarısız oldu. MERNİS adresine tebligat değerlendirilmelidir; TK 21/2 uygulanabilirliği adres kaydındaki karara bağlıdır.";
      case TebligatNextAction.ILANEN_TEBLIGAT:
        return "MERNİS adresine de tebligat yapılamadı. Sonraki tebligat yolunu avukat belirlesin."; // teyide kadar yol önerilmez (R06b S21 K5)
      case TebligatNextAction.TEBLIG_TAMAMLANDI:
        return "Tebligat başarıyla tamamlandı.";
      case TebligatNextAction.YENI_ADRES_ARA:
        return "Yeni adres araştırması yapılmalıdır.";
      case TebligatNextAction.BEKLE:
        return tk21Type === Tk21Type.TK_20
          ? "TK 20 sonucu kaydedildi."
          : "TK 21/2 sonucu kaydedildi. Tebliğ tarihini ve süreyi avukat kontrol etsin.";
      default:
        return "";
    }
  }

  // ==================== ADRES ÖNCELİK KONTROLÜ ====================

  /**
   * Adres öncelik kurallarını kontrol et
   * TK m.10: Önce bilinen adres, başarısız olursa MERNİS
   */
  async checkAddressPriority(
    tenantId: string,
    caseId: string,
    caseDebtorId?: string,
    requestedAddressType?: TebligatAddressType,
    heir?: Pick<RecipientDecision, "heirId" | "recipientName"> // terekede sıra her mirasçı için ayrı işler (soru 26/A)
  ): Promise<AddressPriorityCheck> {
    // Bu borçlu için önceki tebligatları getir; eski ekranın bağsız açtıkları, borçluları belliyse onun denemesidir (debtorLinkOf)
    const unlinkedOwn = caseDebtorId && (await debtorLinkOf(this.prisma, tenantId, { caseId, tebligatType: TO_DEBTOR_TYPES[0] }))?.id === caseDebtorId;
    const allPrevious = await (this.prisma as any).tebligat.findMany({
      where: {
        tenantId,
        caseId,
        ...(unlinkedOwn
          ? { OR: [{ caseDebtorId }, { caseDebtorId: null, tebligatType: { in: [...TO_DEBTOR_TYPES] } }] }
          : caseDebtorId && { caseDebtorId }),
      },
      orderBy: { createdAt: "desc" },
    });

    const previousTebligatlar = heir
      ? allPrevious.filter((t: Tebligat) => sameHeir(storedDecision(t.metadata, "recipientDecision"), { id: heir.heirId ?? "", name: heir.recipientName }))
      : allPrevious;

    // Önceki denemeleri analiz et
    const previousAttempts = previousTebligatlar
      .filter((t: any) => t.pttResult)
      .map((t: any) => ({
        addressType: t.addressType as TebligatAddressType,
        result: t.pttResult as TebligatPttResult,
        date: t.pttResultDate || t.createdAt,
      }));

    // Bilinen adrese hiç tebligat çıkılmamış mı?
    const bilinenAttempt = previousAttempts.find(
      (a: any) => a.addressType === TebligatAddressType.BILINEN
    );

    // Tarihi eksik olduğu için incelemeye düşen sonuç "başarılı" sayılmaz; insan kararı beklenir.
    const awaitsReview = awaitsTk212Review(
      previousTebligatlar.find((t: Tebligat) => t.pttResult && t.addressType === TebligatAddressType.BILINEN) ?? {},
    );

    // Bilinen adres başarısız mı?
    const bilinenFailed =
      bilinenAttempt &&
      [
        TebligatPttResult.ADRESTE_BULUNAMADI,
        TebligatPttResult.TASINMIS,
        TebligatPttResult.ADRES_YETERSIZ,
        TebligatPttResult.BINA_YIKILMIS,
        TebligatPttResult.ADRES_KAPALI,
        TebligatPttResult.TANIMIYOR,
      ].includes(bilinenAttempt.result);

    // Bilinen adres başarılı mı?
    const bilinenSuccess =
      bilinenAttempt &&
      [
        TebligatPttResult.TESLIM_EDILDI,
        TebligatPttResult.AYNI_KONUTTA_TESLIM,
        TebligatPttResult.ISYERINDE_TESLIM,
        TebligatPttResult.MUHTARLIGA_BIRAKILDI,
        TebligatPttResult.IMTINA,
      ].includes(bilinenAttempt.result);

    // Karar ver
    let mustUseBilinen = false;
    let canUseMernis = false;
    let suggestedAction: TebligatNextAction;
    let message: string;

    if (!bilinenAttempt) {
      // Hiç bilinen adrese tebligat çıkılmamış
      mustUseBilinen = true;
      canUseMernis = false;
      suggestedAction = TebligatNextAction.BEKLE;
      message = "Önce bilinen adrese tebligat çıkarılmalıdır (TK m.10).";
    } else if (bilinenSuccess && !awaitsReview) {
      // Bilinen adres başarılı
      mustUseBilinen = false;
      canUseMernis = false;
      suggestedAction = TebligatNextAction.TEBLIG_TAMAMLANDI;
      message = "Bilinen adrese tebligat başarılı olmuştur.";
    } else if (bilinenFailed && (await isCompanyTebligat(this.prisma, tenantId, { caseId, caseDebtorId, tebligatType: TO_DEBTOR_TYPES[0] }))) {
      suggestedAction = TebligatNextAction.ILANEN_TEBLIGAT;
      message = `Bilinen adres başarısız. ${COMPANY_NEXT_STEP}`;
    } else if (bilinenFailed) {
      // Bilinen adres başarısız, MERNİS'e geçilebilir
      mustUseBilinen = false;
      canUseMernis = true;
      suggestedAction = TebligatNextAction.MERNIS_TEBLIGAT;
      message = "Bilinen adres başarısız. MERNİS adresine tebligat çıkarılabilir; TK 21/2 uygulanabilirliği adres kaydındaki karara bağlıdır.";
    } else {
      // Beklemede
      mustUseBilinen = false;
      canUseMernis = false;
      suggestedAction = TebligatNextAction.BEKLE;
      message = awaitsReview ? "Bilinen adresteki muhtar sonucu inceleme bekliyor; tebliğ tarihi yazılmadı." : "Tebligat sonucu bekleniyor.";
    }

    return {
      currentAddressType: bilinenAttempt?.addressType || TebligatAddressType.BILINEN,
      canUseMernis,
      mustUseBilinen,
      previousAttempts,
      suggestedAction,
      message,
    };
  }

  // ==================== 21/2 SÜRE TAKİBİ ====================

  /**
   * TK 21/2 süresi dolan tebligatları kontrol et
   */
  async checkTk212Deadlines(tenantId?: string) {
    const now = new Date();

    const where: any = {
      status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
      tk21Type: Tk21Type.TK_21_2,
      tebligSayilmaDate: { lte: now },
      nextAction: TebligatNextAction.BEKLE,
    };

    if (tenantId) {
      where.tenantId = tenantId;
    }

    const expiredTebligatlar = await (this.prisma as any).tebligat.findMany({
      where,
      include: {
        case: { select: { id: true, fileNumber: true, tenantId: true } },
      },
    });

    // Süresi dolmuş olanları güncelle
    for (const tebligat of expiredTebligatlar) {
      await (this.prisma as any).tebligat.update({
        where: { id: tebligat.id },
        data: {
          status: TebligatStatus.TEBLIG_EDILMIS_SAYILDI,
          nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI,
        },
      });

      this.logger.log(
        `TK 21/2 süresi doldu - Tebliğ edilmiş sayıldı: ${tebligat.case?.fileNumber}`
      );
    }

    return expiredTebligatlar;
  }

  // ==================== İSTATİSTİKLER ====================

  /**
   * Tebligat özeti getir
   *
   * `caseFilter` (F02 P3): yalnız bayrak açıkken denetleyiciden gelir — sayılan satırların DOSYASI bu süzgece uymalı
   * (liste kapsamıyla tutarlı). Yoksa davranış aynı.
   */
  async getSummary(tenantId: string, caseId?: string, caseFilter?: Prisma.CaseWhereInput): Promise<TebligatSummary> {
    const where: any = { tenantId };
    if (caseId) {
      where.caseId = caseId;
    }
    if (caseFilter) {
      where.case = caseFilter;
    }

    const [total, hazirlanan, gonderilen, teslimEdilen, iadeGelen, tebligEdilmisSayilan] =
      await Promise.all([
        (this.prisma as any).tebligat.count({ where }),
        (this.prisma as any).tebligat.count({
          where: { ...where, status: TebligatStatus.HAZIRLANDI },
        }),
        (this.prisma as any).tebligat.count({
          where: { ...where, status: TebligatStatus.GONDERILDI },
        }),
        (this.prisma as any).tebligat.count({
          where: { ...where, status: TebligatStatus.TESLIM_EDILDI },
        }),
        (this.prisma as any).tebligat.count({
          where: { ...where, status: TebligatStatus.IADE_GELDI },
        }),
        (this.prisma as any).tebligat.count({
          where: { ...where, status: TebligatStatus.TEBLIG_EDILMIS_SAYILDI },
        }),
      ]);

    // Bekleyen işlem = MERNİS'e yönlendirilmesi gereken + İlanen tebligat bekleyen + TK 21/2 incelemesi bekleyen
    const bekleyenIslem = await (this.prisma as any).tebligat.count({
      where: {
        ...where,
        OR: [{ nextAction: { in: [TebligatNextAction.MERNIS_TEBLIGAT, TebligatNextAction.ILANEN_TEBLIGAT] } }, AWAITING_TK21_2_REVIEW],
      },
    });

    return {
      total,
      hazirlanan,
      gonderilen,
      teslimEdilen,
      iadeGelen,
      tebligEdilmisSayilan,
      bekleyenIslem,
    };
  }

  /**
   * Bekleyen işlemleri getir (MERNİS'e yönlendirilmesi gereken vs.)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.getPendingActions() → GET /tebligat/pending-actions (bekleyen tebligat aksiyonları)
  /// </remarks>
  async getPendingActions(tenantId: string) {
    const tebligatlar = await (this.prisma as any).tebligat.findMany({
      where: {
        tenantId,
        OR: [
          {
            nextAction: {
              in: [
                TebligatNextAction.MERNIS_TEBLIGAT,
                TebligatNextAction.ILANEN_TEBLIGAT,
                TebligatNextAction.YENI_ADRES_ARA,
              ],
            },
          },
          AWAITING_TK21_2_REVIEW,
        ],
      },
      include: {
        case: { select: { id: true, fileNumber: true, executionFileNumber: true } },
      },
      orderBy: { pttResultDate: "asc" },
    });

    return this.withCaseDebtorLifecycleMetadata(tenantId, tebligatlar);
  }

  // ==================== OTOMATİK MERNİS TEBLİGATI ====================

  /**
   * Başarısız bilinen adres tebligatı için otomatik MERNİS tebligatı oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TebligatController.createMernisTebligat() → POST /tebligat/:id/create-mernis (başarısız bilinen adres tebligatından MERNİS tebligatı oluşturma)
  /// </remarks>
  async createMernisTebligat(tenantId: string, failedTebligatId: string, mernisAddress: string, given: AddressJustificationInput & { caseDebtorId?: string } = {}, actorUserId?: string) {
    const failedTebligat = await this.findById(tenantId, failedTebligatId);

    if (failedTebligat.addressType !== TebligatAddressType.BILINEN) {
      throw new BadRequestException("Sadece bilinen adres tebligatı için MERNİS tebligatı oluşturulabilir");
    }

    if (failedTebligat.nextAction !== TebligatNextAction.MERNIS_TEBLIGAT) {
      throw new BadRequestException("Bu tebligat için MERNİS tebligatı önerilmiyor");
    }

    const { caseId, tebligatType } = failedTebligat;
    const caseDebtorId = await this.debtorOf(tenantId, failedTebligat, given.caseDebtorId);
    if (caseDebtorId) {
      await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(
        tenantId,
        caseDebtorId,
        { expectedCaseId: caseId }
      );
    }
    await this.assertNoSeparateReview(tenantId, { caseId, tebligatType, caseDebtorId });
    if (await isCompanyTebligat(this.prisma, tenantId, { caseId, tebligatType, caseDebtorId })) throw new BadRequestException(COMPANY_TK21_2_CLOSED);
    if (!caseDebtorId && TO_DEBTOR_TYPES.includes(tebligatType) && (await this.prisma.caseDebtor.count({ where: { caseId, case: { tenantId } } }))) {
      throw new BadRequestException(CHOOSE_DEBTOR);
    }

    // Yeni MERNİS tebligatı oluştur
    const mernisTebligat = await this.createToAddress(tenantId, given, actorUserId, {
      tenantId,
      caseId: failedTebligat.caseId,
      caseDebtorId,
      tebligatType,
      addressType: TebligatAddressType.MERNIS,
      addressText: mernisAddress,
      recipientName: failedTebligat.recipientName,
      recipientTcVkn: failedTebligat.recipientTcVkn,
      channel: failedTebligat.channel,
      status: TebligatStatus.HAZIRLANDI,
      notes: `Bilinen adres başarısız (${failedTebligat.pttResult}). MERNİS adresine tebligat.`,
    });

    // Eski tebligatın sonraki adımını güncelle
    await (this.prisma as any).tebligat.update({
      where: { id: failedTebligatId },
      data: { nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI },
    });

    return mernisTebligat;
  }
}
