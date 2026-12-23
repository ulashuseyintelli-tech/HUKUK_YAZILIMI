'use client';

import { useCallback, useEffect, useState } from 'react';
import { ActionError } from '@/components/ui/action-error';
import { toActionErrorMessage } from '@/lib/action-error';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/use-submit-lock';
import { formatDateTime } from '@/lib/utils';

type ClosureView = Awaited<ReturnType<typeof api.getExpenseSendClosure>>;
type UncertainSend = ClosureView['sends'][number];

const REASON_MAX_LENGTH = 500;
const TITLE: Record<UncertainSend['purpose'], string> = { REQUEST: 'Masraf e-postası', REMINDER: 'Hatırlatma e-postası' };

function stateText(send: UncertainSend, canClose: boolean): string {
  switch (send.state) {
    case 'SEND_IN_PROGRESS':
      return `E-posta hâlâ gönderiliyor olabilir. Sonucu yazılmazsa ${formatDateTime(send.availableAt)} sonrasında kapatılabilir.`;
    case 'CLOSED':
      return `Sonucu belirsizken ${formatDateTime(send.closedAt)} tarihinde kapatıldı; e-posta müvekkile ulaşmış olabilir. Gerekçe: ${send.reason}`;
    case 'AVAILABLE':
      return `Sonucu belli değil; e-posta müvekkile ulaşmış olabilir. ${canClose
        ? 'Yeniden gönderebilmek için bu gönderimi gerekçeyle kapatın.'
        : 'Yeniden gönderilebilmesi için büro ortağı ya da yöneticisi bu gönderimi gerekçeyle kapatmalıdır.'}`;
  }
}

/**
 * F07 K2 — talebin sonucu belirsiz kalmış gönderimleri ve gerekçeyle kapatma. Neyin kapatılabileceğini ve kimin kapatabileceğini
 * sunucu söyler; belirsiz gönderim yoksa hiçbir şey çizmez. Masraf satırındaki gönderim işleminin altında kullanılır.
 */
export function ExpenseSendClosurePanel(props: { expenseId: string; onClosed?: () => void }) {
  return <ClosurePanel key={props.expenseId} {...props} />;
}

function ClosurePanel({ expenseId, onClosed }: { expenseId: string; onClosed?: () => void }) {
  const { run, isMounted } = useSubmitLock();
  const [view, setView] = useState<ClosureView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [form, setForm] = useState<{ notificationId: string; reason: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.getExpenseSendClosure(expenseId);
      if (isMounted()) { setView(next); setLoadFailed(false); }
    } catch {
      if (isMounted()) setLoadFailed(true);
    }
  }, [expenseId, isMounted]);
  useEffect(() => { void load(); }, [load]);

  const reason = form?.reason.trim() ?? '';
  const close = () => run(async () => {
    if (!form || !reason) return;
    setSaving(true);
    setError(null);
    try {
      const next = await api.closeExpenseSend(expenseId, { notificationId: form.notificationId, reason });
      if (!isMounted()) return;
      setView(next);
      setForm(null);
      setClosed(true);
      onClosed?.();
    } catch (cause) {
      if (!isMounted()) return;
      setError(toActionErrorMessage(cause, 'Gönderim kapatılamadı. Lütfen tekrar deneyin.'));
      await load();
    } finally {
      if (isMounted()) setSaving(false);
    }
  });

  if (loadFailed) return <ActionError message="Belirsiz gönderimin durumu okunamadı." onRetry={() => void load()} className="mt-2" />;
  if (!view || (view.sends.length === 0 && !error)) return null;
  return (
    <section aria-label="Sonucu belirsiz gönderimler" className="mt-2 space-y-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
      {view.sends.map((send) => (
        <div key={send.notificationId}>
          <p className="font-medium">{TITLE[send.purpose]} ({formatDateTime(send.attemptedAt)})</p>
          <p>{stateText(send, view.canClose)}</p>
          {send.state !== 'AVAILABLE' || !view.canClose ? null : form?.notificationId !== send.notificationId ? (
            <button type="button" className="mt-1 rounded border border-amber-600 px-2 py-1"
              onClick={() => { setError(null); setForm({ notificationId: send.notificationId, reason: '' }); }}>
              Gönderimi kapat
            </button>
          ) : (
            <form className="mt-1 space-y-1" onSubmit={(event) => { event.preventDefault(); void close(); }}>
              <p>
                E-posta yeniden gönderilmez, gönderim kayıtları silinmez. Yeni gönderim yeni iç onay ister; ilk e-posta ulaşmışsa müvekkil iki e-posta
                görebilir. Kapatma geri alınamaz.
              </p>
              <label className="block">
                Kapatma gerekçesi (büro içi)
                <textarea className="mt-1 block w-full rounded border bg-white p-1" maxLength={REASON_MAX_LENGTH} disabled={saving}
                  value={form.reason} onChange={(event) => setForm({ ...form, reason: event.target.value })} />
              </label>
              <button type="submit" disabled={saving || !reason} className="mr-2 rounded border border-amber-600 px-2 py-1 disabled:opacity-50">
                {saving ? 'Kapatılıyor…' : 'Kapatmayı onayla'}
              </button>
              <button type="button" disabled={saving} className="rounded border px-2 py-1" onClick={() => setForm(null)}>Vazgeç</button>
            </form>
          )}
        </div>
      ))}
      {closed ? <p role="status">Gönderim kapatıldı; e-posta yeniden gönderilmedi. Yeni gönderim yeni iç onay ister.</p> : null}
      <ActionError message={error} />
    </section>
  );
}
