import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** S33 (A): sahibi bekleyen giderin aktarımı. Tutar, para birimi ve tarih kayıttan alınır; burada yazılamaz. */
export class TransferUnownedExpenseDto {
  @IsIn(['CLIENT', 'OFFICE'], { message: 'Giderin müvekkile mi büroya mı aktarılacağını seçin' })
  target: 'CLIENT' | 'OFFICE';

  /** Müvekkile aktarımda zorunlu: dosyaya bugün bağlı alacaklı. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  clientId?: string;

  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;

  /** Giderin sahibini gösteren, bu dosyada kayıtlı evrakın kimliği. */
  @trimmed
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  documentRef: string;
}
