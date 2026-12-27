/**
 * Saklanan hesap ile bugünkü hesabın farkı (K-14). SAF; yazmaz, hangisinin doğru olduğuna karar vermez.
 *
 * <remarks>Çağrıldığı yerler: CalculationRecordService.compareWithCurrent()</remarks>
 */
import type { EngineAccount, EngineAccountCurrency } from '../engine-account/engine-account';

const AMOUNTS = [
  'asilAlacak', 'takipOncesiFaiz', 'takipSonrasiFaiz', 'toplamFaiz', 'masrafVeFeri', 'toplamBorc', 'borcaSayilanTahsilat',
  'kalanAnapara', 'kalanFaiz', 'kalanBorc', 'borcuAsanTahsilat', 'sonrakiTahsilat', 'kayitliFaizDahil', 'kayitliFaizHaric',
] as const satisfies ReadonlyArray<keyof EngineAccountCurrency>;

export interface EngineAccountAmountDiff {
  paraBirimi: string;
  alan: (typeof AMOUNTS)[number];
  /** `null` = hesaplanmamış; sıfır değildir. */
  eski: number | null;
  yeni: number | null;
  /** Yeni - eski; iki tutardan biri hesaplanmamışsa fark da bilinmez (`null`). */
  fark: number | null;
}

const cents = (value: number) => Math.round(value * 100);

export function diffEngineAccounts(before: EngineAccount, after: EngineAccount): EngineAccountAmountDiff[] {
  const of = (account: EngineAccount, code: string) => account.paraBirimleri.find((row) => row.paraBirimi === code);
  const currencies = [...new Set([...before.paraBirimleri, ...after.paraBirimleri].map((row) => row.paraBirimi))].sort();
  return currencies.flatMap((paraBirimi) =>
    AMOUNTS.flatMap((alan) => {
      const stored = of(before, paraBirimi);
      if (stored && !(alan in stored)) return []; // kayıt bu alan eklenmeden önce yazılmış; karşılaştırılacak eski değer yok
      const eski = stored?.[alan] ?? null;
      const yeni = of(after, paraBirimi)?.[alan] ?? null;
      const same = eski === null || yeni === null ? eski === yeni : cents(eski) === cents(yeni);
      return same ? [] : [{ paraBirimi, alan, eski, yeni, fark: eski === null || yeni === null ? null : (cents(yeni) - cents(eski)) / 100 }];
    }),
  );
}
