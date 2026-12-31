import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../common/turkey-calendar';

/**
 * TBK 101 (S22-A): ödemenin hangi alacağa sayılacağını borçlunun ödeme günündeki bildirimi ya da, borçlu derhâl itiraz etmedikçe,
 * makbuz gösterir. Seçim masraf ve faiz önceliğini (TBK 100) değiştirmez. Kanun metni:
 * https://www.mevzuat.gov.tr/mevzuatmetin/1.5.6098.pdf (okuma 31.12.2026).
 */
export const DEBT_DESIGNATION_BASES = ['DEBTOR_NOTICE', 'RECEIPT'] as const;

export interface DebtDesignation {
  readonly claimItemId: string;
  readonly basis: (typeof DEBT_DESIGNATION_BASES)[number];
  /** Borçlunun bildirim günü (YYYY-AA-GG); yalnız DEBTOR_NOTICE. */
  readonly noticeDate?: string;
  /** Borçlu makbuza derhâl itiraz etmedi; yalnız RECEIPT ve açıkça true. */
  readonly noImmediateObjection?: boolean;
}

export const DEBT_DESIGNATION_INVALID = 'DEBT_DESIGNATION_INVALID';
const refuse = (reason: string): BadRequestException =>
  new BadRequestException({ code: DEBT_DESIGNATION_INVALID, message: `Ödeme kaydedilmedi: ${reason}` });

/**
 * Satır içi gövdeden gelen seçimi denetler; seçim yoksa undefined. Geçersiz seçim yok sayılmaz, istek durur.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.create(), CasePaymentPreviewService.preview().</remarks>
 */
export function readDebtDesignation(raw: unknown, payment: { date: string | Date; receiptNo?: string | null }): DebtDesignation | undefined {
  if (raw === undefined || raw === null) return undefined;
  const { claimItemId, basis, noticeDate, noImmediateObjection } = raw as Record<string, unknown>;
  if (typeof claimItemId !== 'string' || !claimItemId.trim()) throw refuse('ödemenin sayılacağı alacak seçilmedi.');
  if (basis === 'DEBTOR_NOTICE') {
    const instant = typeof noticeDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(noticeDate) ? new Date(`${noticeDate}T00:00:00.000Z`) : null;
    if (!instant || Number.isNaN(instant.getTime()) || instant.toISOString().slice(0, 10) !== noticeDate) throw refuse('borçlunun bildirim günü yazılmadı.');
    if (noticeDate > turkeyCalendarDate(new Date(payment.date))) {
      throw refuse('borçlu, ödemenin hangi alacağa sayılacağını en geç ödeme gününde bildirebilir (TBK 101). Bildirim daha sonraysa seçimi kaldırın; kanuni sıra uygulanır.');
    }
    return { claimItemId: claimItemId.trim(), basis, noticeDate };
  }
  if (basis === 'RECEIPT') {
    if (!payment.receiptNo?.trim()) throw refuse('makbuzda gösterilen alacak için makbuz numarası gerekir.');
    if (noImmediateObjection !== true) {
      throw refuse('makbuzda gösterilen alacak yalnız borçlu derhâl itiraz etmediyse geçerlidir (TBK 101). İtiraz ettiyse seçimi kaldırın; kanuni sıra uygulanır.');
    }
    return { claimItemId: claimItemId.trim(), basis, noImmediateObjection: true };
  }
  throw refuse('alacak seçiminin dayanağı (borçlunun bildirimi ya da makbuz) belirtilmedi.');
}

/**
 * Makbuza dayanan alacak seçiminde makbuz numarası silinemez; yazım yanlışı için başka numarayla değiştirilebilir (denetim izi kalır).
 *
 * <remarks>Çağrıldığı yerler: CollectionService.update() → PUT /collections/:id, CaseService.updateCollection() → PATCH /cases/:id/collections/:collectionId.</remarks>
 */
export function assertReceiptOfDesignationKept(collection: { designationBasis: string | null }, updateData: Record<string, unknown>): void {
  if (collection.designationBasis !== 'RECEIPT' || !('receiptNo' in updateData)) return;
  if (!String(updateData.receiptNo ?? '').trim()) {
    throw new BadRequestException({ code: DEBT_DESIGNATION_INVALID, message: 'Değişiklik kaydedilmedi: bu ödeme makbuzda gösterilen alacağa sayıldı, makbuz numarası silinemez.' });
  }
}

/**
 * Seçilen kalem dosyanın etkin asıl alacağı olmalıdır; başka dosyanın kalemi ile hiç olmayan aynı yanıtı alır.
 *
 * <remarks>Çağrıldığı yerler: CollectionService.create(), CasePaymentPreviewService.preview().</remarks>
 */
export async function assertDesignatedDebt(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string }, designation: { claimItemId: string }): Promise<void> {
  const item = await db.claimItem.findFirst({ where: { id: designation.claimItemId, ...scope, itemType: 'PRINCIPAL', status: 'ACTIVE' }, select: { id: true } });
  if (!item) throw refuse('seçilen alacak bu dosyanın etkin asıl alacaklarından biri değil.');
}
