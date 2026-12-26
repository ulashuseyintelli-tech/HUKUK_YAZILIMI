import { formatMoneyString, type SharedCaseAdvance } from '@/lib/api/client-accounting';

/** Sunucunun avans beyanı. `advanceAccountExists` eski sunucuda yoktur; yokluğu "hesap yok" anlamına GELMEZ. */
export interface AdvanceScope {
  advanceBalance: string;
  advanceAccountExists?: boolean;
  advanceShared?: SharedCaseAdvance;
  advanceNote?: string;
}

/** B02-EK-4 — sunucu bu para biriminde avans hesabı olmadığını bildirdi mi (ekran bunu tutardan çıkarmaz). */
export function hasNoAdvanceAccount(scope: AdvanceScope): boolean {
  return scope.advanceAccountExists === false;
}

/** Hesap para birimine bağlıdır: dosyanın başka para biriminde hesabı olabilir, bu yüzden metin para birimini söyler. */
export function noAdvanceAccountText(currency: string): string {
  return `${currency} avans hesabı yok`;
}

/** S41 — ortak dosyada kullanılabilir tutar ve nedeni; dosya toplamı gösterilmez. */
export function sharedAdvanceText({ available, reason }: SharedCaseAdvance, currency: string): string {
  return [available === null ? null : `Kullanılabilir: ${formatMoneyString(available, currency)}.`, reason].filter(Boolean).join(' ');
}

/** Dosya satırındaki avans hücresi: hesap yoksa tutar yerine "—" ve açıklama; varsa (gerçek sıfır dahil) tutar. */
export function AdvanceAmount({ scope, currency }: { scope: AdvanceScope; currency: string }) {
  if (scope.advanceShared) {
    const { registered } = scope.advanceShared;
    return (
      <>
        {registered === null ? '—' : `Kayıtlı: ${formatMoneyString(registered, currency)}`}
        <span className="block whitespace-normal text-[10px]">{sharedAdvanceText(scope.advanceShared, currency)}</span>
      </>
    );
  }
  if (!hasNoAdvanceAccount(scope)) return <>{formatMoneyString(scope.advanceBalance, currency)}{scope.advanceNote && <span className="block whitespace-normal text-[10px]">{scope.advanceNote}</span>}</>;
  return (
    <>
      —
      <span className="block whitespace-normal text-[10px]">{noAdvanceAccountText(currency)}</span>
    </>
  );
}
