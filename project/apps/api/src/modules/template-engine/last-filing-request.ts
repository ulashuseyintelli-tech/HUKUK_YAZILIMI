/**
 * Ödeme / icra emri, dosyanın SON ÜRETİLEN takip talebiyle aynı alacağı yazar (owner kararı 31.12.2026, soru 12-A). Takip talebi üretilirken
 * saklanan hesap (K-14) bugünkü hesapla karşılaştırılır: talep üretildikten sonra değişen kalem, oran ya da takip günü sessizce emre geçmez.
 * Hangisinin doğru olduğu seçilmez; takip talebi yeniden üretilirse karşılaştırma onunla yapılır.
 */
import { BadRequestException } from '@nestjs/common';
import { requiresFixedRate } from '@shared/types';
import type { PrismaService } from '../../prisma/prisma.service';
import type { EngineAccount, EngineAccountCurrency } from '../interest-engine/engine-account/engine-account';
import { loadEngineAccount } from '../interest-engine/engine-account/load-engine-account';
import { recordedInterestStart } from '../interest-engine/assembler/claim-bucket-assembler';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import type { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { filingDayOf, toISO } from '../interest-engine/orchestration/claim-item-input';
import { INTEREST_TYPE_NAMES } from '../interest-engine/rates/interest-rate-unavailable';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { calculationRecordRefusal } from './document-calculation-record';
import { convertsToTry, tryInterestCodeOf } from './filing-claims';
import { itemDemandsInterest } from './interest-rate-gate';
import { amountLabel } from './takip-talebi-interest-parity';
import { isTemplateEligibleClaimItem } from './template-case-classification';

export const FILING_REQUEST_CHANGED_CODE = 'TAKIP_TALEBI_DEGISTI';

const trDay = (iso: string): string => iso.split('-').reverse().join('.');
const FIELDS = [['asilAlacak', 'asıl alacak'], ['takipOncesiFaiz', 'işlemiş faiz'], ['masrafVeFeri', 'masraf ve yan alacak']] as const;
/** Takip gününden istenen oranlar; ödeme matrahı değiştirir, istenen oranı değiştirmez. */
const ratesOf = (row?: EngineAccountCurrency): string =>
  [...new Set((row?.donemler ?? []).filter((period) => period.asama !== 'TAKIP_ONCESI').map((period) => `%${String(period.oranYuzde).replace('.', ',')}`))].sort().join(', ');

/** Faiz isteği: kalemlerin türü ve (takip gününden sonraysa) başlangıcı → faizin istendiği tutarlar. Boş: faiz istenmiyor. */
export type InterestRequest = ReadonlyMap<string, string>;

/**
 * Dosyanın faiz isteği. SAF. `claimItems`: kalem kayıtları ya da hesap kaydında saklanan hâlleri; faiz durumu tutulmamış eski kayıtta
 * `null` döner: bilinmeyen istek "faiz istenmiyor" sayılmaz.
 */
/// <remarks>Çağrıldığı yerler: assertMatchesLastFilingRequest() (iki taraf da bu işlevle okunur).</remarks>
export function interestRequestOf(caseRow: any, claimItems: unknown): InterestRequest | null {
  if (!Array.isArray(claimItems) || claimItems.length === 0 || claimItems.some((item) => !item || !('interestAccrualStatus' in item))) return null;
  const filingDay = filingDayOf(caseRow?.caseDate);
  const sums = new Map<string, Map<string, number>>();
  for (const item of claimItems.filter((row) => isTemplateEligibleClaimItem(row) && itemDemandsInterest({ ...row, type: row.itemType }))) {
    const name = item.interestTypeCode ?? item.interestType ?? caseRow?.interestType ?? 'YASAL';
    const mapped = tryMapInterestTypeString(String(name));
    const own = mapped.ok ? mapped.code : name;
    const code = convertsToTry(caseRow ?? {}, item.currency) ? tryInterestCodeOf(own, caseRow) ?? own : own;
    const start = recordedInterestStart(toISO(item.interestStartDate), item.interestStartDateProvenance, filingDay);
    const label = `${INTEREST_TYPE_NAMES[code as keyof typeof INTEREST_TYPE_NAMES] ?? code}${start && filingDay && start > filingDay ? `, ${trDay(start)} gününden` : ''}`;
    const amounts = sums.get(label) ?? sums.set(label, new Map()).get(label)!;
    // Sabit oran tutarın yanında tutulur: hesap, başlangıcı takipten sonra olan kalemin oranını göstermez
    const rate = requiresFixedRate(code) && item.interestRate != null ? ` (%${String(Number(item.interestRate)).replace('.', ',')})` : '';
    const key = `${item.currency}${rate}`;
    amounts.set(key, (amounts.get(key) ?? 0) + Number(item.demandedAmount ?? item.amount));
  }
  return new Map([...sums].sort(([a], [b]) => a.localeCompare(b, 'tr')).map(([label, amounts]) => [label, [...amounts].sort().map(([currency, amount]) => amountLabel(amount, currency)).join(' + ')]));
}

/** Tür, gün ya da isteğin kendisi değiştiyse o yazılır; yalnız faiz istenen tutar ya da oranı değiştiyse tutarla yazılır (`withAmounts`). */
function interestRequestChange(before: InterestRequest | null, now: InterestRequest | null, withAmounts: boolean): string[] {
  if (!before || !now) return [];
  const [old, current] = [before, now].map((request) => [...request.keys()].join(' ve ') || 'faiz istenmiyor');
  if (old !== current) return [`faiz isteği (takip talebi: ${old}; bugün: ${current})`];
  const [oldAmounts, amounts] = [before, now].map((request) => [...request].map(([label, amount]) => `${amount} için ${label}`).join(' ve '));
  return withAmounts && oldAmounts !== amounts ? [`faiz isteği (takip talebi: ${oldAmounts}; bugün: ${amounts})`] : [];
}

/**
 * Takipte istenen alacağın iki hesap arasındaki farkları. SAF. Tahsilat ve kalan borç takipte istenen alacak değildir, karşılaştırılmaz;
 * bir hesapta bulunmayan tutar 0 sayılmaz, fark da sayılmaz (motoru duran belge kendi kapısında durur). Oranı hesapta bulunmayan taraf
 * (faiz istenmiyor ya da bilinmiyor) orandan değil `interest`ten ayırt edilir.
 */
export function filingRequestChanges(before: EngineAccount, now: EngineAccount, interest: { before: InterestRequest | null; now: InterestRequest | null } = { before: null, now: null }): string[] {
  const line = (name: string, old: string, current: string): string => `${name} (takip talebi: ${old}; bugün: ${current})`;
  if (before.hesapGunu !== now.hesapGunu) return [line('takip günü', trDay(addDays(before.hesapGunu, -1)), trDay(addDays(now.hesapGunu, -1)))];
  const currencies = [...new Set([...before.paraBirimleri, ...now.paraBirimleri].map((row) => row.paraBirimi))];
  const changes = currencies.flatMap((currency) => {
    const [old, current] = [before, now].map((account) => account.paraBirimleri.find((row) => row.paraBirimi === currency));
    if (!old || !current) return [line('para birimi', old ? currency : 'yok', current ? currency : 'yok')];
    const amounts = FIELDS.flatMap(([field, name]) => {
      const [a, b] = [old[field], current[field]];
      return a === null || b === null || Math.round(a * 100) === Math.round(b * 100) ? [] : [line(name, amountLabel(a, currency), amountLabel(b, currency))];
    });
    const [oldRates, rates] = [ratesOf(old), ratesOf(current)];
    return oldRates && rates && oldRates !== rates ? [...amounts, line('faiz oranı', oldRates, rates)] : amounts;
  });
  return [...changes, ...interestRequestChange(interest.before, interest.now, changes.length === 0)];
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() → ödeme / icra emrinin bütün biçimleri ve GET /documents/case/:caseId/payment-order
/// </remarks>
export async function assertMatchesLastFilingRequest(
  { prisma, caseBalance, actorUserId }: { prisma: PrismaService; caseBalance?: CaseBalanceService; actorUserId?: string | null },
  /** `caseRecord`: `claimItems` ile yüklenmiş dosya. */
  { tenantId, caseId, filingDate, caseRecord }: { tenantId: string; caseId: string; filingDate: string; caseRecord: any },
): Promise<void> {
  if (!caseBalance) return;
  const last = await prisma.interestCalculationRecord.findFirst({
    where: { tenantId, caseId, purpose: 'TAKIP_TALEBI' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { result: true, input: true },
  }).catch((error: unknown) => { throw calculationRecordRefusal(error); });
  if (!last) return;
  const balance = await caseBalance.computeCaseBalance(tenantId, caseId, addDays(filingDate, 1));
  // Kayıtta dosyanın ek bilgisi yerine yalnız faiz türünün kaynağı saklanır
  const { dosya, alacaklar } = (last.input ?? {}) as { dosya?: Record<string, unknown>; alacaklar?: unknown };
  const farklar = filingRequestChanges(last.result as unknown as EngineAccount, await loadEngineAccount(prisma, { tenantId, caseId, balance }), {
    before: interestRequestOf({ ...dosya, metadata: { interestTypeSource: dosya?.faizTuruKaynagi } }, alacaklar), now: interestRequestOf(caseRecord, caseRecord.claimItems),
  });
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
