import { IsEnum, IsOptional, IsString, IsDateString, MinLength } from 'class-validator';
import {
  ClientApprovalChannel,
  ClientApprovalDecision,
  ClientApprovalSubjectType,
} from '@prisma/client';
import { IsIsoCalendarDayAsWritten } from '../../../common/calendar-day.validator';

/**
 * Müvekkil onay talebi oluşturma DTO'su (status=DRAFT).
 * subjectId POLİMORFİK: FK yok. subjectType=EXPENSE_REQUEST ise talep aynı dosya + müvekkilde bulunmalıdır (yoksa 404)
 * ve subjectLabel YOK SAYILIR: etiketi sunucu talepten üretir (F08 EK-3). Öteki konularda çağıranın etiketi saklanır.
 */
export class CreateClientApprovalRequestDto {
  @IsString()
  @MinLength(1)
  clientId: string;

  @IsEnum(ClientApprovalSubjectType)
  subjectType: ClientApprovalSubjectType;

  @IsString()
  @IsOptional()
  subjectId?: string;

  @IsString()
  @IsOptional()
  subjectLabel?: string;

  @IsString()
  @IsOptional()
  title?: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsEnum(ClientApprovalChannel)
  @IsOptional()
  channel?: ClientApprovalChannel;

  @IsIsoCalendarDayAsWritten() @IsDateString()
  @IsOptional()
  expiresAt?: string;
}

/** SENT → APPROVED/REJECTED kararı. */
export class DecisionClientApprovalDto {
  @IsEnum(ClientApprovalDecision)
  decision: ClientApprovalDecision;

  @IsString()
  @IsOptional()
  note?: string;
}

/** send / cancel / expire için ortak gövde — yalnız opsiyonel not. */
export class TransitionClientApprovalDto {
  @IsString()
  @IsOptional()
  note?: string;
}
