import { formatMoneyString } from '@/lib/api/client-accounting';

/** Sunucunun avans beyanı. `advanceAccountExists` eski sunucuda yoktur; yokluğu "hesap yok" anlamına GELMEZ. */
export interface AdvanceScope {
  advanceBalance: string;
  advanceAccountExists?: boolean;
}

/** B02-EK-4 — sunucu bu para biriminde avans hesabı olmadığını bildirdi mi (ekran bunu tutardan çıkarmaz). */
export function hasNoAdvanceAccount(scope: AdvanceScope): boolean {
  return scope.advanceAccountExists === false;
}

/** Hesap para birimine bağlıdır: dosyanın başka para biriminde hesabı olabilir, bu yüzden metin para birimini söyler. */
export function noAdvanceAccountText(currency: string): string {
  return `${currency} avans hesabı yok`;
}

/** Dosya satırındaki avans hücresi: hesap yoksa tutar yerine "—" ve açıklama; varsa (gerçek sıfır dahil) tutar. */
export function AdvanceAmount({ scope, currency }: { scope: AdvanceScope; currency: string }) {
  if (!hasNoAdvanceAccount(scope)) return <>{formatMoneyString(scope.advanceBalance, currency)}</>;
  return (
    <>
      —
      <span className="block whitespace-normal text-[10px]">{noAdvanceAccountText(currency)}</span>
    </>
  );
}
