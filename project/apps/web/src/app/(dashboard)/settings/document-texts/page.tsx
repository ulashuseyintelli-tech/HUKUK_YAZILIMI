"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toActionErrorMessage } from "@/lib/action-error";
import { decideDocumentText, getDocumentTexts, type DocumentTextList, type DocumentTextRow, type TextDecision } from "@/lib/api/document-texts";

const STATUS: Record<DocumentTextRow["durum"], { label: string; className: string }> = {
  ONAYLI: { label: "Onaylı", className: "bg-green-100 text-green-800" },
  ONAY_BEKLIYOR: { label: "Onay bekliyor", className: "bg-amber-100 text-amber-800" },
  METIN_DEGISTI: { label: "Metin değişti, yeniden onay bekliyor", className: "bg-amber-100 text-amber-800" },
};
const time = (iso: string) => new Date(iso).toLocaleString("tr-TR", { dateStyle: "short", timeStyle: "short" });

/** Belge metinlerinin tek tek onayı (owner kararları 31.12.2026, sorular 11, 12-A, 19-A, 43). Onay yalnız ekranda görülen sürüme verilir. */
export default function DocumentTextsPage() {
  const [list, setList] = useState<DocumentTextList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const run = useCallback(async (work: () => Promise<DocumentTextList>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      setList(await work());
      return true;
    } catch (cause) {
      setError(toActionErrorMessage(cause, fallback));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  const load = useCallback(async () => {
    if (!(await run(getDocumentTexts, "Belge metinleri yüklenemedi."))) setList(null);
  }, [run]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (row: DocumentTextRow, karar: TextDecision) => {
    if (await run(() => decideDocumentText(row, karar, notes[row.anahtar] ?? ""), "Karar yazılamadı.")) setNotes((all) => ({ ...all, [row.anahtar]: "" }));
  };

  return (
    <div className="p-6">
      <div className="mb-2 flex items-center justify-between">
        <h1 className="text-2xl font-bold">Belge Metinleri</h1>
        <button type="button" onClick={() => void load()} disabled={busy} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm disabled:opacity-50">
          <RefreshCw className="h-4 w-4" /> Yenile
        </button>
      </div>
      <p className="mb-4 text-sm text-gray-600">
        Takip talebi, ödeme emri ve icra emrindeki bu cümleler onaylanmadan belgeye girmez. Her metin ayrı onaylanır; metin sonradan değişirse onay düşer.
        Örnekler uydurma tutarlarla kurulmuştur. Bir metnin gerçek dosyadaki hâlini dosya sayfasındaki &quot;Onay bekleyen belge taslağı&quot; bölümünden görebilirsiniz.
      </p>
      {list && !list.kararVerebilir && <p className="mb-4 text-sm text-amber-800">Metni yalnız büronun mali yetki sahibi onaylayabilir ve onayı geri alabilir.</p>}
      {error && <p role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
      {!list && busy && <p className="p-8 text-center text-gray-500">Yükleniyor...</p>}
      <div className="space-y-4">
        {list?.metinler.map((row) => (
          <section key={row.anahtar} aria-label={row.baslik} className="rounded-lg border bg-white p-4 text-sm">
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-semibold">{row.baslik}</h2>
              <span className={`rounded px-2 py-0.5 text-xs ${STATUS[row.durum].className}`}>{STATUS[row.durum].label}</span>
            </div>
            <p className="mt-1 text-gray-600">{row.neZaman}. {row.onaysizkenBelgeDurur ? "Onaylanana kadar bu durumdaki belge çıkmaz." : "Onaylanana kadar belge bu açıklama olmadan çıkar."}</p>
            <blockquote className="mt-2 border-l-4 border-gray-300 bg-gray-50 p-3 whitespace-pre-line">{row.ornek}</blockquote>
            <p className="mt-1 text-xs text-gray-500">{`Dayanak: ${row.dayanak}. Sürüm: ${row.surum}`}</p>
            {list.kararVerebilir && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  aria-label={`${row.baslik} için not`} placeholder="Not (isteğe bağlı)" maxLength={1000} value={notes[row.anahtar] ?? ""}
                  onChange={(e) => setNotes((all) => ({ ...all, [row.anahtar]: e.target.value }))} className="min-w-60 flex-1 rounded border px-2 py-1"
                />
                <button type="button" disabled={busy} onClick={() => void decide(row, row.durum === "ONAYLI" ? "GERI_ALMA" : "ONAY")} className="rounded border px-3 py-1 disabled:opacity-50">
                  {row.durum === "ONAYLI" ? "Onayı geri al" : "Bu metni onayla"}
                </button>
              </div>
            )}
            {row.gecmis.length > 0 && (
              <details className="mt-2 text-xs text-gray-600">
                <summary>Karar geçmişi</summary>
                <ul className="mt-1 space-y-1">
                  {row.gecmis.map((item) => (
                    <li key={`${item.ne_zaman}|${item.karar}`}>
                      {`${time(item.ne_zaman)} · ${item.kim} · ${item.karar === "ONAY" ? "onayladı" : "onayı geri aldı"} · sürüm ${item.surum}${item.not ? ` · ${item.not}` : ""}`}
                      <span className="block text-gray-500">{item.metin}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
