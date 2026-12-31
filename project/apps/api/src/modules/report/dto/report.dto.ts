import { IsString, IsOptional, IsDateString, IsEnum, IsArray } from "class-validator";

// Rapor Türleri
export enum ReportType {
  CASE_DEBT = "CASE_DEBT",           // Dosya borç raporu
  INTEREST = "INTEREST",              // Faiz raporu
  COLLECTION_HISTORY = "COLLECTION_HISTORY", // Tahsilat geçmişi
  DEBTOR_SUMMARY = "DEBTOR_SUMMARY",  // Borçlu özeti
  CASE_SUMMARY = "CASE_SUMMARY",      // Dosya özeti
  EXPENSE_REPORT = "EXPENSE_REPORT",  // Masraf raporu
}

// Rapor Formatı
export enum ReportFormat {
  JSON = "JSON",
  PDF = "PDF",
  EXCEL = "EXCEL",
}

// Dosya Borç Raporu İsteği
export class CaseDebtReportDto {
  @IsString()
  caseId: string;

  @IsOptional()
  @IsDateString()
  calculationDate?: string;

  @IsOptional()
  @IsEnum(ReportFormat)
  format?: ReportFormat;
}

// Faiz Raporu İsteği
export class InterestReportDto {
  @IsString()
  caseId: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsEnum(ReportFormat)
  format?: ReportFormat;
}

// Tahsilat Geçmişi Raporu İsteği
export class CollectionHistoryReportDto {
  @IsOptional()
  @IsString()
  caseId?: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  channels?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  statuses?: string[];

  @IsOptional()
  @IsEnum(ReportFormat)
  format?: ReportFormat;
}

// Genel Rapor Filtresi
export class ReportFilterDto {
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsString()
  caseId?: string;

  @IsOptional()
  @IsString()
  debtorId?: string;

  @IsOptional()
  @IsString()
  clientId?: string;
}

// ==================== RAPOR SONUÇLARI ====================

// Dosya Borç Raporu Sonucu
export interface CaseDebtReportResult {
  caseInfo: {
    id: string;
    fileNumber: string;
    executionFileNumber?: string;
    clientName: string;
    status: string;
    openDate: string;
  };
  debtors: {
    id: string;
    caseDebtorId: string;
    name: string;
    tcNo?: string;
    role: string;
    lifecycleStatus: "ACTIVE" | "PASSIVE";
    lifecycleLabel: string;
  }[];
  claimDetails: {
    /** null: hesaplanamadı (0 DEĞİL). */
    principalAmount: number | null;
    currency: string;
    /** Hesap motorunun faizi; hesaplanamadıysa null (0 DEĞİL) ve neden `interestUnavailableReason`'dadır. */
    interestAmount: number | null;
    interestUnavailableReason?: string;
    /** false: tutar doğrulanmamış oranla hesaplandı; ekran uyarır (soru 56-A). */
    interestVerified: boolean;
    /** Bütün para birimlerindeki faiz dönemleri doğrulanmış oran satırına mı dayanıyor? Yalnız ekran uyarısı; belge kapısı değildir. */
    interestRatesVerified: boolean;
    /** Tutar ve güne göre ağırlıklı yıllık yüzde. */
    interestRate?: number;
    /** Dönemlerin farklı yıllık yüzdeleri, dönem sırasıyla; birden çoksa `interestRate` yalnız ortalamadır. */
    interestRates: number[];
    interestType?: string;
    interestStartDate?: string;
    interestEndDate: string;
    /** Masraf ve yan alacaklar hesap motorundan; hesaplanamadıysa null (0 DEĞİL). */
    expenseAmount: number | null;
    feeAmount: number | null;
    attorneyFeeAmount: number | null;
    /** Çek tazminatı ve öteki yan alacaklar. */
    otherAmount: number | null;
    totalClaim: number | null;
  };
  collectionDetails: {
    totalCollected: number;
    collectionCount: number;
    /** YR-4: kayıtlı mahsubun anapara / faiz ayrımı doğrulandı mı; hayırsa kırılım ve bütün kalan tutarlar null */
    allocationVerified: boolean;
    byType: Record<string, number> | null;
    /** S52-A: `byType` dosyanın para biriminde değilse (alacak Türk Lirasına çevrildiyse) onun para birimi. */
    byTypeCurrency?: string;
    lastCollectionDate?: string;
    /** K3-L: mahsubu BEKLETİLEN tahsilat — borçtan düşülmedi, totalCollected / collectionCount içinde DEĞİL */
    allocationHeldAmount: number;
    allocationHeldCount: number;
  };
  balance: {
    remainingDebt: number | null;
    remainingPrincipal: number | null;
    remainingInterest: number | null;
    remainingExpense: number | null;
    remainingFee: number | null;
    remainingAttorneyFee: number | null;
    remainingOther: number | null;
  };
  /** Raporun para birimi dışındaki borçlar; yukarıdaki toplamlara dahil DEĞİLDİR. */
  otherCurrencies: { currency: string; totalClaim: number | null; remainingDebt: number | null; totalCollected: number; reason?: string }[];
  calculationDate: string;
  generatedAt: string;
}

// Faiz Raporu Sonucu
export interface InterestReportResult {
  caseInfo: {
    id: string;
    fileNumber: string;
    /** null: hesaplanamadı (0 DEĞİL). */
    principalAmount: number | null;
    currency: string;
  };
  interestDetails: {
    /** Motorun faiz türü kodu; aynı günde farklı oranlar işliyorsa KARMA, faiz istenmiyorsa NO_INTEREST, hesaplanamadıysa null. */
    type: string | null;
    /** Tutar ve güne göre ağırlıklı yıllık yüzde. */
    rate: number | null;
    startDate: string;
    endDate: string;
    days: number;
    /** Hesaplanamadıysa null (0 DEĞİL); neden `unavailableReason`'dadır. */
    calculatedAmount: number | null;
    /** `calculatedAmount` içindeki, kayıttan gelen takip öncesi faiz; dönem satırlarında yoktur. */
    recordedInterest: number | null;
    unavailableReason?: string;
    /** false: tutar doğrulanmamış oranla hesaplandı; ekran uyarır (soru 56-A). */
    interestVerified: boolean;
  };
  /** Oranın ya da matrahın değiştiği dönemler (bitiş günü hariç). */
  periods: {
    startDate: string;
    endDate: string;
    days: number;
    rate: number;
    principal: number;
    interest: number;
  }[];
  dailyBreakdown?: {
    date: string;
    principal: number;
    rate: number;
    dailyInterest: number;
    cumulativeInterest: number;
  }[];
  summary: {
    totalDays: number;
    averageRate: number | null;
    totalInterest: number | null;
  };
  generatedAt: string;
}

// Tahsilat Geçmişi Raporu Sonucu
export interface CollectionHistoryReportResult {
  currency: string | null;
  summary: {
    totalCollected: number;
    totalPending: number;
    totalCancelled: number;
    collectionCount: number;
    averageAmount: number;
  };
  byChannel: {
    channel: string;
    count: number;
    total: number;
    percentage: number;
  }[];
  bySource: {
    source: string;
    count: number;
    total: number;
    percentage: number;
  }[];
  byMonth: {
    month: string;
    count: number;
    total: number;
  }[];
  collections: {
    id: string;
    date: string;
    amount: number;
    currency: string;
    channel: string;
    source?: string;
    status: string;
    caseFileNumber?: string;
    caseDebtorId?: string;
    caseDebtorLifecycleStatus?: "ACTIVE" | "PASSIVE";
    caseDebtorLifecycleLabel?: string;
    description?: string;
  }[];
  generatedAt: string;
}

// Dashboard Özet Raporu
export interface DashboardSummaryResult {
  cases: {
    total: number;
    active: number;
    closed: number;
    newThisMonth: number;
  };
  collections: {
    totalThisMonth: number;
    totalThisYear: number;
    pendingAmount: number;
    collectionRate: number;
  };
  debtors: {
    total: number;
    withActiveCase: number;
  };
  upcomingDeadlines: {
    id: string;
    caseFileNumber: string;
    type: string;
    date: string;
    description: string;
  }[];
  recentActivity: {
    type: string;
    description: string;
    date: string;
    caseId?: string;
  }[];
}
