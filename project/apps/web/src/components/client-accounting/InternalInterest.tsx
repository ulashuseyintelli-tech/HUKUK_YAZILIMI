import { formatMoneyString } from '@/lib/api/client-accounting';
import { UNVERIFIED_INTEREST_TEXT } from '@/components/interest/UnverifiedInterestNotice';

/** Ekstre bilgi satırındaki işlemiş faiz: yalnız iç ekranda ve uyarıyla (soru 56-A); müvekkile giden belgede yoktur. */
export function InternalInterest({ amount, currency }: { amount?: string | null; currency: string }) {
  if (!amount) return null;
  return <span role="note" className="block text-amber-800">{formatMoneyString(amount, currency)} — {UNVERIFIED_INTEREST_TEXT}</span>;
}
