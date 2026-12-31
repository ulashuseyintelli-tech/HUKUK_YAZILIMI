/**
 * Ödeme / icra emri, dosyanın SON ÜRETİLEN takip talebiyle aynı alacağı yazar (owner kararı 31.12.2026, soru 12-A). Takip talebi üretilirken
 * saklanan hesap (K-14) bugünkü hesapla karşılaştırılır: talep üretildikten sonra değişen kalem, oran ya da takip günü sessizce emre geçmez.
 * Hangisinin doğru olduğu seçilmez; takip talebi yeniden üretilirse karşılaştırma onunla yapılır.
 */
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type { EngineAccount, EngineAccountCurrency } from '../interest-engine/engine-account/engine-account';
import { loadEngineAccount } from '../interest-engine/engine-account/load-engine-account';
import type { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { calculationRecordRefusal } from './document-calculation-record';
import { amountLabel } from './takip-talebi-interest-parity';

export const FILING_REQUEST_CHANGED_CODE = 'TAKIP_TALEBI_DEGISTI';

const trDay = (iso: string): string => iso.split('-').reverse().join('.');
const FIELDS = [['asilAlacak', 'asıl alacak'], ['takipOncesiFaiz', 'işlemiş faiz'], ['masrafVeFeri', 'masraf ve yan alacak']] as const;
/** Takip gününden istenen oranlar; ödeme matrahı değiştirir, istenen oranı değiştirmez. */
const ratesOf = (row?: EngineAccountCurrency): string =>
  [...new Set((row?.donemler ?? []).filter((period) => period.asama !== 'TAKIP_ONCESI').map((period) => `%${String(period.oranYuzde).replace('.', ',')}`))].sort().join(', ');

/**
 * Takipte istenen alacağın iki hesap arasındaki farkları. SAF. Tahsilat ve kalan borç takipte istenen alacak değildir, karşılaştırılmaz;
 * bir hesapta bulunmayan tutar 0 sayılmaz, fark da sayılmaz (motoru duran belge kendi kapısında durur).
 */
export function filingRequestChanges(before: EngineAccount, now: EngineAccount): string[] {
  const line = (name: string, old: string, current: string): string => `${name} (takip talebi: ${old}; bugün: ${current})`;
  if (before.hesapGunu !== now.hesapGunu) return [line('takip günü', trDay(addDays(before.hesapGunu, -1)), trDay(addDays(now.hesapGunu, -1)))];
  const currencies = [...new Set([...before.paraBirimleri, ...now.paraBirimleri].map((row) => row.paraBirimi))];
  return currencies.flatMap((currency) => {
    const [old, current] = [before, now].map((account) => account.paraBirimleri.find((row) => row.paraBirimi === currency));
    if (!old || !current) return [line('para birimi', old ? currency : 'yok', current ? currency : 'yok')];
    const amounts = FIELDS.flatMap(([field, name]) => {
      const [a, b] = [old[field], current[field]];
      return a === null || b === null || Math.round(a * 100) === Math.round(b * 100) ? [] : [line(name, amountLabel(a, currency), amountLabel(b, currency))];
    });
    const [oldRates, rates] = [ratesOf(old), ratesOf(current)];
    return oldRates && rates && oldRates !== rates ? [...amounts, line('faiz oranı', oldRates, rates)] : amounts;
  });
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() → ödeme / icra emrinin bütün biçimleri ve GET /documents/case/:caseId/payment-order
/// </remarks>
export async function assertMatchesLastFilingRequest(
  { prisma, caseBalance, actorUserId }: { prisma: PrismaService; caseBalance?: CaseBalanceService; actorUserId?: string | null },
  { tenantId, caseId, filingDate }: { tenantId: string; caseId: string; filingDate: string },
): Promise<void> {
  if (!caseBalance) return;
  const last = await prisma.interestCalculationRecord.findFirst({
    where: { tenantId, caseId, purpose: 'TAKIP_TALEBI' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { result: true },
  }).catch((error: unknown) => { throw calculationRecordRefusal(error); });
  if (!last) return;
  const balance = await caseBalance.computeCaseBalance(tenantId, caseId, addDays(filingDate, 1));
  const farklar = filingRequestChanges(last.result as unknown as EngineAccount, await loadEngineAccount(prisma, { tenantId, caseId, balance }));
  if (farklar.length === 0) return;
  // Takip gününden önceki bir ödeme işlemiş faizi değiştirebilir: mali izni olmayan kişiye fark dökülmez (soru 61-A)
  const hidden = await isClientFinanceHidden(prisma, tenantId, actorUserId, { cases: { id: caseId } });
  throw new BadRequestException({
    code: FILING_REQUEST_CHANGED_CODE,
    message:
      `Belge üretilmedi: dosyanın hesabı son takip talebinden sonra değişti.${hidden ? '' : ` Farklar: ${farklar.join('; ')}.`} ` +
      'Takip talebi henüz verilmediyse yeniden üretin. Verildiyse alacak kalemlerini verilen talepteki hâline getirin.',
    ...(hidden ? {} : { farklar }),
  });
}
