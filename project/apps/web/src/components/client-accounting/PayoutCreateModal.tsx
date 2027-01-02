'use client';

/**
 * TM3 Faz 7 / PAYOUT-APPROVAL-2 PR-2b — Müvekkile ödeme ONAY TALEBİ modalı (POST /client-payouts/request).
 *
 * D1 (KIRMIZI ÇİZGİ): Payout = ClientPayout + CLIENT_PAYOUT_SENT. Proceeds/dağıtım tarafında
 * kapanır; masraf-avansı defterine YAZILMAZ. Bu UI'da defter adı geçmez.
 *
 * PR-2b: Bu modal artık DOĞRUDAN payout KAYDETMEZ — yalnız bir OfficeApprovalRequest (onay talebi)
 * oluşturur (Tasarım B). ClientPayout satırı, talep onaylandıktan SONRA, ayrı bir "Kesinleştir"
 * aksiyonuyla (bkz. PendingPayoutRequests.tsx) yaratılır. Bu, PARTNER/MANAGER onayı olmadan hiçbir
 * müvekkile-ödeme kaydının kesinleşmemesini garanti eder (self-approval yasağı — DBIND governance).
 *
 * UI outstanding HESAPLAMAZ: gösterilen/ön-kontrolde kullanılan tutar backend'den gelir
 * (prop). amount<=outstanding yalnız erken uyarı; KESİN otorite backend (finalize anında,
 * idempotency-conflict, scope doğrulaması da backend'de).
 */

import { useState } from 'react';
import { createIdempotencyKey } from '@/lib/idempotency-key';
import { resolveMoneyInput } from '@/lib/money-input';
import { useMutation } from '@tanstack/react-query';
import { Button, Spinner } from '@hukuk/ui';
import { X, AlertCircle, Wallet } from 'lucide-react';
import { clientAccountingApi, formatMoneyString, type RequestPayoutResult } from '@/lib/api/client-accounting';

interface PayoutCreateModalProps {
  caseId: string;
  caseClientId: string;
  currency: string;
  /** Backend'den gelen güncel müvekkile-borç (string). null=henüz yok. UI HESAPLAMAZ. */
  outstanding: string | null;
  caseLabel: string;
  onClose: () => void;
  onSuccess: (result: RequestPayoutResult) => void;
}

function genIdempotencyKey(): string {
  // WSMR-A4c: Math.random fallback KALDIRILDI (backend dedupe sozlesmesi).
  return createIdempotencyKey('payout');
}


/** Backend hata mesajını kullanıcı diline çevirir (mesaj backend otoritesini değiştirmez). */
function friendlyError(message: string): string {
  const m = message || '';
  if (/aşamaz|outstanding/i.test(m)) return `Tutar, müvekkile borcunu (net) aşıyor. ${m}`;
  if (/idempotency|farklı payload/i.test(m)) {
    return 'Bu ödeme anahtarı farklı bir tutarla zaten kullanılmış (idempotency çakışması). Sayfayı yenileyip tekrar deneyin.';
  }
  if (/geçersiz|yabancı|uygun rolde/i.test(m)) return `Dosya/alacaklı doğrulaması başarısız: ${m}`;
  return m || 'Onay talebi oluşturulamadı.';
}

export function PayoutCreateModal({
  caseId,
  caseClientId,
  currency,
  outstanding,
  caseLabel,
  onClose,
  onSuccess,
}: PayoutCreateModalProps) {
  // idempotencyKey YAŞAM DÖNGÜSÜ:
  //  - Lazy initializer (genIdempotencyKey FONKSİYON referansı) → MOUNT başına BİR KEZ üretilir
  //    (her render'da değil). Aynı submit/retry boyunca SABİT kalır → aynı payload retry idempotent.
  //  - Bu modal page'de KOŞULLU render edilir ({showPayoutModal && ...}); başarı/iptal sonrası
  //    setShowPayoutModal(false) → UNMOUNT. Bir sonraki "Ödeme Talebi Oluştur" → fresh MOUNT → YENİ key.
  //  - Sonuç: aynı sayfa oturumunda ikinci ödeme ESKİ key'i KULLANMAZ → hatalı
  //    IDEMPOTENCY_KEY_CONFLICT ile yanlışlıkla bloke OLMAZ. (kanıt: payout-create-modal-idempotency.test.tsx)
  // WSMR-A4c: guvenli entropy YOKSA anahtar URETILMEZ ve mutation BASLATILMAZ.
  // Lazy initializer ATARSA bilesen coker; bu yuzden hata state'e alinir.
  const [keyState] = useState<{ key: string | null; error: string | null }>(() => {
    try {
      return { key: genIdempotencyKey(), error: null };
    } catch (e) {
      return { key: null, error: e instanceof Error ? e.message : 'Güvenli anahtar üretilemedi.' };
    }
  });
  const idempotencyKey = keyState.key;
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [validationError, setValidationError] = useState<string | null>(null);

  // Guvenli entropy yoksa kullaniciya GORUNUR bildirim (butonlar da kapali).
  const entropyError = keyState.error;

  const outstandingNum =
    outstanding != null && Number.isFinite(Number(outstanding)) ? Number(outstanding) : null;

  const resolved = resolveMoneyInput(amount);

  const mutation = useMutation({
    mutationFn: () => {
      // Fail-closed: guvenli anahtar yoksa API'ye HIC gidilmez.
      if (!idempotencyKey) throw new Error('INSECURE_ENTROPY');
      if (!resolved.ok) throw new Error(resolved.message);
      return clientAccountingApi.requestPayout({
        caseId,
        caseClientId,
        amount: resolved.amount,
        currency,
        note: note.trim() || undefined,
        idempotencyKey,
      });
    },
    onSuccess: (result) => onSuccess(result),
  });

  const exceedsOutstanding = outstandingNum != null && resolved.ok && Number(resolved.amount) > outstandingNum;
  // Yazılmış ama okunamayan tutarın nedeni hemen gösterilir ("Devam" kapalı kalır); boş alanda uyarı çıkmaz.
  const amountError = !resolved.ok && resolved.reason !== 'EMPTY' ? resolved.message : null;

  const goConfirm = () => {
    setValidationError(null);
    if (!resolved.ok) {
      setValidationError(resolved.message);
      return;
    }
    if (exceedsOutstanding) {
      setValidationError(
        `Tutar, müvekkile borcunu (${formatMoneyString(String(outstandingNum), currency)}) aşamaz.`,
      );
      return;
    }
    setStep('confirm');
  };

  const submitError = mutation.isError ? friendlyError((mutation.error as Error)?.message) : null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-white rounded-lg w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="flex justify-between items-center p-4 border-b">
          <div className="flex items-center gap-2">
            <Wallet className="w-5 h-5 text-emerald-600" />
            <h3 className="font-semibold">Müvekkile Ödeme Talebi Oluştur</h3>
          </div>
          <button onClick={onClose} aria-label="Kapat">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <div className="text-xs text-gray-500">
            <div>
              Dosya: <span className="text-gray-800">{caseLabel}</span>
            </div>
            <div className="mt-1">
              Müvekkile borç (net):{' '}
              <span className="font-medium text-emerald-700">
                {outstandingNum != null ? formatMoneyString(String(outstandingNum), currency) : '—'}
              </span>
            </div>
          </div>

          {step === 'form' ? (
            <>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Tutar ({currency})</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setValidationError(null);
                  }}
                  placeholder="0,00"
                  className="w-full border rounded px-3 py-2 text-sm"
                  autoFocus
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Not (opsiyonel)</label>
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="w-full border rounded px-3 py-2 text-sm"
                />
              </div>
              {/* WSMR-A4c: guvenli anahtar uretilemediyse islem BASLATILAMAZ. */}
              {entropyError && (
                <div className="flex items-center gap-2 text-red-600 text-xs" role="alert">
                  <AlertCircle className="w-4 h-4" />
                  {entropyError}
                </div>
              )}
              {(amountError ?? validationError) && (
                <div className="flex items-center gap-2 text-red-600 text-xs" role="alert">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  {amountError ?? validationError}
                </div>
              )}
              <p className="text-[11px] text-gray-400">
                Tutarın müvekkile borcu aşıp aşmadığı backend tarafından kesin kontrol edilir.
              </p>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" onClick={onClose}>
                  Vazgeç
                </Button>
                <Button onClick={goConfirm} disabled={!resolved.ok || exceedsOutstanding || !idempotencyKey}>
                  Devam
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="rounded-md bg-gray-50 border p-3 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-500">Tutar</span>
                  <span className="font-semibold text-emerald-700">
                    {resolved.ok ? formatMoneyString(resolved.amount, currency) : '—'}
                  </span>
                </div>
                {note.trim() && (
                  <div className="flex justify-between mt-1">
                    <span className="text-gray-500">Not</span>
                    <span className="text-gray-800">{note.trim()}</span>
                  </div>
                )}
              </div>
              <p className="text-xs text-gray-600">
                Bu tutarda payout <strong>onay talebi</strong> oluşturulacak; sizden başka bir yetkili
                onayladıktan sonra kesinleştirilebilecektir. Devam edilsin mi?
              </p>
              {submitError && (
                <div className="flex items-start gap-2 text-red-600 text-xs">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  {submitError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" onClick={() => setStep('form')} disabled={mutation.isPending}>
                  Geri
                </Button>
                <Button onClick={() => mutation.mutate()} disabled={mutation.isPending || !idempotencyKey}>
                  {mutation.isPending ? <Spinner className="w-4 h-4" /> : 'Onay Talebi Oluştur'}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default PayoutCreateModal;
