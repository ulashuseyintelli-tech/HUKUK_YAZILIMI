import { CommissionBasis } from '../commission-basis';
import {
  IsString,
  IsOptional,
  IsInt,
  IsNumber,
  Min,
  IsEnum,
  IsBoolean,
  IsIn,
  IsArray,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { InterestTypeCode } from '@prisma/client';
import type { ClaimSummaryCurrencyStatus, ClaimSummaryTotals } from '../claim-summary-currency';
import { AttorneyFeeBasis } from '../attorney-fee-basis';
import { CLAIM_RATE_KINDS, type ClaimRateKind } from '../../interest-engine/calc-prep/claim-rate-records';
import { CONTRACT_RATE_KINDS, INTEREST_CHOICES, type ContractRateKind, type InterestChoiceCode } from '../../interest-engine/calc-prep/interest-choice';
import { TTK1530_BASES, TTK1530_SUBJECTS } from '../../interest-engine/calc-prep/ttk1530-terms';
import { IsIsoCalendarDay } from '../../../common/calendar-day.validator';
import { IsKurusAmount } from '../claim-amount.validator';
import { IsClaimDescription, IsClaimDescriptionLength } from '../claim-description.validator';

export { AttorneyFeeBasis };

// Alacak Kalemi Türü
export enum ClaimItemType {
  PRINCIPAL = 'PRINCIPAL',
  INTEREST = 'INTEREST',
  PRE_INTEREST = 'PRE_INTEREST',
  POST_INTEREST = 'POST_INTEREST',
  EXPENSE = 'EXPENSE',
  FEE = 'FEE',
  ATTORNEY_FEE = 'ATTORNEY_FEE',
  PENALTY = 'PENALTY',
  CHECK_PENALTY = 'CHECK_PENALTY',
  CONTRACTUAL_PENALTY = 'CONTRACTUAL_PENALTY',
  TAX_KDV = 'TAX_KDV',
  TAX_BSMV = 'TAX_BSMV',
  TAX_KKDF = 'TAX_KKDF',
  OTHER = 'OTHER',
  // İlamda hükmedilen yargılama gideri (masraf sınıfı; tebligat masrafından ayrı).
  YARGILAMA_GIDERI = 'YARGILAMA_GIDERI',
}

// Kaynak Belge Türü
export enum DocumentSourceType {
  FATURA = 'FATURA',
  CEK = 'CEK',
  SENET = 'SENET',
  KIRA = 'KIRA',
  SOZLESME = 'SOZLESME',
  ILAM = 'ILAM',
  KARAR = 'KARAR',
  BORC_SENEDI = 'BORC_SENEDI',
  KREDI = 'KREDI',
  DIGER = 'DIGER',
}

// Faiz Türü — Prisma InterestType enum'uyla (schema.prisma) birebir eşleşir (6 değer);
// OZEL Prisma üyesi değildir, yalnız interest-type-bridge.ts'nin STRING_ONLY_ALIASES
// köprüsüyle (OZEL→CONTRACTUAL) desteklenir.
export enum InterestType {
  YASAL = 'YASAL',
  SABIT = 'SABIT',
  AVANS = 'AVANS',
  TEMERRUT = 'TEMERRUT',
  TICARI = 'TICARI',
  OZEL = 'OZEL',
}

// Alacak Kalemi Durumu
export enum ClaimItemStatus {
  ACTIVE = 'ACTIVE',
  COLLECTED = 'COLLECTED',
  WAIVED = 'WAIVED',
  CANCELLED = 'CANCELLED',
}

// TBK100 Interest Accrual Contract v1 — "faiz bilgisi eksik" (UNKNOWN) ile "bilinçli faizsiz"
// (NO_INTEREST) hukuken aynı şey değildir.
export enum InterestAccrualStatus {
  ACCRUES = 'ACCRUES',
  NO_INTEREST = 'NO_INTEREST',
  UNKNOWN = 'UNKNOWN',
}

// TBK100 Interest Accrual Contract v1 — yalnız ACCRUES ise zorunlu. ENFORCEMENT_PROCEEDING_DATE
// istisnası: interestStartDate motor tarafında Case.caseDate'ten mekanik çözülür.
export enum InterestStartDateProvenance {
  DOCUMENT_DUE_DATE = 'DOCUMENT_DUE_DATE',
  CONTRACTUAL_DUE_DATE = 'CONTRACTUAL_DUE_DATE',
  DEFAULT_NOTICE_DATE = 'DEFAULT_NOTICE_DATE',
  JUDGMENT_DATE = 'JUDGMENT_DATE',
  JUDGMENT_FINALIZATION_DATE = 'JUDGMENT_FINALIZATION_DATE',
  ENFORCEMENT_PROCEEDING_DATE = 'ENFORCEMENT_PROCEEDING_DATE',
  MANUAL_LAWYER_CONFIRMED = 'MANUAL_LAWYER_CONFIRMED',
}


// Alacak Kalemi Oluşturma DTO
export class CreateClaimItemDto {
  @IsString()
  caseId: string;

  @IsEnum(ClaimItemType)
  itemType: ClaimItemType;

  @IsKurusAmount()
  @IsNumber()
  amount: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsString()
  sourceDocumentId?: string;

  @IsOptional()
  @IsEnum(DocumentSourceType)
  sourceDocumentType?: DocumentSourceType;

  @IsOptional()
  @IsEnum(InterestType)
  interestType?: InterestType;

  @IsOptional()
  @IsEnum(InterestTypeCode)
  interestTypeCode?: InterestTypeCode | null;

  @IsOptional()
  @IsNumber()
  interestRate?: number | null;

  @IsOptional()
  @IsIsoCalendarDay()
  interestStartDate?: string;

  @IsOptional()
  @IsIsoCalendarDay()
  interestEndDate?: string;

  @IsOptional()
  @IsIsoCalendarDay()
  dueDate?: string;

  @IsOptional()
  @IsIsoCalendarDay()
  issueDate?: string;

  @IsOptional()
  @IsEnum(InterestAccrualStatus)
  interestAccrualStatus?: InterestAccrualStatus;

  @IsOptional()
  @IsEnum(InterestStartDateProvenance)
  interestStartDateProvenance?: InterestStartDateProvenance;

  // Vekâlet ücretinin hukuki kaynağı (owner K1). Yalnız ATTORNEY_FEE; verilmezse NULL (= bilinmiyor).
  @IsOptional()
  @IsEnum(AttorneyFeeBasis)
  attorneyFeeBasis?: AttorneyFeeBasis | null;

  // Komisyonun hukuki dayanağı (S25). Yalnız EXPENSE; NULL = bilinmiyor. Değişikliği onaya gider.
  @IsOptional()
  @IsEnum(CommissionBasis)
  commissionBasis?: CommissionBasis | null;

  @IsOptional()
  @IsString()
  noInterestReason?: string;

  @IsClaimDescription()
  @IsClaimDescriptionLength()
  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  referenceNo?: string;

  @IsOptional()
  @IsBoolean()
  isAllDebtorsLiable?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  liableDebtorIds?: string[];

  @IsOptional()
  @IsNumber()
  sortOrder?: number;
}

// Oran çizelgesi satırı (kurallar: interest-engine/calc-prep/claim-rate-records.ts)
export class ClaimRateRowDto {
  @IsIn(CLAIM_RATE_KINDS)
  kind: ClaimRateKind;

  @IsIsoCalendarDay()
  validFrom: string;

  @IsOptional()
  @IsIsoCalendarDay()
  validTo?: string | null;

  /** Yıllık yüzde: 24 = %24 */
  @IsNumber()
  annualRatePercent: number;

  @IsString()
  sourceReference: string;
}

// Farklı para birimindeki ödemenin ödeme günü kuru
export class PaymentConversionDto {
  @IsString()
  paymentId: string;

  @IsString()
  paymentCurrency: string;

  @IsIsoCalendarDay()
  rateDate: string;

  /** Yabancı paranın bir biriminin TL karşılığı. */
  @IsNumber()
  rate: number;

  @IsString()
  sourceReference: string;
}

// TTK m.1530 geç ödeme faizinin koşulları (kural: interest-engine/calc-prep/ttk1530-terms.ts)
export class Ttk1530TermsDto {
  @IsBoolean()
  commercialEnterprises: boolean;

  @IsBoolean()
  creditorPerformed: boolean;

  @IsIn(TTK1530_SUBJECTS)
  subject: (typeof TTK1530_SUBJECTS)[number];

  @IsIn(TTK1530_BASES)
  basis: (typeof TTK1530_BASES)[number];

  @IsIsoCalendarDay()
  basisDate: string;

  @IsString()
  sourceReference: string;

  /** Yalnız ODEME_SURESI: sürenin sayıldığı fatura, teslim ya da kabul günü (TTK m.1530/5). */
  @IsOptional()
  @IsIsoCalendarDay()
  termCountedFrom?: string;

  @IsOptional()
  @IsBoolean()
  longerTermConfirmed?: boolean;
}

// İki faiz hesabı arasındaki gerekçeli seçim (S23). Tür / oran alanlarını sunucu türetir; istemci tutar gönderemez.
export class InterestChoiceDto {
  @IsIn(INTEREST_CHOICES)
  chosen: InterestChoiceCode;

  @IsString()
  reason: string;

  @IsString()
  sourceReference: string;

  /** Yalnız TBK sınırında: iş iki tarafın da ticari işletmesiyle ilgili mi. */
  @IsOptional()
  @IsBoolean()
  bothMerchants?: boolean;

  /** Yalnız kalemin tek oranı varsa: bu oran akdi faiz mi temerrüt faizi mi. */
  @IsOptional()
  @IsIn(CONTRACT_RATE_KINDS)
  rateKind?: ContractRateKind;

  /** Yeniden seçimde avukatın sözleşmeden bildirdiği asıl oran (yüzde; kalemin tek oranı varsa). */
  @IsOptional()
  @IsNumber()
  contractRatePercent?: number;

  /** Yeniden seçimde sözleşmedeki çizelge: karşılaştırmanın `rateSchedules` listesindeki sırası (0 = kalemdeki). */
  @IsOptional()
  @IsInt()
  @Min(0)
  contractRateScheduleIndex?: number;
}

// Alacak Kalemi Güncelleme DTO
export class UpdateClaimItemDto {
  @IsOptional()
  @IsEnum(ClaimItemType)
  itemType?: ClaimItemType;

  @IsOptional()
  @IsKurusAmount()
  @IsNumber()
  amount?: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsEnum(InterestType)
  interestType?: InterestType | null;

  @IsOptional()
  @IsEnum(InterestTypeCode)
  interestTypeCode?: InterestTypeCode | null;

  @IsOptional()
  @IsNumber()
  interestRate?: number | null;

  @IsOptional()
  @IsIsoCalendarDay()
  interestStartDate?: string | null;

  @IsOptional()
  @IsIsoCalendarDay()
  interestEndDate?: string | null;

  // `null` vadeyi boşaltır (onaydan geçer); aylık nafaka kaleminde reddedilir.
  @IsOptional()
  @IsIsoCalendarDay()
  dueDate?: string | null;

  @IsOptional()
  @IsEnum(InterestAccrualStatus)
  interestAccrualStatus?: InterestAccrualStatus;

  @IsOptional()
  @IsEnum(InterestStartDateProvenance)
  interestStartDateProvenance?: InterestStartDateProvenance | null;

  // Vekâlet ücretinin hukuki kaynağı (owner K1). Yüksek etkili alan: kullanıcı yolunda onaya gider.
  // `null` açıkça gönderilirse değer "bilinmiyor"a döner (o da onaydan geçer).
  @IsOptional()
  @IsEnum(AttorneyFeeBasis)
  attorneyFeeBasis?: AttorneyFeeBasis | null;

  // Komisyonun hukuki dayanağı (S25). Yalnız EXPENSE; NULL = bilinmiyor. Değişikliği onaya gider.
  @IsOptional()
  @IsEnum(CommissionBasis)
  commissionBasis?: CommissionBasis | null;

  // Kaynağı yazılı oran çizelgesi; gönderilen liste kayıtlı çizelgenin yerine geçer, boş liste kaldırır. Onaya gider.
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ClaimRateRowDto)
  interestRateSchedule?: ClaimRateRowDto[];

  // Alacaktan farklı para birimindeki ödemenin ödeme günü kuru; aynı kurallar.
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PaymentConversionDto)
  paymentConversions?: PaymentConversionDto[];

  // TTK m.1530 koşul kaydı; `null` kaydı kaldırır. Onaya gider.
  @IsOptional()
  @ValidateNested()
  @Type(() => Ttk1530TermsDto)
  ttk1530Terms?: Ttk1530TermsDto | null;

  // İki faiz hesabı arasındaki gerekçeli seçim; tek başına gönderilir. Onaya gider.
  @IsOptional()
  @ValidateNested()
  @Type(() => InterestChoiceDto)
  interestChoice?: InterestChoiceDto;

  // İlam fer'isine yasal faizden başka tür yazan hüküm fıkrası; boş metin kaydı kaldırır. Onaya gider.
  @IsOptional()
  @IsString()
  judgmentInterestSource?: string;

  // Masraf / yan alacağın borca girdiği gün ve dayanağı; ikisi birlikte gönderilir (kural: claim-item-fee-day.ts).
  @IsOptional()
  @IsIsoCalendarDay()
  issueDate?: string;

  @IsOptional()
  @IsString()
  issueDateSource?: string;

  @IsOptional()
  @IsString()
  noInterestReason?: string;

  @IsClaimDescriptionLength()
  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  referenceNo?: string;

  @IsOptional()
  @IsBoolean()
  isAllDebtorsLiable?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  liableDebtorIds?: string[];

  @IsOptional()
  @IsEnum(ClaimItemStatus)
  status?: ClaimItemStatus;

  @IsOptional()
  @IsNumber()
  sortOrder?: number;
}


// Evraktan Otomatik Alacak Kalemi Oluşturma DTO
export class AutoGenerateClaimItemsDto {
  @IsString()
  caseId: string;

  @IsString()
  documentId: string;

  @IsEnum(DocumentSourceType)
  documentType: DocumentSourceType;

  // OCR'dan gelen veriler
  @IsOptional()
  @IsNumber()
  totalAmount?: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsIsoCalendarDay()
  dueDate?: string;

  @IsOptional()
  @IsIsoCalendarDay()
  issueDate?: string;

  @IsOptional()
  @IsString()
  referenceNo?: string;

  @IsOptional()
  @IsNumber()
  kdvAmount?: number;

  @IsOptional()
  @IsNumber()
  checkPenaltyRate?: number; // Çek tazminatı oranı (%10 veya %20)

  // K3 çek formation akışı (bayrak açıkken; aksi hâlde yok sayılmaz, uç FORMATION_CONTEXT_REQUIRED döner)
  @IsOptional()
  @IsString()
  idempotencyKey?: string;

  /** Çek kaydı (CaseInstrument) kimliği; verilmezse documentId çek kaydı kimliği sayılır. */
  @IsOptional()
  @IsString()
  caseInstrumentId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  liableDebtorIds?: string[];
}

// Faiz Hesaplama DTO
export class CalculateInterestDto {
  @IsNumber()
  principalAmount: number;

  @IsEnum(InterestType)
  interestType: InterestType;

  @IsIsoCalendarDay()
  startDate: string;

  @IsOptional()
  @IsIsoCalendarDay()
  endDate?: string;

  @IsOptional()
  @IsNumber()
  customRate?: number; // Özel faiz oranı

  @IsOptional()
  @IsString()
  currency?: string;
}

// Alacak Özeti Sonucu
export interface ClaimSummary {
  caseId: string;
  currency: string;
  items: {
    type: ClaimItemType;
    label: string;
    amount: number;
    count: number;
  }[];
  totals: ClaimSummaryTotals;
  calculationDate: string;
  /**
   * `currency` + `totals` + `items[].amount` etkin kalemleri para birimine bakmadan toplar. Bu blok o tek toplamların
   * geçerli tek tutar olup olmadığını ve para birimi bazında toplamları bildirir (tutar çevrilmez).
   */
  paraBirimiDurumu: ClaimSummaryCurrencyStatus;
}

// Faiz Hesaplama Sonucu
export interface InterestCalculationResult {
  principalAmount: number;
  interestType: string;
  rate: number;
  startDate: string;
  endDate: string;
  days: number;
  calculatedInterest: number;
  currency: string;
}

// K3-L Faz 2b — TASLAK çek tazminatı önizlemesi (salt hesap; yazma/onay YOK)
export class CekFormationPreviewInstrumentDto {
  @IsNumber()
  amount: number;

  @IsString()
  currency: string;

  @IsOptional()
  @IsBoolean()
  isBounced?: boolean;

  @IsOptional()
  @IsIsoCalendarDay()
  bounceDate?: string;
}

export class CekFormationPreviewDebtorDto {
  // Dosya henüz yokken istemcinin borçlu kimliği (Debtor.id kullanılır → açılıştaki sunucu hash'iyle aynı girdi)
  @IsString()
  tempId: string;

  @IsString()
  role: string;

  @IsOptional()
  @IsString()
  avalForTempId?: string;

  @IsOptional()
  @IsBoolean()
  pursued?: boolean;
}

export class CekFormationPreviewDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CekFormationPreviewInstrumentDto)
  instruments: CekFormationPreviewInstrumentDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CekFormationPreviewDebtorDto)
  debtors: CekFormationPreviewDebtorDto[];
}
