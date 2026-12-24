import { Transform } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Belgeli sahip ataması: tek hareket, tek müvekkil. Tutar, tarih ya da birden çok hareket alınmaz. */
export class AssignBalanceLedgerOwnerDto {
  @IsString()
  @IsNotEmpty()
  clientId: string;

  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;

  /** Dayanak belgenin başvurusu (evrak / dekont no, dosyadaki belge adı). */
  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  documentRef: string;

  /** Düzeltmede zorunlu: ekranda görülen güncel sahip kaydı. İlk atamada verilmez. */
  @IsOptional()
  @IsString()
  supersedesId?: string;
}
