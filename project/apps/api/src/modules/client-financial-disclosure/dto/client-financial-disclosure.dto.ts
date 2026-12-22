import { IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import {
  CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH,
  CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES,
} from '../client-financial-disclosure-publication.contract';

/** OFFICE_APPROVAL_PENDING -> OFFICE_APPROVED için mevcut approval request bağı. */
export class CompleteDisclosureOfficeApprovalDto {
  @IsString()
  @MinLength(1)
  approvalRequestId: string;
}

/** OFFICE_APPROVED -> CONTENT_APPROVAL_PENDING için renderer içeriğine bağlanacak alıcı. */
export class RequestDisclosureContentApprovalDto {
  @IsEmail()
  approvedRecipientEmail: string;

  @IsString()
  @IsOptional()
  approvedRecipientPortalUserId?: string;
}

/** PUBLISHED -> REVERSED için client-safe düzeltme gerekçesi. */
export class ReverseClientFinancialDisclosureDto {
  @IsString()
  @MinLength(1)
  correctionReason: string;
}

/**
 * F09 R03 PR-3 — gönderimi hiç sahiplenilmemiş sürümün gerekçeli iptali. Gerekçe zorunludur (yalnız boşluk
 * kabul edilmez) ve büro içidir; `expectedStatus` ekranın gördüğü durumdur, kayıtla tutmazsa işlem yapılmaz.
 * Kiracı ve kişi JWT'den gelir; gövdede taşınmaz.
 */
export class CancelClientFinancialDisclosureDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH)
  reason: string;

  @IsIn([...CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES])
  expectedStatus: string;
}

/** Only a client-safe reason is accepted; financial values, ownership and actor are server-derived. */
export class CreateClientFinancialDisclosureCorrectionDto {
  @IsString()
  @MinLength(1)
  correctionReason: string;
}

/** PUBLISHED -> SUPERSEDED için mevcut ve yeni versiyon bağı. */
export class SupersedeClientFinancialDisclosureDto {
  @IsString()
  @MinLength(1)
  supersedingVersionId: string;

  @IsString()
  @MinLength(1)
  correctionReason: string;
}
