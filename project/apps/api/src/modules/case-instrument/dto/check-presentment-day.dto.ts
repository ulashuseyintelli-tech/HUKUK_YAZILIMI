import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';

/** Çekin ibraz günü ve dayanağı. Gün boş gönderilemez: kayıtlı gün bu yoldan silinmez, düzeltilir. */
export class CheckPresentmentDayDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'İbraz gününü yazın.' })
  presentmentDate: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'İbraz gününün dayanağını yazın.' })
  @MinLength(3, { message: 'İbraz gününün dayanağını yazın (ör. çekin arkasındaki banka şerhi).' })
  @MaxLength(300, { message: 'Dayanak en çok 300 karakter olabilir.' })
  sourceReference: string;

  /** S32: yazılmış günün DEĞİŞİKLİĞİNDE zorunlu (servis denetler); ilk yazımda ve aynı güne dayanak eklemede istenmez. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Değişikliğin gerekçesini yazın.' })
  @MinLength(5, { message: 'Değişikliğin gerekçesini en az beş karakterle yazın.' })
  @MaxLength(500, { message: 'Gerekçe en çok 500 karakter olabilir.' })
  changeReason?: string;
}
