import { isExplicitCaseInterestType } from '../../common/case-interest-type-source';
import { dueSyncSourceDueId } from '../case/due-canonical-overlay';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import { findCatalogType } from '../interest-engine/supported-types/interest-type-catalog';
import { declinesInterest } from './interest-rate-gate';
import { isPrincipalClaimType, isTemplateEligibleClaimItem } from './template-case-classification';
import { interestCodeOf } from './uyap-line-rates';

/**
 * Dosya kartı ile alacak kalemleri çelişiyorsa hiçbiri sessizce tercih edilmez, belge durur (owner kararı 31.12.2026, soru 28-A). SAF.
 *
 * Tutar: kartın asıl alacağı, belgeye giren asıl alacak toplamından farklıysa çelişkidir. Kayıtlı karar farkı açıklıyorsa çelişki
 * yoktur: onayla iptal / feragat edilmiş kalem ya da kalemin kendi "talep edilen" tutarı. Dosya açılışı karta yalnız "asıl alacak"
 * satırlarını toplar; kira, aidat ve prim satırları karta girmediğinden onlarsız toplam da eşit sayılır.
 *
 * Faiz türü: yalnız kartta AÇIKÇA seçilmiş tür karşılaştırılır; türü yazılmamış kalem kartın türünü izler, çelişmez. Kart üç genel
 * tür tanır (CARD_TYPE_OF); kartta karşılığı olmayan mevduat faizi karşılaştırılmaz. Dövizli dosyada da karşılaştırılmaz: kartın
 * türü orada takip kuruyla çevrilen Türk Lirası alacağın faizidir, kalemdeki dövizin faizi ayrıdır (K-20).
 */
export const CARD_CLAIM_CONFLICT_CODE = 'KART_KALEM_CELISKISI';

export interface CaseCard {
  readonly principalAmount?: unknown;
  readonly currency?: string | null;
  readonly interestType?: string | null;
  readonly metadata?: unknown;
}
interface Row {
  readonly id?: string;
  readonly type: string;
  readonly amount: unknown;
  readonly demanded: unknown;
  readonly currency?: string | null;
  readonly written: boolean;
  /** Asıl alacak dışı bir alacak satırından (kira, aidat, prim) gelir. */
  readonly otherDue: boolean;
}

const cents = (value: unknown) => Math.round(Number(value) * 100);
const money = (value: number, currency: string) => `${(value / 100).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === 'TRY' ? 'TL' : currency}`;

function amountConflict(card: CaseCard, rows: readonly Row[]): string | undefined {
  const cardCents = cents(card.principalAmount);
  if (!(cardCents > 0) || !rows.some((row) => row.written)) return undefined; // belgeye giren asıl alacak yoksa findUnwrittenClaim() karar verir
  const currency = card.currency || 'TRY';
  const total = (pick: (row: Row) => unknown, keep: (row: Row) => boolean) => rows.filter(keep).reduce((sum, row) => sum + cents(pick(row)), 0);
  for (const pick of [(row: Row) => row.demanded, (row: Row) => row.amount]) {
    for (const scope of [() => true, (row: Row) => row.written]) {
      for (const source of [() => true, (row: Row) => !row.otherDue, (row: Row) => (row.currency || 'TRY') === currency]) {
        if (total(pick, (row) => scope(row) && source(row)) === cardCents) return undefined;
      }
    }
  }
  const written = [...new Set(rows.filter((row) => row.written).map((row) => row.currency || 'TRY'))]
    .map((cur) => money(total((row) => row.demanded, (row) => row.written && (row.currency || 'TRY') === cur), cur));
  return `Dosya kartında asıl alacak ${money(cardCents, currency)}, alacak kayıtlarında ${written.join(' ve ') || money(0, currency)} yazılı. Yanlış olanı düzeltin: kart tutarı dosyanın "Düzenle" ekranından, kalem tutarı alacak kaleminden değiştirilir; eksik alacak varsa kalem olarak ekleyin.`;
}

const typeName = (code: string | null) => (code && findCatalogType(code)?.ad) || 'başka bir tür';

/** Kalemin ayrıntılı türünün dosya kartındaki karşılığı (açılış ekranındaki adlar: yasal, ticari avans, sabit / sözleşme oranı). */
const CARD_TYPE_OF: Readonly<Partial<Record<InterestTypeCode, string>>> = {
  [InterestTypeCode.LEGAL_3095]: 'YASAL',
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: 'TICARI',
  [InterestTypeCode.TTK_1530]: 'TICARI',
  [InterestTypeCode.COMMERCIAL_FIXED]: 'SABIT',
  [InterestTypeCode.CONTRACTUAL]: 'SABIT',
};
const CARD_TYPE_NAMES: Readonly<Record<string, string>> = { YASAL: 'Yasal faiz', TICARI: 'Ticari (avans) faiz', SABIT: 'Sabit / sözleşme oranı' };

interface TypedRow {
  readonly interestType?: string | null;
  readonly interestTypeCode?: string | null;
}
const codeOf = ({ interestType, interestTypeCode }: TypedRow) => (interestTypeCode || interestType ? interestCodeOf(String(interestTypeCode || interestType)) : null);

function interestConflict(card: CaseCard, rows: readonly TypedRow[]): string | undefined {
  if (!card.interestType || (card.currency || 'TRY') !== 'TRY' || !isExplicitCaseInterestType(card.metadata) || rows.length === 0) return undefined;
  const cardName = CARD_TYPE_NAMES[card.interestType];
  const follows = (row: TypedRow) => {
    const code = codeOf(row);
    return code === null || !CARD_TYPE_OF[code] || CARD_TYPE_OF[code] === card.interestType;
  };
  if (!cardName || rows.some(follows)) return undefined;
  const written = [...new Set(rows.map((row) => typeName(codeOf(row))))].join(', ');
  return `Dosya kartında faiz türü "${cardName}" seçilmiş, alacak kayıtlarında "${written}" yazılı. Yanlış olanı düzeltin: kartın faiz türü dosyanın "Düzenle" ekranından, kalemin faiz türü alacak kaleminden değiştirilir.`;
}

/** Çelişki iletisi; çelişki yoksa undefined. Kalem kaydı olan dosyada kalemler, olmayanda alacak satırları karşılaştırılır. */
/// <remarks>
/// Çağrıldığı yerler:
///  - findUnwrittenClaim() (takip belgeleri, eski belge uçları, ön izleme uyarısı, UYAP dosyası, dosya sayfasındaki belge engelleri)
/// </remarks>
export function cardClaimConflict(card: CaseCard, dues: readonly any[], claimItems: readonly any[]): string | undefined {
  const otherDues = new Set(dues.filter((due) => isPrincipalClaimType(due.type) && due.type !== 'PRINCIPAL').map((due) => due.id));
  const records = claimItems.length > 0
    ? claimItems.filter((item) => item.isVirtual !== true).map((item) => ({ ...item, type: item.itemType, demanded: item.demandedAmount ?? item.amount, written: isTemplateEligibleClaimItem(item), otherDue: otherDues.has(dueSyncSourceDueId(item.metadata)) }))
    : dues.map((due) => ({ ...due, demanded: due.amount, written: true, otherDue: otherDues.has(due.id) }));
  const principals = records.filter((record) => isPrincipalClaimType(record.type) && Number(record.demanded) > 0);
  const bearing = principals.filter((record) => record.written && !declinesInterest(record));
  return [amountConflict(card, principals), interestConflict(card, bearing)].filter(Boolean).join(' ') || undefined;
}
