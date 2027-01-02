/**
 * TTK m.1530/7 asgari giderim tutarı: faiz değildir; TTK 1530 koşulları kayıtlı alacağa bağlı, sabit tutarlı ayrı kalem olur.
 * Tutar istemciden alınmaz, büronun onayladığı resmî ilandan okunur. Aynı alacak için ikinci kez istenmez. SAF.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - CaseService.requestMinimumRecovery() → POST /cases/:id/dues/minimum-recovery (onay talebi)
 * - CaseService.assertSingleMinimumRecoveryInTx() → aynı talep ve onay yürütmesi
 * - CaseService.assertMinimumRecoveryCurrentInTx() → talep ve onay yürütmesi (koşul ve tutar yeniden ölçülür)
 * - ClaimItemService.updateFromUser(), OfficeApprovalDomainSyncService.applyClaimItemUpdateOrDelete() → belge numarası kilidi
 * </remarks>
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { parseTtk1530Terms } from '../interest-engine/calc-prep/ttk1530-terms';
import { type CreateDueDto, DueType } from './dto/case.dto';

const REFERENCE_PREFIX = 'TTK 1530/7 giderim: ';
export const minimumRecoveryReference = (claimItemId: string): string => `${REFERENCE_PREFIX}${claimItemId}`;
export const isMinimumRecoveryReference = (value: unknown): value is string => typeof value === 'string' && value.startsWith(REFERENCE_PREFIX);

/** Tekrar denetimi giderimi belge numarasından bulur: numara giderimden kaldırılamaz ve başka kaleme yazılamaz. */
export function assertMinimumRecoveryReferenceKept(current: unknown, patch: { referenceNo?: unknown }): void {
  if (patch.referenceNo === undefined || patch.referenceNo === current) return;
  if (!isMinimumRecoveryReference(current) && !isMinimumRecoveryReference(patch.referenceNo)) return;
  throw new ConflictException({
    code: 'MINIMUM_RECOVERY_REFERENCE_LOCKED',
    message: 'TTK m.1530/7 asgari giderim kaleminin belge numarası, kalemi alacağına bağlar; elle yazılamaz ve değiştirilemez.',
  });
}

const descriptionOf = (year: number, sourceRef: string): string => `TTK m.1530/7 asgari giderim tutarı (${year}; ${sourceRef})`.slice(0, 200);

/** Giderim kaleminin bağlı olduğu alacak ve ilan yılı; giderim kalemi değilse null, yılı okunmayan kayıt reddedilir. */
export function minimumRecoveryRequestOf(due: Pick<CreateDueDto, 'sourceDocumentNo' | 'description'>): { claimItemId: string; year: number } | null {
  if (!isMinimumRecoveryReference(due.sourceDocumentNo)) return null;
  const year = /^TTK m\.1530\/7 asgari giderim tutarı \((\d{4}); /.exec(due.description ?? '')?.[1];
  if (!year) throw changed();
  return { claimItemId: due.sourceDocumentNo.slice(REFERENCE_PREFIX.length), year: Number(year) };
}

/** Kalem, bugünkü alacak ve onaylı ilanla kurulacak kalemle aynı değilse eski değer borca yazılmaz. */
export function assertMinimumRecoveryUnchanged(due: CreateDueDto, current: CreateDueDto): void {
  const same = (['type', 'amount', 'dueDate', 'description', 'sourceDocumentNo'] as const).every((field) => due[field] === current[field]);
  if (!same) throw changed();
}

const changed = (): ConflictException => new ConflictException({
  code: 'MINIMUM_RECOVERY_CHANGED',
  message: 'Asgari giderim kalemi, alacağın bugünkü kaydıyla ya da yılın onaylı tutarıyla uyuşmuyor; kalem eklenmedi. Bekleyen talebi reddedip alacaktan yeniden talep açın.',
});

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
  const start = claim.interestStartDate && turkeyCalendarDate(claim.interestStartDate);
  if (!start || start > today) throw stop('Asgari giderim için faizin başladığı gün yazılı ve geçmiş olmalı.');
  if (year < Number(start.slice(0, 4)) || year > Number(today.slice(0, 4))) throw stop('Tutarın yılı, gecikmenin başladığı yıldan önce ya da bu yıldan sonra olamaz.');
  if (!approved) throw stop(`${year} yılı için onaylı asgari giderim tutarı yok. Başka yılın tutarı kullanılmaz; önce Faiz Oranları ekranında onaylatın.`);
  return {
    type: DueType.TAZMINAT,
    amount: Number(approved.amount),
    dueDate: start,
    description: descriptionOf(year, approved.sourceRef),
    sourceDocumentNo: minimumRecoveryReference(claim.id),
  } as CreateDueDto;
}
