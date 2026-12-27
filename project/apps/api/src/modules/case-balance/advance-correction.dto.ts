import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
/** Tutar metindir: kuruş yuvarlanmadan karşılaştırılır. */
export const MONEY_TEXT = /^\d{1,13}(\.\d{1,2})?$/;
const AMOUNT_MESSAGE = 'Tutar en çok iki ondalıklı, artı bir sayı olmalıdır';

/** Soru 64 (A): açıklanamayan farkın belgeli düzeltmesi. Tutar, müvekkilin avansından düşülecek eksi farktır (artı sayı yazılır). */
export class RecordBalanceDifferenceDto {
  @IsString()
  @IsNotEmpty()
  clientId: string;

  @trimmed
  @Matches(MONEY_TEXT, { message: AMOUNT_MESSAGE })
  amount: string;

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
