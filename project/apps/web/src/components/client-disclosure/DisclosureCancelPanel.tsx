'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, Card } from '@hukuk/ui';
import { useAuth } from '@/lib/auth-context';
import type { ApiHttpError } from '@/lib/api-error';
import {
  clientFinancialDisclosureApi,
  type OfficeDisclosureActionCapabilities,
  type OfficeDisclosureStatus,
} from '@/lib/api/client-financial-disclosure';
import type { DisclosureCommandOutcome } from './disclosure-command-outcome';

const REASON_MAX_LENGTH = 500;
const SOURCE_GATE_CODES: readonly string[] = ['DISCLOSURE_SOURCE_STATE_INVALID', 'DISCLOSURE_SOURCE_NOT_FOUND'];
const SURFACES =['office-list', 'office-detail', 'office-history', 'office-timeline', 'office-preview'] as const;

type Form = { context: string; reason: string; confirmed: boolean };
type Command =
  | { kind: 'CANCEL'; context: string; clientId: string; versionId: string; reason: string; expectedStatus: OfficeDisclosureStatus }
  | { kind: 'REISSUE'; context: string; clientId: string; versionId: string };

/**
 * F09 R03 PR-3 — ÇIKIŞ YOLLARI (tercih 1 / 2).
 *
 * - "Vazgeç / iptal et": müvekkile gönderimi başlamamış bildirimi zorunlu gerekçeyle iptal eder. Gerekçe büro
 *   içidir (müvekkile gösterilmez). Ekranın gördüğü durum komutla birlikte gider; durum bu arada değiştiyse
 *   sunucu işlemi yapmaz ve kullanıcıdan yenilemesi istenir.
 * - "Yeni bildirim hazırla": iptal edilmiş ya da geri alınmış bildirimin yerine aynı tahsilat için yeni taslak
 *   açar; onaylar ve alıcı seçimi baştan alınır.
 *
 * Düğmeler yalnız sunucunun verdiği yetenekle görünür; yetki, durum ve eşzamanlılık kapıları sunucudadır.
 *
 * Cagrildigi yerler:
 * - FinancialDisclosureWorkspace -> seçili sürümün detayı; yetenek ve gösterilecek sonuç yoksa hiçbir şey çizmez.
 */
export function DisclosureCancelPanel({ clientId, versionId, status, actions, onSelectVersion, onResult }: {
  clientId: string; versionId: string; status: OfficeDisclosureStatus;
  actions: OfficeDisclosureActionCapabilities; onSelectVersion: (id: string) => void;
  /** Y-32: verilirse sonuç, panel kalksa bile buraya bildirilir; verilmezse panelde gösterilir. */
  onResult?: (outcome: DisclosureCommandOutcome) => void;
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
  const form = state?.context === context ? state : null;
  const active = (key: string) => mounted.current && current.current === key;
  const refresh = (scopeClientId: string) => Promise.all(SURFACES.map(surface =>
    queryClient.invalidateQueries({ queryKey: ['client-financial-disclosures', surface, scopeClientId] })));
  const mutation = useMutation({
    mutationFn: async (command: Command) => {
      if (command.kind === 'CANCEL') {
        const result = await clientFinancialDisclosureApi.cancel(command.versionId, command.reason, command.expectedStatus);
        if (result?.status !== 'CANCELLED') throw new Error('Cancellation unavailable');
        return { kind: 'CANCEL' as const, id: command.versionId };
      }
      const result = await clientFinancialDisclosureApi.reissue(command.clientId, command.versionId);
      if (!result?.disclosureVersionId || result.disclosureVersionId === command.versionId) throw new Error('Reissue unavailable');
      return { kind: 'REISSUE' as const, id: result.disclosureVersionId };
    },
    onSuccess: async (result, command) => {
      await refresh(command.clientId);
      const text = result.kind === 'CANCEL'
        ? 'Bildirim iptal edildi. Müvekkile gönderim yapılmadı; daha önce yayımlanmış bir sürüm varsa güncel kalır.'
        : 'Yeni bildirim taslağı açıldı. Onaylar ve alıcı seçimi baştan alınır.';
      if (onResult) {
        if (current.current !== command.context) return;
        setState(null);
        setMessage(null);
        onResult({ clientId: command.clientId, versionId: command.versionId, error: false, text,
          ...(result.kind === 'REISSUE' ? { openVersionId: result.id } : {}) });
        return;
      }
      if (!active(command.context)) return;
      setState(null);
      setMessage({ context: command.context, error: false, text });
      if (result.kind === 'REISSUE') onSelectVersion(result.id);
    },
    onError: async (error: ApiHttpError, command) => {
      // Sunucu "durum değişti / artık yapılamaz" dediyse ekran bayattır: yüzeyler yenilenir, ayrıntı gösterilmez.
      const conflict = error.status === 409;
      // Yeni bildirimde kaynak kapısı: sürümün durumu değişmemiştir, dayanak kayıt geçersizdir. Yalnız sunucunun
      // kapalı küme kodu okunur; sunucu iletisi ekrana taşınmaz. "Gönderimi başladı" yalnız iptal için söylenir.
      const sourceGone = conflict && command.kind === 'REISSUE' &&
        SOURCE_GATE_CODES.includes((error.body as { code?: unknown } | null | undefined)?.code as string);
      if (conflict) await refresh(command.clientId);
      const text = !conflict
        ? 'İşlem tamamlanamadı. Güncel yetki ve bildirim durumunu kontrol edin.'
        : sourceGone
          ? 'Bu bildirimin dayandığı tahsilat veya dağıtım kaydı artık geçerli değil; bu kayıt için yeni bildirim hazırlanamaz.'
          : command.kind === 'REISSUE'
            ? 'Bildirimin durumu değişti; yeni bildirim hazırlanmadı. Güncel durumu kontrol edin.'
            : 'Bildirimin durumu değişti ya da gönderimi başladı; işlem yapılmadı. Güncel durumu kontrol edin.';
      if (active(command.context)) setMessage({ context: command.context, error: true, text });
      else if (current.current === command.context) {
        onResult?.({ clientId: command.clientId, versionId: command.versionId, error: true, text });
      }
    },
  });
  const authenticated = Boolean(user?.id && user?.tenantId);
  // İşlem sonrası yetenek kalmasa da (ör. iptal edilen düzeltme taslağı) sonuç bildirimi görünür kalır.
  const shownMessage = message?.context === context ? message : null;
  if (!authenticated || (!actions.canCancel && !actions.canPrepareNew && !shownMessage)) return null;
  const reason = form?.reason.trim() ?? '';
  return <Card className="p-4">
    <h2 className="font-semibold">Bildirimden vazgeçme</h2>
    <div className="mt-3 flex gap-2">
      {actions.canCancel ? <Button variant="outline" disabled={mutation.isPending} onClick={() => {
        setMessage(null); setState({ context, reason: '', confirmed: false });
      }}>Vazgeç / iptal et</Button> : null}
      {actions.canPrepareNew ? <Button variant="outline" disabled={mutation.isPending} onClick={() => {
        if (mutation.isPending) return;
        setMessage(null); setState(null);
        mutation.mutate({ kind: 'REISSUE', context, clientId, versionId });
      }}>Yeni bildirim hazırla</Button> : null}
    </div>
    {form && actions.canCancel ? <form className="mt-3 space-y-3" onSubmit={event => {
      event.preventDefault();
      if (!actions.canCancel || !reason || reason.length > REASON_MAX_LENGTH || !form.confirmed || mutation.isPending) return;
      mutation.mutate({ kind: 'CANCEL', context, clientId, versionId, reason, expectedStatus: status });
    }}>
      <label className="block text-sm">İptal gerekçesi (büro içi)
        <textarea aria-label="İptal gerekçesi (büro içi)" className="mt-1 block w-full rounded border p-2" value={form.reason}
          maxLength={REASON_MAX_LENGTH} disabled={mutation.isPending} onChange={event => setState({ ...form, reason: event.target.value })} />
      </label>
      <p className="text-sm text-gray-600">Gerekçe müvekkile gösterilmez; işlem kaydında iptal eden kişiyle birlikte saklanır. İptal edilen bildirim silinmez ve yeniden açılamaz.</p>
      <label className="block text-sm"><input type="checkbox" checked={form.confirmed} disabled={mutation.isPending}
        onChange={event => setState({ ...form, confirmed: event.target.checked })} /> Bu bildirimin iptal edileceğini, alınmış onayların geçersiz kalacağını ve işlemin geri alınamayacağını onaylıyorum.</label>
      <Button type="submit" disabled={mutation.isPending || !reason || !form.confirmed}>Bildirimi iptal et</Button>
      <Button type="button" variant="outline" disabled={mutation.isPending} onClick={() => setState(null)}>Kapat</Button>
    </form> : null}
    {shownMessage ? <p className="mt-3 text-sm" role={shownMessage.error ? 'alert' : 'status'}>{shownMessage.text}</p> : null}
  </Card>;
}
