'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Card, Spinner } from '@hukuk/ui';
import { toActionError } from '@/lib/action-error';
import { heldClientMessagesApi, type HeldClientMessage } from '@/lib/api/held-client-messages';
import { actionRefusalText, readRefusalText } from './read-refusal';

const dateTime = (value: string) => new Date(value).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/**
 * Owner kararı 27.12.2026, soru 15 (A) ve S34 (A) — hazırlanıp kendiliğinden gönderilmeyen masraf ve ödeme iletileri ile avukat olmayan kişinin gönderdiği onay iletileri; tek müvekkilli dosya dahil. Sorumlu avukat bu sayfadaki
 * müvekkilin iletisini önizler, açıkça onaylar ve tek tek gönderir; toplu gönderim yoktur. Bekleyen ileti yoksa bölüm görünmez.
 */
export function HeldClientMessagesSection({ caseId, clientId }: { caseId: string; clientId: string }) {
  const cache = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const query = useQuery({ queryKey: ['held-client-messages', caseId], queryFn: () => heldClientMessagesApi.list(caseId), retry: false });
  const messages = query.data?.messages.filter((message) => message.clientId === clientId) ?? [];
  const refresh = () => cache.invalidateQueries({ queryKey: ['held-client-messages', caseId] });

  if (!query.isError && !messages.length && !notice) return null;
  return (
    <Card className="p-4">
      <section aria-label="Bekleyen müvekkil iletileri">
        <h2 className="mb-1 font-medium text-gray-900">Bekleyen Müvekkil İletileri</h2>
        {notice && <p role="status" className="mb-2 text-sm text-emerald-700">{notice}</p>}
        {query.isError && <p role="alert" className="text-sm text-red-600">{readRefusalText(query.error, 'Bekleyen iletiler yüklenemedi.')}</p>}
        {messages.length > 0 && <p className="mb-2 text-xs text-gray-600">Mali iletiler avukat onayı olmadan gönderilmez. Dosyanın sorumlu avukatı her birini önizleyip onaylayarak gönderir.</p>}
        {messages.length > 0 && query.data?.blockedReason && <p role="note" className="mb-2 rounded border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">{query.data.blockedReason}</p>}
        {messages.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {messages.map((message) => (
              <li key={message.id} className="px-3 py-2.5 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-gray-900">{message.subject}</p>
                    <p className="text-xs text-gray-600">{dateTime(message.preparedAt)} tarihinde hazırlandı{message.state === 'RETRY' && ' · Önceki deneme gönderilemedi'}</p>
                    {message.blockedReason && <p className="text-xs text-amber-800">{message.blockedReason}</p>}
                  </div>
                  {open !== message.id && (
                    <button type="button" aria-label={`Önizle: ${dateTime(message.preparedAt)}`} className="shrink-0 rounded border px-2 py-1 text-xs" onClick={() => { setNotice(''); setOpen(message.id); }}>Önizle</button>
                  )}
                </div>
                {open === message.id && (
                  // key: önizleme değişirse onay kutusu boşalır; eski onay yeni metne taşınmaz.
                  <Preview key={message.contentHash} caseId={caseId} message={message} canSend={!!query.data?.canSend && !message.blockedReason} onClose={() => setOpen(null)} onRefused={refresh}
                    onSent={() => { setOpen(null); setNotice(`İleti ${message.clientName} adlı müvekkile gönderildi.`); void refresh(); }} />
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </Card>
  );
}

function Preview({ caseId, message, canSend, onClose, onSent, onRefused }: {
  caseId: string; message: HeldClientMessage; canSend: boolean; onClose: () => void; onSent: () => void; onRefused: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function send() {
    if (busy || !confirmed) return;
    setBusy(true);
    setError('');
    try {
      await heldClientMessagesApi.send(caseId, message);
      onSent();
    } catch (e) {
      setError(toActionError(e, '').transient ? 'Sonuç doğrulanamadı; ileti gönderilmiş olabilir. Sayfayı yenileyip iletinin durumuna bakın.' : actionRefusalText(e, 'İleti gönderilemedi.'));
      setBusy(false);
      setConfirmed(false);
      onRefused();
    }
  }

  return (
    <div role="group" aria-label="İleti önizlemesi" className="mt-2 space-y-2 rounded border bg-gray-50 p-3">
      <dl className="grid gap-1 text-xs text-gray-700">
        <div><dt className="inline font-medium">Alıcı: </dt><dd className="inline break-words">{message.clientName} ({message.recipient ?? 'e-posta adresi yok'})</dd></div>
        <div><dt className="inline font-medium">Konu: </dt><dd className="inline">{message.subject}</dd></div>
      </dl>
      <p className="whitespace-pre-wrap break-words rounded border bg-white p-3 text-sm text-gray-900">{message.body}</p>
      <p className="text-xs text-gray-600">Metinde dosya numarası ve tutar yazmaz; metin ve alıcı buradan değiştirilemez.</p>
      {canSend && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>Alıcıyı ve metni kontrol ettim; bu iletinin yalnız {message.clientName} adlı müvekkile gönderilmesini onaylıyorum.</span>
        </label>
      )}
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      {/* Sola yaslı: sağ alttaki kayan düğme gönder düğmesinin üstüne gelmesin. */}
      <div className="flex flex-col items-start gap-2 sm:flex-row">
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>Kapat</Button>
        {canSend && <Button type="button" disabled={!confirmed || busy} onClick={() => void send()}>{busy ? <Spinner className="w-4 h-4" /> : 'Bu müvekkile gönder'}</Button>}
      </div>
    </div>
  );
}
