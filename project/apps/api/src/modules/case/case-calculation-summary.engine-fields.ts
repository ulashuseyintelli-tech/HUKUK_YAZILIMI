import type { EngineAccount, EngineAccountCurrency } from '../interest-engine/engine-account/engine-account';
import type { CalculationSummaryCurrencyField, CalculationSummaryCurrencyStatus } from './case-calculation-summary-currency';

/** Hesap özetinin motora bağlanan düz alanları. */
export interface CalculationSummaryStoredFields {
  readonly asilAlacak: number;
  readonly tazminat: number;
  readonly komisyon: number;
  readonly tahsilOranlari: ReadonlyArray<{ oran: number; label: string; tutar: number | null }>;
  readonly paraBirimiDurumu: CalculationSummaryCurrencyStatus;
}

/** null: hesaplanamadı ya da tek para biriminde gösterilemez (0 değildir); neden `hesaplanamamaNedeni`nde. */
export interface CalculationSummaryEngineFields {
  asilAlacak: number;
  takipOncesiFaiz: number | null;
  takipSonrasiFaiz: number | null;
  takipTutari: number | null;
  toplamBorc: number | null;
  sonBorc: number | null;
  kalanBorc: number | null;
  kalanAnapara: number | null;
  tahsilOranlari: Array<{ oran: number; label: string; tutar: number | null }>;
  hesaplanamamaNedeni: string | null;
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Hesap özetinin faiz, toplam ve kalan borç alanları motor hesabından (`motorHesabi`) yazılır; borç raporu ve kapak
 * hesabıyla aynı sonuç. Harç, masraf ve vekâlet ücreti tarife tahminidir, bu toplamlara girmez. Hesap yapmaz: motorun
 * satırını eski alan adlarına taşır.
 *
 * <remarks>Çağrıldığı yerler: CaseService.getCalculationSummary() → GET /cases/:id/calculation-summary</remarks>
 */
export function engineFieldsOf(stored: CalculationSummaryStoredFields, account: EngineAccount): CalculationSummaryEngineFields {
  const { alanlar, mesaj } = stored.paraBirimiDurumu;
  const rowFor = (field: CalculationSummaryCurrencyField): EngineAccountCurrency | undefined =>
    alanlar[field].durum === 'GECERLI' ? account.paraBirimleri.find((row) => row.paraBirimi === alanlar[field].paraBirimi) : undefined;

  const claim = rowFor('asilAlacak');
  const total = rowFor('toplamBorc');
  const asilAlacak = claim?.asilAlacak ?? stored.asilAlacak;
  const takipOncesiFaiz = claim?.takipOncesiFaiz ?? null;
  const toplamBorc = total?.toplamBorc ?? null;
  const kalanBorc = total?.kalanBorc ?? null;

  const takipTutari = takipOncesiFaiz === null ? null : round2(asilAlacak + stored.tazminat + stored.komisyon + takipOncesiFaiz);

  const fields = {
    asilAlacak,
    takipOncesiFaiz,
    takipSonrasiFaiz: claim?.takipSonrasiFaiz ?? null,
    takipTutari,
    toplamBorc,
    // Tahsil harcı borçlunun borcuna eklenmiş bir tutar değil, oran satırlarındaki tahmindir
    sonBorc: kalanBorc,
    kalanBorc,
    kalanAnapara: claim?.kalanAnapara ?? null,
    // Harcın matrahı takip tutarıdır; takipten sonra işleyen faiz girmez (492 s. Kanun m.20)
    tahsilOranlari: stored.tahsilOranlari.map((row) => ({ ...row, tutar: toplamBorc === null || takipTutari === null ? null : round2(toplamBorc + takipTutari * row.oran) })),
  };
  const missing = [fields.takipOncesiFaiz, fields.takipSonrasiFaiz, toplamBorc, kalanBorc, fields.kalanAnapara].some((value) => value === null);
  const reasons = [...account.gerekceler, ...(total ?? claim)?.gerekceler ?? []];
  return { ...fields, hesaplanamamaNedeni: !missing ? null : reasons.length > 0 ? reasons.join(' ') : mesaj ?? 'Tutar hesap motorundan okunamadı.' };
}
