'use client';

import { useEffect, useState } from 'react';
import { clientStatementApi } from '@/lib/api/client-statement';
import { toActionErrorMessage } from '@/lib/action-error';
import { useKeyedSubmitLock } from '@/lib/use-submit-lock';
import { MonthlyDeliveryReopenConfirm, reopenOutcomeText } from './monthly-delivery-reopen';

export interface MonthlyDeliveryRow {
  statementId: string;
  periodKey: string;
  state: string;
  attempts: number;
  nextRetryAt: string | null;
  canRecover: boolean;
  /** F07 K14: yalnız müvekkile bağlı yetkiliye dolar. */
  canReopen?: boolean;
  clientName?: string | null;
}

const LABELS: Record<string, string> = {
  SENT: 'Sağlayıcı kabulü kayıtlı', RECONCILE_SENT: 'Gönderim kanıtı uzlaştırılacak',
  RECONCILIATION_REQUIRED: 'Sonuç belirsiz — elle uzlaştırma gerekli', EXHAUSTED: 'Deneme sınırı doldu — teslim kapalı',
  RETRY_NOT_DUE: 'Tekrar zamanı bekleniyor', RETRY_ELIGIBLE: 'Güvenli tekrar yapılabilir', IN_PROGRESS: 'İşlem sürüyor',
  RECIPIENT_CHANGED: 'Alıcı adresi değişti — teslim kapalı', RECIPIENT_MISSING: 'Müvekkilin e-posta adresi yok — teslim kapalı',
  NOT_STARTED: 'Gönderim başlamadan durdu — teslim kapalı', REOPEN_FAILED: 'Yeniden açılan gönderim başarısız — teslim kapalı',
  PERIOD_DELIVERY_EXISTS: 'Bu dönem için başka bir ekstrenin gönderim kaydı var — yeniden açılamaz',
};
/** K-EK-23: gönderim kapalıyken bekletilen teslim hiç denenmemiştir (0 deneme). Denenip durmuş teslimde sayaç en az 1'dir. */
const isHeld = (row: MonthlyDeliveryRow): boolean => row.state === 'NOT_STARTED' && row.attempts === 0;
/** Satır, gönderim yeniden açıldıktan sonra da sonraki aylık koşuya kadar durur; "kapalı" yalnız şu an kapalıysa yazılır. */
const stateLabel = (row: MonthlyDeliveryRow, outboundDisabled?: boolean): string => {
  if (!isHeld(row)) return LABELS[row.state] ?? 'Durum doğrulanamadı';
  if (outboundDisabled) return 'Gönderim kapalı, bekliyor — hiç denenmedi; gönderim açılınca bir kez denenir';
  const held = 'Gönderim kapalıyken bekletildi, hiç denenmedi';
  return outboundDisabled === undefined ? held
    : `${held}; sonraki aylık koşuda bir kez denenir${row.canReopen ? ' ya da şimdi gönderebilirsiniz' : ''}`;
};
/** F07 K14: yalnız kesin gönderilmemiş (kapalı) teslim yeniden açılabilir; belirsiz ve gönderilmiş teslimde düğme hiç çıkmaz. */
const REOPENABLE = ['RECIPIENT_CHANGED', 'EXHAUSTED', 'NOT_STARTED', 'REOPEN_FAILED'];

/** Existing ADMIN diagnostic page; action permission remains independently enforced by the server. */
export function MonthlyStatementDeliveryRecovery({ rows, outboundDisabled, onRefresh }: {
  rows?: MonthlyDeliveryRow[];
  /** Bildirim özetindeki `outbound.disabled`; verilmezse şimdiki durum bilinmiyor sayılır. */
  outboundDisabled?: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const lock = useKeyedSubmitLock();
  useEffect(() => { setMessage(null); setConfirming(null); }, [rows]);

  const recover = async (row: MonthlyDeliveryRow, reopen = false) => {
    await lock.run(`monthly-delivery:${row.statementId}`, async () => {
      setBusy(row.statementId); setMessage(null); setConfirming(null);
      try {
        const result = await (reopen ? clientStatementApi.reopenMonthlyDelivery(row.statementId) : clientStatementApi.recoverMonthlyDelivery(row.statementId));
        const outcome = !result.enabled ? 'DISABLED' : result.target?.outcome;
        const text = outcome === 'SKIPPED_OUTBOUND_DISABLED' ? `Gönderim kapalı; e-posta gönderilmedi, deneme hakkı düşmedi ve ${isHeld(row) ? 'teslim bekliyor' : 'teslim durumu değişmedi'}. Sistem yöneticisi gönderimi açtıktan sonra yeniden deneyin.`
          : reopen ? reopenOutcomeText(result)
          : outcome === 'RECONCILED' ? 'Gönderim kanıtı uzlaştırıldı; yeni e-posta gönderilmedi.'
          : outcome === 'DELIVERED' ? 'Sağlayıcı kabulü kaydedildi.'
          : outcome === 'RECONCILIATION_REQUIRED' ? 'Teslim sonucu belirsiz; yeniden gönderim yapılmadı. Elle uzlaştırma gerekli.'
          : outcome === 'FAILED' ? 'Gönderim başarısız; durum kaydı korundu.'
          : outcome === 'DISABLED' ? 'Aylık teslim kapalı; işlem yapılmadı.' : 'İşlem yapılmadı; güncel teslim durumunu kontrol edin.';
        try { await onRefresh(); setMessage(text); }
        catch { setMessage(`${text} Güncel görünüm yenilenemedi; tekrar gönderim başlatmadan listeyi yenileyin.`); }
      } catch (error) { setMessage(toActionErrorMessage(error, 'Aylık teslim işlemi yapılamadı.')); }
      finally { setBusy(null); }
    });
  };

  if (!rows) return <section aria-label="Aylık ekstre teslimleri"><p role="status">Aylık teslim durumu doğrulanamadı.</p></section>;
  return <section className="rounded-xl border bg-white p-4 space-y-3" aria-label="Aylık ekstre teslimleri">
    <h2 className="font-semibold">Aylık PDF teslimleri</h2>
    <p className="text-xs text-gray-600">Belirsiz sonuçlar yeniden gönderilmez. Kapalı teslim kendiliğinden tekrarlanmaz; yalnız yetkili yeniden açabilir. Kayıtlı sağlayıcı kabulü, posta kutusuna teslim kanıtı değildir.</p>
    {message && <p role="status" className="text-sm">{message}</p>}
    {!rows.length && <p className="text-sm text-gray-500">Aylık teslim kaydı yok.</p>}
    {rows.map(row => <div key={row.statementId} className="flex flex-wrap items-center justify-between gap-3 border-t pt-2 text-sm">
      <span>{row.clientName ? `${row.clientName} · ` : ''}{row.periodKey} · {stateLabel(row, outboundDisabled)} · {row.attempts} deneme</span>
      {row.canRecover && ['RETRY_ELIGIBLE', 'RECONCILE_SENT'].includes(row.state) && <button type="button" disabled={busy !== null} onClick={() => void recover(row)} className="rounded border px-3 py-1 disabled:opacity-50">
        {busy === row.statementId ? 'İşleniyor…' : row.state === 'RECONCILE_SENT' ? 'Kanıtı uzlaştır' : 'Güvenli tekrar'}
      </button>}
      {row.canReopen && !row.canRecover && row.state === 'RECONCILE_SENT' && <button type="button" disabled={busy !== null} onClick={() => void recover(row, true)} className="rounded border px-3 py-1 disabled:opacity-50">
        {busy === row.statementId ? 'İşleniyor…' : 'Kanıtı uzlaştır'}
      </button>}
      {row.canReopen && REOPENABLE.includes(row.state) && confirming !== row.statementId && <button type="button" disabled={busy !== null} onClick={() => setConfirming(row.statementId)} className="rounded border px-3 py-1 disabled:opacity-50">
        {busy === row.statementId ? 'İşleniyor…' : 'Yeniden aç ve gönder'}
      </button>}
      {row.canReopen && REOPENABLE.includes(row.state) && confirming === row.statementId && <MonthlyDeliveryReopenConfirm
        subject={`${row.clientName || 'Müvekkil'} için ${row.periodKey} ekstresi`} recipientChanged={row.state === 'RECIPIENT_CHANGED'}
        busy={busy !== null} onConfirm={() => void recover(row, true)} onCancel={() => setConfirming(null)} />}
    </div>)}
  </section>;
}
