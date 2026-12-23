'use client';

// F09 K18 — bildirim geçmişi izni ekranı. Yönetici, bir kullanıcının büronun BÜTÜN bildirim geçmişini görmesine izin verir
// ya da izni geri alır. Yetki kararı sunucudadır (güncel yönetici rolü); her değişiklik denetim kaydı yazar.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { History, RefreshCw } from 'lucide-react';
import { DisclosureSectionClosed, isRestrictedProfileRefusal } from '@/components/client-disclosure/DisclosureSectionClosed';
import { api } from '@/lib/api';
import { isDefiniteRefusal, toActionErrorMessage } from '@/lib/action-error';
import { TURKEY_CALENDAR_TIME_ZONE } from '@/lib/turkey-calendar';
import { useSubmitLock } from '@/lib/use-submit-lock';

const ENDPOINT = '/client-notifications/history-audit-permissions';

type Access = 'ADMIN' | 'ALLOWED' | 'SCHEDULED' | 'DENIED' | 'NONE';
interface PermissionRow {
  userId: string;
  name: string;
  isActive: boolean;
  access: Access;
  effective: boolean;
  validFrom: string | null;
  validUntil: string | null;
}
const statusOf = (error: unknown): number | undefined => {
  const e = error as { status?: number; response?: { status?: number } } | null;
  return e?.status ?? e?.response?.status;
};
type Load = 'loading' | 'ready' | 'adminOnly' | 'closed' | 'error';

const ACCESS: Record<Access, [string, string]> = {
  ADMIN: ['Yönetici, izin gerekmez', 'bg-indigo-50 text-indigo-700'],
  ALLOWED: ['İzinli', 'bg-green-50 text-green-700'],
  SCHEDULED: ['İleri tarihli izin', 'bg-blue-50 text-blue-700'],
  DENIED: ['Açık ret kaydı var', 'bg-red-50 text-red-700'],
  NONE: ['İzin yok', 'bg-gray-100 text-gray-600'],
};
const day = new Intl.DateTimeFormat('tr-TR', { timeZone: TURKEY_CALENDAR_TIME_ZONE, day: '2-digit', month: '2-digit', year: 'numeric' });
const fmt = (iso: string) => day.format(new Date(iso));

function period(row: PermissionRow): string {
  if (row.access !== 'ALLOWED' && row.access !== 'SCHEDULED') return '';
  const end = row.validUntil ? `Bitiş ${fmt(row.validUntil)}` : 'Süresiz';
  return row.access === 'SCHEDULED' && row.validFrom ? `Başlangıç ${fmt(row.validFrom)}, ${end}` : end;
}

export default function NotificationHistoryPermissionsPage() {
  const { run, isMounted } = useSubmitLock();
  const [rows, setRows] = useState<PermissionRow[]>([]);
  const [load, setLoad] = useState<Load>('loading');
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  const read = useCallback(async () => {
    try {
      const response = await api.get(ENDPOINT);
      const list = response.data?.data as unknown;
      if (!Array.isArray(list)) throw new Error('MALFORMED_PERMISSION_LIST');
      if (!isMounted()) return;
      setRows(list as PermissionRow[]);
      setLoad('ready');
    } catch (error) {
      if (!isMounted()) return;
      setRows([]);
      setLoad(isRestrictedProfileRefusal(error) ? 'closed' : statusOf(error) === 403 ? 'adminOnly' : 'error');
    }
  }, [isMounted]);

  useEffect(() => { void read(); }, [read]);

  const open = (userId: string) => { setOpenId(userId); setUntil(''); setReason(''); setNotice(null); };

  const change = (row: PermissionRow, kind: 'grant' | 'revoke') => void run(async () => {
    setBusy(true);
    setNotice(null);
    const note = reason.trim() ? { reason: reason.trim() } : {};
    try {
      await api.post(`${ENDPOINT}/${encodeURIComponent(row.userId)}${kind === 'revoke' ? '/revoke' : ''}`,
        // Seçilen gün Türkiye saatiyle gün sonuna kadar geçerlidir.
        kind === 'grant' && until ? { ...note, validUntil: `${until}T23:59:59+03:00` } : note);
      if (!isMounted()) return;
      setNotice({ text: kind === 'grant' ? `${row.name} için izin verildi.` : `${row.name} için izin geri alındı.`, error: false });
      setOpenId(null);
    } catch (error) {
      if (!isMounted()) return;
      const restricted = isRestrictedProfileRefusal(error);
      if (restricted) setOpenId(null); // yeniden denemek aynı reddi üretir
      setNotice({
        text: restricted ? 'Bu kurulumda bildirim geçmişi izni değiştirilemez. İzin değişmedi. Gerekiyorsa sistem yöneticinize başvurun.'
          : statusOf(error) === 403 ? 'Bu izni yalnız yönetici değiştirebilir. İzin değişmedi.'
          : isDefiniteRefusal(error) ? toActionErrorMessage(error, 'İzin değiştirilemedi.')
          : 'Sonuç doğrulanamadı. Güncel durum aşağıdaki listededir; tekrar denemeden önce kontrol edin.',
        error: true,
      });
    }
    await read();
    if (isMounted()) setBusy(false);
  });

  return (
    <div className="mx-auto max-w-4xl space-y-4 pb-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="rounded-lg bg-blue-100 p-2"><History className="h-5 w-5 text-blue-600" aria-hidden /></div>
          <div>
            <h1 className="text-lg font-bold text-gray-900">Bildirim Geçmişi İzni</h1>
            <p className="text-xs text-muted-foreground">
              İzinli kullanıcı büronun bütün müvekkil bildirimlerini içeriğiyle görür. Her değişiklik denetim kaydına yazılır.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-[12px] font-medium">
          <Link href="/settings/notifications" className="text-blue-700 underline">Bildirim Kontrol Merkezi</Link>
          <button type="button" disabled={busy} onClick={() => void read()}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-gray-600 hover:text-gray-900 disabled:opacity-50">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />Yenile
          </button>
        </div>
      </div>

      {notice && (
        <p role={notice.error ? 'alert' : 'status'}
          className={`rounded-lg border px-4 py-3 text-sm ${notice.error ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-green-200 bg-green-50 text-green-800'}`}>
          {notice.text}
        </p>
      )}

      {load === 'loading' && <p role="status" className="py-10 text-center text-sm text-muted-foreground">Yükleniyor...</p>}
      {load === 'adminOnly' && (
        <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-4 text-sm text-amber-900">
          Bu izni yalnız yönetici görüntüleyebilir ve değiştirebilir.
        </p>
      )}
      {load === 'closed' && <DisclosureSectionClosed />}
      {load === 'error' && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50/60 px-4 py-4 text-sm text-red-900">
          İzin listesi yüklenemedi. Yenile ile tekrar deneyin.
        </p>
      )}

      {load === 'ready' && (
        <ul className="divide-y rounded-xl border bg-white" aria-label="Kullanıcı izinleri">
          {rows.map((row) => {
            const [label, tone] = ACCESS[row.access];
            const kind = row.access === 'NONE' ? 'grant' : row.access === 'ALLOWED' || row.access === 'SCHEDULED' ? 'revoke' : null;
            return (
              <li key={row.userId} className="space-y-3 px-4 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-words font-medium text-gray-900">
                    {row.name}{!row.isActive && <span className="font-normal text-gray-500"> (pasif hesap)</span>}
                  </span>
                  <span className="text-xs text-gray-500">{period(row)}</span>
                  <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${tone}`}>{label}</span>
                  {kind && openId !== row.userId && (
                    <button type="button" disabled={busy} onClick={() => open(row.userId)}
                      aria-label={`${row.name}: ${kind === 'grant' ? 'izin ver' : 'izni geri al'}`}
                      className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-gray-50 disabled:opacity-50">
                      {kind === 'grant' ? 'İzin ver' : 'İzni geri al'}
                    </button>
                  )}
                </div>
                {row.access === 'ALLOWED' && !row.effective && (
                  <p className="text-xs text-amber-800">
                    İzin şu an işlemiyor: geçmişi görebilmesi için etkin hesabı ve tek bir etkin avukat ya da personel kartı olmalıdır.
                  </p>
                )}
                {row.access === 'DENIED' && <p className="text-xs text-gray-600">Ret kaydı bu ekrandan değiştirilemez.</p>}
                {kind && openId === row.userId && (
                  <form className="flex flex-wrap items-end gap-3 rounded-lg bg-gray-50 p-3"
                    onSubmit={(event) => { event.preventDefault(); change(row, kind); }}>
                    {kind === 'grant' && (
                      <label className="text-xs font-medium text-gray-700">
                        Son geçerli gün (boşsa süresiz)
                        <input type="date" value={until} onChange={(event) => setUntil(event.target.value)} className="mt-1 block rounded border bg-white px-2 py-1.5 text-sm" />
                      </label>
                    )}
                    <label className="min-w-40 flex-1 text-xs font-medium text-gray-700">
                      Gerekçe (isteğe bağlı)
                      <input type="text" maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} className="mt-1 block w-full rounded border bg-white px-2 py-1.5 text-sm" />
                    </label>
                    <button type="button" disabled={busy} onClick={() => setOpenId(null)} className="px-2 py-1.5 text-xs">Vazgeç</button>
                    <button type="submit" disabled={busy}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50 ${kind === 'grant' ? 'bg-blue-600' : 'bg-red-700'}`}>
                      {kind === 'grant' ? 'İzni kaydet' : 'Geri almayı onayla'}
                    </button>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
