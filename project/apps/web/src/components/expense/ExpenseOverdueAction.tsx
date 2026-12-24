"use client";

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { isDefiniteRefusal, toActionError } from '@/lib/action-error';

const MARKABLE_STATUSES = ['SENT', 'REMINDED', 'PARTIAL'];

/**
 * FINAL R03 F07 K6 — vadesi geçmiş masraf talebini elle "Gecikmiş" işaretler ve takip görevini açtırır (zamanlayıcı yoktur).
 * Düğme yalnız sunucunun okuma anında verdiği alanlar uygunluğu gösterirse çizilir: `pastDue` (vade + kalan) ve
 * `hasSendEvidence`. Kararı uç yeniden verir; reddin Türkçe nedeni satırda yazılır.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - components/case-detail/OperationDeck.tsx ("Masraf Talepleri" satırı) → POST /expense-requests/:id/create-overdue-task
 * </remarks>
 */
export function ExpenseOverdueAction({ expenseId, status, pastDue, hasSendEvidence, onMarked }: {
  expenseId: string;
  status?: string;
  pastDue?: boolean;
  hasSendEvidence?: boolean;
  onMarked?: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ id: string; ok: boolean; message: string } | null>(null);
  const current = useRef<string | null>(expenseId);
  const inFlight = useRef(false);
  useEffect(() => {
    current.current = expenseId;
    inFlight.current = false;
    setBusy(false); setResult(null);
    return () => { current.current = null; };
  }, [expenseId]);
  const activeResult = result?.id === expenseId ? result : null;
  const offered = pastDue === true && hasSendEvidence === true && !!status && MARKABLE_STATUSES.includes(status) && !activeResult?.ok;
  if (!offered && !activeResult) return null;

  const mark = async () => {
    if (inFlight.current) return;
    const id = expenseId;
    inFlight.current = true; setBusy(true); setResult(null);
    try {
      await api.createExpenseOverdueTask(id);
      if (current.current === id) setResult({ id, ok: true, message: 'Talep gecikmiş olarak işaretlendi; takip görevi açık.' });
    } catch (error) {
      // Yanıt gelmediyse ya da aradaki sunucu 5xx döndüyse işaretleme yazılmış olabilir: "yapılmadı" denmez.
      if (current.current === id) setResult({ id, ok: false, message: isDefiniteRefusal(error)
        ? toActionError(error, 'Talep gecikmiş olarak işaretlenemedi.').message
        : 'İşaretlemenin sonucu doğrulanamadı; talebin güncel durumunu yeniden okuyun.' });
    }
    if (current.current !== id) return;
    // Ret de yeniden okutur: satır bayat olabilir (ödenmiş, iptal edilmiş). Okuma hatası listenin kendi bildirimindedir.
    try { await onMarked?.(); } catch { /* sonuç satırda kalır */ }
    if (current.current === id) { inFlight.current = false; setBusy(false); }
  };
  return <div className="mt-2 border-t pt-2 text-xs">
    {offered && <button type="button" onClick={mark} disabled={busy} className="rounded border px-2 py-1 disabled:opacity-50">
      {busy ? 'İşaretleniyor…' : 'Gecikmiş olarak işaretle'}
    </button>}
    {activeResult && <p role={activeResult.ok ? 'status' : 'alert'} className="mt-1">{activeResult.message}</p>}
  </div>;
}
