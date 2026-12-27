import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  Optional,
} from "@nestjs/common";
import { Prisma, Tebligat } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { limited } from "@/common/f03-boundary";
import { DebtorService } from "../debtor/debtor.service";
import { addressFullText } from "../debtor/address-edit";
import { AuditService } from "../audit/audit.service";
import { COMPANY_NEXT_STEP, COMPANY_TK21_2_CLOSED } from "../debtor/address-legal-rules";
import { addressVerificationFields } from "../debtor/address-verification-basis";
import { ADDRESS_ORIGIN_SELECT, AddressJustificationInput, foreignSelectionAudit, justifyForeignAddress } from "../debtor/foreign-address-selection";
import { DELIVERY_STATUSES } from "../debtor/service-status-history";
import { AWAITING_TK21_2_REVIEW, awaitsTk212Review, describeTk212Review, isCompanyTebligat, separateReviewOf, tk212DecisionOf } from "../debtor/tk212-review";
import { serviceDateConflicts, type ServiceDateConflict } from "../debtor/service-date-conflict";
import { CHOOSE_DEBTOR, debtorLinkOf, isThirdPartyNotice, TO_DEBTOR_TYPES } from "../debtor/tebligat-debtor-link";
import { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { closeTk212ReviewTask, openTk212ReviewTask } from "./tk212-review-task";
import { foldField } from "@/common/address-hash.util";
import { isAssignedLawyer } from "../debtor/assigned-lawyer";
import { ActingLawyerResolverService } from "../lawyer/acting-lawyer-resolver.service";
import { decideRecipient, isElectronic, ONLY_ASSIGNED_LAWYER, recipientAudit, sameHeir, storedDecision, withDecision, withoutReview, type RecipientDecision } from "./recipient-decision";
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

@Injectable()
export class TebligatService {
  private readonly logger = new Logger(TebligatService.name);

  // TK m.20 (muvakkaten başka yere gitme) için kapıya yapıştırma + bekleme süresi (gün).
  // MPB-028(a) PR-2 blocker resolution: yalnız operatörün açıkça tk21Type=TK_20 seçtiği
  // dalda kullanılır (determinePttResultAction) — TK 21/1 ve 21/2 gecikmesizdir, bu sabiti
  // KULLANMAZ.
  private readonly TK_20_DAYS = 15;

  constructor(
    private prisma: PrismaService,
    private debtorService: DebtorService, // PR-D5-b-1: CaseDebtor senkronu
    private uetsService: UetsService, // PR-S1: UETS/KEP teslim durumu
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
    private serviceOccurrenceService: ServiceOccurrenceService, // DEBTOR-OF01-HISTORY-P03
    private domainEventIngestService: DomainEventIngestService, // DEBTOR-OF01-HISTORY-P03
    @Optional() private readonly audit?: AuditService, // yoksa borçluya ait sayılmayan adrese tebligat yazılamaz (R06b S21 K6)
    @Optional() private readonly legalPeriods?: LegalPeriodCalculationService, // yoksa olası süre "hesaplanamadı" diye söylenir (R06b S21 K7)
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
   * İki hâl: rejim karar yüzünden hiç yazılmadı, ya da rejim yazıldıktan sonra bu karar verildi. İkincisi kararı okur; özel hukuk
   * tüzel kişisine eskiden yazılmış TK 21/2 sonucu da işaretlenir, kaydı değişmez (soru 25/B). Kısıtlı profil
   * kararı okuyamaz ve posta sonucu da yazamaz, orada yalnız birincisi işaretlenir. İşaretli satır olası son günü ve nedeni de taşır.
   */
  private async withTk212Review<T extends object>(tenantId: string, rows: T[]) {
    return Promise.all(rows.map(async (row) => {
      const tebligat = row as unknown as Tebligat;
      const awaiting = awaitsTk212Review(tebligat);
      const contradicted = !limited && tebligat.status === "MUHTARLIGA_BIRAKILDI" && tebligat.tk21Type === "TK_21_2";
      const required = awaiting || (contradicted && ((await tk212DecisionOf(this.prisma, tenantId, tebligat)) === "NOT_APPLICABLE" || (await isCompanyTebligat(this.prisma, tenantId, tebligat))));
      // Muhatap ve gerekçeyle kapatılabilen inceleme (soru 26/A): yalnız tereke / kamu kurumu borçlusunun evrakı.
      const separate = awaiting && !limited ? await separateReviewOf(this.prisma, tenantId, tebligat) : null;
      return { ...row, recipientReviewOpen: !!separate && !separate.mixed, tk21_2ReviewRequired: required, tk21_2Review: required ? await describeTk212Review(this.prisma, this.legalPeriods, tenantId, tebligat) : undefined };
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
    if (!userId || limited || !(await isAssignedLawyer(db, this.actingLawyer, tenantId, userId, { id: caseId }))) throw new ForbiddenException(ONLY_ASSIGNED_LAWYER);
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
  async update(tenantId: string, id: string, dto: UpdateTebligatDto) {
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

    return this.updateIfStill(
      { id, ...(changesResult && { pttResult: null, deliveredAt: null, tk21Type: null }) },
      {
        status: changesResult ? dto.status : undefined,
        sentAt: dto.sentAt ? new Date(dto.sentAt) : undefined,
        deliveredAt: changesResult ? deliveredAt : undefined,
        notes: dto.notes,
        barcodeNo: dto.barcodeNo,
      },
      RESULT_ENTERED,
    );
  }

  /** Koşulu yazma anında arar: okumayla yazma arasında başka istek satırı değiştirdiyse hiçbir şey yazılmaz. */
  private async updateIfStill(where: Prisma.TebligatWhereUniqueInput, data: Prisma.TebligatUncheckedUpdateInput, refusal: string): Promise<Tebligat> {
    try {
      return await this.prisma.tebligat.update({ where, data });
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
      { id, status: TebligatStatus.HAZIRLANDI },
      { status: TebligatStatus.GONDERILDI, sentAt: new Date(), barcodeNo },
      "Yalnız hazırlanmış tebligat gönderildi olarak işaretlenir. Listeyi yenileyip güncel duruma bakın.",
    );
  }

  // ==================== PTT SONUCU İŞLEME ====================

  /**
   * PTT sonucunu kaydet ve sonraki adımı belirle
   */
  async recordPttResult(tenantId: string, id: string, dto: RecordPttResultDto, actorUserId: string) {
    const stored = await this.findById(tenantId, id);
    const decided = storedDecision(stored.metadata, "recipientDecision");
    if (decided && isElectronic(stored.channel)) {
      throw new BadRequestException("Elektronik tebligata posta sonucu girilmez; tebliğ günü TK 7/a'ya göre ayrıca belirlenir.");
    }
    // Eski ekranın açtığı bağsız tebligat, borçlusu belliyse ya da seçildiyse bu sonuçla birlikte borçluya bağlanır (R06b S21 K7).
    const caseDebtorId = await this.debtorOf(tenantId, stored, dto.caseDebtorId);
    const tebligat = { ...stored, caseDebtorId };

    const updateData: any = {
      ...(caseDebtorId && !stored.caseDebtorId && { caseDebtorId }),
      pttResult: dto.pttResult,
      pttResultDate: dto.pttResultDate ? new Date(dto.pttResultDate) : new Date(),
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

    // Özel hukuk tüzel kişisinde MERNİS / TK 21/2 yolu önerilmez; satır, yolu avukatın belirleyeceği işler arasında bekler (soru 25/B).
    const company = action.nextAction === TebligatNextAction.MERNIS_TEBLIGAT && (await isCompanyTebligat(this.prisma, tenantId, tebligat));
    const nextAction = company ? TebligatNextAction.ILANEN_TEBLIGAT : action.nextAction;

    // TK 21/2 rejimi ve tebliğ sayılma tarihi yalnız "uygulanabilir" kararı ve girilmiş ihbar tarihi varken kesin yazılır; yoksa yalnız olgu
    // kaydedilir, sonuç insan incelemesine düşer (R06b S21 K7). İhbar tarihi önceki girişte yazılmış olabilir.
    // TK 21/1 de muhtara bırakılma tarihi olmadan yazılmaz (owner kararı 27.12.2026, soru 27/a).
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
    // Olası süre bu tarihten sayılabilir: girilmemiş posta tarihi bugünün tarihiyle doldurulmaz, önce kaydedilmiş tarih korunur (R06b S21 K7).
    // Kesin TK 21 sonucunda da öyle, ancak başka sonucun tarihi devralınmaz; tarih yoksa olgu ve borçlu tarihi tebliğ gününden yazılır (soru 27/a).
    // TK 20'nin tebliğ günü +15'li olduğu için kullanılmaz.
    const isArticle21 = tk21Type === Tk21Type.TK_21_1 || tk21Type === Tk21Type.TK_21_2;
    const keepsResultDate = !dto.pttResultDate && (reviewRequired || isArticle21);
    const keptResultDate: Date | null = keepsResultDate && (reviewRequired || tebligat.pttResult === dto.pttResult) ? tebligat.pttResultDate ?? null : null;
    if (keepsResultDate) updateData.pttResultDate = keptResultDate;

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

    // Teslim edildiyse
    if (status === TebligatStatus.TESLIM_EDILDI) {
      updateData.deliveredAt = dto.pttResultDate ? new Date(dto.pttResultDate) : new Date();
    }

    // İade geldiyse
    if (status === TebligatStatus.IADE_GELDI) {
      updateData.returnedAt = dto.pttResultDate ? new Date(dto.pttResultDate) : new Date();
    }

    // PR-D5-b-1: Tebligat sonucu + CaseDebtor senkronu AYNI TRANSACTION (atomik; sync başarısızsa
    // Tebligat de yazılmaz → divergence yok, kullanıcı retry eder). caseDebtorId yoksa NO-OP.
    const serviceStatus = TEBLIGAT_TO_SERVICE_STATUS[status];
    // Bir mirasçıya yapılan tebliğ ötekilere yapılmış sayılmaz: borçlu kartı terekenin tamamı için değişmez (soru 26/A).
    const oneHeir = decided?.kind === "ESTATE";
    const shouldSync = !oneHeir && !reviewRequired && !!tebligat.caseDebtorId && SYNC_SERVICE_STATUSES.has(serviceStatus);
    const returnReason = status === TebligatStatus.IADE_GELDI ? (PTT_RESULT_TO_RETURN_REASON[dto.pttResult] || "OTHER") : null;
    const actionDate = dto.pttResultDate ? new Date(dto.pttResultDate) : keptResultDate ?? (isArticle21 ? tebligSayilmaDate : undefined) ?? new Date();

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
    const boundedSourceNote: string | null = [...declared, dto.pttResultNote].filter(Boolean).join(". ").slice(0, 500) || null;

    // DEBTOR-OF01-HISTORY-P04-A1: deadline-hesabı için gerekli immutable context/raw fact'ler.
    // addressTypeAtOccurrence Tebligat'ın (transaction-öncesi, doğrulanmış) addressType'ından
    // HER ZAMAN türetilir — mutable Tebligat'a deadline-consumer aşamasında GERİ DÖNMEYE gerek
    // bırakmaz (owner brief §7). serviceDateRole belirsiz/desteklenmeyen bir pttResult için
    // uydurma üretilmez — deriveServiceDateRole fail-closed throw eder (owner brief §7/STOP-03).
    const addressTypeAtOccurrence = tebligat.addressType as any;
    const serviceDateRole = reviewRequired ? null : this.deriveServiceDateRole(dto.pttResult, addressTypeAtOccurrence, dto.tk21Type);

    // DEBTOR-OF01-HISTORY-P04-A1-R2 (owner "STOP-03 RESOLUTION": "tk20CompletionDate
    // occurrence.occurredOn'a taşınmalı"): yalnız ServiceOccurrence.occurredOn için geçerlidir —
    // actionDate'in DİĞER kullanımları (CaseDebtor senkronu, DomainEvent occurredAt/payload)
    // BİLİNÇLİ OLARAK dokunulmadan actionDate/pttResultDate kullanmaya devam eder (owner brief:
    // "NARROW ... WRITE-PATH ONLY" — yalnız ServiceOccurrence yazım yolu kapsamı).
    const serviceOccurrenceOccurredOn = serviceOccurredOnOverride ?? actionDate;

    const review = reviewRequired ? await describeTk212Review(this.prisma, this.legalPeriods, tenantId, { ...tebligat, ...updateData }) : undefined;
    let withdrawal: Awaited<ReturnType<DebtorService["withdrawTk212StatusInTx"]>> = { withdrawn: false };
    let dropsRegime = false;
    let previousRegime: string | undefined;
    let hadResult = false; // sonuç girilmemiş tebligat borçluya hiçbir şey yazmamıştır

    const updated = await this.prisma.$transaction(async (tx) => {
      // Aynı tebligata eşzamanlı girilen iki sonuç sıraya girer: önceki rejim, ötekinin yazımı bittikten sonra okunur.
      const [current] = await tx.$queryRaw<{ caseDebtorId: string | null; tk21Type: Tk21Type | null; hadResult: boolean; awaited: boolean; metadata: unknown }[]>`
        SELECT "caseDebtorId", "tk21Type"::text AS "tk21Type", ("pttResult" IS NOT NULL OR "deliveredAt" IS NOT NULL OR "tk21Type" IS NOT NULL) AS "hadResult",
          ("status" = 'MUHTARLIGA_BIRAKILDI' AND "tk21Type" IS NULL) AS "awaited", "metadata"
        FROM "Tebligat" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
      if (current?.caseDebtorId && current.caseDebtorId !== caseDebtorId) {
        throw new ConflictException("Tebligat bu sırada başka bir borçluya bağlandı. Listeyi yenileyip sonucu yeniden girin.");
      }
      dropsRegime = dropsRegimeFrom(current?.tk21Type);
      previousRegime = current?.tk21Type ? REGIME_LABEL[current.tk21Type] : undefined;
      hadResult = !!current?.hadResult;
      const upd = await (tx as any).tebligat.update({ where: { id }, data: { ...(dropsRegime && { tk21Type: null, tebligSayilmaDate: null }), ...updateData, ...(storedDecision(current?.metadata, "recipientReview") && { metadata: withoutReview(current?.metadata) }) } });
      if (dropsRegime && tebligat.caseDebtorId) {
        withdrawal = await this.debtorService.withdrawTk212StatusInTx(tx, { tenantId, caseDebtorId: tebligat.caseDebtorId, tebligatId: id, userId: actorUserId, regime: previousRegime });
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
      const event: DomainEvent = {
        header: {
          eventId: randomUUID(),
          aggregateType: "Case",
          aggregateId: tebligat.caseId,
          eventType: "SERVICE_OCCURRENCE_RECORDED",
          occurredAt: actionDate.toISOString(),
          occurredAtConfidence: "USER_DECLARED",
          actor: { type: "HUMAN", userId: actorUserId },
          tenantId,
        },
        payload: {
          serviceOccurrenceId: occurrenceResult.occurrence.id,
          sourceTebligatId: tebligat.id,
          occurrenceType: "POSTAL_DELIVERY_RESULT",
          occurredOn: actionDate.toISOString(),
          recordedAt: occurrenceResult.occurrence.recordedAt.toISOString(),
        },
      };
      await this.domainEventIngestService.appendInTransaction(tx, event);

      if (review) await openTk212ReviewTask(tx, { tenantId, caseId: tebligat.caseId, tebligatId: id, kind: separate ? "SEPARATE" : tk21Type === Tk21Type.TK_21_1 && !tebligSayilmaDate ? "TK_21_1_DATE" : "TK_21_2", description: [review.text, ...declared].filter(Boolean).join(" ") });
      else if (current?.awaited) await closeTk212ReviewTask(tx, tenantId, id);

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
        possibleLastDay: review.possibleLastDay,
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
          `. ${review.text}`,
      };
    }

    // Yeni sonuç borçluya tebliğ tarihi yazmıyorsa, geri almadan sonra borçluda duran tarih söylenir.
    const keptDate = shouldSync && DELIVERY_STATUSES.includes(serviceStatus) ? undefined : withdrawal.remainingDate;
    const dateUnknown = !!keptDate && hadResult && !withdrawal.dateSourceKnown;
    return {
      tebligat: updated,
      nextAction,
      message:
        (separate?.mixed
          ? "Sonuç kaydedildi. Tebligatın hangi borçluya çıkarıldığı kayıtlı değil; sonraki tebligatı oluştururken borçluyu seçin."
          : separate
          ? `Sonuç kaydedildi. ${separate.of[0].toLocaleUpperCase("tr")}${separate.of.slice(1)} tebligatı ayrı inceleme gerektirir; sonraki adımı görevli avukat belirlesin.`
          : company
          ? `Bilinen adrese tebligat başarısız oldu. ${COMPANY_NEXT_STEP}`
          : this.getNextActionMessage(nextAction, tk21Type)) +
        (oneHeir ? " Sonuç yalnız bu mirasçı içindir; borçlu kartındaki tebliğ durumu değişmedi." : "") +
        (dropsRegime ? ` ${dateUnknown ? "Tebligattaki önceki" : "Önceki"} ${previousRegime} sonucu ve tarihi geri alındı.` : "") +
        (dateUnknown ? ` Dikkat: borçludaki tebliğ tarihinin (${keptDate}) hangi kayda dayandığı doğrulanamadı; bu tarih geri alınmadı, kontrol edin.` : "") +
        (keptDate && !dateUnknown ? ` Borçluda bu tebligata bağlı olmayan tebliğ tarihi duruyor: ${keptDate}.` : ""),
    };
  }

  /**
   * PR-S1: UETS/KEP elektronik tebligat sonucunu kanonik duruma akıtır (ölü-uç kapatma).
   * recordPttResult'ın elektronik ikizi: UETS/KEP teslim durumu sorgulanır → TebligatStatus +
   * CaseDebtor.serviceStatus AYNI TRANSACTION'da (atomik) güncellenir, commit sonrası istihbarat
   * tetiklenir. Kanal UETS/KEP olarak korunur (D4e-2 [B] e-tebligat fiziksel-teyit tetiği için ŞART).
   * Yalnız terminal sonuçlar (TESLIM_EDILDI→DELIVERED) CaseDebtor'a yansır; ara durumlar no-op.
   * caseDebtorId yoksa sync NO-OP. NOT: checkDeliveryStatus şu an mock; gerçek UETS/KEP API ile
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

    // UETS/KEP teslim durumu (mock/gerçek API). Deterministik mock TESLIM_EDILDI döner.
    const delivery = await this.uetsService.checkDeliveryStatus(tebligat.barcodeNo);

    const tebligatStatus = ELECTRONIC_DELIVERY_TO_TEBLIGAT_STATUS[delivery.status];
    if (!tebligatStatus) {
      // Ara durum (GONDERILDI/OKUNAMADI) → terminal sonuç değil, durumu değiştirme.
      return { tebligat, synced: false, message: "Elektronik tebligat henüz sonuçlanmadı" };
    }

    const actionDate = delivery.deliveredAt ? new Date(delivery.deliveredAt) : new Date();
    const updateData: any = { status: tebligatStatus };
    if (tebligatStatus === TebligatStatus.TESLIM_EDILDI) {
      updateData.deliveredAt = actionDate;
      updateData.notes = `${tebligat.channel} teslim edildi. No: ${tebligat.barcodeNo}`;
    } else if (tebligatStatus === TebligatStatus.IPTAL) {
      updateData.notes = `${tebligat.channel} hata: ${delivery.errorMessage || "bilinmeyen"}`;
    }

    const serviceStatus = TEBLIGAT_TO_SERVICE_STATUS[tebligatStatus];
    const shouldSync = !!tebligat.caseDebtorId && SYNC_SERVICE_STATUSES.has(serviceStatus);

    let syncResult: { debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null } | null = null;

    const updated = await this.prisma.$transaction(async (tx) => {
      const upd = await (tx as any).tebligat.update({ where: { id }, data: updateData });
      if (shouldSync && storedDecision(tebligat.metadata, "recipientDecision")?.kind !== "ESTATE") { // tek mirasçı (soru 26/A)
        syncResult = await this.debtorService.syncServiceStatusInTx(tx, {
          tenantId,
          caseDebtorId: tebligat.caseDebtorId,
          newStatus: serviceStatus,
          channel: tebligat.channel, // UETS | KEP — KORUNUR (istihbarat [B] tetiği için kritik)
          returnReason: null,
          addressId: tebligat.addressId || null,
          addressText: tebligat.addressText,
          actionDate,
        });
      }
      return upd;
    });

    // Commit sonrası: istihbarat tetiği — ORTAK method. E-tebligat DELIVERED + UETS/KEP + adres →
    // fiziksel teyit eksikse istihbarat görevi açar (D4e-2 [B]). best-effort.
    if (syncResult) {
      const sr = syncResult as { debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null };
      await this.debtorService.runServiceResultIntelligence(tenantId, sr.debtorId, sr.addressId, sr.newStatus, sr.channel, sr.returnReason);
    }

    return { tebligat: updated, synced: !!syncResult };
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
     * sağlar. tebligSayilmaDate (LEGACY, hâlâ ilanDate??muhtarlikDate kullanır, hâlâ koşulsuz
     * +15 gün) BİLİNÇLİ OLARAK bu görevde DOKUNULMAZ — o P04-B-R2'nin (ortak hesap çekirdeği)
     * kapsamıdır; bu iki tarih kaynağının GEÇİCİ olarak ayrışması beklenen bir sonuçtur.
     */
    serviceOccurredOnOverride?: Date;
  } {
    const {
      pttResult,
      tk21Type,
      muhtarlikDate,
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
    // ÖNÜNE geçer (pttResult ne olursa olsun); gerekli kanıt tarihi (ilanDate veya
    // muhtarlikDate) yoksa fail-closed — sessizce varsayılan tarih (new Date()) ÜRETİLMEZ.
    if (tk21Type === Tk21Type.TK_20) {
      const evidenceDateRaw = ilanDate ?? muhtarlikDate;
      if (!evidenceDateRaw) {
        throw new BadRequestException(
          "TK m.20 (muvakkaten başka yere gitme) seçimi için ilanDate veya muhtarlikDate zorunludur"
        );
      }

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

      // tebligSayilmaDate: LEGACY alan, BİLİNÇLİ OLARAK dokunulmadı (bkz. serviceOccurredOnOverride
      // yorumu) — hâlâ ilanDate??muhtarlikDate kullanır, hâlâ koşulsuz +15 gün ekler. Bu davranış
      // P04-B-R2'nin (ortak hesap çekirdeği) kapsamındadır, bu görevde DEĞİŞTİRİLMEZ.
      const tebligSayilmaDate = new Date(evidenceDateRaw);
      tebligSayilmaDate.setDate(tebligSayilmaDate.getDate() + this.TK_20_DAYS);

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
    // TK 21/1'in günü muhtara bırakılma tarihidir; girilmemişse bugünün tarihi yazılmaz, sonuç incelemeye düşer (soru 27/a).
    const leftDate = muhtarlikDate ?? tebligat.muhtarlikDate;

    // İmtina durumu (21/1)
    if (pttResult === TebligatPttResult.IMTINA) {
      // Bilinen adreste imtina = 21/1 (aynı gün tebliğ)
      if (tebligat.addressType === TebligatAddressType.BILINEN) {
        return {
          status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
          nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI,
          tk21Type: Tk21Type.TK_21_1,
          tebligSayilmaDate: leftDate ? new Date(leftDate) : undefined,
          serviceRegimeCode: ServiceOccurrenceRegimeCode.TK_21_1,
        };
      }
    }

    // Muhtarlığa bırakıldı
    if (pttResult === TebligatPttResult.MUHTARLIGA_BIRAKILDI) {
      // MERNİS adresinde muhtarlığa bırakıldı = 21/2 (gecikmesiz — MPB-028(a) düzeltmesi:
      // TK m.21/2 kapıya yapıştırma tarihi doğrudan tebliğ tarihidir, +15 gün TK m.20'ye
      // ait bir kuraldır ve buraya YANLIŞLIKLA uygulanıyordu; bkz. legal-time-authority-rebase.md §1.2)
      if (tebligat.addressType === TebligatAddressType.MERNIS) {
        // İhbar tarihi yoksa tarih de yoktur; bugünün tarihi yazılmaz, sonuç incelemeye düşer (recordPttResult).
        const noticeDate = ilanDate ?? tebligat.ilanDate;

        return {
          status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
          nextAction: TebligatNextAction.BEKLE,
          tk21Type: Tk21Type.TK_21_2,
          tebligSayilmaDate: noticeDate ? new Date(noticeDate) : undefined,
          serviceRegimeCode: ServiceOccurrenceRegimeCode.TK_21_2,
        };
      }

      // Bilinen adreste muhtarlığa bırakıldı = 21/1 (aynı gün)
      return {
        status: TebligatStatus.MUHTARLIGA_BIRAKILDI,
        nextAction: TebligatNextAction.TEBLIG_TAMAMLANDI,
        tk21Type: Tk21Type.TK_21_1,
        tebligSayilmaDate: leftDate ? new Date(leftDate) : undefined,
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
   * DEBTOR-OF01-HISTORY-P04-A1: pttResult + addressType (+ operatörün açıkça seçtiği TK m.20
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
    addressType: TebligatAddressType,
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
        // Yalnız bilinen adreste imtina TK 21/1 (muhtar tevdi) sayılır — MERNİS'te imtina
        // determinePttResultAction'da hiçbir özel dala girmez, generic İADE_GELDI'ye düşer.
        return addressType === TebligatAddressType.BILINEN
          ? ServiceOccurrenceServiceDateRole.MUHTAR_DELIVERY
          : null;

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
        // 15 gün yalnız TK m.20 hesabındadır (TK_20_DAYS); TK 21/2 için söylenmez (R06b S21 K4).
        return tk21Type === Tk21Type.TK_20
          ? `TK m.20 süresi bekleniyor (ihbar + ${this.TK_20_DAYS} gün).`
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
