"use client";

/**
 * Oluşmamış otomatik masraf setleri (dosya sayfası, Finans bölümü) — F06 R03 PR-2.
 *
 * Otomasyon masraf hedefini SEÇMEZ; set oluşmadıysa neden sunucudan okunur (hedef seçimi gerekli / alacaklı ilişkisi eksik /
 * dövizli matrah / beklenmeyen hata). Karar, metin ve aday listesi SUNUCUDANDIR; istemci neden üretmez, tutar hesaplamaz.
 * Oluşturulabilir sette kullanıcı hedefi seçip seti buradan oluşturur: açılış seti açılış ucundan, aşama seti aşama geçişinin
 * kimliğiyle (istek anahtarını sunucu geçişten türetir → aynı geçiş için tek set; çift tıklama ikinci talep yazmaz).
 * Kapalı / arşivdeki dosyada (`closedCase`) set yalnız gerekçe yazılarak oluşturulur (FINAL R03 K-EK-07); uyarı metni sunucudandır.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "@/lib/api/client";
import { readFailureText } from "./read-failure-text";
import { toActionError } from "@/lib/action-error";

export interface AutomaticExpenseSetGap {
  kind: "OPENING" | "STAGE_TRANSITION";
  stageCode: string;
  stageName: string;
  transitionId?: string;
  occurredAt?: string;
  reasonCode: string;
  message: string;
  creatable: boolean;
}

export interface AutomaticExpenseSetStatus {
  caseId: string;
  target: { available: boolean; selectionRequired: boolean; candidates: Array<{ clientId: string; name: string }> };
  /** Yalnız kapalı / arşivdeki dosyada: set gerekçesiz oluşturulamaz. */
  closedCase?: { message: string };
  gaps: AutomaticExpenseSetGap[];
}

const REASON_LABEL: Record<string, string> = {
  EXPENSE_TARGET_REQUIRED: "Hedef seçimi gerekli",
  EXPENSE_TARGET_MISSING: "Alacaklı ilişkisi eksik",
  STAGE_EXPENSE_FX_BASIS_POLICY_MISSING: "Dövizli matrah",
  OPENING_EXPENSE_FX_BASIS_POLICY_MISSING: "Dövizli matrah",
  EXPENSE_CLOSED_CASE_REASON_REQUIRED: "Gerekçe gerekli",
  TARIFF_ITEM_MISSING: "Tarife kayıtlı değil",
  OPENING_EXPENSE_PRINCIPAL_MISSING: "Asıl alacak kayıtlı değil",
  OPENING_EXPENSE_PRINCIPAL_BASIS_UNDECIDED: "Peşin harç matrahı belirlenmedi",
  OPENING_EXPENSE_PRINCIPAL_CONFLICT: "Alacak kayıtları uyuşmuyor",
  INTEREST_RATE_UNAVAILABLE: "Faiz oranı eksik",
  DUE_CANONICAL_BINDING_AMBIGUOUS: "Alacak kaydının bağı okunamadı",
  DUE_CANONICAL_CURRENCY_MISMATCH: "Alacak kaydının bağı okunamadı",
  AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE: "Beklenmeyen hata",
};

const gapKey = (gap: AutomaticExpenseSetGap) => (gap.kind === "OPENING" ? "OPENING" : `STAGE:${gap.transitionId}`);

interface Props {
  caseId: string;
  refreshKey?: number | string;
  /** Set oluşturulduktan sonra (masraf listesi yeniden okunsun). */
  onCreated?: () => void | Promise<void>;
}

export function AutomaticExpenseSetNotice({ caseId, refreshKey, onCreated }: Props) {
  const [status, setStatus] = useState<AutomaticExpenseSetStatus | null>(null);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [result, setResult] = useState<{ key: string; ok: boolean; message: string } | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const inFlight = useRef(false);
  const currentCase = useRef(caseId);

  useEffect(() => {
    currentCase.current = caseId;
    inFlight.current = false;
    setStatus(null); setSelected({}); setReasons({}); setBusyKey(null); setResult(null); setLoadFailure(null);
  }, [caseId]);

  useEffect(() => {
    if (!caseId) return;
    let active = true;
    (async () => {
      try {
        const response = await apiClient.get<AutomaticExpenseSetStatus>(`/expense-requests/case/${caseId}/automatic-sets`);
        if (!active) return;
        setStatus(response?.data ?? null);
        setLoadFailure(null);
      } catch (error) {
        if (!active) return;
        setStatus(null);
        setLoadFailure(readFailureText(error, "Otomatik masraf setlerinin durumu"));
      }
    })();
    return () => {
      active = false;
    };
  }, [caseId, refreshKey, reloadTick]);

  const create = useCallback(async (gap: AutomaticExpenseSetGap, clientId: string | undefined, closedCaseReason: string | undefined) => {
    if (inFlight.current) return; // çift tıklama: ikinci istek başlatılmaz
    const key = gapKey(gap);
    const forCase = caseId;
    const closedCase = closedCaseReason === undefined ? {} : { closedCaseReason };
    inFlight.current = true; setBusyKey(key); setResult(null);
    try {
      if (gap.kind === "OPENING") {
        await apiClient.post(`/expense-requests/case/${forCase}/opening`, { clientId, ...closedCase });
      } else {
        await apiClient.post(`/expense-requests/case/${forCase}/stage/${gap.stageCode}`, { automationTransitionId: gap.transitionId, clientId, ...closedCase });
      }
      if (currentCase.current !== forCase) return;
      setResult({ key, ok: true, message: `${gap.stageName} oluşturuldu.` });
      setReloadTick((tick) => tick + 1);
      try { await onCreated?.(); } catch { /* liste yenilenemedi: set oluştu, bölüm kendi durumunu yazar */ }
    } catch (error) {
      if (currentCase.current !== forCase) return;
      const failure = toActionError(error, "Masraf seti oluşturulamadı.");
      setResult({
        key,
        ok: false,
        message: failure.code === "IDEMPOTENCY_KEY_CONFLICT"
          ? "Bu masraf seti başka bir hedefle zaten oluşturulmuş. Masraf Talepleri listesini kontrol edin."
          : failure.message,
      });
      setReloadTick((tick) => tick + 1); // neden değişmiş olabilir (ör. alacaklı eklendi / set başkasınca oluşturuldu)
      try { await onCreated?.(); } catch { /* liste yenilenemedi: bölüm kendi durumunu yazar */ }
    } finally {
      if (currentCase.current === forCase) { inFlight.current = false; setBusyKey(null); }
    }
  }, [caseId, onCreated]);

  if (loadFailure) {
    // Okuma hatası "eksik set yok" ile karıştırılmaz
    return (
      <div data-testid="otomatik-masraf-seti-okunamadi" className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
        {loadFailure}
      </div>
    );
  }

  const gaps = status?.gaps ?? [];
  if (gaps.length === 0) {
    // Eksik kalmadıysa da son işlemin sonucu görünür (başarısız sonuç sessizce kaybolmaz)
    if (!result) return null;
    return (
      <p role={result.ok ? "status" : "alert"} data-testid="otomatik-masraf-seti-sonuc" className={result.ok ? "text-xs text-emerald-700" : "text-xs text-red-700"}>
        {result.message}
      </p>
    );
  }
  // Sonucun satırı artık listede yoksa (set oluştu / başkasınca oluşturuldu, başka eksikler duruyor) sonuç kutunun üstünde görünür
  const orphanResult = result && !gaps.some((gap) => gapKey(gap) === result.key) ? result : null;
  const candidates = status?.target.candidates ?? [];
  const selectionRequired = status?.target.selectionRequired === true;
  // Gerekçe yalnız bu ekrandan oluşturulabilen set için istenir
  const closedCase = gaps.some((gap) => gap.creatable) ? status?.closedCase : undefined;

  return (
    <div data-testid="otomatik-masraf-seti-uyari" className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2">
      <p className="text-xs font-semibold text-amber-800 uppercase tracking-wide">Oluşturulmamış otomatik masraf setleri</p>
      {orphanResult && (
        <p role={orphanResult.ok ? "status" : "alert"} data-testid="otomatik-masraf-seti-sonuc" className={orphanResult.ok ? "text-xs text-emerald-700" : "text-xs text-red-700"}>
          {orphanResult.message}
        </p>
      )}
      {closedCase && <p data-testid="otomatik-masraf-seti-kapali-dosya" className="text-xs font-medium text-amber-900">{closedCase.message}</p>}
      {gaps.map((gap) => {
        const key = gapKey(gap);
        const chosen = selected[key] ?? "";
        const clientId = selectionRequired ? chosen || undefined : undefined;
        const closedCaseReason = closedCase ? (reasons[key] ?? "").trim() : undefined;
        const disabled = busyKey !== null || (selectionRequired && !chosen) || closedCaseReason === "";
        return (
          <div key={key} data-testid="otomatik-masraf-seti-satir" data-reason={gap.reasonCode} className="rounded border border-amber-200 bg-white p-2 text-xs text-slate-700">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{gap.stageName}</span>
              <span className="rounded bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800">{REASON_LABEL[gap.reasonCode] ?? "Oluşturulmadı"}</span>
            </div>
            <p className="mt-1">{gap.message}</p>
            {gap.creatable && (
              <div className="mt-2 flex flex-wrap items-end gap-2">
                {selectionRequired && (
                  <label className="block">
                    Masraf hedefi
                    <select
                      aria-label={`${gap.stageName} masraf hedefi`}
                      value={chosen}
                      disabled={busyKey !== null}
                      onChange={(event) => setSelected((previous) => ({ ...previous, [key]: event.target.value }))}
                      className="mt-1 block rounded border px-2 py-1"
                    >
                      <option value="">Hedef müvekkili seçin</option>
                      {candidates.map((candidate) => <option key={candidate.clientId} value={candidate.clientId}>{candidate.name}</option>)}
                    </select>
                  </label>
                )}
                {closedCase && (
                  <label className="block w-full">
                    Kapalı dosyada masraf gerekçesi (zorunlu)
                    <textarea
                      aria-label={`${gap.stageName} kapalı dosya gerekçesi`}
                      value={reasons[key] ?? ""}
                      disabled={busyKey !== null}
                      rows={2}
                      onChange={(event) => setReasons((previous) => ({ ...previous, [key]: event.target.value }))}
                      className="mt-1 block w-full rounded border px-2 py-1"
                    />
                  </label>
                )}
                <button type="button" disabled={disabled} onClick={() => create(gap, clientId, closedCaseReason)} className="rounded border border-amber-300 bg-amber-100 px-2 py-1 font-medium text-amber-900 disabled:opacity-50">
                  {busyKey === key ? "Oluşturuluyor…" : "Masraf setini oluştur"}
                </button>
              </div>
            )}
            {result?.key === key && <p role={result.ok ? "status" : "alert"} className="mt-1">{result.message}</p>}
          </div>
        );
      })}
    </div>
  );
}

export default AutomaticExpenseSetNotice;
