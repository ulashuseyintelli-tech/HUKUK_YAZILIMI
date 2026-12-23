import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CLOSING_CASE_STATUSES } from '../policy-engine/fact-store';

/**
 * FINAL R03 K-EK-07 — kapalı dosyada yeni masraf talebi. Kapanıştan sonra çıkan gerçek masraf kayıt dışı kalmasın diye talep
 * engellenmez, ama yalnız gerekçeyle açılır. "Kapalı", karar motorunun ödeme ve onay kapılarıyla AYNI tanımdır: kapanış durumu
 * ya da arşiv. Gerekçe veremeyen iç çağıran (otomasyon) bu dosyada talep yazamaz.
 */
export const EXPENSE_CLOSED_CASE_REASON_REQUIRED = 'EXPENSE_CLOSED_CASE_REASON_REQUIRED';

type CaseState = { caseStatus: string; isArchived: boolean };

/** Talebin CREATED denetim satırına eklenen alanlar (gerekçe ve dosyanın o andaki durumu); açık dosyada boştur. */
export type ClosedCaseAudit = { closedCaseReason: string; caseStatus: string; caseArchived: boolean } | Record<string, never>;

function closedCaseLabel(row: CaseState): string | null {
  if (CLOSING_CASE_STATUSES.includes(row.caseStatus)) return 'Dosya kapalı';
  return row.isArchived ? 'Dosya arşivde' : null;
}

/** Oluşmamış otomatik set listesinin kapalı dosya uyarısı; açık dosyada null (Finans bölümü). */
export function closedCaseExpenseSetNotice(row: CaseState): string | null {
  const label = closedCaseLabel(row);
  return label && `${label}: masraf seti yalnız gerekçe yazılarak oluşturulur; gerekçe denetim kaydına yazılır.`;
}

/**
 * Kapalı dosyada gerekçeyi zorunlu tutar (yoksa 409, yazım yok) ve denetim alanlarını döner; açık dosyada gerekçe istenmez,
 * gönderilmişse yazılmaz. `resolveExpenseTarget`ten SONRA çağrılır: dosya satırı aynı işlemde kilitlidir, kapanışla yarışan istek
 * eski durumla karar vermez. İstek anahtarının tekrarı yeni talep yazmadığı için bu denetimden önce döner.
 *
 * <remarks>
 * Çağrıldığı yerler: ExpenseRequestService içinde masraf talebi yazan yollar.
 * - writeUserExpenseRequest() → POST /expense-requests, POST /expense-requests/from-package
 * - createOpeningExpenseSet() → POST /expense-requests/case/:caseId/opening, dosya açılışı otomasyonu
 * - createStageExpenseSet() → POST /expense-requests/case/:caseId/stage/:stageCode, aşama otomasyonu
 * </remarks>
 */
export async function requireClosedCaseReason(
  tx: Pick<Prisma.TransactionClient, 'case'>, tenantId: string, caseId: string, rawReason: unknown,
): Promise<ClosedCaseAudit> {
  const row = await tx.case.findFirst({ where: { id: caseId, tenantId }, select: { caseStatus: true, isArchived: true } });
  if (!row) throw new NotFoundException('Takip bulunamadı');
  const label = closedCaseLabel(row);
  if (!label) return {};
  const closedCaseReason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!closedCaseReason) {
    throw new ConflictException({
      code: EXPENSE_CLOSED_CASE_REASON_REQUIRED,
      message: `${label}; masraf talebi oluşturulmadı. Masraf yine de kaydedilecekse gerekçesini yazıp yeniden deneyin.`,
    });
  }
  return { closedCaseReason, caseStatus: row.caseStatus, caseArchived: row.isArchived };
}
