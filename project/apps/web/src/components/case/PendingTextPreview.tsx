"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

type DocumentType = "takip-talebi" | "odeme-emri" | "icra-emri";
const TYPES: ReadonlyArray<[DocumentType, string]> = [["takip-talebi", "Takip talebi"], ["odeme-emri", "Ödeme emri"], ["icra-emri", "İcra emri"]];

/**
 * Onay bekleyen belge metninin filigranlı ön izlemesi (owner kararları 31.12.2026, sorular 11, 12-A, 43). Belge kaydı oluşmaz, UYAP biçimi
 * yoktur; öteki belge engelleri burada da geçerlidir ve nedeni yazılır.
 */
/// <remarks>Çağrıldığı yerler: dosya sayfası ("Takip talebi ve UYAP farkı" kartının altı), DocumentGenerator (metin onayı yüzünden duran belge).</remarks>
export function PendingTextPreview({ caseId, initiallyOpen = false }: { caseId: string; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [type, setType] = useState<DocumentType>("takip-talebi");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = async (format: "pdf" | "docx") => {
    setBusy(true);
    setError(null);
    try {
      const url = URL.createObjectURL(await api.downloadApprovalPreview(caseId, type, format));
      const link = document.createElement("a");
      link.href = url;
      link.download = `ONAY-BEKLEYEN-TASLAK-${type}.${format}`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Taslak alınamadı."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-2 rounded border bg-white p-2 text-[11px]">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center justify-between gap-2">
        <span className="font-semibold text-gray-700">Onay bekleyen belge taslağı</span>
        <span className="text-[10px] text-blue-600">{open ? "Gizle" : "Göster"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <p>
            Belgede kullanılacak bir metin henüz onaylanmadıysa belge çıkmaz; metnin bu dosyadaki hâlini buradan filigranlı taslak olarak görebilirsiniz.
            Taslak icra dairesine, UYAP&apos;a ya da borçluya verilemez. Metinler Belge Metinleri ekranından onaylanır.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <label>
              Belge{" "}
              <select value={type} onChange={(e) => setType(e.target.value as DocumentType)} className="rounded border p-1">
                {TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <button type="button" disabled={busy} onClick={() => void download("pdf")} className="rounded border px-2 py-0.5 disabled:opacity-50">PDF taslağı gör</button>
            <button type="button" disabled={busy} onClick={() => void download("docx")} className="rounded border px-2 py-0.5 disabled:opacity-50">Word taslağı gör</button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-1 text-red-700">{error}</p>}
    </div>
  );
}
