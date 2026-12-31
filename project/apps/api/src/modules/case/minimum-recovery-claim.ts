/**
 * TTK m.1530/7 asgari giderim tutarı: faiz değildir; TTK 1530 koşulları kayıtlı alacağa bağlı, sabit tutarlı ayrı kalem olur.
 * Tutar istemciden alınmaz, büronun onayladığı resmî ilandan okunur. Aynı alacak için ikinci kez istenmez. SAF.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.requestMinimumRecovery() → POST /cases/:id/dues/minimum-recovery (onay talebi)
 * - CaseService.assertSingleMinimumRecoveryInTx() → aynı talep ve onay yürütmesi
 * </remarks>
 */
import { BadRequestException } from '@nestjs/common';
import { parseTtk1530Terms } from '../interest-engine/calc-prep/ttk1530-terms';
import { type CreateDueDto, DueType } from './dto/case.dto';

const REFERENCE_PREFIX = 'TTK 1530/7 giderim: ';
export const minimumRecoveryReference = (claimItemId: string): string => `${REFERENCE_PREFIX}${claimItemId}`;
export const isMinimumRecoveryReference = (value: unknown): value is string => typeof value === 'string' && value.startsWith(REFERENCE_PREFIX);

const stop = (message: string): BadRequestException => new BadRequestException({ code: 'MINIMUM_RECOVERY_NOT_AVAILABLE', message });

export interface MinimumRecoveryClaim {
  id: string;
  status: string;
  itemType: string;
  currency: string;
  interestTypeCode: string | null;
  interestStartDate: Date | null;
  ttk1530Terms: unknown;
}

export function buildMinimumRecoveryDue(claim: MinimumRecoveryClaim, year: number, approved: { amount: unknown; sourceRef: string } | null, today: string): CreateDueDto {
  if (claim.status !== 'ACTIVE' || claim.itemType !== 'PRINCIPAL') throw stop('Asgari giderim yalnız açık bir asıl alacağa bağlanır.');
  if (claim.currency !== 'TRY') throw stop('Asgari giderim tutarı Türk Lirası olarak ilan edilir; döviz alacağına çevrilmez.');
  if (claim.interestTypeCode !== 'TTK_1530' || !parseTtk1530Terms(claim.ttk1530Terms)) {
    throw stop('Asgari giderim için alacakta TTK m.1530 faizi seçili ve koşulları onaylanmış olmalı.');
  }
  const start = claim.interestStartDate?.toISOString().slice(0, 10);
  if (!start || start > today) throw stop('Asgari giderim için faizin başladığı gün yazılı ve geçmiş olmalı.');
  if (year < Number(start.slice(0, 4)) || year > Number(today.slice(0, 4))) throw stop('Tutarın yılı, gecikmenin başladığı yıldan önce ya da bu yıldan sonra olamaz.');
  if (!approved) throw stop(`${year} yılı için onaylı asgari giderim tutarı yok. Başka yılın tutarı kullanılmaz; önce Faiz Oranları ekranında onaylatın.`);
  return {
    type: DueType.TAZMINAT,
    amount: Number(approved.amount),
    dueDate: start,
    description: `TTK m.1530/7 asgari giderim tutarı (${year}; ${approved.sourceRef})`.slice(0, 200),
    sourceDocumentNo: minimumRecoveryReference(claim.id),
  } as CreateDueDto;
}
