import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Generic AccountingJournalEntry reversal request body. tenantId/actorUserId are always taken from JWT context. */
export class ReverseAccountingJournalEntryDto {
  @IsString()
  @MinLength(10, { message: 'Accounting journal reversal reason must be at least 10 characters.' })
  @MaxLength(2000, { message: 'Gerekçe en çok 2000 karakter olabilir.' })
  reason: string;

  /** Dayanak evrakın dosyası; satırlarda dosya varsa onlardan biri. */
  @trimmed
  @IsString()
  @MinLength(1, { message: 'Dayanak evrakın dosyası seçilmelidir.' })
  @MaxLength(200)
  caseId: string;

  /** Bu dosyada kayıtlı evrakın kimliği (owner kararı S16-A: belgesiz fiş yazılmaz). */
  @trimmed
  @IsString({ message: 'Dayanak evrak seçilmelidir.' })
  @MinLength(1, { message: 'Dayanak evrak seçilmelidir.' })
  @MaxLength(200)
  evidenceRef: string;
}