"use client";

import { useEffect, useRef, useState } from 'react';
import { ExpenseSendClosurePanel } from '@/components/message/ExpenseSendClosurePanel';
import { api } from '@/lib/api';
import { expenseSendRequestFailed, interpretExpenseSendResponse, type ExpenseSendUiState } from '@/lib/expense-send-result';

/**
 * Existing expense row only; this action never creates another expense.
 * F07 K2: sonucu belirsiz gönderim (şimdiki deneme ya da `lastSendUncertain` ile sunucudaki son kayıt) altta gerekçeyle kapatılır.
 * FINAL R03 Y-6: istek gönderildi ya da belirsiz sonuçlandıysa `onSent` satırı sunucudan yeniden okutur (durum burada uydurulmaz).
 */
export function ExpenseSendAction({ expenseId, status, lastSendUncertain = false, onSent }: {
  expenseId: string;
  status?: string;
  lastSendUncertain?: boolean;
  onSent?: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [boundResult, setResult] = useState<{ id: string; value: ExpenseSendUiState } | null>(null);
  const result = boundResult?.id === expenseId ? boundResult.value : null;
  /** Bu satırda kaçıncı belirsiz sonuç; panel her yeni belirsiz sonuçta sunucudan yeniden okunur. */
  const [boundUncertain, setUncertain] = useState<{ id: string; count: number } | null>(null);
  const uncertainCount = boundUncertain?.id === expenseId ? boundUncertain.count : 0;
  const current = useRef(expenseId);
  useEffect(() => { current.current = expenseId; setResult(null); setBusy(false); }, [expenseId]);
  if (!status || !['PENDING', 'SENT', 'REMINDED', 'PARTIAL'].includes(status)) return null;
  const send = async () => {
    if (busy) return;
    const id = expenseId;
    setBusy(true);
    try {
      const next = interpretExpenseSendResponse(await api.sendExpenseEmail(id));
      if (current.current !== id) return;
      setResult({ id, value: next });
      if (next.kind === 'uncertain') setUncertain((seen) => ({ id, count: (seen?.id === id ? seen.count : 0) + 1 }));
      if (next.kind === 'accepted' || next.kind === 'uncertain') {
        // Yeniden okuma hatası gönderim sonucunu değiştirmez; listenin kendi durum bildirimi vardır.
        try { await onSent?.(); } catch { /* sonuç satırda kalır */ }
      }
    } catch (error) {
      if (current.current === id) setResult({ id, value: expenseSendRequestFailed(error) });
    } finally { if (current.current === id) setBusy(false); }
  };
  return <div className="mt-2 border-t pt-2 text-xs">
    <button type="button" disabled={busy || result?.kind === 'accepted' || result?.kind === 'uncertain'} onClick={send}
      className="rounded border px-2 py-1 disabled:opacity-50">
      {busy ? 'Kontrol ediliyor…' : 'Gönderim Onayını Kontrol Et ve Gönder'}
    </button>
    {result && <p role={result.kind === 'accepted' ? 'status' : 'alert'} className="mt-1">{result.message}</p>}
    {result?.kind === 'approval' && <a className="underline" href="/office-approvals?view=mine">Onay Kutusu — {result.approvalStatus}</a>}
    {(lastSendUncertain || uncertainCount > 0) && <ExpenseSendClosurePanel key={uncertainCount} expenseId={expenseId} onClosed={() => setResult(null)} />}
  </div>;
}
