import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/** Tek alan review kararı. */
export class ReviewFieldDto {
  @IsIn(['APPROVE', 'REJECT'])
  decision: 'APPROVE' | 'REJECT';

  @IsString()
  @IsOptional()
  @MaxLength(1000)
  note?: string;

  /**
   * F08 R03 PR-4 (§3.9): çağıranın ekranda gördüğü alan durumu. Verilirse sunucudaki durum bununla
   * eşleşmeli (ya da zaten istenen karar olmalı); değilse 409. Verilmezse yalnız eşzamanlı (kilit
   * beklerken değişen) zıt karar 409 olur.
   */
  @IsIn(['PENDING', 'APPROVED', 'REJECTED'])
  @IsOptional()
  expectedReviewStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
}

/** Toplu field review — YALNIZ aynı submission içindeki seçili alanlar (45-1). */
export class BulkReviewFieldsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  fieldIds: string[];

  @IsIn(['APPROVE', 'REJECT'])
  decision: 'APPROVE' | 'REJECT';

  @IsString()
  @IsOptional()
  @MaxLength(1000)
  note?: string;

  /** F08 R03 PR-4 (§3.9): seçili alanların çağıranca görülen ortak durumu (bkz. ReviewFieldDto). */
  @IsIn(['PENDING', 'APPROVED', 'REJECTED'])
  @IsOptional()
  expectedReviewStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
}

/** reject-submission / claim için opsiyonel not. */
export class ReviewTransitionDto {
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  note?: string;
}
