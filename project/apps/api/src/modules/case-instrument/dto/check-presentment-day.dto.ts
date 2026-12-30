import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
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
}
