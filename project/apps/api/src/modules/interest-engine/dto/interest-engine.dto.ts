import { IsString, IsNumber, IsOptional, IsArray, IsEnum, IsBoolean, ValidateNested, IsDateString, IsIn, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { InterestTypeCode, RateSourceType, Currency } from '../types';

// Currency values for validation
const CURRENCY_VALUES: Currency[] = ['TRY', 'USD', 'EUR', 'GBP', 'CHF'];

// ============================================================================
// PRINCIPAL ITEM DTO
// ============================================================================

export class PrincipalItemDto {
  @IsString()
  id: string;

  @IsNumber()
  amount: number;

  @IsIn(CURRENCY_VALUES)
  currency: Currency;

  @IsDateString({ strict: true })
  startDate: string;

  @IsEnum(InterestTypeCode)
  interestType: InterestTypeCode;

  // E-G2a/Q2a: Sabit oran (YÜZDE, ör. 18 / 48 / 60) — COMMERCIAL_FIXED / CONTRACTUAL için.
  // Motor sınırında percentToRate ile 0-1'e çevrilir. NOT: bu DTO policy-validation yüzeyidir
  // (principalItems → policy-gate); hesaplayıcıya canlı wiring D-E assembler gate'inde (additive).
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(999.99)
  fixedRate?: number;

  @IsOptional()
  @IsNumber()
  dayCountBasis?: 365 | 360;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  ibrazTarihi?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  vadeTarihi?: string;
}

// ============================================================================
// PAYMENT DTO
// ============================================================================

export class PaymentDto {
  @IsString()
  id: string;

  @IsDateString({ strict: true })
  date: string;

  @IsNumber()
  amount: number;

  @IsIn(CURRENCY_VALUES)
  currency: Currency;

  @IsOptional()
  @IsString()
  source?: string;
}

// ============================================================================
// CALCULATION OPTIONS DTO
// ============================================================================

export class CalculationOptionsDto {
  @IsOptional()
  @IsBoolean()
  includeKarsilisizCekTazminati?: boolean;
}

// ============================================================================
// INTEREST CALCULATION REQUEST DTO
// ============================================================================

export class InterestCalculationRequestDto {
  @IsString()
  caseId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PrincipalItemDto)
  principalItems: PrincipalItemDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PaymentDto)
  payments?: PaymentDto[];

  @IsDateString({ strict: true })
  asOfDate: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CalculationOptionsDto)
  options?: CalculationOptionsDto;
}

// ============================================================================
// CREATE RATE DTO
// ============================================================================

export class CreateRateDto {
  @IsEnum(InterestTypeCode)
  interestType: InterestTypeCode;

  @IsDateString({ strict: true })
  validFrom: string;

  @IsOptional()
  @IsDateString({ strict: true })
  validTo?: string;

  @IsNumber()
  annualRate: number;

  @IsEnum(RateSourceType)
  source: RateSourceType;

  @IsOptional()
  @IsString()
  sourceRef?: string;
}

// ============================================================================
// QUERY PARAMS DTOs
// ============================================================================

export class GetRatesQueryDto {
  @IsEnum(InterestTypeCode)
  type: InterestTypeCode;

  @IsDateString({ strict: true })
  from: string;

  @IsDateString({ strict: true })
  to: string;
}

export class CalculateForCaseQueryDto {
  @IsDateString({ strict: true })
  asOfDate: string;
}
