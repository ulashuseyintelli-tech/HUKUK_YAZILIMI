'use client';

import { useState } from 'react';

/** Aylık teslim uçlarının (olağan tekrar + yeniden açma) ortak yanıtı. */
export interface MonthlyDeliveryActionResult {
  enabled: boolean;
  target: { outcome: string; reason?: string } | null;
}

/** K-EK-23 — gönderim anahtarı kapalıyken: hiçbir şey gitmedi. `held`: satır hiç denenmemiş, sırasını bekliyor. */
export const outboundDisabledText = (held = false): string =>
  `Gönderim kapalı; e-posta gönderilmedi, deneme hakkı düşmedi ve ${held ? 'teslim bekliyor' : 'teslim durumu değişmedi'}. Sistem yöneticisi gönderimi açtıktan sonra yeniden deneyin.`;

/** Olağan tekrar: kayıtlı teslimin alıcı adresi ya da belge seti değişmiş; bu işlemde gönderim yok (`native-reservation-scope-changed`).
 * Sunucu bu nedeni gönderilmiş ve sonucu belirsiz teslimde de döner; yeniden açma yalnız başarısız teslimde önerilir. */
export const reservationChangedText = (status?: string): string =>
  `Bu işlemde e-posta gönderilmedi: müvekkilin e-posta adresi ya da dönemin belge seti, teslim kaydedildikten sonra değişmiş. ${
    status === 'SENT' ? 'Bu dönemin ekstresi daha önce gönderilmiş; yeniden gönderilmez.'
      : status === 'FAILED' ? 'Müvekkil kartındaki adresi ve belge setini doğrulayın; ardından teslimi yeniden açıp gönderin.'
        : 'Önceki denemenin sonucu belirsiz; e-posta eski adrese ulaşmış olabilir, önce müvekkille teyit edin.'}`;

/** Para birimi başına setin teslimi: `held` hiç denenmemiştir (set yenilenebilir), `attempted` denenmiştir (yenilenemez). TL ekstrede verilmez. */
export type CurrencySetDelivery = 'held' | 'attempted';

/** FINAL R04 K1-B: hazır belge ortak dosyanın toplam faizini gösterdiği için gönderilmedi (`statement-renewal-required`); hiçbir şey gitmedi. */
export const renewalRequiredText = (currencySet?: CurrencySetDelivery): string =>
  `Bu işlemde e-posta gönderilmedi: hazır ekstre eski kuralla üretilmiş ve birden çok müvekkilli bir dosyanın toplam faizini gösteriyor. ${
    currencySet === 'attempted' ? 'Gönderimi denenmiş belge seti yenilenemez; dönemi müvekkille elle değerlendirin.'
      : currencySet === 'held' ? 'Gönderim hiç denenmediği için set yenilenebilir: seti yenileyin; bekleyen teslim yeni sürüme geçer.'
       : 'Güncel bilgi için ekstreyi yenileyin ve dönemi müvekkille elle değerlendirin.'}`;

/** YR-4b (talimat tercihi 26.12.2026): belgedeki bir tahsilatın anapara / faiz ayrımı doğrulanamadığı için gönderilmedi; hiçbir şey gitmedi. */
export const splitUnverifiedText = (currencySet?: CurrencySetDelivery): string =>
  `Bu işlemde e-posta gönderilmedi: ekstredeki bir tahsilatın anapara ve faiz ayrımı doğrulanamadı. Dosyanın faiz bilgilerini ve tahsilatın mahsubunu kontrol edin. ${
    currencySet === 'attempted' ? 'Gönderimi denenmiş belge seti yenilenemez; kayıtlar düzeldikten sonra dönemi müvekkille elle değerlendirin.'
      : 'Kayıtlar düzeldikten sonra ekstreyi yenileyin.'}`;

/** Belge gitmeden durduran nedenler: sonuç belirsiz değildir, e-posta çıkmamıştır. */
const BLOCKED_TEXTS: Readonly<Record<string, (currencySet?: CurrencySetDelivery) => string>> = {
  'statement-renewal-required': renewalRequiredText,
  'statement-collection-split-unverified': splitUnverifiedText,
};
export const blockedDeliveryText = (reason: string | undefined, currencySet?: CurrencySetDelivery): string | null =>
  reason !== undefined && Object.hasOwn(BLOCKED_TEXTS, reason) ? BLOCKED_TEXTS[reason](currencySet) : null;

/** F07 K14 — yeniden açmanın sonucu: ne oldu ve ne yapılmalı. TL ve dövizli ekstre ekranları ortak kullanır. */
export function reopenOutcomeText(result: MonthlyDeliveryActionResult, currencySet?: CurrencySetDelivery): string {
  if (!result.enabled) return 'Aylık teslim kapalı; işlem yapılmadı.';
  const blocked = blockedDeliveryText(result.target?.reason, currencySet);
  if (blocked) return blocked;
  switch (result.target?.outcome) {
    case 'DELIVERED': return 'Sağlayıcı kabulü kaydedildi.';
    case 'RECONCILED': return 'Gönderim kanıtı uzlaştırıldı; yeni e-posta gönderilmedi.';
    case 'RECONCILIATION_REQUIRED': return 'Sonuç belirsiz: e-posta müvekkile ulaşmış olabilir. Sistem yeniden göndermez; önce müvekkille teyit edin.';
    case 'FAILED': return 'Gönderilemedi; teslim yine kapalı. E-posta ayarlarını, ekstre şablonunu ve müvekkilin adresini kontrol edip yeniden açın.';
    case 'SKIPPED_OUTBOUND_DISABLED': return outboundDisabledText();
    case 'SKIPPED_NO_RECIPIENT': return 'Müvekkilin e-posta adresi yok; gönderim yapılmadı. Önce müvekkil kartına adres ekleyin.';
    case 'SKIPPED_ALREADY_DELIVERED': return 'Bu dönem için başka bir ekstrenin gönderim kaydı var; ikinci gönderim yapılmadı.';
    default: return result.target?.reason === 'delivery-not-closed'
      ? 'Teslim kapalı değil; gönderim yapılmadı. Olağan tekrarı kullanın.'
      : 'İşlem yapılmadı; güncel teslim durumunu kontrol edin.';
  }
}

/**
 * S34 (A) — aylık ekstre yetkili avukatın açık onayı olmadan gönderilmez. Belge ekranda incelenir; onay kutusu işaretlenmeden düğme açılmaz.
 * Çağrıldığı yerler: MonthlyStatementDeliveryRecovery, ClientLevelStatementSection, NativeClientStatementSection.
 */
export function StatementApprovalConfirm({ subject, busy, onConfirm, onCancel, children }: {
  subject: string; busy: boolean; onConfirm: () => void; onCancel: () => void; children?: React.ReactNode;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return <div role="group" aria-label="Avukat onayı" className="mt-2 w-full space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
    <p>{subject} hiç gönderilmedi; avukat onayı bekliyor. Onaylarsanız müvekkil kartında kayıtlı e-posta adresine bir kez gönderilir.</p>
    {children}
    <label className="flex items-start gap-2">
      <input type="checkbox" className="mt-1" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} />
      <span>Belgeyi ve müvekkili kontrol ettim; gönderilmesini onaylıyorum.</span>
    </label>
    <div className="flex gap-2">
      <button type="button" disabled={busy || !confirmed} onClick={onConfirm} className="rounded border bg-white px-3 py-1 disabled:opacity-50">Onayla ve gönder</button>
      <button type="button" disabled={busy} onClick={onCancel} className="rounded px-3 py-1 underline disabled:opacity-50">Vazgeç</button>
    </div>
  </div>;
}

/** F07 K14 — gerçek e-posta çıkmadan önceki açık onay. Alıcı seçtirmez: adres daima müvekkilin kayıtlı güncel adresidir. */
export function MonthlyDeliveryReopenConfirm({ subject, recipientChanged = false, busy, onConfirm, onCancel }: {
  subject: string;
  recipientChanged?: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return <div role="group" aria-label="Yeniden açma onayı" className="mt-2 w-full space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
    <p>{subject}, müvekkil kartında kayıtlı güncel e-posta adresine bir kez gönderilir. Gönderilemezse teslim kapalı kalır; sistem kendiliğinden yeniden denemez.</p>
    {recipientChanged && <p>Adres son denemeden sonra değişti; önce müvekkil kartından doğrulayın.</p>}
    <div className="flex gap-2">
      <button type="button" disabled={busy} onClick={onConfirm} className="rounded border bg-white px-3 py-1 disabled:opacity-50">Göndermeyi onayla</button>
      <button type="button" disabled={busy} onClick={onCancel} className="rounded px-3 py-1 underline disabled:opacity-50">Vazgeç</button>
    </div>
  </div>;
}
