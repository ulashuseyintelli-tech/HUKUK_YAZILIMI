import { IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import {
  CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH,
  CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH,
  CLIENT_FINANCIAL_DISCLOSURE_CANCELLABLE_STATUSES,
  CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSABLE_STATUSES,
} from '../client-financial-disclosure-publication.contract';

/**
 * OFFICE_APPROVAL_PENDING -> OFFICE_APPROVED.
 *
 * F09 R03 PR-4: `approvalRequestId` İSTEĞE BAĞLIDIR. Gönderilmezse talep, sürümün kendi kaydındaki bağdan sunucuda
 * çözülür (onaycı kimliği genel Onay Kutusu'ndan taşımak zorunda kalmaz). Gönderilirse boş olmayan dize olmalıdır
 * (`null` dahil başka her değer 400) ve bu sürüme ait olduğu serviste aynen doğrulanır.
 */
export class CompleteDisclosureOfficeApprovalDto {
  @ValidateIf((body: CompleteDisclosureOfficeApprovalDto) => body.approvalRequestId !== undefined)
  @IsString()
  @MinLength(1)
  approvalRequestId?: string;
}

/** OFFICE_APPROVED -> CONTENT_APPROVAL_PENDING için renderer içeriğine bağlanacak alıcı. */
export class RequestDisclosureContentApprovalDto {
  @IsEmail()
  approvedRecipientEmail: string;

  @IsString()
  @IsOptional()
  approvedRecipientPortalUserId?: string;
}

/** PUBLISHED -> REVERSED için client-safe gerekçe. Müvekkile gösterilir; üst sınır tek tanımdan gelir (F09 R03 PR-4, tercih 7). */
export class ReverseClientFinancialDisclosureDto {
  @IsString()
  @MinLength(1)
  @MaxLength(CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH)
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

/** F09 K1 — gönderimin gerekçeyle kapatılması. Gerekçe ve `expectedStatus` kuralları iptaldekiyle aynıdır. */
export class CloseClientFinancialDisclosureSendDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(CLIENT_FINANCIAL_DISCLOSURE_CANCEL_REASON_MAX_LENGTH)
  reason: string;

  @IsIn([...CLIENT_FINANCIAL_DISCLOSURE_SEND_CLOSABLE_STATUSES])
  expectedStatus: string;
}

/** Only a client-safe reason is accepted; financial values, ownership and actor are server-derived. */
export class CreateClientFinancialDisclosureCorrectionDto {
  @IsString()
  @MinLength(1)
  // Müvekkile gösterilir; üst sınır tek tanımdan gelir (F09 R03 PR-4, tercih 7).
  @MaxLength(CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH)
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
