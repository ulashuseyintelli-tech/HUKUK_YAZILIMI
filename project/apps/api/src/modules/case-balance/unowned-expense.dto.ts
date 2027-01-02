import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';
import { MONEY_TEXT } from './advance-correction.dto';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Soru 14 (A): müvekkili kalmamış dosyanın gideri. */
export class RecordUnownedExpenseDto {
  @trimmed
  @Matches(MONEY_TEXT, { message: 'Tutar en çok iki ondalıklı, artı bir sayı olmalıdır' })
  amount: string;

  @IsIn(['TRY', 'USD', 'EUR', 'GBP'], { message: 'Para birimi TRY, USD, EUR ya da GBP olmalıdır' })
  currency: string;

  /** Belgedeki gün (YYYY-AA-GG). */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Gider tarihi geçerli bir gün olmalıdır' })
  expenseDate: string;

  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  description: string;

  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;

  /** Bu dosyada kayıtlı evrakın kimliği. */
  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  documentRef: string;
}
