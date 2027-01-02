import {
  IsString,
  IsOptional,
  IsEnum,
  IsNumber,
  IsArray,
  IsBoolean,
  IsObject,
  ValidateNested,
  Min, MaxLength, ValidateIf } from 'class-validator';
import { Type } from "class-transformer";
import { IsIsoCalendarDay } from "../../../common/calendar-day.validator";
import type { DebtDesignation } from "../debt-designation";

// Tahsilat Türü
export enum CollectionType {
  CASH = "CASH",
  BANK_TRANSFER = "BANK_TRANSFER",
  CHECK = "CHECK",
  OTHER = "OTHER",
}

// Tahsilat Kanalı
export enum CollectionChannel {
  NAKIT = "NAKIT",
  BANKA = "BANKA",
  CEK = "CEK",
  SENET = "SENET",
  KREDI_KARTI = "KREDI_KARTI",
  ICRA_DAIRESI = "ICRA_DAIRESI",
  HACIZ = "HACIZ",
  DIGER = "DIGER",
}

// Tahsilat Kaynağı
export enum CollectionSource {
  MANUAL = "MANUAL",
  EXTERNAL_CASE = "EXTERNAL_CASE",
  THIRD_PARTY = "THIRD_PARTY",
  BANK_SEIZURE = "BANK_SEIZURE",
  SALARY_SEIZURE = "SALARY_SEIZURE",
  AUCTION = "AUCTION",
  SETTLEMENT = "SETTLEMENT",
  BANK_INTEGRATION = "BANK_INTEGRATION", // Banka entegrasyonu (otomatik eşleşen hareket); BANK_SEIZURE ≠ bu
}

// Tahsilat Durumu
export enum CollectionStatus {
  PENDING = "PENDING",
  CONFIRMED = "CONFIRMED",
  CANCELLED = "CANCELLED",
  REFUNDED = "REFUNDED",
}

// Mahsup Türü
export enum AllocationType {
  PRINCIPAL = "PRINCIPAL",
  INTEREST = "INTEREST",
  EXPENSE = "EXPENSE",
  FEE = "FEE",
  ATTORNEY_FEE = "ATTORNEY_FEE",
  PENALTY = "PENALTY",
  OTHER = "OTHER",
}

// Mahsup Kaydı DTO
export class AllocationDto {
  @IsEnum(AllocationType)
  allocationType: AllocationType;

  @IsNumber()
  @Min(0)
  amount: number;

  @IsOptional()
  @IsString()
  description?: string;
}

// Tahsilat Oluşturma DTO
export class CreateCollectionDto {
  @IsString()
  caseId: string;

  // RCV-P2-WS03-P03: guarded-edge retry için additive/non-breaking input.
  // Controller bu alanı authorization boundary'de tüketir; Collection command'a taşımaz.
  @IsOptional()
  @IsString()
  confirmationToken?: string;

  // İdempotency (P0-1 / S9) — ZORUNLU. Client, form/işlem başına STABİL bir key üretir
  //   (ör. crypto.randomUUID); double-click/retry aynı key'i taşır → tek tahsilat.
  //   Aynı key + aynı canonical semantic command → replay (mevcut tahsilat döner);
  //   aynı key + farklı semantic command → IDEMPOTENCY_SEMANTIC_CONFLICT.
  //   Nullable/eksik key ile create YAPILMAZ.
  @IsString()
  idempotencyKey: string;

  @IsOptional()
  @IsString()
  caseDebtorId?: string;

  @IsNumber()
  @Min(0.01)
  amount: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsEnum(CollectionType)
  type: CollectionType;

  @IsOptional()
  @IsEnum(CollectionChannel)
  channel?: CollectionChannel;

  @IsIsoCalendarDay('Tahsilat tarihi')
  date: string;

  @IsOptional()
  @IsIsoCalendarDay('Valör tarihi')
  valueDate?: string;

  @IsOptional()
  @IsEnum(CollectionSource)
  sourceType?: CollectionSource;

  @IsOptional()
  @IsString()
  sourceId?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  receiptNo?: string;

  @IsOptional()
  @IsString()
  bankName?: string;

  @IsOptional()
  @IsString()
  accountNo?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  // K3-L kaynak kimlikleri (borçlu kimliği DEĞİL): parayı gönderen / ödeyen adı ve ileten icra dairesi.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  payerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  forwardingOfficeName?: string;

  /** Soru 25-A: açıklamasında teminat geçen paranın teminat olmadığı kişi tarafından onaylandı */
  @IsOptional()
  @IsBoolean()
  confirmedNotSecurityDeposit?: boolean;

  /** S22-A (TBK 101): borçlunun bildirimiyle ya da makbuzla seçilen asıl alacak; içerik servis katmanında denetlenir */
  @IsOptional()
  @IsObject()
  debtDesignation?: DebtDesignation;

  // Otomatik mahsup yapılsın mı?
  @IsOptional()
  autoAllocate?: boolean;

  // Manuel mahsup
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AllocationDto)
  allocations?: AllocationDto[];
}

// Tahsilat Güncelleme DTO
export class UpdateCollectionDto {
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  amount?: number;

  @ValidateIf((_, value) => value !== undefined) // null, zorunlu günü boşaltmaz: 400
  @IsIsoCalendarDay('Tahsilat tarihi')
  date?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  receiptNo?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  /** Soru 25-A: yeni açıklamada teminat geçse de para teminat değildir */
  @IsOptional()
  @IsBoolean()
  confirmedNotSecurityDeposit?: boolean;
}

// Tahsilat İptal DTO
export class CancelCollectionDto {
  @IsString()
  cancelReason: string;
}

// Kapak Hesabı (Dosya Borç Özeti): tutarlar hesap motorundan, borç raporuyla aynı yerden okunur
export interface CoverCalculation {
  // Ana Alacak
  principalAmount: number;
  principalCurrency: string;
  
  // Faiz
  interestAmount: number | null;
  interestStartDate?: string;
  interestEndDate?: string;
  interestType?: string;
  
  // Masraflar
  expenseAmount: number | null;
  
  // Harçlar
  feeAmount: number | null;
  
  // Vekalet Ücreti
  attorneyFeeAmount: number | null;
  
  // Diğer
  otherAmount: number | null;
  
  // Toplam Alacak
  totalClaim: number | null;
  
  // Tahsilatlar
  totalCollected: number;
  /** K3-L: mahsubu BEKLETİLEN tahsilat — borçtan düşülmedi, totalCollected içinde DEĞİL */
  allocationHeldAmount: number;
  allocationHeldCount: number;
  /** Bekletilen tutarlar para birimi başına; bekleyen yoksa yazılmaz. */
  allocationHeldByCurrency?: Array<{ currency: string; amount: number }>;
  /** YR-4: kayıtlı mahsubun anapara / faiz ayrımı doğrulandı mı; hayırsa kırılım ve kalan borç null */
  allocationVerified: boolean;
  /** S52-A: alacak Türk Lirasına çevrildiyse kırılım TL borçtandır; yoksa dosyanın para birimindedir. */
  collectionDetailsCurrency?: string;
  /** Bu para birimindeki alacağın tamamı Türk Lirasına çevrildi; borç `otherCurrencies` içindeki TRY satırındadır. */
  debtConvertedToTry?: true;
  collectionDetails: null | {
    principal: number;
    interest: number;
    expense: number;
    fee: number;
    attorneyFee: number;
    other: number;
  };
  
  // Kalan Borç
  remainingDebt: number | null;

  /** Hesaplanamadıysa neden; faiz, masraf, toplam ve kalan tutarları null gelir. */
  unavailableReason?: string;
  /** Dosyanın öteki para birimlerindeki borçları (borç raporuyla aynı). */
  otherCurrencies: Array<{ currency: string; totalClaim: number | null; remainingDebt: number | null; reason?: string }>;
  
  // Hesaplama Tarihi
  calculationDate: string;
}

// Tahsilat Özeti
export interface CollectionSummary {
  currency: string | null;
  totalCollected: number;
  totalPending: number;
  totalCancelled: number;
  collectionCount: number;
  lastCollectionDate?: string;
  byChannel: Record<string, number>;
  bySource: Record<string, number>;
}
