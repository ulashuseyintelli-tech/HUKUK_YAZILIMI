import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "@/prisma/prisma.service";
import { limited } from "@/common/f03-boundary";
import { addressRows } from "@/common/f03-read-fields";
import { findOrCreateDebtorAddress } from "@/common/address-hash.util"; // RFA-006 adres dedup
import {
  AddressType,
  AddressSubType,
  AddressSource,
  AddressRiskFlag,
  LegalPriority,
  DebtorType,
  ServiceReturnReason,
  Prisma,
} from "@prisma/client";
import { addressFullText, deleteDebtorAddress, editDebtorAddress, recordAddressHistory } from "./address-edit";
import { AddressLegalStatus, COMPANY_NEXT_STEP, COMPANY_TK21_2_CLOSED, foreignAddressWarning, ownAddressesFirst, SERVICE_ELIGIBILITY, TK21_2_ELIGIBILITY, typeDerivedFields } from "./address-legal-rules";
import {
  addressConfidenceScore,
  isRegistryQuerySource,
  addressVerificationFields,
  AddressVerificationBasis,
  losesUnsupportedVerification,
  MANUAL_VERIFICATION_BASIS,
  misstatesInstitution,
  verifiedSourceAfterEdit,
  verifiedTextChanges,
  typeColumnsFor,
} from "./address-verification-basis";
import { CaseDebtorLifecycleGuardService } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service";
import { AuditService } from "@/modules/audit/audit.service";
import type { AuditActor } from "@/modules/client/client.service";
// DBND-D6A-2: paylaşılan Debtor cross-case bildirimi (backend-only, best-effort).
import { DebtorCrossCaseNotificationService } from "./debtor-cross-case-notification.service";
import { AddressJustificationInput, foreignSelectionAudit, justifyForeignAddress } from "./foreign-address-selection";
import { attemptsInForce } from "./service-status-history";
import { previousDecisionOf, type PreviousDecision } from "./tk212-review";
import { ActingLawyerResolverService } from "../lawyer/acting-lawyer-resolver.service";
import { isAssignedLawyer } from "./assigned-lawyer";
import { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { ServiceOccurrenceDeadlineCalculationService } from "../legal-deadline/service-occurrence-deadline-calculation.service";
import { refreshingDebtorTerms } from "../tebligat/service-term-refresh";
import { requiredDayInput } from "../../common/calendar-day.validator";

// Re-export for controller
export type AddressRiskFlagType = AddressRiskFlag;

// Address type labels for suggestions
const AddressTypeLabels: Record<AddressType, string> = {
  MERNIS: "MERNİS Adresi",
  LEGAL_CENTER: "Ticaret Sicili Merkez",
  BUSINESS_HQ: "İşyeri Merkez",
  BUSINESS_BRANCH: "Şube Adresi",
  DECLARED: "Beyan Edilen Adres",
  KEP: "KEP Adresi",
};

// ==================== DTOs ====================

export interface CreateAddressDto {
  type: AddressType;
  subType?: AddressSubType;
  source: AddressSource;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  country?: string;
  notes?: string;
}

export interface UpdateAddressDto {
  type?: AddressType;
  subType?: AddressSubType;
  source?: AddressSource;
  street?: string;
  city?: string;
  district?: string;
  postalCode?: string;
  country?: string;
  notes?: string;
  verified?: boolean;
  riskFlags?: AddressRiskFlag[];
  // DBND-D6A-1: bu güncellemenin hangi dosyadan tetiklendiği (cross-file alert'te kendi
  // dosyanı hariç tutmak için) — DebtorAddress kolonu DEĞİL, yalnız audit metadata'ya yazılır.
  sourceCaseId?: string;
}

/**
 * PUT /addresses/:addressId gövdesinden yazılabilen adres alanları (UpdateAddressDto'nun kolonları). Gövde süsleyicisiz arayüzdür: doğrulama
 * katmanı fazladan alanı elemez; `debtorId` ya da ilişki alanı yazılsaydı adres başka bir borçluya (başka büroya bile) taşınabilirdi (K-EK-09).
 */
const UPDATABLE_ADDRESS_FIELDS = [
  "type", "subType", "source", "street", "city", "district", "postalCode", "country", "notes", "verified", "riskFlags",
] as const satisfies ReadonlyArray<keyof UpdateAddressDto>;

export interface TK21_2RecordDto {
  muhtarDeliveryDate: string;
  doorPostingDate: string;
  noticeDate: string;
  notes?: string;
}

/** Tebligata elverişlilik ve TK 21/2 kararı. Verilmeyen alan değişmez; UNDETERMINED kararı kaldırır. */
export interface AddressEligibilityDto {
  serviceEligibility?: AddressLegalStatus["serviceEligibility"];
  tk21_2Eligibility?: AddressLegalStatus["tk21_2Eligibility"];
  /** Kararın hukuki gerekçesi; zorunlu */
  basis: string;
  /** Karar verenin gördüğü satırın `updatedAt` değeri: arada değişen adres için karar yazılmaz */
  expectedUpdatedAt: string;
}

export interface AddressDTO extends AddressLegalStatus {
  id: string;
  type: AddressType;
  subType?: AddressSubType;
  source: AddressSource;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  fullText: string;
  legalPriority: LegalPriority;
  /** Elverişlilik kararının gerekçesi ve zamanı; karar yoksa boş */
  eligibilityBasis?: string;
  eligibilityDecidedAt?: string;
  updatedAt?: string;
  verified: boolean;
  verifiedAt?: string;
  /** Doğrulamanın dayanağı; doğrulanmamış adreste yok */
  verificationBasis?: AddressVerificationBasis;
  /** Doğrulanmamış adres borçlunun kendi adresini bildirmeyen bir kurum yanıtından geldiyse o adresin tanımı */
  responseOrigin?: string;
  /** Aynı bilgi, adres sonradan doğrulansa da */
  recordedOrigin?: string;
  riskFlags: AddressRiskFlag[];
  isPrimary: boolean;
  tk21_2Applied: boolean;
  lastNotificationResult?: {
    date: string;
    status: string;
  };
  // Verification status
  verificationStatus?: 'NOT_VERIFIED' | 'PENDING' | 'VERIFIED' | 'FAILED' | 'OUTDATED';
  verificationMessage?: string;
  daysSinceVerification?: number;
  // Confidence score (0-100)
  confidenceScore?: number;
}

/** Adres kalmayınca verilen öneri: TK 35 / ilan yolu hukuki teyit almadan önerilmez (R06b S21 K5). */
const ADDRESSES_EXHAUSTED = "Adresler tükendi; sonraki tebligat yolunu avukat belirlesin.";
/** Özel hukuk tüzel kişisinde yol bellidir: elektronik tebligat, olmazsa TK 35 incelemesi (owner kararı 27.12.2026, soru 25/B). */
const exhaustedNote = (type: DebtorType): string => (type === "COMPANY" ? `Adresler tükendi. ${COMPANY_NEXT_STEP}` : ADDRESSES_EXHAUSTED);

/** MERNİS / MERSİS ile gerçek bağlantı yok: doğrulama ucu bu yanıtla durur, hiçbir alan yazmaz (FINAL R03 düzeltmesi 2-C, Y-30). */
const registryNotConnected = () =>
  new ServiceUnavailableException({
    statusCode: 503,
    error: "Service Unavailable",
    code: "REGISTRY_CONNECTION_NOT_ESTABLISHED",
    message: "Kurum bağlantısı kurulu değil. Adres doğrulanmadı ve kayıt değiştirilmedi.",
  });

@Injectable()
export class AddressService {
  constructor(
    private prisma: PrismaService,
    private readonly caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
    private readonly audit: AuditService,
    private readonly crossCaseNotification: DebtorCrossCaseNotificationService,
    @Optional() private readonly actingLawyer?: ActingLawyerResolverService, // yoksa karar yazılamaz
    @Optional() private readonly legalPeriods?: LegalPeriodCalculationService,
    @Optional() private readonly deadlines?: ServiceOccurrenceDeadlineCalculationService,
  ) {}

  // ==================== CRUD OPERATIONS ====================

  /**
   * Create a new address for a debtor. Kaynak kullanıcının yazdığı etikettir, kurum yanıtı değildir: yeni adres
   * her kaynakta doğrulanmamış yazılır (FINAL R03 düzeltmesi 2-C, Y-30).
   */
  async create(tenantId: string, debtorId: string, dto: CreateAddressDto): Promise<AddressDTO> {
    // Verify debtor exists and belongs to tenant
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: debtorId, tenantId },
    });

    if (!debtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }



    // Check if this is the first address (make it primary)
    const existingCount = await this.prisma.debtorAddress.count({
      where: { debtorId },
    });
    const isPrimary = existingCount === 0;

    // RFA-006: hash dedup. Aynı borçluya aynı normalize adres varsa yeni satır açılmaz (idempotent).
    const { address } = await findOrCreateDebtorAddress(this.prisma, {
      debtorId,
      type: dto.type,
      subType: dto.subType,
      source: dto.source,
      street: dto.street,
      city: dto.city,
      district: dto.district,
      postalCode: dto.postalCode,
      country: dto.country || "Türkiye",
      fullText: addressFullText(dto),
      ...typeDerivedFields(dto.type),
      verified: false,
      verifiedAt: null,
      isPrimary,
      notes: dto.notes,
      confidenceScore: addressConfidenceScore(dto.source, false),
    });

    return this.toDTO(address, undefined, debtor.type);
  }

  /**
   * Update an existing address
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressController.updateAddress() → PUT /addresses/:addressId (drawer + adres formu düzenleme —
  ///   canlı/BİRİNCİL yol; DebtorService.updateAddress()/PUT /debtors/:id/addresses/:addressId AYRI,
  ///   ikincil yol). DBND-D6A-2 (persistent cross-case bildirim) BU yoldan da tetiklenir — iki yol
  ///   da aynı DebtorCrossCaseNotificationService.notifyFieldGroupChanges()'i çağırır, dedupe
  ///   (dedupeKey) her iki yoldan gelen çağrıları da aynı anahtar alanlarıyla korur.
  /// </remarks>
  async update(
    tenantId: string,
    addressId: string,
    dto: UpdateAddressDto,
    actor?: AuditActor
  ): Promise<AddressDTO> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);

    // DBND-D6A-1: sourceCaseId DebtorAddress kolonu DEĞİL — Prisma'ya yazılmadan ayrıştırılır,
    // yalnız aşağıdaki audit metadata'sına gider. DBND-D6A-2 de aynı alanı bağımsız olarak
    // kendi fan-out'unda tüketir (kod bağı yok).
    const { sourceCaseId } = dto;
    const addressDto = Object.fromEntries(
      UPDATABLE_ADDRESS_FIELDS.filter((field) => dto[field] !== undefined).map((field) => [field, dto[field]]),
    ) as Omit<UpdateAddressDto, "sourceCaseId">;

    const { before, after: updated } = await editDebtorAddress(this.prisma, address, addressDto, { tenantId, userId: actor?.userId }, (address) => {
      const source = addressDto.source || address.source;

      // Kaynak etiketi doğrulama vermez. Doğrulama, dayanağı yazılı olmayan kurum etiketi bırakılırken (2-C, Y-30) ve adres metni
      // değişirken (ADR-1, her dayanakta) düşer.
      const unsupported = losesUnsupportedVerification(address, source) || verifiedTextChanges(address, addressDto);
      const verified = addressDto.verified ?? (address.verified && !unsupported);
      const manuallyVerified = verified && (!address.verified || unsupported);
      const verifiedSource = manuallyVerified ? MANUAL_VERIFICATION_BASIS : verifiedSourceAfterEdit(address, addressDto);
      const { recordedOrigin } = addressVerificationFields(address); // saha teyitli satırda da: metin ile doğrulama aynı istekte gelebilir
      if (manuallyVerified && recordedOrigin) {
        throw new BadRequestException(
          `Bu adres elle doğrulanamaz: kurum yanıtına göre borçlunun kendi adresi değil ya da kime ait olduğu belirsiz (${recordedOrigin}). Borçluya ait olduğu saha teyidiyle ya da borçlunun kendi adresini bildiren kurum yanıtıyla kaydedilir.`
        );
      }
      if (manuallyVerified && isRegistryQuerySource(source)) {
        throw new BadRequestException(
          "Elle doğrulanan adresin kaynağı MERNİS, MERSİS ya da UYAP olamaz. Kurum doğrulaması yalnız kurum yanıtıyla kaydedilir."
        );
      }
      if (verified && !manuallyVerified && misstatesInstitution(address, source)) {
        throw new BadRequestException(
          "Doğrulanmış adresin kaynağı bu şekilde değiştirilemez: adres, yanıt vermemiş bir kurumun doğruladığı adres gibi görünür. Kaynağı değiştirmek için önce doğrulamayı kaldırın."
        );
      }
      // Puan yalnız girdisi değişince yeniden hesaplanır: saha teyidiyle yazılmış puan adres metni düzeltilince ezilmez.
      const scoreInputChanged = source !== address.source || verified !== address.verified;

      return {
        manuallyVerified,
        data: {
          ...addressDto,
          ...(addressDto.type ? typeColumnsFor(address, addressDto.type) : {}),
          verified,
          verifiedAt: manuallyVerified ? new Date() : verified ? address.verifiedAt : null, // doğrulanmamış satır doğrulama tarihi taşımaz
          verifiedSource,
          confidenceScore:
            scoreInputChanged || address.confidenceScore === null
              ? addressConfidenceScore(source, verified)
              : address.confidenceScore,
        },
      };
    });

    // DBND-D6A-1: DEBTOR_ADDRESS_UPDATE audit — entityId BİLEREK address.debtorId (addressId DEĞİL),
    // çünkü DebtorService.getCrossFileDebtorAlerts() Debtor bazında sorgular. Ham adres metni
    // YAZILMAZ (KVKK); yalnız "adres değişti" kategorisi + tetikleyici dosya (sourceCaseId) tutulur.
    await this.audit.log({
      tenantId,
      action: "DEBTOR_ADDRESS_UPDATE",
      entityType: "DEBTOR",
      entityId: address.debtorId,
      userId: actor?.userId,
      metadata: { addressId, sourceCaseId: sourceCaseId ?? null },
    });

    // DBND-D6A-2: mevcut adresin içeriği değişti (best-effort, DBND-D6A-1'in yukarıdaki audit
    // yazımından BAĞIMSIZ — ayrı bir kalıcı bildirim üretir, aynı sourceCaseId'yi kendi amacı
    // için tüketir). changeGeneration = güncelleme-ÖNCESİ updatedAt (aynı önceki duruma karşı
    // yarışan çağrılar dedupe edilsin diye — DebtorService.updateAddress() ile AYNI desen).
    await this.notifyCrossCaseAddressChangeSafe(tenantId, address.debtorId, before.updatedAt, sourceCaseId);

    return this.toDTO(updated, undefined, address.debtor?.type);
  }

  private async notifyCrossCaseAddressChangeSafe(
    tenantId: string,
    debtorId: string,
    changeGeneration: Date,
    sourceCaseId?: string
  ): Promise<void> {
    try {
      await this.crossCaseNotification.notifyFieldGroupChanges({
        tenantId,
        debtorId,
        fieldGroups: ["ADDRESS"],
        sourceCaseId,
        changeGeneration,
      });
    } catch (e: any) {
      // Yutulur — cross-case bildirim asıl adres mutasyonunu ASLA bloklamaz.
    }
  }

  /**
   * Delete an address
   */
  async delete(tenantId: string, addressId: string, actorUserId?: string): Promise<void> {
    await deleteDebtorAddress(this.prisma, tenantId, addressId, actorUserId);
  }

  /**
   * Get all addresses for a debtor
   *
   * K-EK-09: adres büro ana kaydıdır ve görünür kalır; `caseFilter` verilirse (bayrak açıkken) `lastNotificationResult` yalnız
   * aktöre görünen dosyaların tebligatından gelir. Verilmezse davranış bugünküyle aynıdır.
   */
  async getAddressesForDebtor(tenantId: string, debtorId: string, caseFilter?: Prisma.CaseWhereInput): Promise<AddressDTO[]> {
    // Verify debtor exists
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: debtorId, tenantId },
    });

    if (!debtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    const addresses = await this.prisma.debtorAddress.findMany(addressRows({
      where: { debtorId },
      orderBy: [
        { isPrimary: "desc" },
        { legalPriority: "asc" },
        { createdAt: "desc" },
      ],
      include: {
        serviceHistory: {
          ...(caseFilter ? { where: { caseDebtor: { case: caseFilter } } } : {}),
          orderBy: { createdAt: "desc" },
        },
      },
    }));
    const attempts = await attemptsInForce(this.prisma, tenantId, addresses.flatMap((addr) => addr.serviceHistory));

    return addresses.map((addr) => this.toDTO(addr, attempts.find((row) => row.addressId === addr.id), debtor.type));
  }

  /**
   * Adresin değişiklik geçmişi (FINAL R04 ADR-1), yeniden eskiye: her satır değişiklikten önceki hâli, değiştireni ve zamanı taşır.
   * Aktörü boş satır kurum yanıtının kaydıdır; dayanağı adreste ya da bir sonraki geçmiş satırındadır.
   */
  async getAddressChanges(tenantId: string, addressId: string) {
    await this.findAddressWithTenantCheck(tenantId, addressId);
    return this.readAddressHistory(tenantId, { addressId });
  }

  /** Borçlunun silinmiş adreslerinin bütün geçmişi, yeniden eskiye; her adresin DELETED satırı son hâlidir. */
  async getDeletedAddresses(tenantId: string, debtorId: string) {
    if (!(await this.prisma.debtor.count({ where: { id: debtorId, tenantId } }))) throw new NotFoundException("Borçlu bulunamadı");
    const deleted = await this.prisma.debtorAddressHistory.findMany({ where: { tenantId, debtorId, event: "DELETED" }, select: { addressId: true } });
    return this.readAddressHistory(tenantId, { debtorId, addressId: { in: deleted.map((row) => row.addressId) } });
  }

  private async readAddressHistory(tenantId: string, where: Prisma.DebtorAddressHistoryWhereInput) {
    const rows = await this.prisma.debtorAddressHistory.findMany({
      where: { ...where, tenantId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    const users = await this.prisma.user.findMany({
      where: { tenantId, id: { in: rows.flatMap((row) => row.actorUserId ?? []) } },
      select: { id: true, name: true, surname: true },
    });
    const names = new Map(users.map((user) => [user.id, [user.name, user.surname].filter(Boolean).join(" ")]));
    return rows.map(({ tenantId: _tenantId, ...row }) => ({ ...row, actorName: (row.actorUserId && names.get(row.actorUserId)) || null }));
  }

  // ==================== ACTIVE ADDRESS MANAGEMENT ====================

  /**
   * Set active address for a case debtor
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressController.setActiveAddress() → POST /case-debtors/:caseDebtorId/active-address (dosya borçlusu seçili adresini değiştirme)
  /// </remarks>
  async setActiveAddress(
    tenantId: string,
    caseDebtorId: string,
    addressId: string,
    given: AddressJustificationInput = {},
    userId?: string
  ): Promise<void> {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(
      tenantId,
      caseDebtorId
    );

    // Verify case debtor exists
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, case: { tenantId } },
      include: { debtor: true },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Dosya borçlusu bulunamadı");
    }

    // Verify address belongs to the debtor
    const address = await this.prisma.debtorAddress.findFirst({
      where: { id: addressId, debtorId: caseDebtor.debtorId },
    });

    if (!address) {
      throw new NotFoundException("Adres bulunamadı veya bu borçluya ait değil");
    }

    const foreign = justifyForeignAddress(address, given);
    const select = (db: Prisma.TransactionClient) => db.caseDebtor.update({
      where: { id: caseDebtorId },
      data: { selectedAddressId: addressId, selectedAddressSource: "USER" },
    });
    if (!foreign) return void (await select(this.prisma));
    await this.prisma.$transaction(async (tx) => {
      await select(tx);
      await this.audit.logInTransaction(tx, foreignSelectionAudit(tenantId, "CASE_DEBTOR", caseDebtorId, userId, foreign));
    });
  }

  // ==================== PRIORITY ADDRESS LOGIC ====================

  /**
   * Suggest the best address for notification based on debtor type
   * Property 3 & 4: Priority order based on debtor type
   */
  suggestPriorityAddress(debtorType: DebtorType, allAddresses: AddressDTO[]): AddressDTO | null {
    const addresses = allAddresses.filter((a) => a.serviceEligibility !== "NOT_ELIGIBLE"); // elverişsizliği kararlaştırılmış adres önerilmez
    if (addresses.length === 0) return null;

    // Başka kişiye ait ya da belirsiz adres yalnız borçlunun hiç adresi kalmadıysa havuza girer (R03D-27).
    const ownAddresses = addresses.filter((a) => !a.responseOrigin);
    const candidates = ownAddresses.length > 0 ? ownAddresses : addresses;
    // Filter out addresses with risk flags
    const safeAddresses = candidates.filter((a) => a.riskFlags.length === 0);
    const addressPool = safeAddresses.length > 0 ? safeAddresses : candidates;

    if (debtorType === "INDIVIDUAL" || debtorType === "ESTATE") {
      // Property 3: INDIVIDUAL priority order
      // 1. MERNIS
      const mernis = addressPool.find((a) => a.type === "MERNIS");
      if (mernis) return mernis;

      // 2. DECLARED
      const declared = addressPool.find((a) => a.type === "DECLARED");
      if (declared) return declared;

      // 3. BUSINESS (HQ or BRANCH)
      const business = addressPool.find((a) => 
        a.type === "BUSINESS_HQ" || a.type === "BUSINESS_BRANCH"
      );
      if (business) return business;
    } else {
      // Property 4: COMPANY / PUBLIC_INSTITUTION priority order
      // 1. LEGAL_CENTER
      const legalCenter = addressPool.find((a) => a.type === "LEGAL_CENTER");
      if (legalCenter) return legalCenter;

      // 2. BUSINESS_BRANCH
      const branch = addressPool.find((a) => a.type === "BUSINESS_BRANCH");
      if (branch) return branch;

      // 3. DECLARED
      const declared = addressPool.find((a) => a.type === "DECLARED");
      if (declared) return declared;
    }

    // Fallback: return first address
    return addressPool[0] || null;
  }

  // ==================== RISK FLAG MANAGEMENT ====================

  /**
   * Add a risk flag to an address
   */
  async addRiskFlag(
    tenantId: string,
    addressId: string,
    flag: AddressRiskFlag,
    reason?: string
  ): Promise<AddressDTO> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);

    // Don't add duplicate flags
    if (address.riskFlags.includes(flag)) {
      return this.toDTO(address, undefined, address.debtor?.type);
    }

    const updated = await this.prisma.debtorAddress.update({
      where: { id: addressId },
      data: {
        riskFlags: { push: flag },
        riskNotes: reason 
          ? `${address.riskNotes || ""}\n[${new Date().toISOString()}] ${flag}: ${reason}`.trim()
          : address.riskNotes,
      },
    });

    return this.toDTO(updated, undefined, address.debtor?.type);
  }

  /**
   * Remove a risk flag from an address
   */
  async removeRiskFlag(tenantId: string, addressId: string, flag: AddressRiskFlag): Promise<AddressDTO> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);

    const updated = await this.prisma.debtorAddress.update({
      where: { id: addressId },
      data: {
        riskFlags: address.riskFlags.filter((f) => f !== flag),
      },
    });

    return this.toDTO(updated, undefined, address.debtor?.type);
  }

  /**
   * Auto-assign risk flag based on notification return reason
   * Property 9: Risk Flag Auto-Assignment
   */
  mapReturnReasonToRiskFlag(returnReason: ServiceReturnReason): AddressRiskFlag | null {
    const mapping: Record<ServiceReturnReason, AddressRiskFlag | null> = {
      ADDRESS_NOT_FOUND: "NOT_FOUND",
      MOVED: "MOVED",
      REFUSED: "REFUSED",
      DECEASED: null, // Not an address issue
      COMPANY_CLOSED: "CLOSED",
      UNCLAIMED: "ADDRESS_SUSPECT",
      OTHER: "ADDRESS_SUSPECT",
    };

    return mapping[returnReason] || null;
  }

  // ==================== TEBLİGATA ELVERİŞLİLİK (ADR-3) ====================

  /** Kullanıcı, borçlunun en az bir dosyasında görevli etkin avukat mı (R06b S21 K2). */
  private async isAssignedLawyer(tx: Prisma.TransactionClient, tenantId: string, debtorId: string, userId: string): Promise<boolean> {
    return isAssignedLawyer(tx, this.actingLawyer, tenantId, userId, { debtors: { some: { debtorId } } });
  }

  /**
   * Karar penceresinin gösterdiği yetki bilgisi; yazma ucu aynı kuralı kendi işleminde yeniden uygular. Adresin geçerli kararı yoksa aynı
   * metnin önceki kararı ve gerekçesi de döner: metin eski hâline dönse de karar canlanmaz, yeniden değerlendirilir (R06b S22).
   */
  async getEligibilityContext(tenantId: string, addressId: string, userId: string): Promise<{ canDecide: boolean; previousDecision?: PreviousDecision }> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);
    const canDecide = await this.isAssignedLawyer(this.prisma, tenantId, address.debtorId, userId);
    if (limited || address.serviceEligibility || address.tk21_2Eligibility) return { canDecide }; // kısıtlı profil adres geçmişini okuyamaz
    return { canDecide, previousDecision: await previousDecisionOf(this.prisma, tenantId, address.debtorId, addressFullText(address)) };
  }

  /**
   * Adresin tebligata elverişliliği ve TK 21/2 uygulanabilirliği için gerekçeli karar yazar; yalnız görevli avukat yazabilir (R06b S21 K2). Kurum yanıtı ve doğrulama bu kararı vermez;
   * önceki karar geçmişte kalır, adresin metni ya da türü değişince karar düşer (editDebtorAddress).
   */
  async decideEligibility(tenantId: string, addressId: string, dto: AddressEligibilityDto, userId: string): Promise<AddressDTO> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);
    const basis = typeof dto?.basis === "string" ? dto.basis.trim() : "";
    const expectedUpdatedAt = new Date(typeof dto?.expectedUpdatedAt === "string" ? dto.expectedUpdatedAt : NaN);
    const next = (allowed: readonly string[], value: unknown, current: string | null): string | null => {
      if (value === undefined) return current;
      if (value === "UNDETERMINED") return null;
      if (typeof value !== "string" || !allowed.includes(value)) throw new BadRequestException("Geçersiz elverişlilik değeri");
      return value;
    };
    if (!basis) throw new BadRequestException("Kararın gerekçesi zorunludur");
    if (Number.isNaN(expectedUpdatedAt.getTime())) throw new BadRequestException("Kararın dayandığı adres kaydının zamanı zorunludur");
    if (dto.serviceEligibility === undefined && dto.tk21_2Eligibility === undefined) throw new BadRequestException("Karar seçilmedi");
    const serviceEligibility = next(SERVICE_ELIGIBILITY, dto.serviceEligibility, address.serviceEligibility);
    const tk21_2Eligibility = next(TK21_2_ELIGIBILITY, dto.tk21_2Eligibility, address.tk21_2Eligibility);

    const { responseOrigin, tk21_2Candidate } = addressVerificationFields(address, address.debtor?.type);
    if (responseOrigin && (serviceEligibility === "ELIGIBLE" || tk21_2Eligibility === "APPLICABLE")) {
      throw new BadRequestException(`Bu adres borçlunun kendi adresi sayılmıyor (${responseOrigin}); tebligata elverişli kararı yazılamaz.`);
    }
    if (tk21_2Eligibility === "APPLICABLE" && !tk21_2Candidate) {
      throw new BadRequestException(address.debtor?.type === "COMPANY" ? COMPANY_TK21_2_CLOSED : "TK 21/2 yalnız MERNİS adresi türünde değerlendirilebilir.");
    }
    if (tk21_2Eligibility === "APPLICABLE" && serviceEligibility === "NOT_ELIGIBLE") {
      throw new BadRequestException("Tebligata elverişsiz adres için TK 21/2 uygulanabilir kararı yazılamaz.");
    }

    const cleared = !serviceEligibility && !tk21_2Eligibility;
    const updated = await this.prisma.$transaction(async (tx) => {
      if (!(await this.isAssignedLawyer(tx, tenantId, address.debtorId, userId))) {
        throw new ForbiddenException("Bu kararı yalnız borçlunun dosyasında görevli avukat kaydedebilir.");
      }
      // Karar yazılmış bir TK 21/2 tebliğinin dayanağını kaldırabilir ya da geri getirebilir: süre ve görev aynı işlemde izler (soru 71).
      const { count } = await refreshingDebtorTerms(tx, { periods: this.legalPeriods, deadlines: this.deadlines }, tenantId, address.debtorId, () => tx.debtorAddress.updateMany({
        where: { id: addressId, updatedAt: expectedUpdatedAt },
        data: {
          serviceEligibility,
          tk21_2Eligibility,
          eligibilityBasis: cleared ? null : basis,
          eligibilityDecidedById: cleared ? null : userId,
          eligibilityDecidedAt: cleared ? null : new Date(),
        },
      }), userId);
      if (!count || address.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
        throw new ConflictException("Adres siz incelerken değişti. Güncel kaydı açıp kararı yeniden verin.");
      }
      await recordAddressHistory(tx, tenantId, address, cleared ? "ELIGIBILITY_CLEARED" : "ELIGIBILITY_DECIDED", address.verified, userId);
      return tx.debtorAddress.findUniqueOrThrow({ where: { id: addressId } });
    });
    return this.toDTO(updated, undefined, address.debtor?.type);
  }

  // ==================== TK 21/2 SUPPORT ====================

  /**
   * Check if TK 21/2 can be applied to an address
   * Property 7: TK 21/2 Eligibility Constraint
   */
  canApplyTK21_2(address: AddressDTO): boolean {
    return address.canApply21_2;
  }

  /**
   * Record TK 21/2 application
   * Property 8: TK 21/2 Record Completeness
   */
  async recordTK21_2(tenantId: string, addressId: string, dto: TK21_2RecordDto): Promise<AddressDTO> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);

    if (address.debtor?.type === "COMPANY") throw new BadRequestException(COMPANY_TK21_2_CLOSED); // soru 25/B
    if (!addressVerificationFields(address).canApply21_2) {
      throw new BadRequestException(
        "Bu adres için TK 21/2 uygulanabilirliği kararı yok. Önce adres kartından gerekçesiyle karar girin."
      );
    }

    // Validate all required dates
    if (!dto.muhtarDeliveryDate || !dto.doorPostingDate || !dto.noticeDate) {
      throw new BadRequestException(
        "TK 21/2 için muhtar teslim, kapıya yapıştırma ve ihbarname tarihleri zorunludur"
      );
    }

    const updated = await this.prisma.debtorAddress.update({
      where: { id: addressId },
      data: {
        tk21_2Applied: true,
        tk21_2MuhtarDate: requiredDayInput(dto.muhtarDeliveryDate, "Muhtara teslim tarihi"),
        tk21_2DoorPostDate: requiredDayInput(dto.doorPostingDate, "Kapıya yapıştırma tarihi"),
        tk21_2NoticeDate: requiredDayInput(dto.noticeDate, "İhbarname tarihi"),
        notes: dto.notes 
          ? `${address.notes || ""}\n[TK 21/2] ${dto.notes}`.trim()
          : address.notes,
      },
    });

    return this.toDTO(updated, undefined, address.debtor?.type);
  }

  /**
   * Check if TK 21/2 should be suggested (after MERNIS notification fails)
   */
  shouldSuggestTK21_2(address: AddressDTO, lastNotificationFailed: boolean): boolean {
    return (
      address.canApply21_2 &&
      !address.tk21_2Applied &&
      lastNotificationFailed
    );
  }

  // ==================== PHASE 2: AUTO NEXT ADDRESS SUGGESTION ====================

  /**
   * Get next suggested address when current notification fails
   * Phase 2: Tebligat Başarısızlık Yönetimi
   */
  async suggestNextAddress(
    tenantId: string,
    debtorId: string,
    currentAddressId: string,
    returnReason: ServiceReturnReason,
    caseFilter?: Prisma.CaseWhereInput // K-EK-09: önerilen adresin son tebligat sonucu yalnız görünen dosyalardan
  ): Promise<{
    nextAddress: AddressDTO | null;
    suggestion: string;
    /** Önerilen adres borçlunun kendi adresi sayılmıyorsa nedeni; öneri metninde de yazar */
    warning?: string;
    canApplyTK21_2: boolean;
    shouldAnnounce: boolean;
  }> {
    const addresses = await this.getAddressesForDebtor(tenantId, debtorId, caseFilter);
    const currentAddress = addresses.find(a => a.id === currentAddressId);
    
    if (!currentAddress) {
      return {
        nextAddress: null,
        suggestion: 'Mevcut adres bulunamadı',
        canApplyTK21_2: false,
        shouldAnnounce: false,
      };
    }

    // Add risk flag to current address based on return reason
    const riskFlag = this.mapReturnReasonToRiskFlag(returnReason);
    if (riskFlag) {
      await this.addRiskFlag(tenantId, currentAddressId, riskFlag, `Tebligat iade: ${returnReason}`);
    }

    // Get debtor type
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: debtorId, tenantId },
    });

    if (!debtor) {
      return {
        nextAddress: null,
        suggestion: 'Borçlu bulunamadı',
        canApplyTK21_2: false,
        shouldAnnounce: false,
      };
    }

    // Filter out current address and addresses with risk flags
    const availableAddresses = addresses.filter(
      a => a.id !== currentAddressId && a.riskFlags.length === 0
    );

    // TK 21/2 yalnız bu adres için kayıtlı uygulanabilirlik kararı varsa önerilir; karar yoksa bu söylenir (ADR-3).
    // Tereke ve kamu kurumu borçlusunun tebligatı ayrı incelemeyle yürütülür; TK 21/2 önerilmez (R06b S21 K8).
    const tk21_2Relevant = currentAddress.tk21_2Candidate &&
                          debtor.type !== 'ESTATE' && debtor.type !== 'PUBLIC_INSTITUTION' &&
                          !currentAddress.tk21_2Applied &&
                          (returnReason === 'ADDRESS_NOT_FOUND' || returnReason === 'MOVED' || returnReason === 'UNCLAIMED');
    const canApplyTK21_2 = tk21_2Relevant && currentAddress.canApply21_2;

    // Get next address based on priority
    const nextAddress = this.suggestPriorityAddress(debtor.type, availableAddresses);

    // Determine suggestion message
    const warning = foreignAddressWarning(nextAddress);
    let suggestion = '';
    let shouldAnnounce = false;

    if (canApplyTK21_2) {
      suggestion = 'Bu adres için TK 21/2 uygulanabilir kararı kayıtlı: muhtara teslim yapılabilir.';
    } else if (nextAddress) {
      suggestion = `Sıradaki adres: ${AddressTypeLabels[nextAddress.type]} - ${nextAddress.fullText.substring(0, 50)}...`;
    } else {
      shouldAnnounce = true;
      suggestion = exhaustedNote(debtor.type);
    }
    if (nextAddress && debtor.type === 'COMPANY') suggestion += ` ${COMPANY_NEXT_STEP}`;

    if (tk21_2Relevant && currentAddress.tk21_2Eligibility === 'UNDETERMINED') {
      suggestion += ' TK 21/2 uygulanabilirliği bu adres için belirlenmedi; adres kartından gerekçesiyle karar girilebilir.';
    }
    if (warning) suggestion += ` ${warning}`;

    return {
      nextAddress,
      suggestion,
      warning,
      canApplyTK21_2,
      shouldAnnounce,
    };
  }

  // ==================== PHASE 3: SMART ADDRESS SUGGESTIONS ====================

  /**
   * Get address success statistics
   * Phase 3: Akıllı Adres Önerisi
   */
  async getAddressSuccessStats(tenantId: string, addressId: string, caseFilter?: Prisma.CaseWhereInput): Promise<{
    totalAttempts: number;
    successCount: number;
    failureCount: number;
    successRate: number;
    lastAttemptDate?: string;
    lastResult?: string;
  }> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);

    const history = await attemptsInForce(this.prisma, tenantId, await this.prisma.serviceHistory.findMany({
      // K-EK-09: `caseFilter` verilirse yalnız aktöre görünen dosyaların denemeleri sayılır (`getAddressHistory` ile aynı süzgeç).
      where: { addressId, ...(caseFilter ? { caseDebtor: { case: caseFilter } } : {}) },
      orderBy: { createdAt: 'desc' },
    }));

    const totalAttempts = history.length;
    const successCount = history.filter(h => h.toStatus === 'DELIVERED' || h.toStatus === 'MUHTAR').length;
    const failureCount = history.filter(h => h.toStatus === 'RETURNED' || h.toStatus === 'FAILED').length;
    const successRate = totalAttempts > 0 ? (successCount / totalAttempts) * 100 : 0;

    const lastAttempt = history[0];

    return {
      totalAttempts,
      successCount,
      failureCount,
      successRate: Math.round(successRate),
      lastAttemptDate: lastAttempt?.actionDate?.toISOString(),
      lastResult: lastAttempt?.toStatus,
    };
  }

  /**
   * Get all addresses sorted by success rate
   * Phase 3: Akıllı Adres Önerisi
   */
  async getAddressesSortedBySuccessRate(tenantId: string, debtorId: string, caseFilter?: Prisma.CaseWhereInput): Promise<Array<AddressDTO & {
    stats: {
      totalAttempts: number;
      successRate: number;
      lastResult?: string;
    };
  }>> {
    const addresses = await this.getAddressesForDebtor(tenantId, debtorId, caseFilter);
    
    const addressesWithStats = await Promise.all(
      addresses.map(async (addr) => {
        const stats = await this.getAddressSuccessStats(tenantId, addr.id, caseFilter);
        return {
          ...addr,
          stats: {
            totalAttempts: stats.totalAttempts,
            successRate: stats.successRate,
            lastResult: stats.lastResult,
          },
        };
      })
    );

    // Sort: 
    // 0. Borçlunun adresleri, başka kişiye ait ya da belirsiz adreslerden önce
    // 1. Addresses without risk flags first
    // 2. Then by success rate (higher first)
    // 3. Then by legal priority
    return addressesWithStats.sort((a, b) => {
      if (ownAddressesFirst(a, b)) return ownAddressesFirst(a, b);

      // Risk flags last
      if (a.riskFlags.length === 0 && b.riskFlags.length > 0) return -1;
      if (a.riskFlags.length > 0 && b.riskFlags.length === 0) return 1;
      
      // Higher success rate first (if has attempts)
      if (a.stats.totalAttempts > 0 && b.stats.totalAttempts > 0) {
        if (a.stats.successRate !== b.stats.successRate) {
          return b.stats.successRate - a.stats.successRate;
        }
      }
      
      // Addresses with no attempts before failed ones
      if (a.stats.totalAttempts === 0 && b.stats.totalAttempts > 0) return -1;
      if (a.stats.totalAttempts > 0 && b.stats.totalAttempts === 0) return 1;
      
      // By legal priority
      const priorityOrder = { HIGH: 0, MEDIUM: 1, LOW: 2 };
      return priorityOrder[a.legalPriority] - priorityOrder[b.legalPriority];
    });
  }

  // ==================== PHASE 4: NOTIFICATION CHAIN TRACKING ====================

  /**
   * Get notification chain for a debtor (all addresses with attempt counts)
   * Phase 4: Tebligat Zinciri Takibi
   */
  async getNotificationChain(tenantId: string, debtorId: string, caseFilter?: Prisma.CaseWhereInput): Promise<{
    addresses: Array<{
      address: AddressDTO;
      attemptCount: number;
      lastAttempt?: {
        date: string;
        status: string;
        returnReason?: string;
      };
      isExhausted: boolean;
      nextInChain: boolean;
    }>;
    currentAddressId?: string;
    totalAttempts: number;
    exhaustedCount: number;
    /** Tebligata elverişsiz kararı olan, bu yüzden kalan sayılmayan adresler */
    notEligibleCount: number;
    remainingCount: number;
    chainStatus: 'ACTIVE' | 'EXHAUSTED' | 'DELIVERED';
    recommendation: string;
  }> {
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: debtorId, tenantId },
    });

    if (!debtor) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    const addresses = await this.getAddressesForDebtor(tenantId, debtorId, caseFilter);
    
    // Get current active address from case debtor
    // F02 P3 tarama S4: `caseFilter` verilirse (okuma ucu, bayrak açıkken) seçili adres ve tebligat denemeleri yalnız aktöre
    // görünen dosyalardan okunur; verilmezse davranış bugünküyle aynıdır.
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { debtorId, ...(caseFilter ? { case: caseFilter } : {}) },
      select: { selectedAddressId: true },
    });

    const currentAddressId = caseDebtor?.selectedAddressId;

    // Get stats for each address
    const addressChain = await Promise.all(
      addresses.map(async (addr) => {
        const history = await attemptsInForce(this.prisma, tenantId, await this.prisma.serviceHistory.findMany({
          where: { addressId: addr.id, ...(caseFilter ? { caseDebtor: { case: caseFilter } } : {}) },
          orderBy: { createdAt: 'desc' },
        }));

        const attemptCount = history.length;
        const lastAttempt = history[0];
        
        // Address is exhausted if:
        // 1. Has risk flags (returned/failed)
        // 2. TK 21/2 already applied (for MERNIS)
        // 3. Multiple failed attempts
        const isExhausted = addr.riskFlags.length > 0 || 
                          addr.tk21_2Applied ||
                          (attemptCount >= 2 && lastAttempt?.toStatus === 'RETURNED');

        return {
          address: addr,
          attemptCount,
          lastAttempt: lastAttempt ? {
            date: lastAttempt.actionDate?.toISOString() || lastAttempt.createdAt.toISOString(),
            status: lastAttempt.toStatus,
            returnReason: lastAttempt.returnReason || undefined,
          } : undefined,
          isExhausted,
          nextInChain: false, // Will be set below
        };
      })
    );

    // Sort by priority and find next in chain
    const sortedChain = addressChain.sort((a, b) => {
      const priorityOrder = { HIGH: 0, MEDIUM: 1, LOW: 2 };
      return ownAddressesFirst(a.address, b.address) || priorityOrder[a.address.legalPriority] - priorityOrder[b.address.legalPriority];
    });

    // Mark next available address
    const remaining = sortedChain.filter(a => !a.isExhausted && a.address.serviceEligibility !== 'NOT_ELIGIBLE');
    const nextAvailable = remaining.find(a => a.address.id !== currentAddressId);
    if (nextAvailable) {
      nextAvailable.nextInChain = true;
    }

    // Calculate totals
    const totalAttempts = addressChain.reduce((sum, a) => sum + a.attemptCount, 0);
    const exhaustedCount = addressChain.filter(a => a.isExhausted).length;
    const remainingCount = remaining.length;
    const notEligibleCount = addressChain.length - exhaustedCount - remainingCount;

    // Determine chain status
    let chainStatus: 'ACTIVE' | 'EXHAUSTED' | 'DELIVERED' = 'ACTIVE';
    const hasDelivered = addressChain.some(a => a.lastAttempt?.status === 'DELIVERED' || a.lastAttempt?.status === 'MUHTAR');
    
    if (hasDelivered) {
      chainStatus = 'DELIVERED';
    } else if (remainingCount === 0) {
      chainStatus = 'EXHAUSTED';
    }

    // Generate recommendation
    let recommendation = '';
    if (chainStatus === 'DELIVERED') {
      recommendation = 'Tebligat başarıyla tamamlandı.';
    } else if (chainStatus === 'EXHAUSTED') {
      recommendation = exhaustedNote(debtor.type);
    } else if (nextAvailable) {
      const warning = foreignAddressWarning(nextAvailable.address);
      recommendation = `Sıradaki adres: ${AddressTypeLabels[nextAvailable.address.type]}${warning ? `. ${warning}` : ''}`;
    } else {
      recommendation = 'Aktif adres üzerinden tebligat devam ediyor.'; // kalan tek adres seçili ve kullanılabilir olan
    }
    if (notEligibleCount > 0 && chainStatus !== 'DELIVERED') {
      recommendation += ` ${notEligibleCount} adres tebligata elverişsiz kararı nedeniyle sayılmadı.`;
    }

    return {
      addresses: sortedChain,
      currentAddressId: currentAddressId || undefined,
      totalAttempts,
      exhaustedCount,
      notEligibleCount,
      remainingCount,
      chainStatus,
      recommendation,
    };
  }

  // ==================== ADDRESS HISTORY ====================

  /**
   * Get notification history for a specific address
   */
  async getAddressHistory(tenantId: string, addressId: string, caseFilter?: Prisma.CaseWhereInput) {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);

    const history = await this.prisma.serviceHistory.findMany({
      // F02 P3 tarama S4: `caseFilter` verilirse satırlar dosya borçlusunun dosyasıyla süzülür (ServiceHistory → CaseDebtor → Case).
      where: { addressId, ...(caseFilter ? { caseDebtor: { case: caseFilter } } : {}) },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return history.map((h) => ({
      id: h.id,
      fromStatus: h.fromStatus,
      toStatus: h.toStatus,
      channel: h.channel,
      trackingNo: h.trackingNo,
      returnReason: h.returnReason,
      actionDate: h.actionDate.toISOString(),
      note: h.note,
      createdAt: h.createdAt.toISOString(),
    }));
  }

  // ==================== ADDRESS VERIFICATION ====================

  /**
   * MERNİS doğrulaması (gerçek kişi). Kurum bağlantısı kurulu değildir: kayıt, borçlu türü ve TCKN denetiminden sonra
   * açık kodla durur; verified / verifiedAt / source / adres yazılmaz. Gerçek yanıt olmadan sonuç üretilmez.
   */
  async verifyViaMernis(tenantId: string, addressId: string, tckn: string): Promise<never> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);
    
    // Get debtor to check type
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: address.debtorId },
    });

    if (!debtor || debtor.type !== 'INDIVIDUAL') {
      throw new BadRequestException('MERNİS sorgusu sadece gerçek kişiler için yapılabilir');
    }

    if (!tckn || tckn.length !== 11) {
      throw new BadRequestException('Geçerli bir TCKN gereklidir');
    }

    throw registryNotConnected();
  }

  /**
   * MERSİS doğrulaması (tüzel kişi). `verifyViaMernis` ile aynı kural: denetimlerden sonra açık kodla durur, yazmaz.
   */
  async verifyViaMersis(tenantId: string, addressId: string, vkn: string): Promise<never> {
    const address = await this.findAddressWithTenantCheck(tenantId, addressId);
    
    // Get debtor to check type
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: address.debtorId },
    });

    if (!debtor || debtor.type !== 'COMPANY') {
      throw new BadRequestException('MERSİS sorgusu sadece tüzel kişiler için yapılabilir');
    }

    if (!vkn || vkn.length !== 10) {
      throw new BadRequestException('Geçerli bir VKN gereklidir');
    }

    throw registryNotConnected();
  }

  /**
   * Check if address verification is outdated (older than 30 days)
   */
  isVerificationOutdated(verifiedAt: Date | null): boolean {
    if (!verifiedAt) return true;
    
    const daysSince = Math.floor((Date.now() - verifiedAt.getTime()) / (1000 * 60 * 60 * 24));
    return daysSince > 30;
  }

  /**
   * Get verification status for an address
   */
  getVerificationStatus(address: any): { 
    status: 'NOT_VERIFIED' | 'PENDING' | 'VERIFIED' | 'FAILED' | 'OUTDATED';
    message: string;
    daysSince?: number;
  } {
    if (!address.verified) {
      return {
        status: 'NOT_VERIFIED',
        message: 'Bu adres henüz doğrulanmamış',
      };
    }

    if (!address.verifiedAt) {
      return {
        status: 'VERIFIED',
        message: 'Doğrulanmış (tarih bilinmiyor)',
      };
    }

    const daysSince = Math.floor((Date.now() - new Date(address.verifiedAt).getTime()) / (1000 * 60 * 60 * 24));

    if (daysSince > 30) {
      return {
        status: 'OUTDATED',
        message: `Son doğrulama ${daysSince} gün önce. Yeniden doğrulama önerilir.`,
        daysSince,
      };
    }

    return {
      status: 'VERIFIED',
      message: `${daysSince} gün önce doğrulandı`,
      daysSince,
    };
  }

  /**
   * Borçlunun bütün kurum adreslerini doğrulama. Bağlantı kurulu olmadığı için borçlu denetiminden sonra tekil uçlarla
   * aynı kodla durur; "0 doğrulandı" gibi yapılmış izlenimi veren bir sonuç dönmez.
   */
  async verifyAllAddresses(tenantId: string, debtorId: string): Promise<never> {
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: debtorId, tenantId },
      select: { id: true },
    });

    if (!debtor) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    throw registryNotConnected();
  }

  // ==================== HELPER METHODS ====================



  private async findAddressWithTenantCheck(tenantId: string, addressId: string) {
    const address = await this.prisma.debtorAddress.findFirst({
      where: {
        id: addressId,
        debtor: { tenantId },
      },
      include: { debtor: { select: { type: true } } },
    });

    if (!address) {
      throw new NotFoundException("Adres bulunamadı");
    }

    return address;
  }

  private toDTO(address: any, lastHistory?: any, debtorType?: DebtorType): AddressDTO {
    const verificationInfo = this.getVerificationStatus(address);
    
    return {
      id: address.id,
      type: address.type,
      subType: address.subType,
      source: address.source,
      street: address.street,
      city: address.city,
      district: address.district,
      postalCode: address.postalCode,
      fullText: address.fullText || `${address.street}, ${address.district || ""} ${address.city}`.trim(),
      legalPriority: address.legalPriority,
      eligibilityBasis: address.eligibilityBasis ?? undefined,
      eligibilityDecidedAt: address.eligibilityDecidedAt?.toISOString(),
      updatedAt: address.updatedAt?.toISOString(),
      verified: address.verified,
      verifiedAt: address.verifiedAt?.toISOString(),
      ...addressVerificationFields(address, debtorType),
      riskFlags: address.riskFlags || [],
      isPrimary: address.isPrimary,
      tk21_2Applied: address.tk21_2Applied || false,
      lastNotificationResult: lastHistory
        ? {
            date: lastHistory.actionDate?.toISOString() || lastHistory.createdAt?.toISOString(),
            status: lastHistory.toStatus,
          }
        : undefined,
      // Verification status
      verificationStatus: verificationInfo.status,
      verificationMessage: verificationInfo.message,
      daysSinceVerification: verificationInfo.daysSince,
      // Confidence score from database
      confidenceScore: address.confidenceScore ?? undefined,
    };
  }
}
