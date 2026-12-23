'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, Card } from '@hukuk/ui';
import { useAuth } from '@/lib/auth-context';
import type { ApiHttpError } from '@/lib/api-error';
import {
  clientFinancialDisclosureApi,
  type OfficeDisclosureSendClosure,
  type OfficeDisclosureStatus,
} from '@/lib/api/client-financial-disclosure';

const REASON_MAX_LENGTH = 500;
const SURFACES = ['office-list', 'office-detail', 'office-history', 'office-timeline', 'office-preview'] as const;

type Form = { context: string; reason: string; confirmed: boolean };

/** Kapatma düğmesi sunulmuyorsa nedeni; kapatılmışsa sonucu. Düğme varsa metin yoktur (pencere anlatır). */
function closureText(closure: OfficeDisclosureSendClosure): string | null {
  switch (closure.state) {
    case 'AVAILABLE':
      return closure.canClose ? null : 'Gönderimi kapatmak için onay yetkisi gerekir.';
    case 'SEND_IN_PROGRESS':
      return closure.availableAt
        ? `Gönderim sürüyor olabilir. Sonucu kaydedilmezse ${new Date(closure.availableAt).toLocaleString('tr-TR')} sonrasında kapatılabilir; o zaman sayfayı yenileyin.`
        : 'Gönderim sürüyor olabilir; şimdi kapatılamaz.';
    case 'PROVIDER_ACCEPTED':
      return 'E-posta sağlayıcısı bu bildirimi kabul etti; gönderimi kapatılamaz.';
    case 'CLOSED':
      return closure.mayHaveReachedClient
        ? 'Bu bildirimin gönderimi gerekçeyle kapatıldı. E-posta müvekkile ulaşmış olabilir; yeni bildirim hazırlanırsa müvekkil iki bildirim görebilir.'
        : 'Bu bildirimin gönderimi gerekçeyle kapatıldı. E-posta sağlayıcısı bu e-postayı kabul etmemişti.';
  }
}

/** Yalnız sunucunun kapalı küme kodu okunur; sunucu iletisi ekrana taşınmaz. */
function failureText(error: ApiHttpError): string {
  if (error.status !== 409) return 'İşlem tamamlanamadı. Güncel yetki ve bildirim durumunu kontrol edin.';
  return (error.body as { code?: unknown } | null | undefined)?.code === 'DISCLOSURE_PUBLICATION_SEND_IN_PROGRESS'
    ? 'Gönderim sürüyor olabilir; kapatılmadı. Bir süre sonra yeniden deneyin.'
    : 'Bildirimin durumu değişti; gönderim kapatılmadı. Güncel durumu kontrol edin.';
}

/**
 * F09 K1 / K2 — GÖNDERİMİ KAPATMA. Sonucu belirsiz, kalıcı reddedilen ya da yarım kalan gönderim, büro içi gerekçeyle
 * kapatılır: e-posta yeniden gönderilmez, bildirim yayımlanmaz. Pencere, ilk e-posta ulaşmışsa müvekkilin iki bildirim
 * görebileceğini onaydan önce söyler. Sağlayıcının kabul ettiği gönderimde düğme yoktur.
 *
 * Neyin kapatılabileceğini sunucu söyler (`sendClosure`); yetki, durum ve eşzamanlılık kapıları sunucudadır.
 *
 * Cagrildigi yerler:
 * - FinancialDisclosureWorkspace -> seçili sürümün detayı; kapatılacak gönderim yoksa hiçbir şey çizmez.
 */
export function DisclosureSendClosurePanel({ clientId, versionId, status, closure }: {
  clientId: string; versionId: string; status: OfficeDisclosureStatus; closure: OfficeDisclosureSendClosure | null;
}) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const context = `${user?.tenantId ?? ''}:${user?.id ?? ''}:${clientId}:${versionId}`;
  const current = useRef(context);
  current.current = context;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [state, setState] = useState<Form | null>(null);
  const [message, setMessage] = useState<{ context: string; error: boolean; text: string } | null>(null);
  const active = (key: string) => mounted.current && current.current === key;
  // Hata dönse de sunucudaki durum ilerlemiş olabilir; ekran eski hâlde kalmaz.
  const refresh = (scopeClientId: string) => Promise.all(SURFACES.map(surface =>
    queryClient.invalidateQueries({ queryKey: ['client-financial-disclosures', surface, scopeClientId] })));
  const mutation = useMutation<unknown, ApiHttpError, { context: string; clientId: string; versionId: string; reason: string; expectedStatus: OfficeDisclosureStatus }>({
    mutationFn: command => clientFinancialDisclosureApi.closeSend(command.versionId, command.reason, command.expectedStatus),
    onSuccess: async (_result, command) => {
      await refresh(command.clientId);
      if (!active(command.context)) return;
      setState(null);
      setMessage({ context: command.context, error: false, text: 'Gönderim kapatıldı; e-posta yeniden gönderilmedi.' });
    },
    onError: async (error, command) => {
      await refresh(command.clientId);
      if (active(command.context)) setMessage({ context: command.context, error: true, text: failureText(error) });
    },
  });
  const shownMessage = message?.context === context ? message : null;
  if (!user?.id || !user.tenantId || (!closure && !shownMessage)) return null;
  const canClose = closure?.state === 'AVAILABLE' && closure.canClose;
  const form = canClose && state?.context === context ? state : null;
  const reason = form?.reason.trim() ?? '';
  const valid = reason.length > 0 && reason.length <= REASON_MAX_LENGTH && form?.confirmed === true;
  const text = closure ? closureText(closure) : null;
  return <Card className="p-4" data-testid="financial-disclosure-send-closure">
    <h2 className="font-semibold">Gönderimi kapatma</h2>
    {text ? <p className="mt-2 text-sm text-gray-600">{text}</p> : null}
    {canClose && !form ? <Button variant="outline" className="mt-3" onClick={() => {
      setMessage(null); setState({ context, reason: '', confirmed: false });
    }}>Gönderimi kapat</Button> : null}
    {form && closure ? <form className="mt-3 space-y-3" onSubmit={event => {
      event.preventDefault();
      if (!valid || mutation.isPending) return;
      setMessage(null);
      mutation.mutate({ context, clientId, versionId, reason, expectedStatus: status });
    }}>
      <p className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
        {closure.mayHaveReachedClient ? 'E-posta müvekkile ulaşmış olabilir.' : 'E-posta sağlayıcısı bu e-postayı kabul etmedi.'}{' '}
        E-posta yeniden gönderilmez ve bu bildirim yayımlanmaz; daha önce yayımlanmış bir sürüm varsa güncel kalır.{' '}
        Yeni bildirim için iki yeni onay ve yeniden alıcı seçimi gerekir{closure.mayHaveReachedClient ? '; ilk e-posta ulaşmışsa müvekkil iki bildirim görebilir' : ''}.
      </p>
      <label className="block text-sm">Kapatma gerekçesi (büro içi)
        <textarea aria-label="Kapatma gerekçesi (büro içi)" className="mt-1 block w-full rounded border p-2" value={form.reason}
          maxLength={REASON_MAX_LENGTH} disabled={mutation.isPending} onChange={event => setState({ ...form, reason: event.target.value })} />
      </label>
      <p className="text-sm text-gray-600">Gerekçe müvekkile gösterilmez; işlem kaydında kapatan kişiyle birlikte saklanır. Gönderim kayıtları silinmez.</p>
      <label className="block text-sm"><input type="checkbox" checked={form.confirmed} disabled={mutation.isPending}
        onChange={event => setState({ ...form, confirmed: event.target.checked })} /> Gönderimin kapatılacağını ve işlemin geri alınamayacağını onaylıyorum.</label>
      <Button type="submit" disabled={!valid || mutation.isPending}>Kapatmayı onayla</Button>
      <Button type="button" variant="outline" disabled={mutation.isPending} onClick={() => setState(null)}>Vazgeç</Button>
    </form> : null}
    {shownMessage ? <p className="mt-3 text-sm" role={shownMessage.error ? 'alert' : 'status'}>{shownMessage.text}</p> : null}
  </Card>;
}
