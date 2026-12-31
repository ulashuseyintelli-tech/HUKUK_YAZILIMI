import { SecurityDepositBasis, SecurityDepositForm, SecurityDepositStatus } from '@prisma/client';
import { IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { IsIsoCalendarDay } from '../../common/calendar-day.validator';

export class CreateSecurityDepositDto {
  @IsIn(Object.values(SecurityDepositBasis)) basis: SecurityDepositBasis;
  @IsIn(Object.values(SecurityDepositForm)) form: SecurityDepositForm;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(9_999_999_999_999.99, { message: 'Tutar en çok 9.999.999.999.999,99 olabilir.' }) amount: number;
  @Matches(/^[A-Z]{3}$/) currency: string;
  @IsIsoCalendarDay('Teminatın yatırıldığı gün') depositedAt: string;
  @IsString() @IsNotEmpty() @MaxLength(200) depositorName: string;
  @IsString() @IsNotEmpty() @MaxLength(200) heldBy: string;
  @IsOptional() @IsString() @MaxLength(100) documentNo?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class CloseSecurityDepositDto {
  @IsIn([SecurityDepositStatus.RETURNED, SecurityDepositStatus.PAID_TO_CREDITOR, SecurityDepositStatus.CANCELLED])
  outcome: Exclude<SecurityDepositStatus, 'HELD'>;
  @IsIsoCalendarDay('Kapanış günü') closedAt: string;
  @IsString() @IsNotEmpty() @MaxLength(500) reason: string;
  /** Yalnız alacaklıya ödenen teminatta: paranın ayrıca yazılmış tahsilat kaydı */
  @IsOptional() @IsString() collectionId?: string;
}
