import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class DecideOwnerConfirmationDto {
  @IsString()
  @MaxLength(100)
  subject: string;

  /** Ekranda görülen içeriğin özeti */
  @Matches(/^[0-9a-f]{64}$/)
  contentHash: string;

  @IsIn(['CONFIRMED', 'REJECTED'])
  decision: 'CONFIRMED' | 'REJECTED';

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
