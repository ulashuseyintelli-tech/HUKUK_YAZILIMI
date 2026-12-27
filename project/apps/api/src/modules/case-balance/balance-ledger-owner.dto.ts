import { Transform } from 'class-transformer';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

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

  /** Dayanak evrak: bu dosyada kayıtlı evrakın kimliği; serbest metin kabul edilmez (R06b S13). */
  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  documentRef: string;

  /** Düzeltmede zorunlu: ekranda görülen güncel sahip kaydı. İlk atamada verilmez. */
  @IsOptional()
  @IsString()
  supersedesId?: string;

  /** Yalnız alacaklısı yazılmamış eski mahsupta zorunlu: dağıtım kaydının ayrıca incelendiği beyanı. */
  @IsOptional()
  @IsBoolean()
  offsetReviewed?: boolean;

  /** Yalnız ayrılmış müvekkilde zorunlu: evrakta müvekkilin adı yazıyor mu (soru 12-A)? */
  @IsOptional()
  @IsBoolean()
  clientNamedInDocument?: boolean;

  /** Evrakta ad yoksa zorunlu: farklı ikinci evrak. */
  @trimmed
  @IsOptional()
  @IsString()
  @MaxLength(200)
  supportingDocumentRef?: string;
}
