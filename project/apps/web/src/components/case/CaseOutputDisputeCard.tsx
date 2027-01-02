"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

interface Difference {
  alan: string;
  takipTalebi: string;
  uyap: string;
}
interface DisputeView {
  durum: "FARK_YOK" | "FARK_VAR" | "KARAR_BEKLIYOR" | "KARSILASTIRILAMADI";
  neden?: string;
  farklar: Difference[];
  imza: string;
  karar: { karar: string; gerekce: string; kararVeren: string | null; tarih: string } | null;
  kararVerebilir: boolean;
  /** Süren fark kararla ya da kayıt düzeltilerek giderilemiyorsa nedeni; o durumda karar istenmez. */
  cozulemezNeden?: string | null;
  /** Fark olmasa da belgeleri durduran nedenler (faiz oranı / kodu, kart ile kalem çelişkisi, işlemiş faiz kalemi). */
  engeller?: string[];
}

const CHOICES: ReadonlyArray<[string, string]> = [
  ["TAKIP_TALEBI_DOGRU", "Takip talebi doğru; UYAP kaydı düzeltilecek"],
  ["UYAP_DOGRU", "UYAP kaydı doğru; takip talebinin dayandığı kayıt düzeltilecek"],
  ["IKISI_DE_DUZELTILECEK", "İkisi de düzeltilecek"],
];
const REASON_MIN = 10;

/**
 * Takip talebi ile UYAP dosyasının farkı ve avukat kararı (owner kararı 27.12.2026, soru 23). Karar tek başına belgeyi açmaz;
 * fark kayıtta giderilince ikisi birlikte açılır.
 */
export function CaseOutputDisputeCard({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<DisputeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const latest = useRef(0);
  const path = `/template-engine/cases/${caseId}/uyap-farki`;

  const load = async () => {
    const request = ++latest.current;
    try {
      const view = (await api.get<DisputeView>(path)).data;
      if (request !== latest.current) return;
      setData(view);
      setError(null);
    } catch (cause) {
      if (request === latest.current) setError(toActionErrorMessage(cause, "Takip talebi ve UYAP karşılaştırması yüklenemedi."));
    }
  };

  useEffect(() => {
    setOpen(false);
    setData(null);
    setError(null);
    setChoice("");
    setReason("");
    void load();
    return () => { latest.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- yalnız dosya değişince yeniden okunur
  }, [caseId]);

  const save = async () => {
    const request = latest.current;
    setSaving(true);
    setError(null);
    try {
      const view = (await api.post<DisputeView>(`${path}/karar`, { karar: choice, gerekce: reason.trim(), imza: data?.imza ?? "" })).data;
      if (request !== latest.current) return; // bu arada başka dosyaya geçildi
      setData(view);
      setChoice("");
      setReason("");
    } catch (cause) {
      if (request === latest.current) setError(toActionErrorMessage(cause, "Karar yazılamadı."));
    } finally {
      setSaving(false);
    }
  };

  // Eski sunucu sürümünün yanıtında bu alan yoktur; dosya sayfası yine açılır
  const blocks = data?.engeller ?? [];
  const stopped = data?.durum === "FARK_VAR" || data?.durum === "KARAR_BEKLIYOR";
  return (
    <div className="mb-2 rounded border bg-white p-2 text-[11px]">
      <button type="button" onClick={() => { setOpen(!open); if (!open) void load(); }} aria-expanded={open} className="flex w-full items-center justify-between gap-2">
        <span className="font-semibold text-gray-700">Takip talebi ve UYAP farkı</span>
        {stopped && <span className="rounded bg-red-100 px-1.5 text-red-800">{data?.durum === "FARK_VAR" ? "Takip belgeleri duruyor" : "Avukat kararı bekleniyor"}</span>}
        {!stopped && blocks.length > 0 && <span className="rounded bg-amber-100 px-1.5 text-amber-800">Belge engeli var</span>}
        <span className="text-[10px] text-blue-600">{open ? "Gizle" : "Göster"}</span>
      </button>
      {open && data && (
        <div className="mt-2 space-y-2">
          {blocks.map((engel) => <p key={engel} className="text-amber-800">{engel}</p>)}
          {data.durum === "KARSILASTIRILAMADI" && <p>{`Karşılaştırma yapılamadı: ${data.neden ?? ""}`}</p>}
          {data.durum === "FARK_YOK" && <p>Takip talebi ile UYAP dosyası arasında fark bulunmadı.</p>}
          {data.durum === "FARK_VAR" && data.cozulemezNeden && <p>{`Takip talebi ile UYAP dosyası farklı. ${data.cozulemezNeden}`}</p>}
          {data.durum === "FARK_VAR" && !data.cozulemezNeden && <p>Takip talebi ile UYAP dosyası farklı. Fark giderilene ve avukat gerekçesini yazana kadar ikisi de, aynı alacağı yazan ödeme ve icra emri de oluşturulmaz.</p>}
          {data.durum === "KARAR_BEKLIYOR" && <p>Aşağıdaki fark giderilmiş. Avukat gerekçesini yazınca takip belgeleri alınabilir.</p>}
          {stopped && data.farklar.length > 0 && (
            <table className="w-full border text-left">
              <thead><tr className="bg-gray-50"><th className="p-1">Bilgi</th><th className="p-1">Takip talebi</th><th className="p-1">UYAP dosyası</th></tr></thead>
              <tbody>
                {data.farklar.map((fark) => (
                  <tr key={`${fark.alan}|${fark.takipTalebi}|${fark.uyap}`} className="border-t">
                    <td className="p-1">{fark.alan}</td><td className="p-1">{fark.takipTalebi}</td><td className="p-1">{fark.uyap}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {stopped && data.karar && (
            <p className="text-gray-700">
              {`Karar: ${CHOICES.find(([value]) => value === data.karar?.karar)?.[1] ?? data.karar.karar}. Gerekçe: ${data.karar.gerekce} (${data.karar.kararVeren ?? "Avukat"}, ${new Date(data.karar.tarih).toLocaleString("tr-TR", { dateStyle: "short", timeStyle: "short" })}). Belgeler fark giderilince açılır.`}
            </p>
          )}
          {stopped && !data.karar && !data.kararVerebilir && !data.cozulemezNeden && <p className="text-gray-600">Bu farka yalnız büroda avukat olarak kayıtlı kullanıcı karar verebilir.</p>}
          {stopped && !data.karar && data.kararVerebilir && !data.cozulemezNeden && (
            <div className="space-y-1 border-t pt-2">
              <label className="block">
                Hangisi doğru?
                <select value={choice} onChange={(e) => setChoice(e.target.value)} className="mt-0.5 w-full rounded border p-1">
                  <option value="">Seçin</option>
                  {CHOICES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <label className="block">
                Gerekçe
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} rows={2} className="mt-0.5 w-full rounded border p-1" />
              </label>
              <button type="button" onClick={save} disabled={saving || !choice || reason.trim().length < REASON_MIN} className="rounded border px-2 py-0.5 disabled:opacity-50">
                {saving ? "Yazılıyor..." : "Kararı yaz"}
              </button>
            </div>
          )}
        </div>
      )}
      {error && <p role="alert" className="mt-1 text-red-700">{error}</p>}
    </div>
  );
}
