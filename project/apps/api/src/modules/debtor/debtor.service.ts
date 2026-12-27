import {
  withSystemCreation, systemTransition, TASK_HISTORY_EVENT, newTaskHistoryCorrelationId,
  taskHistoryUserAuthority, userTaskHistoryRows,
} from '../task/task-history';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
} from "@nestjs/common";
import { PrismaService } from "@/prisma/prisma.service";
import { addressRows, limited } from "@/common/f03-read-fields";
import { refuseClosedSection } from "@/common/f03-read.guard";
import { lockTaskProducerActor } from "../task/task-producer-actor";
import { lockProducerTask, reopenOperationalTask } from "../task/operational-task-reopen";
import { CaseViewScopeService, requireCaseViewScope } from "@/modules/case/case-view-scope.service";
import { normalizePersonName } from "@/common/name-match.util";
import { Prisma, type AddressSource, type AddressType as CanonicalAddressType, type DebtorAddress, type Task, type TebligatType } from "@prisma/client";
import { partyDb, type PartyWriteTxContext } from "@/common/party-write-tx";
// RFA-006: adres dedup (normalize + hash); tüm write yolları ortak helper kullanır.
import { computeAddressHash, findOrCreateDebtorAddress, foldField } from "@/common/address-hash.util";
// Gate-4: TCKN/VKN format+checksum (tek-kaynak; OCR/import/Party Registry ile ortak helper).
import { isValidTckn, isValidVkn } from "@/common/identity-validation.util";
import { CaseDebtorLifecycleGuardService } from "../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service";
import { AddressService, type CreateAddressDto } from "./address.service";
import { DEBTOR_REVIEW_REQUIRED, debtorReviewRequired } from "./debtor-case-binding";
import { debtorScopeWhere } from "./debtor-case-view-scope.guard";
import {
  DEBTOR_IDENTITY_FIELDS, DEBTOR_IDENTITY_TX_OPTIONS, debtorDateInput, debtorIdentityOf, debtorIdentityWhere, lockDebtorIdentitiesInTx, lockDebtorNameInTx,
  type DebtorIdentity,
} from "./debtor-identity";
import {
  AddDebtorAddressDto,
  CreateDebtorDto,
  UpdateDebtorDto,
  SearchDebtorsDto,
  CheckDuplicateDto,
  UpdateDebtorAddressDto,
  DebtorType,
} from "./dto/debtor.dto";
// Task D1A: lifecycle audit + actor + capability (owner-locked 2026-07-02 Option B — bkz. delete()).
import { AuditService } from "@/modules/audit/audit.service";
import { OfficeApprovalService } from "@/modules/office-approval/office-approval.service";
import type { AuditActor } from "@/modules/client/client.service";
import {
  addressConfidenceScore,
  addressSelectionFields,
  addressVerificationFields,
  effectiveDebtorAddress,
  recordedOriginAfter,
  withAddressFields,
  AddressVerificationBasis,
  losesUnsupportedVerification,
  MANUAL_VERIFICATION_BASIS,
  misstatesInstitution,
  verifiedTextChanges,
  verifiedSourceAfterEdit,
  withAddressVerificationBasis,
  typeColumnsFor,
} from "./address-verification-basis";
import { ADDRESS_ORIGIN_SELECT, AddressJustificationInput, foreignSelectionAudit, foreignSelectionOf, justifyForeignAddress } from "./foreign-address-selection";
import { addressFullText, deleteDebtorAddress, editDebtorAddress, recordAddressHistory } from "./address-edit";
import { AddressLegalStatus, typeDerivedFields } from "./address-legal-rules";
import { DELIVERY_STATUSES, TEBLIGAT_SYNC_NOTE, isSourceKnown, loadServiceStatusHistory, lockHistoryAddress, lockServiceStatus, serviceStateFrom, type ServiceState, withdrawalNote } from "./service-status-history";
import { AWAITING_TK21_2_REVIEW, describeTk212Review, separateReviewOf, type Tk212Review } from "./tk212-review";
import { serviceDateConflicts, type ServiceDateConflict } from "./service-date-conflict";
import { debtorLinkOf, TO_DEBTOR_TYPES } from "./tebligat-debtor-link";
import { buildDebtorFieldDiff, buildDebtorRemoveSnapshot } from "./debtor-audit.util";
// DBND-D6A-2: paylaşılan Debtor cross-case bildirimi (backend-only, best-effort — bkz. Safe çağrı deseni).
import {
  DebtorCrossCaseNotificationService,
  DebtorNotificationFieldGroupKey,
} from "./debtor-cross-case-notification.service";
// MPB-028(a) PR-4: LEGAL_TIME_CUTOVER flag altında kanonik finalizationDate kaynağı.
import { LegalPeriodCalculationService } from "@/modules/legal-deadline/legal-period-calculation.service";
import { caseRecoveryHidden, RECOVERY_HIDDEN } from "../work-scope-permission/case-recovery-scope";

// ==================== PR-D5-a: DEPRECATED addressType/isMernis → KANONİK type/source ====================
// Frontend hâlâ DTO addressType (EV/IS/TEBLIGAT/MERNIS/KEP) + isMernis gönderir; backend KANONİK
// DebtorAddress.type (AddressType) + source (AddressSource) ÜRETİR (asıl kaynak). Deprecated kolonlar
// (N-d) korunur ama priority/verified/TK21-2 motoru doğru sınıflasın diye type/source yazılır.
// Enum eşleme (N-a, hukuki karar): EV→DECLARED, IS→BUSINESS_HQ, TEBLIGAT→DECLARED, MERNIS→MERNIS, KEP→KEP.
const ADDRESS_TYPE_CANONICAL_MAP: Record<string, CanonicalAddressType> = {
  EV: 'DECLARED',
  IS: 'BUSINESS_HQ',
  TEBLIGAT: 'DECLARED',
  MERNIS: 'MERNIS',
  KEP: 'KEP',
};

/** DTO addressType + isMernis → kanonik { type, source }. isMernis/MERNIS → type=source=MERNIS. */
export function mapAddressTypeToCanonical(
  addressType?: string | null,
  isMernis?: boolean | null
): { type: CanonicalAddressType; source: AddressSource } {
  if (isMernis || addressType === 'MERNIS') {
    return { type: 'MERNIS', source: 'MERNIS' };
  }
  return { type: ADDRESS_TYPE_CANONICAL_MAP[addressType || ''] || 'DECLARED', source: 'USER_INPUT' };
}

// PR-D5-final-1: TERS eşleme (kanonik type → görünen DTO addressType). Deprecated kolon OKUNMADAN
// edit-form/fallback doldurmak için (R-a). BUSINESS_*/LEGAL_CENTER → IS; DECLARED → TEBLIGAT.
const CANONICAL_TO_ADDRESS_TYPE: Record<string, string> = {
  DECLARED: 'TEBLIGAT',
  BUSINESS_HQ: 'IS',
  BUSINESS_BRANCH: 'IS',
  LEGAL_CENTER: 'IS',
  MERNIS: 'MERNIS',
  KEP: 'KEP',
};
export function canonicalToAddressType(type?: string | null): string {
  return CANONICAL_TO_ADDRESS_TYPE[type || ''] || 'TEBLIGAT';
}

// ==================== PR-D4c: BORÇLU COMPLETENESS (global veri eksikliği) ====================
// Client completeness deseninin (computeMissingContactFields + syncContactFollowUpTask) borçlu ikizi.
// Yalnız global borçlu veri eksikliği (istihbarat/tebligat/CaseDebtor DEĞİL).

export const DEBTOR_TASK_DEDUPE_PREFIX = 'OPCOMP:DEBTOR:';

/** Borçlu için completeness-task dedupe anahtarı (tek aktif görev garantisi). */
export function debtorTaskDedupeKey(debtorId: string): string {
  return `${DEBTOR_TASK_DEDUPE_PREFIX}${debtorId}`;
}

// PR-D4e-2: saha istihbaratı (lokasyon doğrulama) görev dedupe — borçlu+adres anchored
// (caseId YOK; aynı debtor+address farklı dosyalarda tek görev). Completeness prefix'iyle çakışmaz.
export const INTEL_LOCATION_DEDUPE_PREFIX = 'INTEL:LOCATION:';
export function intelligenceLocationDedupeKey(debtorId: string, addressId?: string | null): string {
  return `${INTEL_LOCATION_DEDUPE_PREFIX}${debtorId}:${addressId || ''}`;
}

/**
 * PR-D4e-3a: İstihbarat sonucunun DebtorAddress'e ASİMETRİK beslemesi (saf, test edilebilir).
 * PRESENT güçlendirir (verified=true/FIELD/confidence↑). ABSENT otoriter verified=true'yu
 * KÖRLEMESİNE ezmez (yalnız kaynak boş/zayıf/FIELD/MANUAL ise verified=false) + riskFlag + confidence↓.
 * INCONCLUSIVE/NOT_FOUND/PENDING/IN_FIELD → adres update YOK (null döner).
 */
export function computeIntelAddressUpdate(
  existing: { verified: boolean; verifiedSource?: string | null; confidenceScore?: number | null; riskFlags?: string[] | null },
  result: string
): { verified?: boolean; verifiedSource?: string; confidenceScore?: number; riskFlags?: string[] } | null {
  if (result === 'VERIFIED_PRESENT') {
    return {
      verified: true,
      verifiedSource: 'FIELD',
      confidenceScore: Math.max(existing.confidenceScore ?? 0, 80),
    };
  }
  if (result === 'VERIFIED_ABSENT') {
    const src = existing.verifiedSource;
    const weak = !src || src === 'FIELD' || src === MANUAL_VERIFICATION_BASIS; // otoriter (UYAP/MERNIS/Kurum) DEĞİL
    const flags = Array.from(new Set([...(existing.riskFlags || []), 'ADDRESS_SUSPECT']));
    return {
      ...(weak ? { verified: false } : {}), // güçlü kayıt-doğrulamasını koru
      riskFlags: flags,
      confidenceScore: Math.min(existing.confidenceScore ?? 20, 20),
    };
  }
  return null;
}

/**
 * Borçluda eksik VERİ alanlarını tür-bazlı hesaplar (saf fonksiyon, test edilebilir).
 * Kural (D4c, makul default): adres = en az 1 debtorAddress (primary şartı YOK);
 * iletişim = telefon VEYA e-posta. Kodlar generic → escalation humanizeMissingFields ile etiketlenir.
 */
export function computeDebtorMissingFields(debtor: {
  type: string;
  tckn?: string | null;
  vkn?: string | null;
  detsisNo?: string | null;
  institutionName?: string | null;
  deceasedName?: string | null;
  phone?: string | null;
  email?: string | null;
  debtorAddresses?: { id: string }[] | null;
  estateHeirs?: { id: string }[] | null;
}): string[] {
  const missing: string[] = [];
  const has = (v?: string | null) => !!(v && String(v).trim());
  const hasContact = has(debtor.phone) || has(debtor.email);
  const hasAddress = (debtor.debtorAddresses?.length || 0) > 0;

  switch (debtor.type) {
    case 'INDIVIDUAL':
      if (!has(debtor.tckn)) missing.push('tckn');
      if (!hasAddress) missing.push('address');
      if (!hasContact) missing.push('contact');
      break;
    case 'COMPANY':
      if (!has(debtor.vkn)) missing.push('vkn');
      if (!hasAddress) missing.push('address');
      if (!hasContact) missing.push('contact');
      break;
    case 'PUBLIC_INSTITUTION':
      if (!has(debtor.detsisNo) && !has(debtor.institutionName)) missing.push('detsisOrName');
      break;
    case 'ESTATE':
      if (!has(debtor.deceasedName)) missing.push('deceasedName');
      if ((debtor.estateHeirs?.length || 0) === 0) missing.push('heirs');
      if (!hasAddress) missing.push('address');
      break;
  }
  return missing;
}

// Types for case debtors (FAZ 1)
// Using inline types instead of @hukuk/types to avoid TypeScript strip-only mode issues

export type ServiceStatus = "NOT_STARTED" | "READY" | "SENT" | "DELIVERED" | "RETURNED" | "MUHTAR" | "ANNOUNCEMENT" | "FAILED" | "UNKNOWN";
export type AssetQueryStatus = "UNKNOWN" | "YES" | "NO" | "PENDING" | "ERROR";
export type DebtorRole = "ASIL_BORCLU" | "MUSTEREK_BORCLU" | "KEFIL" | "AVALIST" | "MIRASCI" | "TEMSILCI" | "DIGER";
export type CaseDebtorLifecycleStatus = "ACTIVE" | "PASSIVE";
export type AlertLevel = "NONE" | "INFO" | "WARN" | "DANGER";

export type DebtorIssueCode =
  | "MISSING_ADDRESS"
  | "MISSING_TCKN"
  | "MISSING_VKN"
  | "NO_CONTACT"
  | "SERVICE_NOT_STARTED"
  | "SERVICE_STUCK"
  | "TK21_2_REVIEW"
  | "RETURN_REASON_MISSING"
  | "DELIVERED_DATE_MISSING"
  | "SERVICE_FAILED"
  | "RISK_CONCORDAT"
  | "RISK_BANKRUPTCY"
  | "RISK_VERY_HIGH"
  | "RISK_ADDRESS_SUSPECT"
  | "STALE_30D"
  | "NO_ASSET_QUERY";

export interface DebtorIssue {
  code: DebtorIssueCode;
  level: AlertLevel;
  label: string;
}

export interface DebtorListItemDTO {
  id: string;
  caseDebtorId: string;
  displayName: string;
  personType: "REAL" | "LEGAL";
  role: DebtorRole;
  lifecycleStatus: CaseDebtorLifecycleStatus;
  identityMasked?: string;
  phoneMasked?: string;
  addressShort?: string;
  /** Seçili adres elverişsizse ya da borçlununki sayılmıyorsa ne kullanıldığı ve nedeni */
  selectedAddressWarning?: string;
  serviceStatus: ServiceStatus;
  /** Pre-computed label with date, e.g. "Tebliğ Edildi — 12.01.2026" */
  serviceLabel: string;
  /** Tebliğ tarihi */
  deliveredAt?: string;
  /** Muhtara bırakıldı, TK 21/2 incelemesi bekliyor: olası son gün ve nedeni. Kesin tebliğ tarihi değildir (R06b S21 K7) */
  tk21_2Review?: Tk212Review;
  /** Karttaki tebliğ günü tebligat kaydındakinden farklı: iki tarih ve hangisinin nerede kullanıldığı. Yalnız uyarıdır. */
  serviceDateConflict?: ServiceDateConflict;
  /**
   * ⚠️ LEGACY COMPATIBILITY ALANI — değiştirilmez. GERÇEK bir kesinleşme OLGUSU DEĞİLDİR;
   * yalnız tebliğ + sabit 7 gün (eski/kaba bir TAHMİN) formülüdür, itiraz/durdurucu-etki/
   * gerçek-süre gibi hiçbir hukuki fact'i hesaba katmaz. Owner kararı (2026-07-14, "PR-4
   * final scope"): bu alan `LEGAL_TIME_CUTOVER` flag'inden ETKİLENMEZ, kanonik hesapla ASLA
   * doldurulmaz, yeniden anlamlandırılmaz veya otomatik üretilmez — GERÇEK kesinleşme
   * (itiraz fact'i + süre + gerekirse müdürlük/UYAP teyidi) bu PR'ın kapsamı dışındadır,
   * borçlu temel hattı bittikten sonra ayrı bir tebligat/icra-sonrası workstream'inde
   * kanonik olarak modellenecektir. `finalizationEligibilitySource` CANONICAL ise (flag
   * açık) bu alan UI'da ASLA "Kesinleşti" hükmü üretmek için KULLANILMAMALIDIR — yalnız
   * LEGACY (flag kapalı, backward-compat) durumunda mevcut "Kesinleşti" gösterimi İÇİN
   * kullanılabilir.
   */
  finalizationDate?: string;
  /**
   * MPB-028(a) PR-4: kanonik süre motorundan gelen READ-ONLY PROJECTION tarihi
   * (`nextActionEligibleDate`) — GERÇEK bir kesinleşme olgusu değildir, yalnız "bu süre
   * uzunluğuyla, tarih X'te dolar" bilgisidir. İtiraz/durdurucu-etki fact'i henüz kanonik
   * olarak modellenmediği için bu alan tek başına herhangi bir hukuki hüküm (kesinleşme,
   * cebrî icra kabiliyeti vb.) TAŞIMAZ — yalnız bir projeksiyondur. `finalizationDate` İLE
   * KARIŞTIRILMAMALIDIR. `finalizationEligibilitySource` LEGACY ise flag kapalı/servis yok
   * anlamına gelir ve `finalizationDate` ile AYNI (+7 gün) değeri taşır (yalnız geriye dönük
   * tutarlılık için). CANONICAL ise kanonik motor sonucu döner; UI bu durumda ASLA
   * "Kesinleşti"/"Kesinleşme tarihi" YAZMAZ, yalnız nötr bir projeksiyon tarihi olarak
   * gösterir. UNRESOLVED ise undefined kalır — tahmini bir tarih ASLA üretilmez
   * (fail-closed).
   */
  finalizationRequestEligibleDate?: string;
  finalizationEligibilitySource: "LEGACY" | "CANONICAL" | "UNRESOLVED";
  assets: AssetsDTO;
  alertCount: number;
  alertLevel: AlertLevel;
  issues: DebtorIssue[];
  /** Cross-file: Bu borçlunun başka dosyalarda farklı adresi var mı? */
  hasDifferentAddressInOtherCase?: boolean;
  /** Address research status */
  researchStatus?: 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'EXHAUSTED';
}

export interface ServiceDTO {
  status: ServiceStatus;
  channel?: string;
  trackingNo?: string;
  sentAt?: string;
  deliveredAt?: string;
  returnedAt?: string;
  returnReason?: string;
}

export interface AssetsDTO {
  vehicle: AssetQueryStatus;
  realEstate: AssetQueryStatus;
  bank: AssetQueryStatus;
  sgkWage: AssetQueryStatus;
  lastQueryAt?: string;
}

export interface DebtorDetailDTO extends DebtorListItemDTO {
  emailMasked?: string;
  // Full contact info (unmasked) for detail view
  phone?: string;
  email?: string;
  identityNo?: string;
  address?: string;
  // Addresses (Tebligat Kanunu'na uygun)
  addresses?: AddressDTO[];
  selectedAddressId?: string;
  /** Adresi kim seçti: SYSTEM | USER | UNKNOWN (kayıtlı değil); adres seçili değilse yok */
  selectedAddressSource?: string;
  /** Borçluya ait sayılmayan adres seçilirken yazılan gerekçe ve dayanak */
  selectedAddressJustification?: { addressReason: string; addressBasis: string; selectedAt: string };
  service: ServiceDTO;
  assets: AssetsDTO;
  riskFlags: string[];
  /** Müvekkil mali izni yoksa null; `recoveryHidden` nedeni ekrana taşır (soru 61). */
  financialSummary?: DebtorFinancialSummaryDTO | null;
  recoveryHidden?: true;
  staleDays?: number;
  quickNote?: string;
  issues: DebtorIssue[];
}

export interface DebtorFinancialSummaryDTO {
  /** Onaylı ve mahsubu BEKLETİLMEYEN tahsilat */
  totalConfirmedCollected: number;
  /** K3-L: onaylı ama mahsubu bekletilen tahsilat — hiçbir borçlu hesabına düşmedi; totalConfirmedCollected içinde DEĞİL */
  totalAllocationHeldAmount: number;
  totalPendingAmount: number;
  totalCancelledAmount: number;
  totalRefundedAmount: number;
  collectionCount: number;
  lastCollectionDate?: string;
  currencyBreakdown: Array<{
    currency: string;
    confirmedCollected: number;
    allocationHeldAmount: number;
    pendingAmount: number;
    cancelledAmount: number;
    refundedAmount: number;
    collectionCount: number;
    lastCollectionDate?: string;
  }>;
}
// Address DTO for frontend
export interface AddressDTO extends AddressLegalStatus {
  id: string;
  type: string;
  subType?: string;
  source: string;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  fullText: string;
  legalPriority: string;
  eligibilityBasis?: string;
  eligibilityDecidedAt?: string;
  updatedAt: string;
  verified: boolean;
  verifiedAt?: string;
  /** Doğrulamanın dayanağı; doğrulanmamış adreste yok */
  verificationBasis?: AddressVerificationBasis;
  responseOrigin?: string;
  recordedOrigin?: string;
  riskFlags: string[];
  isPrimary: boolean;
  tk21_2Applied: boolean;
}

export interface DebtorsSummaryDTO {
  total: number;
  delivered: number;
  pending: number;
  returned: number;
  danger: number;
}

const DebtorIssueLabelMap: Record<DebtorIssueCode, string> = {
  MISSING_ADDRESS: "Adres eksik",
  MISSING_TCKN: "TCKN eksik",
  MISSING_VKN: "VKN eksik",
  NO_CONTACT: "İletişim bilgisi yok",
  SERVICE_NOT_STARTED: "Tebligat başlatılmadı",
  SERVICE_STUCK: "Tebligat takılı (7+ gün)",
  TK21_2_REVIEW: "Muhtara bırakıldı; inceleme bekliyor",
  RETURN_REASON_MISSING: "İade sebebi girilmedi",
  DELIVERED_DATE_MISSING: "Tebliğ tarihi eksik",
  SERVICE_FAILED: "Tebligat başarısız",
  RISK_CONCORDAT: "Konkordato riski",
  RISK_BANKRUPTCY: "İflas riski",
  RISK_VERY_HIGH: "Çok yüksek risk (manuel değerlendirme)",
  RISK_ADDRESS_SUSPECT: "Adres şüpheli",
  STALE_30D: "30+ gündür işlem yok",
  NO_ASSET_QUERY: "Malvarlığı sorgusu yapılmadı",
};

// DBND-D1: her DebtorType'ın KENDİNE ÖZEL scalar alanları (estateHeirs relation'ı hariç —
// o zaten update()'te ayrı ele alınır). update() bunu iki amaçla kullanır: (1) dto'da
// newType'a AİT OLMAYAN bir alan gelirse reddet (cross-type field kirliliği), (2) tip
// GERÇEKTEN değişiyorsa eski tipin alanlarını açıkça null'a çeker (Frankenstein kayıt önlenir).
const DEBTOR_TYPE_FIELDS: Record<DebtorType, string[]> = {
  [DebtorType.INDIVIDUAL]: ["firstName", "lastName", "tckn", "gender", "birthDate", "fatherName", "motherName", "birthPlace"],
  [DebtorType.COMPANY]: ["companyName", "vkn", "taxOffice", "mersisNo", "tradeRegisterNo"],
  [DebtorType.PUBLIC_INSTITUTION]: ["institutionName", "detsisNo", "institutionType", "parentInstitution", "authorizedPerson"],
  [DebtorType.ESTATE]: ["deceasedName", "deceasedTckn", "deathDate", "inheritanceDocPath"],
};

// DBND-D6A-1: paylaşılan Debtor.id'de hangi alan değişikliklerinin diğer aktif dosyalara
// cross-file alert üretmesi gerektiği (kategori bazlı — KVKK: ham değer taşınmaz, yalnız
// kategori adı). Adres kategori "address" ayrıca updateAddress()'te sabitlenir.
const NOTIFY_FIELD_CATEGORIES: Record<string, "identity" | "contact" | "name"> = {
  tckn: "identity",
  vkn: "identity",
  detsisNo: "identity",
  deceasedTckn: "identity",
  phone: "contact",
  email: "contact",
  kepAddress: "contact",
  firstName: "name",
  lastName: "name",
  companyName: "name",
  institutionName: "name",
  deceasedName: "name",
};

// Cross-file alert'in dikkate aldığı audit action'ları (bkz. getCrossFileDebtorAlerts).
const CROSS_FILE_ALERT_ACTIONS = ["DEBTOR_UPDATE", "DEBTOR_ADDRESS_UPDATE"] as const;

const formatServiceDate = (date: Date | null | undefined): string =>
  date ? new Date(date).toLocaleDateString("tr-TR", { day: "2-digit", month: "short", year: "numeric" }) : "";

/** R06b S26: kısıtlı profilde toplu borçlu listesi borçlunun ve mirasçılarının adresini taşımaz. */
const withoutAddresses = <H extends { address: unknown; city: unknown; district: unknown }, T extends { debtorAddresses: unknown; addresses: unknown; estateHeirs: H[] }>(
  { debtorAddresses: _rows, addresses: _legacy, ...debtor }: T,
) => ({ ...debtor, estateHeirs: debtor.estateHeirs.map(({ address: _address, city: _city, district: _district, ...heir }) => heir) });

/** Borçlu kartı: gömülü adresler ve dosyalardaki seçili adres aynı doğrulama / hukuki durum alanlarını taşır. */
const debtorCard = <T extends Awaited<ReturnType<DebtorService["findOne"]>>>(debtor: T) => ({
  ...withAddressVerificationBasis(debtor),
  caseDebtors: debtor.caseDebtors?.map((row) => ({
    ...row,
    ...addressSelectionFields(row, debtor.debtorAddresses),
    selectedAddress: row.selectedAddress && withAddressFields(row.selectedAddress),
  })),
});

@Injectable()
export class DebtorService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    private readonly caseDebtorLifecycleGuard?: CaseDebtorLifecycleGuardService,
    // DBND-D6A-2: opsiyonel — mevcut testler (yalnız 4 arg ile constructor çağıran) kırılmasın diye
    // caseDebtorLifecycleGuard ile AYNI opsiyonel-DI deseni. Sağlanmazsa fan-out sessizce atlanır.
    private readonly crossCaseNotification?: DebtorCrossCaseNotificationService,
    // MPB-028(a) PR-4: opsiyonel — AYNI desen. Sağlanmazsa (ya da flag kapalıysa)
    // finalizationRequestEligibleDate her zaman LEGACY (+7 gün) hesabına düşer; `finalizationDate`
    // bu servisten HİÇ etkilenmez (owner kararı — bkz. computeFinalizationEligibilityInfo).
    private readonly legalPeriodCalculationService?: LegalPeriodCalculationService,
    // F02 P3 tarama S4: borçlu kimlikli okumalarda gömülü dosya ayrıntılarının görünürlüğü (bayrak açıkken zorunlu; yoksa 403).
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // R03D-06: adres formunun (`type` / `source` gövdesi) yazma kuralı AddressService'tedir.
    @Optional() private readonly addressService?: AddressService
  ) {}

  /** FINAL R04 8-A — aktöre görünen dosya ve borçlu süzgeci; bayrak kapalı → undefined (ek sorgu yok). */
  private async debtorViewScope(tenantId: string, actorUserId: string | undefined) {
    const visibleCase = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    return visibleCase ? { visibleCase, debtor: await debtorScopeWhere(this.prisma, tenantId, actorUserId, visibleCase) } : undefined;
  }

  /**
   * Borçlu süzgecini her çağrıda yeniden hesaplar: mükerrer denetimi kimlik / ad kilidi altında yinelenirken, kilidi bekleten isteğin az önce
   * açtığı borçlu da aktörün "kaydı açan" kümesinde görünmelidir. Aktör yok ya da bayrak kapalı → undefined.
   */
  private async debtorWriteScope(tenantId: string, actor: AuditActor | undefined) {
    const visibleCase = actor ? await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actor.userId) : undefined;
    return async (client: Prisma.TransactionClient) => (visibleCase ? debtorScopeWhere(client, tenantId, actor!.userId, visibleCase) : undefined);
  }

  /** R06b S25 — aktöre görünmeyen borçlunun kimliğiyle çakışan yazma: aktör nötr yanıt alır, çakışan kayıt denetim izine yazılır. */
  private async hiddenDuplicateRefusal(tenantId: string, debtorId: string, operation: "CREATE" | "UPDATE", userId: string | undefined) {
    await this.audit.log({ tenantId, action: DEBTOR_REVIEW_REQUIRED, entityType: "DEBTOR", entityId: debtorId, userId, metadata: { operation } });
    return debtorReviewRequired();
  }

  /**
   * MPB-028(a) PR-4: consumer-by-consumer read-only cutover flag. Varsayılan KAPALI —
   * kapalıyken `computeFinalizationEligibilityInfo` mevcut LEGACY (+7 gün) hesabını birebir
   * korur, hiçbir davranış değişmez (PR-3B'nin `LEGAL_TIME_SHADOW_ENABLED` deseniyle aynı ilke).
   */
  private isLegalTimeCutoverEnabled(): boolean {
    return process.env.LEGAL_TIME_CUTOVER === "true";
  }

  /**
   * MPB-028(a) PR-4 (owner revizyonu, 2026-07-14 — "PR-4 LEGAL SEMANTICS"): kesinleştirme
   * TALEBİ için UYGUN OLUNAN tarihi (`finalizationRequestEligibleDate`) hesaplar — GERÇEK bir
   * kesinleşme OLGUSU DEĞİLDİR, `finalizationDate`'e YAZILMAZ/karıştırılmaz (owner kararı: bu
   * PR'da `finalizationDate` hiçbir canonical hesapla doldurulmaz; gerçek kesinleşme yalnız
   * UYAP/adliye kabulüyle oluşur, kapsam dışıdır).
   *
   * Tebliğ edilmemişse (deliveredAt yok) flag'den bağımsız LEGACY döner — hiçbir hesap
   * yapılmaz, davranış değişmez. Flag açıkken kanonik motoru (LegalPeriodCalculationService)
   * dener; sınıflandırma/kural/ilgili Tebligat kaydı eksikse UNRESOLVED döner ve
   * `finalizationRequestEligibleDate` undefined kalır — tahmini bir tarih ASLA üretilmez
   * (fail-closed).
   */
  private async computeFinalizationEligibilityInfo(
    tenantId: string,
    caseId: string,
    cd: { id: string; deliveredAt: Date | null }
  ): Promise<{
    finalizationRequestEligibleDate?: string;
    finalizationEligibilitySource: "LEGACY" | "CANONICAL" | "UNRESOLVED";
  }> {
    if (!cd.deliveredAt) {
      return { finalizationRequestEligibleDate: undefined, finalizationEligibilitySource: "LEGACY" };
    }

    if (!this.isLegalTimeCutoverEnabled() || !this.legalPeriodCalculationService) {
      return {
        finalizationRequestEligibleDate: new Date(
          cd.deliveredAt.getTime() + 7 * 24 * 60 * 60 * 1000
        ).toISOString(),
        finalizationEligibilitySource: "LEGACY",
      };
    }

    const tebligat = await this.prisma.tebligat.findFirst({
      where: { tenantId, caseDebtorId: cd.id },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!tebligat) {
      return { finalizationRequestEligibleDate: undefined, finalizationEligibilitySource: "UNRESOLVED" };
    }

    const result = await this.legalPeriodCalculationService.computeCanonicalLegalPeriod({
      tenantId,
      tebligatId: tebligat.id,
      caseId,
    });
    if (result.status === "UNRESOLVED") {
      return { finalizationRequestEligibleDate: undefined, finalizationEligibilitySource: "UNRESOLVED" };
    }

    return {
      finalizationRequestEligibleDate: result.nextActionEligibleDate.toISOString(),
      finalizationEligibilitySource: "CANONICAL",
    };
  }

  private requireCaseDebtorLifecycleGuard(): CaseDebtorLifecycleGuardService {
    if (!this.caseDebtorLifecycleGuard) {
      throw new Error("CaseDebtorLifecycleGuardService is required for CaseDebtor lifecycle writes.");
    }
    return this.caseDebtorLifecycleGuard;
  }

  /**
   * Task D1A (owner-locked 2026-07-02, Option B) — borçlu FİZİKSEL SİLME yetkisi.
   * ClientService.assertCanManageLifecycle / PortalService.assertCanManagePortalAccess ile BİREBİR
   * desen (reuse, yeni altyapı YOK): PARTNER veya canApproveOfficeActions=true delege avukat.
   * Staff/normal kullanıcı 403. YALNIZ delete() çağırır — create()/update() capability-gate'e
   * TABİ DEĞİL (owner kararı: yalnız fiziksel silme kısıtlanır).
   */
  private async assertCanManageDebtorLifecycle(userId: string | undefined, tenantId: string): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId))) {
      throw new ForbiddenException(
        "Borçlu kaydını silme yetkiniz yok (PARTNER veya yetkilendirilmiş avukat gerekir)"
      );
    }
  }

  // ==================== CRUD OPERATIONS ====================

  async findAll(
    tenantId: string,
    params?: {
      page?: number;
      limit?: number;
      search?: string;
      type?: string;
      riskLevel?: string;
      city?: string;
      sortBy?: string;
      sortOrder?: string;
    },
    actorUserId?: string
  ) {
    const scope = await this.debtorViewScope(tenantId, actorUserId); // FINAL R04 8-A: satırlar, toplam ve dosya sayısı
    const { page = 1, limit = 20, search, type, riskLevel, city, sortBy, sortOrder } = params || {};

    // PR-D5-c: server-side sıralama. Allowlist dışı → default createdAt; yön sadece asc|desc.
    // Computed/relation alanlara (adres/eksik-bilgi/risk) GİRME.
    const SORT_ALLOWLIST = ["name", "identityNo", "type", "createdAt", "updatedAt"];
    const validSort = SORT_ALLOWLIST.includes(sortBy || "");
    // Allowlist dışı sortBy → TAM default (createdAt desc, sortOrder yoksayılır).
    const sortField = validSort ? (sortBy as string) : "createdAt";
    const direction = validSort && sortOrder === "asc" ? "asc" : "desc";

    const where: any = { tenantId, ...(scope ? { AND: [scope.debtor] } : {}) };

    // Search filter
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { identityNo: { contains: search } },
        { tckn: { contains: search } },
        { vkn: { contains: search } },
        { detsisNo: { contains: search } },
        { email: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
      ];
    }

    // Type filter
    if (type) {
      where.type = type;
    }

    // Risk level filter
    if (riskLevel) {
      where.riskLevel = riskLevel;
    }

    // City filter (from addresses)
    if (city) {
      refuseClosedSection(); // R06b S26
      where.debtorAddresses = {
        some: { city: { contains: city, mode: "insensitive" } },
      };
    }

    const [debtors, total] = await Promise.all([
      this.prisma.debtor.findMany({
        where,
        include: {
          debtorAddresses: limited ? { select: { id: true } } : addressRows(true), // R06b S26: kısıtlı profilde yalnız "adres var mı"
          estateHeirs: true,
          _count: { select: { caseDebtors: scope ? { where: { case: scope.visibleCase } } : true, assets: true } },
        },
        orderBy: { [sortField]: direction },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.debtor.count({ where }),
    ]);

    // PR-D4d: her satıra ANLIK completeness sinyali (task'tan bağımsız = gerçek veri durumu).
    // page limit 25 olduğundan per-row compute performans sorunu değil.
    const data = debtors.map((d) => {
      const missingFields = computeDebtorMissingFields(d as any);
      return {
        ...(limited ? withoutAddresses(d) : withAddressVerificationBasis(d as any)),
        missingFields,
        missingFieldsCount: missingFields.length,
        isComplete: missingFields.length === 0,
      };
    });

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(tenantId: string, id: string) {
    const debtor = await this.prisma.debtor.findFirst({
      where: { id, tenantId },
      include: {
        debtorAddresses: addressRows({ orderBy: { isPrimary: "desc" } }),
        estateHeirs: true,
        caseDebtors: {
          include: {
            case: { select: { id: true, fileNumber: true, status: true, caseStatus: true } },
            selectedAddress: addressRows(true),
          },
        },
        assets: true,
      },
    });

    if (!debtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    return debtor;
  }

  /**
   * DebtorController.findOne → GET /debtors/:id (F02 P3 tarama S4, owner kararı 09.11.2026).
   * FINAL R04 8-A: kartın kendisi de kapsamdadır (denetleyicideki DebtorCaseViewScoped). Yanıta gömülen DOSYA ayrıntıları (dosya borçlusu
   * satırları ile dosya no / durum) yalnız aktöre görünen dosyalardan gelir. İleti metni kartta yoktur; tek okuma yolu
   * GET /debtors/:debtorId/communications'tır (owner kararı 27.12.2026, soru 35/a).
   * Bayrak kapalı → `findOne` ile aynı sorgu ve gövde (ek sorgu yok). Adresler iki hâlde de doğrulama dayanağı kodunu taşır. Yazım yolları iç `findOne`'ı kullanmayı sürdürür.
   */
  async findOneForActor(tenantId: string, id: string, actorUserId: string | undefined) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    if (!caseFilter) return debtorCard(await this.findOne(tenantId, id));

    const debtor = await this.prisma.debtor.findFirst({
      where: { id, tenantId },
      include: {
        debtorAddresses: addressRows({ orderBy: { isPrimary: "desc" } }),
        estateHeirs: true,
        caseDebtors: {
          where: { case: caseFilter },
          include: {
            case: { select: { id: true, fileNumber: true, status: true, caseStatus: true } },
            selectedAddress: addressRows(true),
          },
        },
        assets: true,
      },
    });

    if (!debtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    return debtorCard(debtor);
  }


  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.create() → POST /debtors (userId req.user.id'den; Task D1A)
  /// - CaseService.create() → dosya-içi inline borçlu taraması (actor GEÇİLMEZ; case-flow henüz
  ///   actor taşımıyor — audit userId=undefined kalır, mevcut davranış, bu tur kapsamı DIŞI)
  /// </remarks>
  async create(
    tenantId: string,
    input: CreateDebtorDto,
    actor?: AuditActor,
    // DAR ATOMİKLİK (owner GO 2026-09-12): POST /cases satır içi (legacy) borçlusu, dosya
    // yazmalarıyla AYNI transaction'a katılır. VERİLMEZSE davranış BİREBİR eskisi gibidir.
    txCtx?: PartyWriteTxContext,
  ) {
    const db = partyDb(this.prisma, txCtx);

    // Validate required fields based on type
    this.validateDebtorByType(input);

    // Kimlik alanları tek biçimde (ayraçsız) yazılır; "yalnız ayraç" boş sayılır.
    const identity = debtorIdentityOf(input);
    const dto: CreateDebtorDto = { ...input };
    for (const field of DEBTOR_IDENTITY_FIELDS) if (dto[field]) dto[field] = identity[field];
    const birthDate = debtorDateInput(dto.birthDate, "Doğum tarihi");
    const deathDate = debtorDateInput(dto.deathDate, "Ölüm tarihi");

    // Check for duplicates (KESİN kimlik: TCKN/VKN/DETSİS/muris TCKN) → exact duplicate engellenir.
    // FINAL R04 8-A: aktör verildiyse mevcut kayıt bilgisi yalnız görebildiği borçlu için döner. Aktörsüz çağrı (dosya açılışının satır içi
    // borçlusu) kimlik numarasıyla mevcut kaydı yeniden kullanır; yanıta borçlu bilgisi koymaz.
    const visibleDebtor = await this.debtorWriteScope(tenantId, actor);
    const assertIdentityFree = async (client: Prisma.TransactionClient) => {
      const duplicate = await this.findDuplicateInScope(tenantId, identity, await visibleDebtor(client), undefined, client);
      if (duplicate?.outsideViewScope) throw await this.hiddenDuplicateRefusal(tenantId, duplicate.id, "CREATE", actor?.userId);
      if (duplicate) {
        throw new ConflictException({
          code: "DUPLICATE_IDENTITY",
          message: "Bu kimlik numarasına sahip borçlu zaten mevcut",
          existingDebtor: duplicate,
        });
      }
    };
    await assertIdentityFree(db);

    // PR-D: KİMLİK YOK + benzer isim → otomatik merge/block YOK; İNSAN KARARI (review).
    // İki farklı "Ayşe Yılmaz" meşru olabilir → kullanıcı [mevcut kullan]/[ayrı kişi]/[vazgeç] seçer.
    // forceCreate=true ("ayrı kişi olarak kaydet") bu kontrolü bilinçli geçer.
    let similarNameOutsideScope = false;
    const hasIdentity = !!(dto.tckn || dto.vkn || dto.detsisNo);
    const reviewName = hasIdentity || dto.forceCreate ? "" : normalizePersonName(this.computeNameAndIdentity(dto).name);
    const assertNameReviewed = async (client: Prisma.TransactionClient) => {
      const all = await client.debtor.findMany({ where: { tenantId }, select: { id: true, name: true } });
      const similar = all
        .filter((d) => normalizePersonName(d.name) === reviewName)
        .map((d) => ({ id: d.id, name: d.name }));
      const candidates = await this.debtorsInScope(similar, await visibleDebtor(client), client);
      similarNameOutsideScope = candidates.length < similar.length; // kullanıcıya söylenmez, denetim izine yazılır
      if (candidates.length > 0) {
        throw new ConflictException({
          code: "SIMILAR_NAME_REVIEW",
          message: "Benzer isimli borçlu mevcut. Mevcut kayıt kullanılabilir veya ayrı kişi olarak yeni kayıt açılabilir.",
          candidates,
        });
      }
    };
    // Dosya açılışı incelemeyi `forceCreate` ile kendisi geçer: ad kilidi almaz, uzun işlemi öteki eklemeleri bekletmez.
    const lockName = !!reviewName && !txCtx;
    if (reviewName && !lockName) await assertNameReviewed(db);

    // Compute name and identityNo
    const { name, identityNo } = this.computeNameAndIdentity(dto);

    // Extract addresses, estateHeirs, clientConfirmed, forceCreate from dto (forceCreate prisma'ya YAZILMAZ)
    const { addresses, estateHeirs, clientConfirmed, forceCreate, ...debtorData } = dto;

    // Determine addressIntakeMode based on clientConfirmed and addresses
    let addressIntakeMode: 'CLIENT_CONFIRMED' | 'UNKNOWN' | 'NEEDS_CLIENT_REQUEST' = 'UNKNOWN';
    const hasAddresses = addresses && addresses.length > 0;
    
    if (hasAddresses && clientConfirmed) {
      addressIntakeMode = 'CLIENT_CONFIRMED';
    } else if (!hasAddresses) {
      addressIntakeMode = 'NEEDS_CLIENT_REQUEST';
    }
    // else: hasAddresses but not confirmed → UNKNOWN (default)

    // RFA-006: inline adreslerde addressHash hesapla + ARRAY-İÇİ dedup. Yeni borçluda mevcut adres
    // yok → DB-dedup gerekmez; ama aynı adres payload'da 2× gelirse @@unique([debtorId,addressHash])
    // P2002 ile debtor.create'i patlatır → aynı hash'i tek kez yaz.
    const addressCreateInput = (() => {
      if (!addresses?.length) return undefined;
      const seen = new Set<string>();
      const out: any[] = [];
      addresses.forEach((addr, index) => {
        // PR-D5-final-1: kanonik type/source üret; deprecated addressType/isMernis KOLONA yazma.
        const canon = mapAddressTypeToCanonical(addr.addressType, addr.isMernis);
        const { addressType: _at, isMernis: _im, ...rest } = addr as any;
        const entry: any = {
          ...rest,
          fullText: addressFullText(rest),
          type: canon.type,
          source: canon.source,
          ...typeDerivedFields(canon.type),
          isPrimary: addr.isPrimary ?? index === 0,
          // If clientConfirmed, set addressCategory to DECLARED_CLIENT
          ...(clientConfirmed ? { addressCategory: 'DECLARED_CLIENT' } : {}),
        };
        const hash = computeAddressHash(entry);
        if (hash) {
          if (seen.has(hash)) return; // array-içi duplicate → atla
          seen.add(hash);
          entry.addressHash = hash;
        }
        out.push(entry);
      });
      return out.length ? { create: out } : undefined;
    })();

    // Create debtor with addresses and estate heirs
    const write = (client: Prisma.TransactionClient) => client.debtor.create({
      data: {
        tenantId,
        ...debtorData,
        birthDate,
        deathDate,
        name,
        identityNo,
        addressIntakeMode,
        debtorAddresses: addressCreateInput,
        // Tereke için mirasçıları oluştur
        estateHeirs: dto.type === DebtorType.ESTATE && estateHeirs?.length
          ? {
              create: estateHeirs.map((heir) => ({
                name: heir.name,
                tckn: heir.tckn || null,
                address: heir.address || "", // Zorunlu alan
                city: heir.city || null,
                district: heir.district || null,
                shareRatio: heir.shareRatio || null,
                phone: heir.phone || null,
                email: heir.email || null,
              })),
            }
          : undefined,
      },
      include: {
        debtorAddresses: true,
        estateHeirs: true,
      },
    });
    // Kilit + kilit altında denetim (kimlikli kayıtta kimlik, kimliksizde ad) + yazma TEK işlemde: eşzamanlı istek denetimi atlayamaz.
    const lockedWrite = async (tx: Prisma.TransactionClient) => {
      if (!Object.keys(identity).length && !lockName) return write(tx);
      await lockDebtorIdentitiesInTx(tx, tenantId, Object.values(identity));
      await assertIdentityFree(tx);
      if (lockName) {
        await lockDebtorNameInTx(tx, tenantId, reviewName);
        await assertNameReviewed(tx);
      }
      return write(tx);
    };
    // Task D1A: DEBTOR_CREATE audit (aktör YALNIZ auth context'ten; body/dto'dan türetilmez). R06b S25: dosyasız borçluyu görme yetkisi bu
    // izden okunduğu için iz her yolda kayıtla AYNI işlemde yazılır; iz yazılamazsa (logInTransaction hata YUTMAZ) borçlu satırı da kalmaz.
    const writeWithTrail = async (tx: Prisma.TransactionClient) => {
      const row = await lockedWrite(tx);
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'DEBTOR_CREATE',
        entityType: 'DEBTOR',
        entityId: row.id,
        userId: actor?.userId,
        metadata: { fieldDiff: buildDebtorFieldDiff(null, row), ...(similarNameOutsideScope ? { similarNameOutsideScope } : {}) },
      });
      return row;
    };
    const debtor = txCtx ? await writeWithTrail(txCtx.tx) : await this.prisma.$transaction(writeWithTrail, DEBTOR_IDENTITY_TX_OPTIONS);

    // PR-D4c: completeness görevini senkronla (best-effort).
    // DAR ATOMİKLİK: MEVCUT commit-sonrası iş → transaction'a taşınmaz, dış transaction commit
    // edildikten SONRA çalışsın diye kuyruğa alınır (rollback'te sahipsiz görev satırı kalmaz).
    if (txCtx) {
      txCtx.afterCommit(() => this.syncDebtorTaskByIdSafe(tenantId, debtor.id));
    } else {
      await this.syncDebtorTaskByIdSafe(tenantId, debtor.id);
    }

    return debtor;
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.update() → PUT /debtors/:id (userId req.user.id'den; Task D1A)
  /// </remarks>
  async update(tenantId: string, id: string, input: UpdateDebtorDto, actor?: AuditActor) {
    const existing = await this.findOne(tenantId, id);
    const dto: UpdateDebtorDto = { ...input };
    const given = debtorIdentityOf(input);
    for (const field of DEBTOR_IDENTITY_FIELDS) if (dto[field]) dto[field] = given[field];

    // If type is changing, validate new type requirements
    const newType = dto.type || existing.type;

    // DBND-D1: newType'a AİT OLMAYAN tip-özel bir alan dto'da (non-null) gelirse reddet.
    // Tip değişse de değişmese de geçerli — örn. INDIVIDUAL bir kayda companyName yazılamaz,
    // COMPANY'ye type değişmeden firstName yazılamaz.
    const foreignFields = (Object.keys(DEBTOR_TYPE_FIELDS) as DebtorType[])
      .filter((t) => t !== newType)
      .flatMap((t) => DEBTOR_TYPE_FIELDS[t])
      .filter((field) => (dto as any)[field] !== undefined && (dto as any)[field] !== null);
    if (foreignFields.length > 0) {
      throw new BadRequestException(
        `Bu alan(lar) seçili borçlu tipiyle (${newType}) uyumsuz: ${foreignFields.join(", ")}`
      );
    }

    if (dto.type) {
      this.validateDebtorByType({ ...dto, type: newType } as CreateDebtorDto);
    } else if (dto.tckn || dto.vkn) {
      // Gate-4: tip değişmese de payload'daki kimlik formatı doğrulanır (yalnız payload alanı;
      // eski bozuk veri için alakasız güncelleme bloklanmaz).
      this.validateIdentityFormat(newType as DebtorType, { tckn: dto.tckn, vkn: dto.vkn });
    }

    const visibleDebtor = await this.debtorWriteScope(tenantId, actor); // FINAL R04 8-A

    // Check for duplicates if identity number is changing. Numarası DEĞİŞMEYEN düzenleme denetlenmez: form kimliği her kayıtta yollar ve
    // mevcut verideki mükerrer kayıtların telefonu / adresi de düzenlenebilmelidir; yeni mükerrerlik doğmaz.
    const current = debtorIdentityOf(existing);
    const changing: DebtorIdentity = {};
    for (const field of DEBTOR_IDENTITY_FIELDS) if (given[field] && given[field] !== current[field]) changing[field] = given[field];
    const identityChanging = Object.keys(changing).length > 0;
    const assertIdentityFree = async (client: Prisma.TransactionClient) => {
      const duplicate = await this.findDuplicateInScope(tenantId, changing, await visibleDebtor(client), id, client);
      if (duplicate?.outsideViewScope) throw await this.hiddenDuplicateRefusal(tenantId, duplicate.id, "UPDATE", actor?.userId);
      if (duplicate) {
        throw new ConflictException({
          // PR-U2: create ile tutarlı code (frontend yapısal ayırt etsin). confirmSimilarNameUpdate GEÇMEZ.
          code: "DUPLICATE_IDENTITY",
          message: "Bu kimlik numarasına sahip başka bir borçlu mevcut",
          existingDebtor: duplicate,
        });
      }
    };
    if (identityChanging) await assertIdentityFree(this.prisma);

    // Computed `name` ve `identityNo` TEK KAYNAK türevidir → her update'te mevcut+dto birleşiminden
    // YENİDEN hesaplanır (PR-D1). `??` ile yalnız dto'da gelmeyen alan mevcuttan alınır.
    // PR-D2b: estateHeirs bir RELATION → scalar update'e karışmasın diye dto'dan ayrıştırılır.
    // sourceCaseId Debtor'un scalar bir alanı DEĞİL — updateData'ya (Prisma write'ına) ASLA
    // karışmamalı. İki bağımsız tüketicisi var: DBND-D6A-1 (audit metadata) ve DBND-D6A-2
    // (cross-case bildirim fan-out parametresi) — aralarında kod bağı yok.
    const { estateHeirs, confirmSimilarNameUpdate, sourceCaseId, ...debtorDto } = dto as any;
    const updateData: any = { ...debtorDto };
    if (dto.birthDate !== undefined) updateData.birthDate = debtorDateInput(dto.birthDate, "Doğum tarihi");
    if (dto.deathDate !== undefined) updateData.deathDate = debtorDateInput(dto.deathDate, "Ölüm tarihi");

    // DBND-D1: tip GERÇEKTEN değişiyorsa (existing.type !== newType), eski tipin yeni tipe ait
    // OLMAYAN alanlarını açıkça null'a çek. foreignFields kontrolü dto'nun yeni değer taşımasını
    // zaten engelledi; burada eksik olan tek şey DB'deki ESKİ satırın temizlenmesi.
    if (dto.type && dto.type !== existing.type) {
      const oldTypeFields = DEBTOR_TYPE_FIELDS[existing.type as DebtorType] || [];
      const newTypeFields = new Set(DEBTOR_TYPE_FIELDS[newType as DebtorType] || []);
      for (const field of oldTypeFields) {
        if (!newTypeFields.has(field)) {
          updateData[field] = null;
        }
      }
    }

    const merged = {
      type: dto.type ?? existing.type,
      firstName: dto.firstName ?? existing.firstName,
      lastName: dto.lastName ?? existing.lastName,
      companyName: dto.companyName ?? existing.companyName,
      institutionName: dto.institutionName ?? existing.institutionName,
      deceasedName: dto.deceasedName ?? existing.deceasedName,
      tckn: dto.tckn ?? existing.tckn,
      vkn: dto.vkn ?? existing.vkn,
      detsisNo: dto.detsisNo ?? existing.detsisNo,
      deceasedTckn: dto.deceasedTckn ?? existing.deceasedTckn,
    };
    const computed = this.computeNameAndIdentity(merged as CreateDebtorDto);
    // Eski kayıtta ad / numara yalnız birleşik alanda durabilir. Tür alanı kayıtta da istekte de boşsa kullanıcı hiçbir
    // şey silmemiştir: birleşik değer korunur. Dolu alanın açıkça boşaltılması ve tür değişikliği eskisi gibi işler.
    const sameType = newType === existing.type;
    const stored = this.computeNameAndIdentity({ ...existing, type: newType } as unknown as CreateDebtorDto);
    const blank = this.computeNameAndIdentity({ type: newType } as CreateDebtorDto).name;
    const name = sameType && computed.name === blank && stored.name === blank ? existing.name : computed.name;
    const identityNo = sameType && !computed.identityNo && !stored.identityNo ? existing.identityNo : computed.identityNo;
    updateData.name = name;
    updateData.identityNo = identityNo;

    // PR-U2: UPDATE-PATH isim review (create guard'ının edit ikizi). İsim GERÇEKTEN değiştiyse +
    // kesin kimlik YOKSA + başka kayıtta aynı normalize-isim varsa + confirmSimilarNameUpdate yoksa
    // → 409 SIMILAR_NAME_REVIEW (self HARİÇ). "Ulaş Telli"→"Ulaş Hüseyin Telli" yan kapısını kapatır.
    const wantNameU = normalizePersonName(name);
    const nameChangedU = wantNameU !== normalizePersonName(existing.name);
    const hasIdentityU = !!(merged.tckn || merged.vkn || merged.detsisNo);
    if (nameChangedU && !hasIdentityU && !confirmSimilarNameUpdate && wantNameU) {
      const allU = await this.prisma.debtor.findMany({
        where: { tenantId, id: { not: id } },
        select: { id: true, name: true },
      });
      const candidatesU = await this.debtorsInScope(
        allU.filter((d) => normalizePersonName(d.name) === wantNameU).map((d) => ({ id: d.id, name: d.name })),
        await visibleDebtor(this.prisma)
      );
      if (candidatesU.length > 0) {
        throw new ConflictException({
          code: "SIMILAR_NAME_REVIEW",
          message:
            "Benzer isimli borçlu mevcut. Benzerliğe rağmen bu kaydı güncelleyebilir veya vazgeçebilirsiniz.",
          candidates: candidatesU,
        });
      }
    }

    // PR-D2b: estateHeirs gönderildiyse mirasçı listesini ATOMİK replace et (deleteMany+create
    // + scalar update aynı transaction'da → yarım güncelleme riski yok). Gönderilmezse dokunma.
    // Kimlik numarası değişiyorsa kilit + kilit altında yeniden denetim de aynı işlemdedir (eşzamanlı ekleme / düzenleme).
    const write = async (tx: Prisma.TransactionClient) => {
      if (identityChanging) {
        await lockDebtorIdentitiesInTx(tx, tenantId, Object.values(changing));
        await assertIdentityFree(tx);
      }
      if (estateHeirs !== undefined) await tx.estateHeir.deleteMany({ where: { debtorId: id } });
      return tx.debtor.update({
        where: { id },
        data: estateHeirs === undefined ? updateData : {
          ...updateData,
          estateHeirs: {
            create: (estateHeirs as any[]).map((h) => ({
              name: h.name,
              tckn: h.tckn || null,
              address: h.address || "", // Zorunlu alan (şema)
              city: h.city || null,
              district: h.district || null,
              shareRatio: h.shareRatio || null,
              phone: h.phone || null,
              email: h.email || null,
            })),
          },
        },
        include: { debtorAddresses: true, estateHeirs: true },
      });
    };
    const result = identityChanging || estateHeirs !== undefined
      ? await this.prisma.$transaction(write, DEBTOR_IDENTITY_TX_OPTIONS)
      : await write(this.prisma);

    // Task D1A: DEBTOR_UPDATE audit (aktör YALNIZ auth context'ten; body/dto'dan türetilmez).
    // update() transaction'a sarılı DEĞİL (estateHeirs dalı hariç, o zaten kendi tx'inde) →
    // standalone log() (sanitized field diff, ham PII yok).
    // DBND-D6A-1: fieldDiff'ten türetilen notifyCategories + sourceCaseId, getCrossFileDebtorAlerts()
    // tarafından okunur (paylaşılan Debtor.id diğer aktif dosyalara pull-based uyarı üretir).
    const fieldDiff = buildDebtorFieldDiff(existing, result);
    const notifyCategories = Array.from(
      new Set(
        fieldDiff
          .map((entry) => NOTIFY_FIELD_CATEGORIES[entry.field])
          .filter((category): category is "identity" | "contact" | "name" => !!category)
      )
    );
    await this.audit.log({
      tenantId,
      action: 'DEBTOR_UPDATE',
      entityType: 'DEBTOR',
      entityId: id,
      userId: actor?.userId,
      metadata: {
        fieldDiff,
        sourceCaseId: sourceCaseId ?? null,
        ...(notifyCategories.length ? { notifyCategories } : {}),
      },
    });

    // PR-D4c: completeness görevini senkronla (best-effort).
    await this.syncDebtorTaskByIdSafe(tenantId, id);

    // DBND-D6A-2: paylaşılan Debtor alan değişikliği → diğer case'lerdeki sorumlu ekibe cross-case
    // bildirim (best-effort, syncDebtorTaskByIdSafe ile AYNI "Safe" felsefesi — asıl update'i
    // ASLA bloklamaz/geri almaz). sourceCaseId çağıran tarafından verilirse (dto.sourceCaseId)
    // o case fan-out'tan hariç tutulur; verilmezse (bugünkü çoğu çağrı) hariç tutma uygulanmaz.
    await this.notifyCrossCaseFieldGroupChangesSafe(tenantId, id, existing, result, sourceCaseId, actor);

    return withAddressVerificationBasis(result); // borçlu kartı bu yanıtı doğrudan ekrana koyar
  }

  private async notifyCrossCaseFieldGroupChangesSafe(
    tenantId: string,
    debtorId: string,
    existing: { name: string; identityNo: string | null; kepAddress: string | null; updatedAt: Date },
    result: { name: string; identityNo: string | null; kepAddress: string | null },
    sourceCaseId: string | undefined,
    actor?: AuditActor
  ): Promise<void> {
    if (!this.crossCaseNotification) return;
    try {
      const fieldGroups: DebtorNotificationFieldGroupKey[] = [];
      if (existing.name !== result.name) fieldGroups.push("NAME");
      if (existing.identityNo !== result.identityNo) fieldGroups.push("IDENTITY");
      if (existing.kepAddress !== result.kepAddress) fieldGroups.push("KEP_ADDRESS");
      if (fieldGroups.length === 0) return;

      await this.crossCaseNotification.notifyFieldGroupChanges({
        tenantId,
        debtorId,
        fieldGroups,
        sourceCaseId,
        actorUserId: actor?.userId,
        // Değişim-anı çapası: bu update'ten ÖNCEKİ (existing) updatedAt. Aynı önceki duruma karşı
        // yarışan/eşzamanlı çağrılar AYNI existing.updatedAt'i okur → aynı dedupeKey → ikincisi
        // P2002 ile atlanır. Sonraki gerçek bir update farklı bir existing.updatedAt görür →
        // farklı anahtar → yeniden bildirim üretilebilir.
        changeGeneration: existing.updatedAt,
      });
    } catch (e: any) {
      // Yutulur — cross-case bildirim asıl Debtor mutasyonunu ASLA bloklamaz.
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.delete() → DELETE /debtors/:id (userId req.user.id'den; Task D1A)
  ///
  /// Task D1A (owner-locked 2026-07-02, Option B): borçlu KULLANILMIŞSA (dosya/tarihçe/adres/
  /// görev/istihbarat/vb. bağımlılık) bu metod ZATEN 400 ile bloklar — DEĞİŞMEDİ (13-katmanlı
  /// guard aynen korunur). YALNIZ hiç kullanılmamış (footprint'siz) taslak kayıt fiziksel
  /// silinebilir; O YOL ARTIK capability-gate'li (PARTNER/delege avukat) + audit-snapshot'lı.
  /// </remarks>
  async delete(tenantId: string, id: string, actor?: AuditActor) {
    const existing = await this.findOne(tenantId, id);

    // Task D1A: fiziksel silme yetkisi — bağımlılık kontrollerinden ÖNCE (yetkisiz aktöre
    // borçlunun bağımlılık durumu bile sızdırılmaz; fail-fast).
    await this.assertCanManageDebtorLifecycle(actor?.userId, tenantId);

    const caseDebtorCount = await this.prisma.caseDebtor.count({
      where: {
        debtorId: id,
        case: { tenantId },
      },
    });

    if (caseDebtorCount > 0) {
      // FINAL R04 8-A: iletideki sayı yalnız görünen dosyalarındır (kapı en az bir görünen dosya ister, sayı sıfır olmaz).
      const scope = await this.debtorViewScope(tenantId, actor?.userId);
      const shownCount = scope
        ? await this.prisma.caseDebtor.count({ where: { debtorId: id, case: scope.visibleCase } })
        : caseDebtorCount;
      throw new BadRequestException(
        `Bu borçlu ${shownCount} dosya/tarihçe kaydıyla bağlantılıdır. Dosya bağlantısı veya tarihçe varken borçlu silinemez.`
      );
    }

    const dependencyCountChecks = [
      { label: "adres", count: this.prisma.debtorAddress.count({ where: { debtorId: id } }) },
      { label: "adres geçmişi", count: this.prisma.debtorAddressHistory.count({ where: { tenantId, debtorId: id } }) },
      { label: "tereke mirasçısı", count: this.prisma.estateHeir.count({ where: { debtorId: id } }) },
      { label: "malvarlığı", count: this.prisma.asset.count({ where: { debtorId: id } }) },
      {
        label: "iletişim",
        count: this.prisma.debtorCommunication.count({ where: { tenantId, debtorId: id } }),
      },
      { label: "görev", count: this.prisma.task.count({ where: { tenantId, debtorId: id } }) },
      {
        label: "istihbarat",
        count: this.prisma.debtorIntelligence.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "müvekkil istihbarat beyanı",
        count: this.prisma.clientIntelStatement.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "müvekkil bilgi talebi",
        count: this.prisma.clientInfoRequest.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "icrabot iş kaydı",
        count: this.prisma.icrabotJobRun.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "adres görevi",
        count: this.prisma.addressTask.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "adres eksikliği görevi",
        count: this.prisma.addressMissingTask.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "adres audit kaydı",
        count: this.prisma.addressAuditLog.count({ where: { tenantId, debtorId: id } }),
      },
      {
        label: "dış dosya karşı taraf atfı",
        count: this.prisma.externalCase.count({ where: { tenantId, counterpartyId: id } }),
      },
    ];

    const dependencyCounts = await Promise.all(
      dependencyCountChecks.map(async (dependency) => ({
        label: dependency.label,
        count: await dependency.count,
      }))
    );

    const dependencyCount = dependencyCounts.reduce(
      (total, dependency) => total + dependency.count,
      0
    );

    if (dependencyCount > 0) {
      throw new BadRequestException(
        `Bu borçlu ${dependencyCount} bağlı kayıtla ilişkilidir. Adres, görev, tarihçe, istihbarat veya dış atıf varken borçlu silinemez.`
      );
    }

    // Task D1A: snapshot-audit + fiziksel silme AYNI transaction (ClientService.remove() C0-a
    // deseniyle birebir — audit yazılamazsa silme de rollback olur; geri-dönüşsüz eylem için
    // atomiklik şart).
    return this.prisma.$transaction(async (tx) => {
      const deleted = await tx.debtor.delete({ where: { id } });
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: 'DEBTOR_DELETE',
        entityType: 'DEBTOR',
        entityId: id,
        userId: actor?.userId,
        metadata: { hardDelete: true, oldSnapshot: buildDebtorRemoveSnapshot(existing) },
      });
      return deleted;
    });
  }

  // ==================== PR-D4c: COMPLETENESS TASK SYNC ====================

  /**
   * Borçlu verisini çekip completeness görevini senkronlar. BEST-EFFORT (sync hatası ana
   * işlemi BOZMAZ). create/update + addAddress/deleteAddress sonrası çağrılır (adres ayrı
   * endpoint'lerle değiştiği için adres-eksiği takılı kalmasın).
   */
  private async syncDebtorTaskByIdSafe(tenantId: string, debtorId: string): Promise<void> {
    try {
      await this.syncDebtorTask(tenantId, debtorId);
    } catch (e: any) {
      console.error(`[DebtorService] completeness sync hatası (debtor ${debtorId}): ${e?.message}`);
    }
  }

  /**
   * Client completeness deseninin borçlu ikizi: eksik varsa tek-satır deduped DEBTOR_INFO görevi
   * (taskSubType=DEBTOR_INFO, debtorId, escalationLevel STAFF); eksik yoksa açık görevi
   * AUTO_SYSTEM COMPLETED yapar. dedupeKey "OPCOMP:DEBTOR:{debtorId}" → tek aktif görev.
   * <remarks>
   * Çağrıldığı yerler:
   * - syncDebtorTaskByIdSafe → create()/update()/addAddress()/deleteAddress() sonrası completeness senkronu
   * </remarks>
   */
  private async syncDebtorTask(tenantId: string, debtorId: string): Promise<void> {
    const dedupeKey = debtorTaskDedupeKey(debtorId);
    return this.prisma.$transaction(async tx => {
      const existing = await lockProducerTask(tx, tenantId, dedupeKey, { debtorId });
      // Eksik alanları, beklediğimiz eşzamanlı düzeltme kesinleştikten sonra değerlendir.
      const debtor = await tx.debtor.findFirstOrThrow({
        where: { id: debtorId, tenantId },
        select: {
          id: true, type: true, tckn: true, vkn: true, detsisNo: true,
          institutionName: true, deceasedName: true, phone: true, email: true,
          debtorAddresses: { select: { id: true } },
          estateHeirs: { select: { id: true } },
        },
      });
      const missing = computeDebtorMissingFields(debtor);

      // Eksik yok → tamamlandı (sistem kapanışı).
      if (missing.length === 0) {
        if (existing && existing.status !== 'COMPLETED' && existing.status !== 'CANCELLED') {
          await tx.task.update({
            where: { id: existing.id, tenantId, debtorId: debtor.id, dedupeKey, status: existing.status },
            data: {
              status: 'COMPLETED', completedAt: new Date(), resolutionType: 'AUTO_SYSTEM', completedByUserId: null,
              historyEvents: systemTransition(existing, 'DEBTOR_INFO', 'COMPLETED'),
            },
          });
        }
        return;
      }

      // Eksik var → tek satır upsert.
      const now = new Date();
      const due = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000); // +3 gün SLA
      const description = `Eksik borçlu bilgisi: ${missing.join(', ')}`;
      const reopening = !!existing && (existing.status === 'COMPLETED' || existing.status === 'CANCELLED');

      if (existing && reopening) {
        await reopenOperationalTask(tx, this.audit, existing, 'DEBTOR_INFO', due,
          { missingFields: missing, description });
      } else if (existing) {
        await tx.task.update({
          where: { id: existing.id, tenantId, debtorId: debtor.id, dedupeKey, status: existing.status },
          data: { missingFields: missing, description },
        });
      } else {
        await tx.task.create({
          data: withSystemCreation({
            tenantId,
            debtorId: debtor.id,
            title: 'Borçlu bilgilerini tamamla',
            description,
            status: 'PENDING',
            priority: 'MEDIUM',
            taskCategory: 'OPERATIONAL_COMPLETENESS',
            taskSubType: 'DEBTOR_INFO',
            dedupeKey,
            missingFields: missing,
            dueDate: due,
            escalationLevel: 'STAFF',
            nextFollowUpAt: due,
          }, 'DEBTOR_INFO'),
        });
      }
    });
  }

  // ==================== PR-D4e-2: İSTİHBARAT TETİKLERİ ====================

  /**
   * Saha istihbaratı (LOCATION_VERIFICATION) görevini senkronlar. BEST-EFFORT (ana işlemi BOZMAZ).
   * Mükerrer aktif görev açmaz (dedupe). Kapalı görev + yeni tetik → yeniden açar. SONUÇ YAZMAZ (D4e-3).
   * <remarks>
   * Çağrıldığı yerler:
   * - DebtorService.addAddress() → yeni adres (verified=false) [A]
   * - DebtorService.updateServiceStatus() → DELIVERED+UETS/KEP [B] · RETURNED+MOVED/ADDRESS_NOT_FOUND [C]
   * </remarks>
   * @param checkRecentVerified B kuralı: son 90 gün VERIFIED_PRESENT varsa görev açma.
   */
  private async syncIntelligenceTaskSafe(
    tenantId: string,
    debtorId: string,
    addressId: string | null,
    checkRecentVerified = false
  ): Promise<void> {
    try {
      const dedupeKey = intelligenceLocationDedupeKey(debtorId, addressId);
      return await this.prisma.$transaction(async tx => {
        const existing = await lockProducerTask(tx, tenantId, dedupeKey, { debtorId });

        // B: son 90 gün içinde bu adres VERIFIED_PRESENT ise yeniden teyide gerek yok.
        if (checkRecentVerified && addressId) {
          const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
          const recent = await tx.debtorIntelligence.findFirst({
            where: { tenantId, debtorId, addressId, result: 'VERIFIED_PRESENT', createdAt: { gte: ninetyDaysAgo } },
            select: { id: true },
          });
          if (recent) return;
        }

        // Mükerrer aktif görev açma.
        if (existing && (existing.status === 'PENDING' || existing.status === 'IN_PROGRESS')) return;

        const now = new Date();
        const due = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000); // +3g SLA
        const title = 'Saha teyidi (lokasyon doğrulama)';
        const description = 'Bu borçlu/adres için saha teyidi (fiili lokasyon doğrulama) gerekli.';

        if (existing) {
          await reopenOperationalTask(tx, this.audit, existing, 'DEBTOR_INTELLIGENCE', due,
            addressId ? { addressId } : {});
        } else {
          await tx.task.create({
            data: withSystemCreation({
              tenantId,
              debtorId,
              ...(addressId ? { addressId } : {}),
              title,
              description,
              status: 'PENDING',
              priority: 'MEDIUM',
              taskCategory: 'OPERATIONAL_COMPLETENESS',
              taskSubType: 'DEBTOR_INTELLIGENCE',
              dedupeKey,
              dueDate: due,
              escalationLevel: 'STAFF',
              nextFollowUpAt: due,
            }, 'DEBTOR_INTELLIGENCE'),
          });
        }
      });
    } catch (e: any) {
      console.error(`[DebtorService] intelligence sync hatası (debtor ${debtorId}): ${e?.message}`);
    }
  }

  /**
   * PR-D4e-3a: Saha istihbaratı SONUCU yaz. DebtorIntelligence kaydı + (PRESENT/ABSENT'te)
   * DebtorAddress asimetrik besleme + ilgili INTEL:LOCATION görevinin kapanışı ve kullanıcı geçmişi tek işlemdedir.
   * <remarks>
   * Çağrıldığı yerler:
   * - DebtorController.createIntelligence() → POST /debtors/:id/intelligence (saha sonucu girişi)
   * </remarks>
   */
  async createIntelligence(
    tenantId: string,
    debtorId: string,
    userId: string,
    dto: {
      addressId?: string;
      caseId?: string;
      intelType: string;
      result: string;
      confidence?: number;
      evidence?: any;
      note?: string;
    }
  ) {
    // Tenant guard.
    const debtor = await this.prisma.debtor.findFirst({ where: { id: debtorId, tenantId }, select: { id: true } });
    if (!debtor) throw new NotFoundException("Borçlu bulunamadı");

    // addressId verilirse o adres AYNI borçluya ait olmalı.
    if (dto.addressId && !(await this.prisma.debtorAddress.findFirst({ where: { id: dto.addressId, debtorId }, select: { id: true } }))) {
      throw new BadRequestException("Adres bu borçluya ait değil");
    }

    const isResolved = dto.result === "VERIFIED_PRESENT" || dto.result === "VERIFIED_ABSENT" || dto.result === "INCONCLUSIVE" || dto.result === "NOT_FOUND";

    return this.prisma.$transaction(async (tx) => {
      const actor = await lockTaskProducerActor(tx, tenantId, userId);
      const intel = await tx.debtorIntelligence.create({
        data: {
          tenantId,
          debtorId,
          addressId: dto.addressId || null,
          caseId: dto.caseId || null,
          intelType: dto.intelType as any,
          result: dto.result as any,
          confidence: dto.confidence ?? null,
          evidence: dto.evidence ?? undefined,
          note: dto.note || null,
          createdById: userId,
          verifiedAt: isResolved ? new Date() : null,
        },
      });

      // Adres besleme (asimetrik; yalnız PRESENT/ABSENT + addressId).
      if (dto.addressId) {
        // Karar kilit altında okunan güncel satıra göre verilir: araya giren düzenleme ya da kurum yanıtı ezilmez.
        await tx.$queryRaw`SELECT "id" FROM "DebtorAddress" WHERE "id" = ${dto.addressId} AND "debtorId" = ${debtorId} FOR UPDATE`;
        const address = await tx.debtorAddress.findFirst({ where: { id: dto.addressId, debtorId } });
        if (!address) throw new BadRequestException("Adres bu borçluya ait değil");
        const upd = computeIntelAddressUpdate(address, dto.result);
        if (upd) {
          await tx.debtorAddress.update({
            where: { id: dto.addressId },
            data: {
              ...upd,
              ...(upd.verified === undefined ? {} : { verifiedAt: upd.verified ? new Date() : null }),
              recordedOrigin: recordedOriginAfter(address), // saha sonucu adresin kökenini silmez
              ...(upd.verified ? { canApply21_2: typeDerivedFields(address.type).canApply21_2 } : {}), // artık borçluya ait
            } as any,
          });
          if (upd.verified || (address.verified && upd.verified === false)) {
            await recordAddressHistory(tx, tenantId, address, upd.verified ? "VERIFIED" : "VERIFICATION_REMOVED", upd.verified, userId);
          }
        }
      }

      // İlgili INTEL:LOCATION görevini kapat (varsa + açıksa) — sonuç girildi = saha işi bitti.
      const dedupeKey = intelligenceLocationDedupeKey(debtorId, dto.addressId || null);
      const [task] = await tx.$queryRaw<Pick<Task, "id" | "status" | "createdById" | "assigneeId">[]>`
        SELECT "id", "status"::text AS "status", "createdById", "assigneeId"
        FROM "Task" WHERE "tenantId" = ${tenantId} AND "debtorId" = ${debtorId} AND "dedupeKey" = ${dedupeKey}
        FOR UPDATE`;
      if (task && (task.status === "PENDING" || task.status === "IN_PROGRESS")) {
        // Görevi sistem açmış olsa da saha sonucunu kaydeden kullanıcı kapatır.
        await tx.task.update({
          where: { id: task.id, tenantId, debtorId, status: task.status },
          data: { status: "COMPLETED", completedAt: new Date(), resolutionType: "MANUAL", completedByUserId: userId },
        });
        await tx.taskHistoryEvent.createMany({
          data: userTaskHistoryRows({
            tenantId, taskId: task.id, actor, authoritySource: taskHistoryUserAuthority(actor, task),
            correlationId: newTaskHistoryCorrelationId(),
            changes: [{ eventType: TASK_HISTORY_EVENT.STATUS_CHANGED, fromValue: task.status, toValue: "COMPLETED" }],
          }),
        });
      }

      return intel;
    });
  }

  /**
   * PR-D5-b-1: tebligat SONUCUNA göre istihbarat tetiği — ORTAK (updateServiceStatus + Tebligat senkronu).
   * Bu method çağrılmadığı yolda istihbarat KAÇAR; tek kaynak burası. best-effort (syncIntelligenceTaskSafe).
   * [B] DELIVERED+UETS/KEP → 90g VERIFIED_PRESENT yoksa görev · [C] RETURNED+MOVED/ADDRESS_NOT_FOUND → görev.
   */
  async runServiceResultIntelligence(
    tenantId: string,
    debtorId: string,
    addressId: string | null,
    newStatus: string,
    channel: string | null,
    returnReason: string | null
  ): Promise<void> {
    if (newStatus === "DELIVERED" && (channel === "UETS" || channel === "KEP") && addressId) {
      await this.syncIntelligenceTaskSafe(tenantId, debtorId, addressId, true);
    }
    if (newStatus === "RETURNED" && (returnReason === "MOVED" || returnReason === "ADDRESS_NOT_FOUND")) {
      await this.syncIntelligenceTaskSafe(tenantId, debtorId, addressId);
    }
  }

  /**
   * PR-D5-b-1: Tebligat sonucunu CaseDebtor.serviceStatus'a TEK YÖNLÜ senkronlar (Tebligat → CaseDebtor).
   * Çağıranın transaction'ı içinde çalışır (tx) → Tebligat yazımıyla ATOMİK. caseDebtor yoksa NO-OP (null).
   * İstihbarat tetiği BURADA DEĞİL (DB-write); commit sonrası runServiceResultIntelligence ile çağrılmalı.
   * <remarks>
   * Çağrıldığı yerler:
   * - TebligatService.recordPttResult() → Tebligat sonucu (TESLIM/IADE/MUHTAR) CaseDebtor senkronu
   * </remarks>
   */
  async syncServiceStatusInTx(
    tx: any,
    params: {
      tenantId: string;
      caseDebtorId: string;
      newStatus: string;
      channel?: string | null;
      returnReason?: string | null;
      addressId?: string | null;
      /** Tebligattaki adres metni; `addressId` silinmiş bir adresse geçmişe bu yazılır. */
      addressText?: string | null;
      actionDate?: Date;
      userId?: string | null;
    }
  ): Promise<{ debtorId: string; addressId: string | null; newStatus: string; channel: string | null; returnReason: string | null } | null> {
    await lockServiceStatus(tx, params.caseDebtorId);
    const cd = await tx.caseDebtor.findFirst({
      where: { id: params.caseDebtorId, case: { tenantId: params.tenantId } },
      include: { debtor: { select: { id: true } } },
    });
    if (!cd) return null; // hedef CaseDebtor yok → NO-OP

    const fromStatus = cd.serviceStatus || "NOT_STARTED";
    // Adres satırına bağlanmamış tebligat, metni aynı olan adresin denemesidir; metin verilmişse borçluda seçili adres onun yerine geçmez.
    const written = !params.addressId && params.addressText ? foldField(params.addressText) : null;
    const targetAddressId = written
      ? (await tx.debtorAddress.findMany({ where: { debtorId: cd.debtor.id }, orderBy: { createdAt: "asc" } })).find((row: DebtorAddress) => foldField(addressFullText(row)) === written)?.id ?? null
      : params.addressId ?? cd.selectedAddressId ?? null;
    const actionDate = params.actionDate ?? new Date();

    await tx.caseDebtor.update({
      where: { id: cd.id },
      data: {
        serviceStatus: params.newStatus as any,
        ...(params.channel ? { serviceChannel: params.channel as any } : {}),
        ...(params.returnReason ? { returnReason: params.returnReason as any } : {}),
        ...(params.newStatus === "DELIVERED" || params.newStatus === "MUHTAR" ? { deliveredAt: actionDate } : {}),
        ...(params.newStatus === "RETURNED" ? { returnedAt: actionDate } : {}),
      },
    });

    // Adres snapshot (ServiceHistory için). Tebligatın adresi silinmişse satır adrese bağlanmaz; borçluda seçili öteki adres onun yerine geçmez.
    const address = targetAddressId ? await lockHistoryAddress(tx, targetAddressId) : null;
    const addressId = address ? targetAddressId : null;
    const addressType: string | null = address?.type ?? null;
    const addressText = address ? [address.street, address.district, address.city].filter(Boolean).join(", ") : targetAddressId || written ? params.addressText ?? null : null;

    await tx.serviceHistory.create({
      data: {
        caseDebtorId: cd.id,
        fromStatus: fromStatus as any,
        toStatus: params.newStatus as any,
        channel: (params.channel as any) || null,
        returnReason: (params.returnReason as any) || null,
        actionDate,
        note: TEBLIGAT_SYNC_NOTE,
        createdBy: params.userId || null,
        addressId,
        addressType: addressType as any,
        addressText,
      },
    });

    return { debtorId: cd.debtor.id, addressId, newStatus: params.newStatus, channel: params.channel ?? null, returnReason: params.returnReason ?? null };
  }

  /**
   * Muhtar rejimi (21/1, 21/2, TK 20) yazılmış tebligata yeni sonuç girilince (FINAL R04 ADR-3) o tebligatın borçluya yazdığı muhtar durumu ve tebliğ tarihi geri alınır.
   * Borçlu, geçerli kalan son kaydın durumuna döner; sonucu incelemeye düşmüş tebligatların satırları sayılmaz. Geçmiş silinmez, geri alma da
   * satır olarak yazılır. Borçlunun durumu geçmişten doğrulanamıyorsa dokunulmaz. Çağıranın transaction'ı içinde çalışır.
   * <remarks>
   * Çağrıldığı yerler:
   * - TebligatService.recordPttResult() → "uygulanamaz" kararıyla çelişen sonuç ve rejimi yazılmış tebligata girilen başka sonuç
   * </remarks>
   * @returns geri alma oldu mu; borçluda tebliğ tarihi kaldıysa durumun özeti ve tarihi, durumun ve tarihin dayandığı kaydın bilinip bilinmediği
   */
  async withdrawTk212StatusInTx(
    tx: Prisma.TransactionClient,
    params: { tenantId: string; caseDebtorId: string; tebligatId: string; userId: string; regime?: string },
  ): Promise<{ withdrawn: boolean; remaining?: string; remainingDate?: string; statusSourceKnown?: boolean; dateSourceKnown?: boolean }> {
    const { tenantId, caseDebtorId, tebligatId } = params;
    await lockServiceStatus(tx, caseDebtorId); // geçmiş, eşzamanlı yazımlar bitince okunur
    const caseDebtor = await tx.caseDebtor.findFirst({ where: { id: caseDebtorId, case: { tenantId } } });
    if (!caseDebtor) return { withdrawn: false };

    const current: ServiceState = { status: caseDebtor.serviceStatus ?? "NOT_STARTED", deliveredAt: caseDebtor.deliveredAt };
    const rows = await loadServiceStatusHistory(tx, tenantId, [caseDebtorId]);
    const before = serviceStateFrom(rows, (row) => row.inForce);
    const after = serviceStateFrom(rows, (row) => row.inForce && row.tebligatId !== tebligatId);
    const same = (a: ServiceState, b: ServiceState) => a.status === b.status && a.deliveredAt?.getTime() === b.deliveredAt?.getTime();
    const explained = same(before, current); // değilse borçludaki durum geçmişten çıkmaz, dayandığı kayıt bilinmez
    const withdrawn = explained && !same(before, after);

    if (withdrawn) {
      const own = rows.find((row) => row.inForce && row.tebligatId === tebligatId)!;
      await tx.caseDebtor.update({ where: { id: caseDebtorId }, data: { serviceStatus: after.status, deliveredAt: after.deliveredAt } });
      await tx.serviceHistory.create({
        data: {
          caseDebtorId, fromStatus: before.status, toStatus: after.status, channel: own.channel, addressType: own.addressType, addressText: own.addressText,
          // başka kayda dayanan tebliğ bu adresin başarısı sayılmasın; adres bu arada silinmiş olabilir
          addressId: !after.deliveredAt && own.addressId && (await lockHistoryAddress(tx, own.addressId)) ? own.addressId : null,
          actionDate: new Date(), createdBy: params.userId, note: withdrawalNote(params.regime),
        },
      });
    }
    const state = withdrawn ? after : current;
    if (!state.deliveredAt) return { withdrawn };
    const source = after; // borçluda kalan kayıt bu tebligatın dışında kalandır; geri alma yoksa iki hesap zaten eşittir
    return {
      withdrawn,
      remaining: this.computeServiceLabel(state.status, { ...caseDebtor, ...state }),
      remainingDate: formatServiceDate(state.deliveredAt),
      statusSourceKnown: explained && isSourceKnown(source.statusRow),
      dateSourceKnown: explained && isSourceKnown(source.dateRow),
    };
  }

  // ==================== DUPLICATE CHECK ====================

  async checkDuplicate(tenantId: string, dto: CheckDuplicateDto, actorUserId?: string) {
    const scope = await this.debtorViewScope(tenantId, actorUserId); // FINAL R04 8-A
    const duplicate = await this.findDuplicateInScope(tenantId, debtorIdentityOf(dto), scope?.debtor);
    // R06b S25: görünmeyen kayıt, kayıt yokmuş gibi yanıtlanır (varlığı açıklanmaz); ikinci kayıt yine POST /debtors denetiminde engellenir.
    if (duplicate?.outsideViewScope) return { isDuplicate: false, existingDebtor: null };
    return {
      isDuplicate: !!duplicate,
      existingDebtor: duplicate,
    };
  }

  /**
   * Mükerrer kimlik denetimi büronun tamamına bakar (ikinci kayıt açılmasın); sonuç aktörün kapsamına göre daraltılır (FINAL R04 8-A):
   * görünen kayıt varsa o döner; yalnız görünmeyen kayıt varsa işaret ve id döner. Bu id yanıta KONMAZ, yalnız denetim izine yazılır.
   */
  private async findDuplicateInScope(
    tenantId: string,
    identity: DebtorIdentity,
    visibleDebtor: Prisma.DebtorWhereInput | undefined,
    excludeId?: string,
    db: Prisma.TransactionClient = this.prisma,
  ) {
    const duplicate = await this.checkDuplicateInternal(tenantId, identity, excludeId, db);
    if (!duplicate) return null;
    if (!visibleDebtor) return { ...duplicate, outsideViewScope: undefined };
    const shown = await this.checkDuplicateInternal(tenantId, identity, excludeId, db, visibleDebtor);
    return shown ? { ...shown, outsideViewScope: undefined } : { id: duplicate.id, outsideViewScope: true as const };
  }

  private async debtorsInScope<T extends { id: string }>(
    rows: T[], visibleDebtor: Prisma.DebtorWhereInput | undefined, db: Prisma.TransactionClient = this.prisma,
  ): Promise<T[]> {
    if (!visibleDebtor || !rows.length) return rows;
    const visible = await db.debtor.findMany({ where: { AND: [visibleDebtor], id: { in: rows.map((row) => row.id) } }, select: { id: true } });
    const ids = new Set(visible.map((row) => row.id));
    return rows.filter((row) => ids.has(row.id));
  }

  private async checkDuplicateInternal(
    tenantId: string,
    identity: DebtorIdentity,
    excludeId?: string,
    // DAR ATOMİKLİK: ortak transaction içinde çağrıldığında dedup okuması da AYNI client'tan.
    db: Prisma.TransactionClient = this.prisma,
    visibleDebtor?: Prisma.DebtorWhereInput,
  ) {
    const match = await debtorIdentityWhere(db, tenantId, identity);
    if (!match) return null;

    return db.debtor.findFirst({
      where: {
        ...match,
        tenantId,
        ...(visibleDebtor ? { AND: [visibleDebtor] } : {}),
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true, name: true, type: true, identityNo: true },
    });
  }


  // ==================== ADDRESS MANAGEMENT ====================

  /**
   * İki gövde kabul edilir: `addressType` (borçlu listesi) ve `type` + `source` (borçlu ayrıntısındaki adres formu, R03D-06). Formda tür
   * ve kaynağın karşılığını AddressService.create yazar; yeni adresin sonuçları (görev, saha teyidi, bildirim) iki gövdede de aşağıdadır.
   */
  async addAddress(tenantId: string, debtorId: string, dto: AddDebtorAddressDto) {
    await this.findOne(tenantId, debtorId);

    // PR-D5-final-1: DTO addressType/isMernis yalnız kanonik map için kullanılır; deprecated KOLONA
    // ARTIK YAZILMAZ (bağımlılık kesildi). Kanonik type/source asıl kaynak.
    const canonical = mapAddressTypeToCanonical(dto.addressType as string, dto.isMernis);
    // RFA-006: isPrimary'i find-or-create'ten AYIR → find-or-create sonrası tutarlı uygula.
    // DBND-D6A-2: sourceCaseId DebtorAddress'in bir alanı DEĞİL — Prisma write'ına ASLA karışmamalı.
    const { addressType: _at, isMernis: _im, isPrimary: _ip, sourceCaseId, ...rest } = dto as any;
    const { address: createdRaw, created: isNew } = dto.type
      ? await this.findOrCreateFormAddress(tenantId, debtorId, dto as CreateAddressDto)
      : await findOrCreateDebtorAddress(this.prisma, {
          debtorId, ...rest, fullText: addressFullText(rest), type: canonical.type, source: canonical.source, ...typeDerivedFields(canonical.type),
        });
    let created = createdRaw;

    // RFA-006: isPrimary find-or-create sonrası — yeni VE idempotent eşleşmede tutarlı (others unset + promote).
    if (dto.isPrimary && !created.isPrimary) {
      await this.prisma.debtorAddress.updateMany({
        where: { debtorId, id: { not: created.id } },
        data: { isPrimary: false },
      });
      created = await this.prisma.debtorAddress.update({
        where: { id: created.id },
        data: { isPrimary: true },
      });
    }

    // Görev senkronu yalnız YENİ adres açıldığında (idempotent eşleşmede completeness değişmez).
    if (isNew) {
      // PR-D4c: adres eklenince "adres eksik" completeness durumu değişebilir → senkronla.
      await this.syncDebtorTaskByIdSafe(tenantId, debtorId);
      // PR-D4e-2 [A]: yeni adres doğrulanmamış (verified=false) → saha teyidi görevi.
      if (!created.verified) {
        await this.syncIntelligenceTaskSafe(tenantId, debtorId, created.id);
      }
      // DBND-D6A-2: yeni adres = adres değişikliği (idempotent eşleşmede tetiklenmez, best-effort).
      await this.notifyCrossCaseAddressChangeSafe(tenantId, debtorId, created.createdAt, sourceCaseId);
    }
    return { ...created, ...addressVerificationFields(created) };
  }

  private async findOrCreateFormAddress(tenantId: string, debtorId: string, dto: CreateAddressDto) {
    if (!this.addressService) throw new Error("AddressService is required for the address form.");
    const before = await this.prisma.debtorAddress.findMany({ where: { debtorId }, select: { id: true } });
    const { id } = await this.addressService.create(tenantId, debtorId, dto);
    const address = await this.prisma.debtorAddress.findUniqueOrThrow({ where: { id } });
    return { address, created: !before.some((row) => row.id === id) };
  }

  private async notifyCrossCaseAddressChangeSafe(
    tenantId: string,
    debtorId: string,
    changeGeneration: Date,
    sourceCaseId?: string
  ): Promise<void> {
    if (!this.crossCaseNotification) return;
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

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.updateAddress() → PUT /debtors/:id/addresses/:addressId (debtors/page.tsx
  ///   bağımsız borçlu listesi adres düzenleme — AYRI ve İKİNCİL yol; drawer içindeki
  ///   AddressFormModal AddressService.update() → PUT /addresses/:addressId'yi kullanır, BUNU DEĞİL)
  /// ACT-22 (2026-07-05) DÜZELTME: bu yorum önceden "AddressService.update() (PRIMARY/drawer yolu)
  /// kapsam DIŞI kalır — bilinen boşluk" diyordu; bu artık YANLIŞ/BAYAT. AddressService.update()
  /// kendi notifyCrossCaseAddressChangeSafe() private wrapper'ıyla AYNI
  /// DebtorCrossCaseNotificationService.notifyFieldGroupChanges()'i çağırıyor (address.service.ts:255,267 —
  /// DBND-D6A-2 kapsamına o da dahil edilmiş, önceki yorum yalnız güncellenmemiş). İki yol da
  /// (PRIMARY/drawer + İKİNCİL/bağımsız borçlu listesi) bildirim kapsamındadır; boşluk YOK.
  /// </remarks>
  async updateAddress(
    tenantId: string,
    debtorId: string,
    addressId: string,
    dto: UpdateDebtorAddressDto,
    actor?: AuditActor
  ) {
    await this.findOne(tenantId, debtorId);

    const address = await this.prisma.debtorAddress.findFirst({
      where: { id: addressId, debtorId },
    });

    if (!address) {
      throw new NotFoundException("Adres bulunamadı");
    }

    // If setting as primary, unset others
    if (dto.isPrimary) {
      await this.prisma.debtorAddress.updateMany({
        where: { debtorId, id: { not: addressId } },
        data: { isPrimary: false },
      });
    }

    // PR-D5-final-1: addressType/isMernis değişirse kanonik type/source güncellenir. Fallback artık
    // deprecated KOLONU değil, MEVCUT KANONİK type'ı okur (canonicalToAddressType). Deprecated kolona
    // YAZILMAZ (dto'dan ayrıştırılır).
    // 2-C (Y-30): ekran bu iki alanı her düzenlemede gönderir. Sınıf değişmiyorsa tür / kaynak yeniden yazılmaz; yoksa
    // posta kodu düzeltmesi doğrulanmış bir adresin kaynağını kurum yanıtı olmadan MERNIS yapardı.
    const currentAddressType = canonicalToAddressType(address.type);
    const currentIsMernis = address.type === 'MERNIS';
    const requested = mapAddressTypeToCanonical(dto.addressType ?? currentAddressType, dto.isMernis ?? currentIsMernis);
    const canonicalUpd =
      requested.type !== mapAddressTypeToCanonical(currentAddressType, currentIsMernis).type ? requested : null;
    const { addressType: _at, isMernis: _im, sourceCaseId, ...restDto } = dto as any;
    // Tür seçimi kaynak iddiası değildir: doğrulanmış satırda kaynağı başka bir kurumu ima edecek biçimde değiştirmez, kaynak korunur.
    // Dayanaksız doğrulama kurum etiketi bırakılırken, kurum dayanaklı doğrulama da adres metni değişirken AddressService.update() ile
    // aynı kurallarla düşer.
    const { before, after: updated } = await editDebtorAddress(this.prisma, address, dto, { tenantId, userId: actor?.userId }, (address) => {
      const canonicalSource = canonicalUpd?.source ?? address.source;
      const nextSource = address.verified && misstatesInstitution(address, canonicalSource) ? address.source : canonicalSource;
      const unsupported = losesUnsupportedVerification(address, nextSource) || verifiedTextChanges(address, dto);
      return {
        data: {
          ...restDto,
          verifiedSource: verifiedSourceAfterEdit(address, dto),
          ...(canonicalUpd ? { type: canonicalUpd.type, source: nextSource, ...typeColumnsFor(address, canonicalUpd.type) } : {}),
          ...(unsupported ? { verified: false, confidenceScore: addressConfidenceScore(nextSource, false) } : {}),
          ...(unsupported || !address.verified ? { verifiedAt: null } : {}), // doğrulanmamış satır doğrulama tarihi taşımaz
        },
      };
    });

    // DBND-D6A-1: DEBTOR_ADDRESS_UPDATE audit — entityId BİLEREK debtorId (addressId DEĞİL), çünkü
    // getCrossFileDebtorAlerts() Debtor bazında sorgular. Ham adres metni YAZILMAZ (KVKK); yalnız
    // "adres değişti" kategorisi + hangi dosyadan tetiklendiği (sourceCaseId) tutulur.
    await this.audit.log({
      tenantId,
      action: 'DEBTOR_ADDRESS_UPDATE',
      entityType: 'DEBTOR',
      entityId: debtorId,
      userId: actor?.userId,
      metadata: { addressId, sourceCaseId: sourceCaseId ?? null },
    });

    // DBND-D6A-2: mevcut adresin içeriği değişti (best-effort, DBND-D6A-1'in yukarıdaki audit
    // yazımından BAĞIMSIZ — ayrı bir kalıcı bildirim üretir, aynı sourceCaseId'yi kendi amacı
    // için tüketir). changeGeneration = güncelleme-ÖNCESİ updatedAt.
    await this.notifyCrossCaseAddressChangeSafe(tenantId, debtorId, before.updatedAt, sourceCaseId);

    return { ...updated, ...addressVerificationFields(updated) };
  }

  /**
   * DBND-D6A-1: Paylaşılan Debtor.id (aynı borçlu birden fazla aktif dosyada) yakın zamanda
   * adres/kimlik/iletişim/unvan değişikliğine uğradıysa, çağıran dosya (excludeCaseId) DIŞINDAKİ
   * diğer aktif dosyalar için basit bir "bu borçlu güncellendi" uyarısı üretir. PUSH bildirim
   * DEĞİLDİR — pull/MVP: yalnız drawer açıldığında hesaplanır, kalıcı bildirim kaydı YAZILMAZ,
   * migration gerekmez (mevcut AuditLog + CaseDebtor okunur). Ham PII döndürmez (yalnız kategori
   * adları + tarih + hedef dosya/sorumlu bilgisi).
   *
   * excludeCaseId verilmezse (güvenli fallback) hiçbir dosya/kayıt hariç tutulmaz — eksik bilgi
   * göstermektense fazla bilgi göstermek tercih edilir.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.getCrossFileAlerts() → GET /debtors/:id/cross-file-alerts (DebtorDetailDrawer açılışı)
  /// </remarks>
  ///
  /// F02 P3 tarama S4 (owner kararı 09.11.2026) + FINAL R04 8-A (owner kararı 24.12.2026): bayrak açıkken yanıt yalnız aktöre GÖRÜNEN diğer
  /// dosyalara dayanır. Görünmeyen dosyanın varlığı ve sayısı söylenmez: görünen başka dosya yoksa
  /// uyarı boştur; kaynak dosya görünmüyorsa `sourceCaseId` verilmez.
  async getCrossFileDebtorAlerts(
    tenantId: string,
    debtorId: string,
    excludeCaseId?: string,
    actorUserId?: string
  ): Promise<{
    hasAlert: boolean;
    lastChangedAt: string | null;
    categories: string[];
    sourceCaseId: string | null;
    otherActiveCases: { caseId: string; fileNumber: string | null; responsibleName: string | null }[];
  }> {
    const empty = {
      hasAlert: false,
      lastChangedAt: null,
      categories: [] as string[],
      sourceCaseId: null,
      otherActiveCases: [] as { caseId: string; fileNumber: string | null; responsibleName: string | null }[],
    };

    // Yalnız GERÇEK Debtor.id paylaşımı (aynı satır, CaseDebtor junction'ı üzerinden N dosya).
    // identityNo/VKN eşleşen AYRI Debtor kayıtları bu sorgunun kapsamı DIŞINDA (ayrı bir dedup
    // konusu — bkz. DBND-D6 GO-ANALYZE raporu, bilinçli olarak karıştırılmadı).
    const activeCaseDebtors = await this.prisma.caseDebtor.findMany({
      where: {
        debtorId,
        lifecycleStatus: "ACTIVE",
        case: { tenantId },
        ...(excludeCaseId ? { caseId: { not: excludeCaseId } } : {}),
      },
      select: {
        caseId: true,
        case: {
          select: {
            fileNumber: true,
            responsibleLawyer: { select: { name: true, surname: true } },
            responsibleStaff: { select: { firstName: true, lastName: true } },
          },
        },
      },
    });

    if (activeCaseDebtors.length === 0) {
      return empty; // borçlu paylaşılmıyor veya başka aktif dosyası yok → alert yok
    }

    const recentLogs = await this.prisma.auditLog.findMany({
      where: {
        tenantId,
        entityType: "DEBTOR",
        entityId: debtorId,
        action: { in: [...CROSS_FILE_ALERT_ACTIONS] },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { action: true, createdAt: true, metadata: true },
    });

    const relevant = recentLogs.find((log) => {
      if (log.action === "DEBTOR_ADDRESS_UPDATE") return true;
      const meta = log.metadata as any;
      return Array.isArray(meta?.notifyCategories) && meta.notifyCategories.length > 0;
    });

    if (!relevant) {
      return empty; // paylaşılıyor ama bildirim-tetikleyici bir alan hiç değişmemiş
    }

    const meta = relevant.metadata as any;
    const relevantSourceCaseId: string | null = meta?.sourceCaseId ?? null;

    // Kendi dosyandan yaptığın değişiklik → kendine uyarı gösterme. excludeCaseId YOKSA
    // (güvenli fallback) bu kontrol atlanır, alert her zaman gösterilir.
    if (excludeCaseId && relevantSourceCaseId === excludeCaseId) {
      return empty;
    }

    // F02 P3 tarama S4: görünür dosya kümesi (bayrak kapalı ya da büro geneli izin → süzme yok).
    const visibleCaseIds = await requireCaseViewScope(this.caseViewScope)?.visibleCaseIds(tenantId, actorUserId, [
      ...activeCaseDebtors.map((cd) => cd.caseId),
      relevantSourceCaseId,
    ]);
    const shownCaseDebtors = visibleCaseIds ? activeCaseDebtors.filter((cd) => visibleCaseIds.has(cd.caseId)) : activeCaseDebtors;
    if (!shownCaseDebtors.length) return empty;

    return {
      hasAlert: true,
      lastChangedAt: relevant.createdAt.toISOString(),
      categories:
        relevant.action === "DEBTOR_ADDRESS_UPDATE" ? ["address"] : (meta?.notifyCategories ?? []),
      sourceCaseId: visibleCaseIds && relevantSourceCaseId && !visibleCaseIds.has(relevantSourceCaseId) ? null : relevantSourceCaseId,
      otherActiveCases: shownCaseDebtors.map((cd) => ({
        caseId: cd.caseId,
        fileNumber: cd.case?.fileNumber ?? null,
        responsibleName: cd.case?.responsibleLawyer
          ? `${cd.case.responsibleLawyer.name} ${cd.case.responsibleLawyer.surname}`.trim()
          : cd.case?.responsibleStaff
            ? `${cd.case.responsibleStaff.firstName} ${cd.case.responsibleStaff.lastName}`.trim()
            : null,
      })),
    };
  }

  async deleteAddress(tenantId: string, debtorId: string, addressId: string, actorUserId?: string) {
    await this.findOne(tenantId, debtorId);

    const address = await this.prisma.debtorAddress.findFirst({
      where: { id: addressId, debtorId },
    });

    if (!address) {
      throw new NotFoundException("Adres bulunamadı");
    }

    const deleted = await deleteDebtorAddress(this.prisma, tenantId, addressId, actorUserId);
    // PR-D4c: son adres silinince "adres eksik" completeness görevi yeniden açılabilir → senkronla.
    await this.syncDebtorTaskByIdSafe(tenantId, debtorId);
    return deleted;
  }

  async setPrimaryAddress(tenantId: string, debtorId: string, addressId: string) {
    await this.findOne(tenantId, debtorId);

    const address = await this.prisma.debtorAddress.findFirst({
      where: { id: addressId, debtorId },
    });

    if (!address) {
      throw new NotFoundException("Adres bulunamadı");
    }

    // Unset all primaries and set the new one
    await this.prisma.$transaction([
      this.prisma.debtorAddress.updateMany({
        where: { debtorId },
        data: { isPrimary: false },
      }),
      this.prisma.debtorAddress.update({
        where: { id: addressId },
        data: { isPrimary: true },
      }),
    ]);

    return { success: true };
  }

  // ==================== HELPER METHODS ====================

  private validateDebtorByType(dto: CreateDebtorDto) {
    switch (dto.type) {
      case DebtorType.INDIVIDUAL:
        if (!dto.firstName || !dto.lastName) {
          throw new BadRequestException("Gerçek kişi için ad ve soyad zorunludur");
        }
        break;
      case DebtorType.COMPANY:
        if (!dto.companyName) {
          throw new BadRequestException("Tüzel kişi için şirket adı zorunludur");
        }
        break;
      case DebtorType.PUBLIC_INSTITUTION:
        if (!dto.institutionName) {
          throw new BadRequestException("Kamu kurumu için kurum adı zorunludur");
        }
        break;
      case DebtorType.ESTATE:
        if (!dto.deceasedName) {
          throw new BadRequestException("Tereke için murisin adı zorunludur");
        }
        if (!dto.estateHeirs || dto.estateHeirs.length === 0) {
          throw new BadRequestException("Tereke için en az bir mirasçı girilmelidir");
        }
        break;
    }

    // Gate-4: kimlik FORMAT + tip-katı doğrulama (payload'da bulunan tckn/vkn için).
    this.validateIdentityFormat(dto.type, { tckn: dto.tckn, vkn: dto.vkn });
  }

  /**
   * Gate-4: kimlik FORMAT + tip-katı doğrulama. Yalnız payload'da BULUNAN alanlar denetlenir
   * (update'te eski bozuk veri için alakasız güncelleme bloklanmaz). Checksum: common/
   * identity-validation.util (isValidTckn/isValidVkn) reuse — OCR/import/HTTP tek-kaynak.
   *
   * Kurallar (ürün): TCKN yalnız INDIVIDUAL; VKN INDIVIDUAL'a yasak (COMPANY/kamu/tüzel serbest).
   * DETSIS/MERSIS/deceasedTckn KAPSAM DIŞI (format belirsiz / ayrı alan → ayrı ele alınacak).
   * <remarks>
   * Çağrıldığı yerler:
   * - DebtorService.validateDebtorByType() → create + update(tip değişimi) kimlik formatı
   * - DebtorService.update() → tip değişmeden kimlik güncellemesinde format
   * </remarks>
   */
  private validateIdentityFormat(
    type: DebtorType | undefined,
    ids: { tckn?: string | null; vkn?: string | null }
  ): void {
    if (ids.tckn) {
      if (type !== DebtorType.INDIVIDUAL) {
        throw new BadRequestException("TCKN yalnızca gerçek kişi (INDIVIDUAL) için girilebilir");
      }
      if (!isValidTckn(ids.tckn)) {
        throw new BadRequestException("Geçersiz TCKN (11 hane + doğrulama hanesi)");
      }
    }
    if (ids.vkn) {
      if (type === DebtorType.INDIVIDUAL) {
        throw new BadRequestException("Gerçek kişiye (INDIVIDUAL) VKN girilemez");
      }
      if (!isValidVkn(ids.vkn)) {
        throw new BadRequestException("Geçersiz VKN (10 hane + doğrulama hanesi)");
      }
    }
  }

  private computeNameAndIdentity(dto: CreateDebtorDto): { name: string; identityNo: string | null } {
    let name = "";
    let identityNo: string | null = null;

    switch (dto.type) {
      case DebtorType.INDIVIDUAL:
        name = `${dto.firstName || ""} ${dto.lastName || ""}`.trim();
        identityNo = dto.tckn || null;
        break;
      case DebtorType.COMPANY:
        name = dto.companyName || "";
        identityNo = dto.vkn || null;
        break;
      case DebtorType.PUBLIC_INSTITUTION:
        name = dto.institutionName || "";
        identityNo = dto.detsisNo || null;
        break;
      case DebtorType.ESTATE:
        // Tereke için isim: "Muris Adı Mirasçıları" formatında
        name = `${dto.deceasedName || ""} Mirasçıları`.trim();
        identityNo = dto.deceasedTckn || null;
        break;
    }

    return { name, identityNo };
  }

  // ==================== STATISTICS ====================

  async getStatistics(tenantId: string, actorUserId?: string) {
    const scope = await this.debtorViewScope(tenantId, actorUserId); // FINAL R04 8-A: sayaçlar listeyle aynı kapsamda
    const visible: Prisma.DebtorWhereInput = { tenantId, ...(scope ? { AND: [scope.debtor] } : {}) };
    const [total, byType, byRisk, recentlyAdded] = await Promise.all([
      this.prisma.debtor.count({ where: visible }),
      this.prisma.debtor.groupBy({
        by: ["type"],
        where: visible,
        _count: true,
      }),
      this.prisma.debtor.groupBy({
        by: ["riskLevel"],
        where: { ...visible, riskLevel: { not: null } },
        _count: true,
      }),
      this.prisma.debtor.count({
        where: {
          ...visible,
          createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
        },
      }),
    ]);

    return {
      total,
      byType: byType.reduce((acc, item) => ({ ...acc, [item.type]: item._count }), {}),
      byRisk: byRisk.reduce((acc, item) => ({ ...acc, [item.riskLevel || "NONE"]: item._count }), {}),
      recentlyAdded,
    };
  }

  // ==================== CASE DEBTORS (FAZ 1) ====================

  /**
   * Get debtors for a specific case with summary
   * Returns DebtorListItemDTO[] + DebtorsSummaryDTO
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.getDebtorsForCase() → GET /debtors/case/:caseId (operasyonel dosya borçlusu listesi)
  /// </remarks>
  async getDebtorsForCase(tenantId: string, caseId: string, includePassive = false, actorUserId?: string): Promise<{
    summary: DebtorsSummaryDTO;
    items: DebtorListItemDTO[];
  }> {
    // Verify case exists and belongs to tenant
    const caseExists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });

    if (!caseExists) {
      throw new NotFoundException("Takip bulunamadı");
    }

    // Fetch case debtors with debtor details
    const caseDebtors = await this.prisma.caseDebtor.findMany({
      where: {
        caseId,
        ...(includePassive ? {} : { lifecycleStatus: "ACTIVE" }),
      },
      include: {
        debtor: {
          include: {
            debtorAddresses: addressRows({ orderBy: { isPrimary: "desc" } }), // seçili adres yoksa varsayılanı ayrıntı ekranıyla aynı kural bulur
          },
        },
        selectedAddress: addressRows(true),
      },
      orderBy: [
        { role: "asc" },
        { createdAt: "asc" },
      ],
    });

    const scope = await this.debtorViewScope(tenantId, actorUserId); // FINAL R04 8-A: eş kaydın adresi yalnız görünen borçludan
    // Transform to DTOs and calculate issues
    const items: DebtorListItemDTO[] = [];
    const reviews = await this.tk212Reviews(tenantId, caseId, caseDebtors);
    const dateConflicts = await serviceDateConflicts(this.prisma, tenantId, caseDebtors);

    for (const cd of caseDebtors) {
      const debtor = cd.debtor;
      const { address } = effectiveDebtorAddress(cd, debtor.debtorAddresses);
      const tk21_2Review = reviews.get(cd.id);
      const issues = this.calculateDebtorIssues(cd, debtor, address, tk21_2Review);
      const alertLevel = this.getMaxAlertLevel(issues);
      const serviceStatus = (cd.serviceStatus as ServiceStatus) || "NOT_STARTED";

      // Kesinleşme tarihi hesapla (tebliğ + 7 gün - ilamsız icra için ödeme emrine itiraz süresi)
      // Owner kararı (2026-07-14): bu alan GERÇEK kesinleşme OLGUSU (UYAP/adliye kabulü) taşır
      // ve hiçbir canonical/eligibility hesabıyla DOLDURULMAZ — flag'den bağımsız, değişmez.
      const finalizationDate = cd.deliveredAt
        ? new Date(cd.deliveredAt.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
        : undefined;

      // MPB-028(a) PR-4: kesinleştirme TALEBİ için uygun olunan tarih (eligibility) — ayrı ve
      // farklı bir kavram, LEGAL_TIME_CUTOVER flag'i kapalıyken LEGACY (+7 gün); açıkken
      // kanonik hukuki süre motoru (fail-closed UNRESOLVED).
      const { finalizationRequestEligibleDate, finalizationEligibilitySource } =
        await this.computeFinalizationEligibilityInfo(tenantId, caseId, cd);

      // Check if debtor has different address in other cases (cross-file)
      let hasDifferentAddressInOtherCase = false;
      if (debtor.identityNo) {
        const otherCaseAddresses = await this.prisma.debtorAddress.findMany({
          where: {
            debtor: {
              identityNo: debtor.identityNo,
              tenantId,
              id: { not: debtor.id }, // Different debtor record (same person, different case)
              ...(scope ? { AND: [scope.debtor] } : {}),
            },
          },
          select: { fullText: true },
          take: 5,
        });
        
        if (otherCaseAddresses.length > 0 && address?.fullText) {
          // Check if any address is different
          hasDifferentAddressInOtherCase = otherCaseAddresses.some(
            (a) => a.fullText && a.fullText !== address.fullText
          );
        }
      }

      // Get address research status
      let researchStatus: 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'EXHAUSTED' = 'NOT_STARTED';
      const research = await this.prisma.addressResearch.findUnique({
        where: { caseDebtorId: cd.id },
        select: { status: true },
      });
      if (research) {
        researchStatus = research.status as typeof researchStatus;
      }

      items.push({
        id: debtor.id,
        caseDebtorId: cd.id,
        displayName: debtor.name,
        personType: this.mapDebtorTypeToPersonType(debtor.type),
        role: cd.role as DebtorRole,
        lifecycleStatus: cd.lifecycleStatus as CaseDebtorLifecycleStatus,
        identityMasked: this.maskIdentity(debtor.identityNo, debtor.type),
        phoneMasked: this.maskPhone(debtor.phone),
        addressShort: address ? `${address.district || ""}/${address.city || ""}`.replace(/^\//, "") : undefined,
        selectedAddressWarning: addressSelectionFields(cd, debtor.debtorAddresses).selectedAddressWarning,
        serviceStatus,
        serviceLabel: this.serviceLabelOf(serviceStatus, cd, tk21_2Review),
        deliveredAt: cd.deliveredAt?.toISOString(),
        tk21_2Review,
        serviceDateConflict: dateConflicts.get(cd.id),
        finalizationDate,
        finalizationRequestEligibleDate,
        finalizationEligibilitySource,
        assets: {
          vehicle: (cd.assetVehicle as AssetQueryStatus) || "UNKNOWN",
          realEstate: (cd.assetRealEstate as AssetQueryStatus) || "UNKNOWN",
          bank: (cd.assetBank as AssetQueryStatus) || "UNKNOWN",
          sgkWage: (cd.assetSgkWage as AssetQueryStatus) || "UNKNOWN",
          lastQueryAt: cd.assetLastQueryAt?.toISOString(),
        },
        alertCount: issues.length,
        alertLevel,
        issues,
        hasDifferentAddressInOtherCase,
        researchStatus,
      });
    }

    // Calculate operational summary from ACTIVE records even when passive history is included.
    const operationalItems = items.filter((i) => i.lifecycleStatus === "ACTIVE");
    const summary: DebtorsSummaryDTO = {
      total: operationalItems.length,
      delivered: operationalItems.filter((i) => i.serviceStatus === "DELIVERED").length,
      pending: operationalItems.filter((i) =>
        ["NOT_STARTED", "READY", "SENT"].includes(i.serviceStatus)
      ).length,
      returned: operationalItems.filter((i) => i.serviceStatus === "RETURNED").length,
      danger: operationalItems.filter((i) => i.alertLevel === "DANGER").length,
    };

    return { summary, items };
  }

  /**
   * Get detailed debtor info for drawer
   */
  async getCaseDebtorDetail(tenantId: string, caseId: string, caseDebtorId: string, actorUserId?: string): Promise<DebtorDetailDTO> {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { 
        id: caseDebtorId, 
        caseId,
        case: { tenantId },
      },
      include: {
        debtor: {
          include: {
            debtorAddresses: addressRows({ orderBy: { isPrimary: "desc" } }),
          },
        },
        selectedAddress: addressRows(true),
      },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    const debtor = caseDebtor.debtor;
    const { address } = effectiveDebtorAddress(caseDebtor, debtor.debtorAddresses);
    const tk21_2Review = (await this.tk212Reviews(tenantId, caseId, [caseDebtor])).get(caseDebtor.id);
    const issues = this.calculateDebtorIssues(caseDebtor, debtor, address, tk21_2Review);
    const alertLevel = this.getMaxAlertLevel(issues);
    const serviceStatus = (caseDebtor.serviceStatus as ServiceStatus) || "NOT_STARTED";
    // Soru 61 (A): borçlunun tahsilat, kalan borç ve fazla ödeme özeti müvekkil mali izni ister.
    const recoveryHidden = await caseRecoveryHidden(this.prisma, tenantId, actorUserId, caseId);
    const financialSummary = recoveryHidden ? null : await this.buildCaseDebtorFinancialSummary(tenantId, caseId, caseDebtor.id);
    // Kesinleşme tarihi — liste (getDebtorsForCase) ile AYNI: flag'den bağımsız, GERÇEK
    // kesinleşme olgusu (owner kararı, 2026-07-14) — hiçbir canonical hesapla doldurulmaz.
    const finalizationDate = caseDebtor.deliveredAt
      ? new Date(caseDebtor.deliveredAt.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
      : undefined;
    // MPB-028(a) PR-4: kesinleştirme talebi eligibility — liste ile AYNI kaynak/flag mantığı.
    const { finalizationRequestEligibleDate, finalizationEligibilitySource } =
      await this.computeFinalizationEligibilityInfo(tenantId, caseId, caseDebtor);

    return {
      id: debtor.id,
      caseDebtorId: caseDebtor.id,
      displayName: debtor.name,
      personType: this.mapDebtorTypeToPersonType(debtor.type),
      role: caseDebtor.role as DebtorRole,
      lifecycleStatus: caseDebtor.lifecycleStatus as CaseDebtorLifecycleStatus,
      identityMasked: this.maskIdentity(debtor.identityNo, debtor.type),
      phoneMasked: this.maskPhone(debtor.phone),
      emailMasked: this.maskEmail(debtor.email),
      // Full contact info for detail view
      phone: debtor.phone || undefined,
      email: debtor.email || undefined,
      identityNo: debtor.identityNo || undefined,
      address: address ? `${address.street || ""}, ${address.district || ""} / ${address.city || ""}`.replace(/^, /, "").replace(/ \/ $/, "") : undefined,
      addressShort: address ? `${address.district || ""}/${address.city || ""}`.replace(/^\//, "") : undefined,
      // Addresses (Tebligat Kanunu'na uygun)
      addresses: debtor.debtorAddresses.map((addr) => ({
        id: addr.id,
        type: addr.type,
        subType: addr.subType || undefined,
        source: addr.source,
        street: addr.street,
        city: addr.city,
        district: addr.district || undefined,
        postalCode: addr.postalCode || undefined,
        fullText: addr.fullText || `${addr.street}, ${addr.district || ""} ${addr.city}`.trim(),
        legalPriority: addr.legalPriority,
        eligibilityBasis: addr.eligibilityBasis ?? undefined,
        eligibilityDecidedAt: addr.eligibilityDecidedAt?.toISOString(),
        updatedAt: addr.updatedAt?.toISOString(), // karar penceresi görülen satırı bununla bildirir
        verified: addr.verified,
        verifiedAt: addr.verifiedAt?.toISOString(),
        ...addressVerificationFields(addr),
        riskFlags: (addr.riskFlags || []) as string[],
        isPrimary: addr.isPrimary,
        tk21_2Applied: addr.tk21_2Applied || false,
      })),
      selectedAddressId: caseDebtor.selectedAddressId || undefined,
      ...addressSelectionFields(caseDebtor, debtor.debtorAddresses),
      selectedAddressJustification: await foreignSelectionOf(this.prisma, tenantId, caseDebtor.id, caseDebtor.selectedAddress),
      serviceStatus,
      serviceLabel: this.serviceLabelOf(serviceStatus, caseDebtor, tk21_2Review),
      tk21_2Review,
      serviceDateConflict: (await serviceDateConflicts(this.prisma, tenantId, [caseDebtor])).get(caseDebtor.id),
      finalizationDate,
      finalizationRequestEligibleDate,
      finalizationEligibilitySource,
      alertCount: issues.length,
      alertLevel,
      service: {
        status: serviceStatus,
        channel: caseDebtor.serviceChannel as any,
        trackingNo: caseDebtor.trackingNo || undefined,
        sentAt: caseDebtor.sentAt?.toISOString(),
        deliveredAt: caseDebtor.deliveredAt?.toISOString(),
        returnedAt: caseDebtor.returnedAt?.toISOString(),
        returnReason: caseDebtor.returnReason as any,
      },
      assets: {
        vehicle: (caseDebtor.assetVehicle as AssetQueryStatus) || "UNKNOWN",
        realEstate: (caseDebtor.assetRealEstate as AssetQueryStatus) || "UNKNOWN",
        bank: (caseDebtor.assetBank as AssetQueryStatus) || "UNKNOWN",
        sgkWage: (caseDebtor.assetSgkWage as AssetQueryStatus) || "UNKNOWN",
        lastQueryAt: caseDebtor.assetLastQueryAt?.toISOString(),
      },
      riskFlags: this.extractRiskFlags(debtor, debtor.debtorAddresses, caseDebtor.selectedAddressId ? address?.id : undefined),
      financialSummary,
      ...(recoveryHidden ? RECOVERY_HIDDEN : {}),
      staleDays: this.calculateStaleDays(caseDebtor.updatedAt),
      quickNote: caseDebtor.quickNote || undefined,
      issues,
    };
  }

  /// <remarks>
  /// Cagrildigi yerler:
  /// - DebtorService.getCaseDebtorDetail() -> GET /debtors/case/:caseId/:caseDebtorId (borclu finansal read-model)
  /// </remarks>
  private async buildCaseDebtorFinancialSummary(
    tenantId: string,
    caseId: string,
    caseDebtorId: string,
  ): Promise<DebtorFinancialSummaryDTO> {
    const collections = await this.prisma.collection.findMany({
      where: {
        tenantId,
        caseId,
        caseDebtorId,
      },
      select: {
        amount: true,
        currency: true,
        status: true,
        date: true,
        // K3-L: mahsubu bekletilen tahsilat "onaylı tahsilat" toplamına girmez, ayrı gösterilir
        allocationHold: { select: { status: true } },
      },
    });

    const byCurrency = new Map<string, DebtorFinancialSummaryDTO["currencyBreakdown"][number]>();
    const summary: DebtorFinancialSummaryDTO = {
      totalConfirmedCollected: 0,
      totalAllocationHeldAmount: 0,
      totalPendingAmount: 0,
      totalCancelledAmount: 0,
      totalRefundedAmount: 0,
      collectionCount: collections.length,
      currencyBreakdown: [],
    };

    const addByStatus = (
      bucket: DebtorFinancialSummaryDTO["currencyBreakdown"][number],
      status: string,
      amount: number,
      allocationHeld: boolean,
    ) => {
      switch (status) {
        case "CONFIRMED":
          if (allocationHeld) {
            bucket.allocationHeldAmount += amount;
            summary.totalAllocationHeldAmount += amount;
            break;
          }
          bucket.confirmedCollected += amount;
          summary.totalConfirmedCollected += amount;
          break;
        case "PENDING":
          bucket.pendingAmount += amount;
          summary.totalPendingAmount += amount;
          break;
        case "CANCELLED":
          bucket.cancelledAmount += amount;
          summary.totalCancelledAmount += amount;
          break;
        case "REFUNDED":
          bucket.refundedAmount += amount;
          summary.totalRefundedAmount += amount;
          break;
      }
    };

    for (const collection of collections) {
      const currency = collection.currency || "TRY";
      const amount = Number(collection.amount) || 0;
      let bucket = byCurrency.get(currency);
      if (!bucket) {
        bucket = {
          currency,
          confirmedCollected: 0,
          allocationHeldAmount: 0,
          pendingAmount: 0,
          cancelledAmount: 0,
          refundedAmount: 0,
          collectionCount: 0,
        };
        byCurrency.set(currency, bucket);
      }

      bucket.collectionCount += 1;
      addByStatus(bucket, String(collection.status), amount, collection.allocationHold?.status === "HELD");

      const dateIso = collection.date?.toISOString?.();
      if (dateIso && (!bucket.lastCollectionDate || dateIso > bucket.lastCollectionDate)) {
        bucket.lastCollectionDate = dateIso;
      }
      if (dateIso && (!summary.lastCollectionDate || dateIso > summary.lastCollectionDate)) {
        summary.lastCollectionDate = dateIso;
      }
    }

    summary.currencyBreakdown = Array.from(byCurrency.values()).sort((a, b) => a.currency.localeCompare(b.currency));
    return summary;
  }
  /**
   * Update quick note for a case debtor
   */
  async updateQuickNote(
    tenantId: string,
    caseId: string,
    caseDebtorId: string,
    userId: string,
    text: string
  ): Promise<{ quickNote: string | null; updatedAt: string }> {
    // Verify access
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, caseId, case: { tenantId } },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    // Gate-3: pasif CaseDebtor üzerinde operasyonel not yazımı engellenir (tarihsel read serbest).
    // updateCaseDebtor/updateServiceStatus pasif-bloğunun ikizi (caseDebtor alan mutasyonu, sonuç-kaydı değil).
    await this.requireCaseDebtorLifecycleGuard().assertActiveByCaseDebtorId(
      tenantId,
      caseDebtorId,
      { expectedCaseId: caseId }
    );

    // Preserve the existing empty/null clear behavior, but reject non-scalar payloads.
    if (text !== null && text !== undefined && typeof text !== "string") {
      throw new BadRequestException("Not metin olmalıdır");
    }

    // Validate length
    if (typeof text === "string" && text.length > 240) {
      throw new BadRequestException("Not en fazla 240 karakter olabilir");
    }

    const updated = await this.prisma.caseDebtor.update({
      where: { id: caseDebtorId },
      data: {
        quickNote: text || null,
        quickNoteUpdatedAt: new Date(),
        quickNoteUpdatedBy: userId,
      },
    });

    return {
      quickNote: updated.quickNote,
      updatedAt: updated.quickNoteUpdatedAt?.toISOString() || new Date().toISOString(),
    };
  }

  // ==================== ISSUE CALCULATION ====================

  private calculateDebtorIssues(
    caseDebtor: any,
    debtor: any,
    address: any,
    review?: Tk212Review
  ): DebtorIssue[] {
    const issues: DebtorIssue[] = [];

    // Address check
    if (!address) {
      issues.push({
        code: "MISSING_ADDRESS",
        level: "DANGER",
        label: DebtorIssueLabelMap.MISSING_ADDRESS,
      });
    }

    // Identity check based on type
    if (debtor.type === "INDIVIDUAL" && !debtor.tckn) {
      issues.push({
        code: "MISSING_TCKN",
        level: "WARN",
        label: DebtorIssueLabelMap.MISSING_TCKN,
      });
    }
    if (debtor.type === "COMPANY" && !debtor.vkn) {
      issues.push({
        code: "MISSING_VKN",
        level: "WARN",
        label: DebtorIssueLabelMap.MISSING_VKN,
      });
    }

    // Contact check
    if (!debtor.phone && !debtor.email) {
      issues.push({
        code: "NO_CONTACT",
        level: "INFO",
        label: DebtorIssueLabelMap.NO_CONTACT,
      });
    }

    // Service status checks
    const status = caseDebtor.serviceStatus || "NOT_STARTED";
    
    // Muhtara bırakılmış evrak için "başlatılmadı" / "takılı" yanlış olur; süre işliyor olabilir (R06b S21 K7).
    if (review) {
      issues.push({ code: "TK21_2_REVIEW", level: "DANGER", label: `${DebtorIssueLabelMap.TK21_2_REVIEW}. ${review.text}` });
    }

    if (status === "NOT_STARTED" && !review) {
      issues.push({
        code: "SERVICE_NOT_STARTED",
        level: "DANGER",
        label: DebtorIssueLabelMap.SERVICE_NOT_STARTED,
      });
    }

    if (status === "SENT" && caseDebtor.sentAt && !review) {
      const daysSinceSent = Math.floor(
        (Date.now() - new Date(caseDebtor.sentAt).getTime()) / (1000 * 60 * 60 * 24)
      );
      if (daysSinceSent > 7) {
        issues.push({
          code: "SERVICE_STUCK",
          level: "WARN",
          label: DebtorIssueLabelMap.SERVICE_STUCK,
        });
      }
    }

    if (status === "RETURNED" && !caseDebtor.returnReason) {
      issues.push({
        code: "RETURN_REASON_MISSING",
        level: "WARN",
        label: DebtorIssueLabelMap.RETURN_REASON_MISSING,
      });
    }

    if (status === "DELIVERED" && !caseDebtor.deliveredAt) {
      issues.push({
        code: "DELIVERED_DATE_MISSING",
        level: "DANGER",
        label: DebtorIssueLabelMap.DELIVERED_DATE_MISSING,
      });
    }

    if (status === "FAILED") {
      issues.push({
        code: "SERVICE_FAILED",
        level: "DANGER",
        label: DebtorIssueLabelMap.SERVICE_FAILED,
      });
    }

    // Risk flags — manuel COK_YUKSEK etiketi iflas olgusu/sinyali DEĞİLDİR;
    // RISK_BANKRUPTCY gerçek/doğrulanmış iflas sinyali için rezerve kalır (MPB-028 follow-up (d)).
    if (debtor.riskLevel === "COK_YUKSEK") {
      issues.push({
        code: "RISK_VERY_HIGH",
        level: "DANGER",
        label: DebtorIssueLabelMap.RISK_VERY_HIGH,
      });
    }

    return issues;
  }

  /**
   * Dosya borçlularının inceleme bekleyen muhtar sonuçları; birden çoksa olası son günü en yakın olan. Borçlu bağı olmayan eski tebligat,
   * borçlusu belliyse onda (debtorLinkOf), değilse dosyanın bütün etkin borçlularında gösterilir: süre hiçbirinde gizlenmez.
   */
  private async tk212Reviews(tenantId: string, caseId: string, caseDebtors: { id: string; lifecycleStatus: string }[]): Promise<Map<string, Tk212Review>> {
    const reviews = new Map<string, Tk212Review>();
    if (!caseDebtors.length) return reviews;
    const ids = caseDebtors.map((cd) => cd.id);
    const rows = await this.prisma.tebligat.findMany({
      where: { tenantId, ...AWAITING_TK21_2_REVIEW, OR: [{ caseDebtorId: { in: ids } }, { caseId, caseDebtorId: null, tebligatType: { in: [...TO_DEBTOR_TYPES] as TebligatType[] } }] },
    });
    for (const row of rows) {
      const review = await describeTk212Review(this.prisma, this.legalPeriodCalculationService, tenantId, row);
      const owner = row.caseDebtorId ?? (await debtorLinkOf(this.prisma, tenantId, row))?.id;
      for (const id of owner ? [owner] : caseDebtors.filter((cd) => cd.lifecycleStatus === "ACTIVE").map((cd) => cd.id)) {
        const other = reviews.get(id);
        if (!other || (review.possibleLastDay && (!other.possibleLastDay || review.possibleLastDay < other.possibleLastDay))) reviews.set(id, review);
      }
    }
    return reviews;
  }

  /**
   * Elle durum ekranı da muhtara bırakılan evrakta TK 21/2 kararı olmadan ya da tereke / kamu kurumu borçlusunda kesin tebliğ yazamaz
   * (R06b S21 K7, K8): hiçbir şey yazılmaz, olası son gün söylenir ve posta sonucu akışına yönlendirilir.
   */
  private async assertMuhtarWritable(
    tx: Prisma.TransactionClient, tenantId: string, link: { id: string; caseId: string; debtorId: string }, addressId: string | null, date: Date | null,
  ): Promise<void> {
    const tebligat = { caseId: link.caseId, caseDebtorId: link.id, tebligatType: "ODEME_EMRI" as const };
    const mernis = await tx.debtorAddress.findMany({ where: { debtorId: link.debtorId, type: "MERNIS", ...(addressId && { id: addressId }) } });
    const undecided = mernis.find((row) => row.tk21_2Eligibility !== "APPLICABLE");
    const separate = await separateReviewOf(tx, tenantId, tebligat);
    if (!separate && !undecided) return;
    if (!separate && !addressId) throw new BadRequestException("Evrakın bırakıldığı adresi seçin; MERNİS adresinde TK 21/2 kararı aranır.");
    const review = await describeTk212Review(tx, this.legalPeriodCalculationService, tenantId, {
      ...tebligat, addressId, addressType: undecided ? "MERNIS" : "BILINEN", addressText: undecided ? addressFullText(undecided) : "", pttResultDate: date,
    });
    throw new BadRequestException({
      code: "MUHTAR_REVIEW_REQUIRED",
      message: `Muhtara bırakıldı durumu ve tebliğ tarihi buradan kesin yazılmaz; kayıt yapılmadı. ${review.text}${separate ? "" : " Evrakın posta sonucunu Tebligat kartından girin; olası süre ve inceleme görevi orada izlenir."}`,
    });
  }

  /** Kayıtlı durum değişmez (kesin tebliğ yazılmadı); yalnız "başlatılmadı" yerine evrakın muhtarda olduğu söylenir. */
  private serviceLabelOf(status: ServiceStatus, caseDebtor: any, review?: Tk212Review): string {
    return review && ["NOT_STARTED", "READY", "SENT"].includes(status) ? "Muhtara bırakıldı — inceleme bekliyor" : this.computeServiceLabel(status, caseDebtor);
  }

  private getMaxAlertLevel(issues: DebtorIssue[]): AlertLevel {
    if (issues.some((i) => i.level === "DANGER")) return "DANGER";
    if (issues.some((i) => i.level === "WARN")) return "WARN";
    if (issues.some((i) => i.level === "INFO")) return "INFO";
    return "NONE";
  }

  // ==================== MASKING HELPERS ====================

  private maskIdentity(identityNo: string | null, type: string): string | undefined {
    if (!identityNo) return undefined;
    const prefix = type === "COMPANY" ? "VKN" : "TCKN";
    if (identityNo.length <= 4) return `${prefix}: ${identityNo}`;
    return `${prefix}: ${identityNo.slice(0, 2)}****${identityNo.slice(-2)}`;
  }

  private maskPhone(phone: string | null): string | undefined {
    if (!phone) return undefined;
    if (phone.length <= 4) return phone;
    return `${phone.slice(0, 4)}***${phone.slice(-2)}`;
  }

  private maskEmail(email: string | null): string | undefined {
    if (!email) return undefined;
    const [local, domain] = email.split("@");
    if (!domain) return email;
    const maskedLocal = local.length > 2 ? `${local[0]}***${local.slice(-1)}` : local;
    return `${maskedLocal}@${domain}`;
  }

  private mapDebtorTypeToPersonType(type: string): "REAL" | "LEGAL" {
    return type === "INDIVIDUAL" || type === "ESTATE" ? "REAL" : "LEGAL";
  }

  private extractRiskFlags(debtor: any, addresses?: any[], selectedAddressId?: string): string[] {
    const flags: string[] = [];
    // Only add flags based on actual debtor status, not risk level
    if (debtor.status === "BANKRUPT" || debtor.bankruptcyStatus) flags.push("BANKRUPTCY");
    if (debtor.status === "CONCORDAT" || debtor.concordatStatus) flags.push("CONCORDAT");
    if (debtor.status === "DECEASED" || debtor.isDeceased) flags.push("DECEASED");
    if (debtor.type === "COMPANY" && debtor.status === "CLOSED") flags.push("COMPANY_CLOSED");
    
    // Add ADDRESS_SUSPECT only if the selected/active address has risk flags
    if (addresses && selectedAddressId) {
      const activeAddress = addresses.find(a => a.id === selectedAddressId);
      if (activeAddress?.riskFlags?.includes("ADDRESS_SUSPECT")) {
        flags.push("ADDRESS_SUSPECT");
      }
    }
    return flags;
  }

  private calculateStaleDays(updatedAt: Date): number {
    return Math.floor((Date.now() - updatedAt.getTime()) / (1000 * 60 * 60 * 24));
  }

  /**
   * Compute service label with date for display
   * e.g. "Tebliğ Edildi — 12.01.2026" or "İade — Adres Bulunamadı"
   */
  private computeServiceLabel(status: ServiceStatus, caseDebtor: any): string {
    const formatDate = formatServiceDate;

    const returnReasonLabels: Record<string, string> = {
      ADDRESS_NOT_FOUND: "Adres Bulunamadı",
      MOVED: "Taşınmış",
      REFUSED: "Reddetti",
      DECEASED: "Vefat",
      COMPANY_CLOSED: "Şirket Kapandı",
      UNCLAIMED: "Alınmadı",
      OTHER: "Diğer",
    };

    switch (status) {
      case "NOT_STARTED":
        return "Tebligat Başlatılmadı";
      case "READY":
        return "Hazırlandı";
      case "SENT":
        const sentDate = formatDate(caseDebtor.sentAt);
        const trackingNo = caseDebtor.trackingNo;
        if (trackingNo) {
          return `Gönderildi — ${trackingNo.slice(0, 6)}...`;
        }
        return sentDate ? `Gönderildi — ${sentDate}` : "Gönderildi";
      case "DELIVERED":
        const deliveredDate = formatDate(caseDebtor.deliveredAt);
        return deliveredDate ? `Tebliğ Edildi — ${deliveredDate}` : "Tebliğ Edildi";
      case "RETURNED":
        const reason = caseDebtor.returnReason;
        const reasonLabel = reason ? returnReasonLabels[reason] || reason : "";
        return reasonLabel ? `İade — ${reasonLabel}` : "İade";
      case "MUHTAR":
        const muhtarDate = formatDate(caseDebtor.deliveredAt);
        return muhtarDate ? `Muhtara — ${muhtarDate}` : "Muhtara";
      case "ANNOUNCEMENT":
        const announcementDate = formatDate(caseDebtor.deliveredAt);
        return announcementDate ? `İlan — ${announcementDate}` : "İlan";
      case "FAILED":
        return "Başarısız";
      default:
        return "Bilinmiyor";
    }
  }

  // ==================== FAZ 2: TEBLİGAT YÖNETİMİ ====================

  /**
   * Valid state transitions for service status
   */
  private readonly SERVICE_TRANSITIONS: Record<ServiceStatus, ServiceStatus[]> = {
    NOT_STARTED: ["READY", "FAILED"],
    READY: ["SENT", "FAILED"],
    SENT: ["DELIVERED", "RETURNED", "MUHTAR", "FAILED"],
    DELIVERED: [], // Terminal state
    RETURNED: ["READY", "FAILED"], // Can retry with new address
    MUHTAR: ["DELIVERED", "FAILED"],
    ANNOUNCEMENT: ["DELIVERED", "FAILED"],
    FAILED: ["READY"], // Can retry
    UNKNOWN: ["NOT_STARTED", "READY", "SENT", "DELIVERED", "RETURNED", "MUHTAR", "ANNOUNCEMENT", "FAILED"],
  };

  /**
   * Check if a status transition is valid
   */
  private isValidTransition(from: ServiceStatus, to: ServiceStatus): boolean {
    const allowed = this.SERVICE_TRANSITIONS[from] || [];
    return allowed.includes(to);
  }

  /**
   * Get allowed transitions from current status
   */
  private getAllowedTransitions(from: ServiceStatus): ServiceStatus[] {
    return this.SERVICE_TRANSITIONS[from] || [];
  }

  /**
   * Update service status for a case debtor
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.updateServiceStatus() → PUT /case/:caseId/:caseDebtorId/service (manuel tebligat servis durumu güncelleme)
  /// </remarks>
  async updateServiceStatus(
    tenantId: string,
    caseId: string,
    caseDebtorId: string,
    userId: string,
    data: {
      status: ServiceStatus;
      channel?: string;
      trackingNo?: string;
      sentAt?: string;
      deliveredAt?: string;
      returnedAt?: string;
      returnReason?: string;
      note?: string;
      directEntry?: boolean;
      addressId?: string; // Tebligat yapılan adres ID'si
    }
  ): Promise<DebtorDetailDTO> {
    await this.requireCaseDebtorLifecycleGuard().assertActiveByCaseDebtorId(
      tenantId,
      caseDebtorId,
      { expectedCaseId: caseId }
    );

    // Verify access
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, caseId, case: { tenantId } },
      include: {
        debtor: {
          include: {
            debtorAddresses: true,
          },
        },
      },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    const newStatus = data.status;

    // Direct entry mode allows skipping intermediate states
    const allowedDirectEntryStatuses: ServiceStatus[] = ["DELIVERED", "RETURNED", "MUHTAR", "ANNOUNCEMENT"];
    const isDirectEntryAllowed = data.directEntry && allowedDirectEntryStatuses.includes(newStatus);

    // Validate state transition (skip if direct entry mode)
    const assertTransition = (from: ServiceStatus) => {
      if (isDirectEntryAllowed || this.isValidTransition(from, newStatus)) return;
      throw new ConflictException({
        code: "INVALID_STATUS_TRANSITION",
        message: `${from} → ${newStatus} geçişi geçersiz`,
        from,
        to: newStatus,
        allowed: this.getAllowedTransitions(from),
      });
    };
    assertTransition((caseDebtor.serviceStatus as ServiceStatus) || "NOT_STARTED");

    // Parse dates
    const sentAt = data.sentAt ? new Date(data.sentAt) : null;
    const deliveredAt = data.deliveredAt ? new Date(data.deliveredAt) : null;
    const returnedAt = data.returnedAt ? new Date(data.returnedAt) : null;

    // Tebliğ tarihi girilmemişse satır kayıt anını taşır (serviceStateFrom onu tarih saymaz); gönderim / iade tarihi tebliğ tarihi yerine geçmez
    const actionDate = deliveredAt || (DELIVERY_STATUSES.includes(newStatus) ? null : returnedAt || sentAt) || new Date();

    // Map frontend channel to Prisma enum (DebtorNotificationMode)
    const channelMapping: Record<string, string> = {
      PHYSICAL: "NORMAL",
      NORMAL: "NORMAL",
      UETS: "UETS",
      KEP: "KEP",
      ILANEN: "ILANEN",
      UNKNOWN: "NORMAL",
    };
    const mappedChannel = data.channel ? channelMapping[data.channel] || "NORMAL" : null;

    // Get address info for history recording
    let addressId: string | null = null;
    let addressType: string | null = null;
    let addressText: string | null = null;

    // Use provided addressId or fall back to selectedAddressId
    const targetAddressId = data.addressId || caseDebtor.selectedAddressId;
    
    if (targetAddressId) {
      const address = caseDebtor.debtor.debtorAddresses.find(a => a.id === targetAddressId);
      if (address) {
        addressId = address.id;
        addressType = address.type;
        addressText = [address.street, address.district, address.city].filter(Boolean).join(", ");
      }
    }

    try {
      // Durum ile geçmiş satırı birlikte yazılır: satırı olmayan ya da sırası bozuk durum geri alma hesabını yanıltır (FINAL R04 ADR-3).
      await this.prisma.$transaction(async (tx) => {
        const currentStatus = await lockServiceStatus(tx, caseDebtorId);
        if (!currentStatus) throw new NotFoundException("Borçlu bulunamadı");
        assertTransition(currentStatus);
        if (addressId && !(await lockHistoryAddress(tx, addressId))) addressId = null; // bu arada silinmiş; metni ve türü satırda kalır
        // Önceden yazılmış muhtar kaydının tebliğ tarihine dokunmayan düzeltme (not, takip no) yeni bir kesin yazım değildir.
        const redates = currentStatus !== "MUHTAR" || (!!deliveredAt && deliveredAt.getTime() !== caseDebtor.deliveredAt?.getTime());
        if (newStatus === "MUHTAR" && redates) await this.assertMuhtarWritable(tx, tenantId, caseDebtor, addressId, deliveredAt);

        // Verilmeyen alan yazılmaz; eşzamanlı yazımın değeri eski okumayla ezilmez
        await tx.caseDebtor.update({
          where: { id: caseDebtorId },
          data: {
            serviceStatus: newStatus,
            serviceChannel: (mappedChannel as any) || undefined,
            trackingNo: data.trackingNo || undefined,
            sentAt: sentAt || undefined,
            deliveredAt: deliveredAt || undefined,
            returnedAt: returnedAt || undefined,
            returnReason: (data.returnReason as any) || undefined,
          },
        });

        await tx.serviceHistory.create({
          data: {
            caseDebtorId,
            fromStatus: currentStatus,
            toStatus: newStatus,
            channel: mappedChannel as any || null,
            trackingNo: data.trackingNo || null,
            actionDate,
            returnReason: data.returnReason as any || null,
            note: data.note || null,
            createdBy: userId,
            // Address snapshot for TK compliance
            addressId,
            addressType: addressType as any || null,
            addressText,
          },
        });
      });

      // PR-D4e-2/D5-b-1: tebligat sonucuna göre saha istihbaratı tetiği — ORTAK method (Tebligat→
      // CaseDebtor senkronu da AYNI method'u çağırır → istihbarat Tebligat sonuçlarında KAÇMAZ).
      await this.runServiceResultIntelligence(tenantId, caseDebtor.debtor.id, addressId, newStatus, mappedChannel, data.returnReason ?? null);

      // Return updated detail
      return this.getCaseDebtorDetail(tenantId, caseId, caseDebtorId, userId);
    } catch (error) {
      console.error("updateServiceStatus error:", error);
      throw error;
    }
  }

  /**
   * Get service history for a case debtor
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.getServiceHistory() → GET /case/:caseId/:caseDebtorId/service/history (tebligat servis geçmişi)
  /// </remarks>
  async getServiceHistory(
    tenantId: string,
    caseId: string,
    caseDebtorId: string
  ): Promise<{
    id: string;
    fromStatus: ServiceStatus;
    toStatus: ServiceStatus;
    channel?: string;
    trackingNo?: string;
    actionDate?: string;
    returnReason?: string;
    note?: string;
    createdAt: string;
    createdBy?: string;
    caseDebtorLifecycleStatus?: CaseDebtorLifecycleStatus;
    caseDebtorLifecycleLabel?: string;
    // Address info (TK compliance)
    addressId?: string;
    addressType?: string;
    addressText?: string;
  }[]> {
    // Verify access
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, caseId, case: { tenantId } },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    const history = await this.prisma.serviceHistory.findMany({
      where: { caseDebtorId },
      orderBy: { createdAt: "desc" },
      take: 20,
    });

    return history.map((h) => ({
      id: h.id,
      fromStatus: (h.fromStatus || "UNKNOWN") as ServiceStatus,
      toStatus: h.toStatus as ServiceStatus,
      channel: h.channel || undefined,
      trackingNo: h.trackingNo || undefined,
      actionDate: h.actionDate?.toISOString(),
      returnReason: h.returnReason || undefined,
      note: h.note || undefined,
      createdAt: h.createdAt.toISOString(),
      createdBy: h.createdBy || undefined,
      caseDebtorLifecycleStatus: caseDebtor.lifecycleStatus as CaseDebtorLifecycleStatus,
      caseDebtorLifecycleLabel: caseDebtor.lifecycleStatus === "PASSIVE" ? "PASSIVE" : "ACTIVE",
      // Address info (TK compliance)
      addressId: h.addressId || undefined,
      addressType: h.addressType || undefined,
      addressText: h.addressText || undefined,
    }));
  }

  /**
   * Start a new service attempt (after RETURNED)
   * Resets status to READY and clears tracking info
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DebtorController.startNewServiceAttempt() → POST /case/:caseId/:caseDebtorId/service/retry (manuel yeni tebligat denemesi başlatma)
  /// </remarks>
  async startNewServiceAttempt(
    tenantId: string,
    caseId: string,
    caseDebtorId: string,
    userId: string,
    newAddressId?: string,
    given: AddressJustificationInput = {}
  ): Promise<DebtorDetailDTO> {
    await this.requireCaseDebtorLifecycleGuard().assertActiveByCaseDebtorId(
      tenantId,
      caseDebtorId,
      { expectedCaseId: caseId }
    );

    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, caseId, case: { tenantId } },
    });

    if (!caseDebtor) {
      throw new NotFoundException("Borçlu bulunamadı");
    }

    // Only allow from RETURNED or FAILED
    const assertRetryable = (status: ServiceStatus) => {
      if (!["RETURNED", "FAILED"].includes(status)) {
        throw new BadRequestException(
          "Yeni tebligat denemesi sadece iade veya başarısız durumdan başlatılabilir"
        );
      }
    };
    assertRetryable((caseDebtor.serviceStatus as ServiceStatus) || "NOT_STARTED");

    // Update with history
    await this.prisma.$transaction(async (tx) => {
      const currentStatus = await lockServiceStatus(tx, caseDebtorId);
      if (!currentStatus) throw new NotFoundException("Borçlu bulunamadı");
      assertRetryable(currentStatus); // araya giren teslim "hazır" yazımıyla silinmez

      // DEBTOR-IDOR-01 (I06): FK yalnız adresin VARLIĞINI garanti eder; sahiplik
      // burada, herhangi bir yazımdan ÖNCE ve aynı transaction içinde fail-closed
      // doğrulanır. Cross-tenant adres / aynı tenant'ta başka borçlunun adresi /
      // var olmayan id dışarıya AYNI hatayı üretir (varlık sızıntısı yok).
      if (newAddressId) {
        const ownedAddress = await tx.debtorAddress.findFirst({
          where: {
            id: newAddressId,
            debtorId: caseDebtor.debtorId,
            debtor: { tenantId },
          },
          select: { id: true, ...ADDRESS_ORIGIN_SELECT },
        });
        if (!ownedAddress) {
          throw new NotFoundException("Adres bulunamadı veya bu borçluya ait değil");
        }
        const foreign = justifyForeignAddress(ownedAddress, given);
        if (foreign) await this.audit.logInTransaction(tx, foreignSelectionAudit(tenantId, "CASE_DEBTOR", caseDebtorId, userId, foreign));
      }

      // Create history record
      await tx.serviceHistory.create({
        data: {
          caseDebtorId,
          fromStatus: currentStatus,
          toStatus: "READY",
          actionDate: new Date(),
          note: "Yeni tebligat denemesi başlatıldı",
          createdBy: userId,
        },
      });

      // Reset service fields
      await tx.caseDebtor.update({
        where: { id: caseDebtorId },
        data: {
          serviceStatus: "READY",
          trackingNo: null,
          sentAt: null,
          deliveredAt: null,
          returnedAt: null,
          returnReason: null,
          selectedAddressId: newAddressId || undefined,
          ...(newAddressId ? { selectedAddressSource: "USER" } : {}),
        },
      });
    });

    return this.getCaseDebtorDetail(tenantId, caseId, caseDebtorId, userId);
  }
}
