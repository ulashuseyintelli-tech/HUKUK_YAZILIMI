import { IsBoolean, IsEnum, ValidateIf } from 'class-validator';
import { LawyerRank } from '@prisma/client';

// Only explicit, independently authorized choices survive reactivation. No account fields.
export class ReactivateLawyerDto {
  @ValidateIf((_, value) => value !== undefined) @IsEnum(LawyerRank) lawyerRank?: LawyerRank;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() canApproveOfficeActions?: boolean;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() canModifyOtherPermissions?: boolean;
  @ValidateIf((_, value) => value !== undefined) @IsBoolean() canBeResponsible?: boolean;
}
