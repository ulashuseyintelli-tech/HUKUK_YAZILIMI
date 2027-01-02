"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { recordLimitationWarning } from "@/components/limitation/limitation-warnings";

type ResolutionKind = "ACTION" | "DECISION";
const KIND_LABEL: Record<ResolutionKind, string> = { ACTION: "Alınan aksiyon", DECISION: "Avukat kararı" };

interface WarningRow {
  warningId: string;
  message: string;
  createdAt: string;
  firstShownAt: string | null;
  seenBy: { name: string | null; at: string }[];
  seenByMe: boolean;
  resolutions?: { kind: ResolutionKind; note: string; name: string | null; at: string }[];
}
interface WarningList {
  available: boolean;
  canMarkSeen: boolean;
  canResolve?: boolean;
  warnings: WarningRow[];
}

const at = (value: string) => new Date(value).toLocaleString("tr-TR", { dateStyle: "short", timeStyle: "short" });

/**
 * R06 / S30 — dosyanın zamanaşımı uyarıları. Kapalı gelir; sayfa açılınca okunur ve aksiyon ya da avukat kararı kaydı
 * girilmemiş uyarı sayısı başlıkta yazar ("gördüm" yetmez: owner kararı 27.12.2026, soru 30). Gösterildi kaydı yalnız kullanıcı bölümü açınca yazılır.
 */
export function CaseLimitationWarnings({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<WarningList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const latest = useRef(0);

  const load = async () => {
    const request = ++latest.current;
    try {
      const list = (await api.get<WarningList>(`/limitation-engine/cases/${caseId}/warnings`)).data;
      if (request !== latest.current) return null; // başka dosyaya geçildi ya da yeni okuma başladı
      setData(list);
      return list;
    } catch (cause) {
      if (request !== latest.current) return null;
      setError(toActionErrorMessage(cause, "Zamanaşımı uyarıları yüklenemedi."));
      return null;
    }
  };

  useEffect(() => {
    setOpen(false);
    setData(null);
    setError(null);
    void load();
    return () => { latest.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- yalnız dosya değişince yeniden okunur
  }, [caseId]);

  const waiting = data?.available ? data.warnings.filter((row) => !row.resolutions?.length).length : 0;

  const toggle = async () => {
    setOpen(!open);
    if (open) return;
    setError(null);
    const list = await load();
    // Salt okuma kullanıcısının gösterim kaydı reddedilir; listeyi okumasına engel değildir.
    await Promise.allSettled((list?.warnings ?? []).map((row) => recordLimitationWarning(row.warningId, "SHOWN", caseId)));
  };

  const markSeen = async (warningId: string) => {
    setSaving(warningId);
    setError(null);
    try {
      await recordLimitationWarning(warningId, "SHOWN", caseId);
      await recordLimitationWarning(warningId, "SEEN", caseId);
      await load();
    } catch (cause) {
      setError(toActionErrorMessage(cause, "\"Gördüm\" kaydı yazılamadı."));
    } finally {
      setSaving(null);
    }
  };

  const resolve = async (warningId: string, kind: ResolutionKind, note: string) => {
    setSaving(warningId);
    setError(null);
    try {
      await recordLimitationWarning(warningId, "SHOWN", caseId);
      await api.post(`/limitation-engine/cases/${caseId}/warnings/${warningId}/resolution`, { kind, note });
      await load();
      return true;
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Kayıt yazılamadı."));
      return false;
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="mb-2 rounded border bg-white p-2 text-[11px]">
      <button type="button" onClick={toggle} aria-expanded={open} className="flex w-full items-center justify-between gap-2">
        <span className="font-semibold text-gray-700">Zamanaşımı uyarıları</span>
        {waiting > 0 && <span className="rounded bg-amber-100 px-1.5 text-amber-900">{waiting} uyarı aksiyon ya da karar bekliyor</span>}
        <span className="text-[10px] text-blue-600">{open ? "Gizle" : "Göster"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {data && !data.available && <p>Bu bilgi bu kullanımda gösterilmiyor; uyarı olmadığı anlamına gelmez.</p>}
          {data?.available && data.warnings.length === 0 && <p>Bu dosyada kayıtlı zamanaşımı uyarısı yok. Kayıt olmaması sürenin dolmadığını göstermez.</p>}
          {data?.warnings.map((row) => (
            <div key={row.warningId} className="border-t pt-1">
              <p>{row.message}</p>
              <p className="text-gray-500">
                {`Oluştu: ${at(row.createdAt)} · Gösterildi: ${row.firstShownAt ? at(row.firstShownAt) : "kayıt yok"} · Gördüm: `}
                {row.seenBy.length > 0 ? row.seenBy.map((entry) => `${entry.name ?? "Kullanıcı"}, ${at(entry.at)}`).join("; ") : "yanıt bekliyor"}
              </p>
              {data.canMarkSeen && !row.seenByMe && (
                <button type="button" onClick={() => markSeen(row.warningId)} disabled={saving !== null} className="mt-1 rounded border px-2 py-0.5 disabled:opacity-50">
                  Gördüm
                </button>
              )}
              {row.resolutions?.map((entry) => (
                <p key={entry.at + entry.note} className="whitespace-pre-wrap">
                  {`${KIND_LABEL[entry.kind]}: ${entry.note} (${entry.name ?? "Kullanıcı"}, ${at(entry.at)})`}
                </p>
              ))}
              {data.canResolve
                ? <ResolutionForm disabled={saving !== null} onSave={(kind, note) => resolve(row.warningId, kind, note)} />
                : !row.resolutions?.length && <p className="text-gray-500">Alınan aksiyonu ya da kararı yalnız avukat kaydedebilir.</p>}
            </div>
          ))}
          {data?.available && data.warnings.length > 0 && <p className="text-gray-500">&quot;Gördüm&quot; riskin kabulü değildir ve takip görevini kapatmaz. Görev, alınan aksiyon ya da gerekçeli avukat kararı kaydedildikten sonra Görevler sayfasından kapatılır. Üç iş günü kayıt girilmezse yöneticiye de gösterilir.</p>}
        </div>
      )}
      {error && <p role="alert" className="mt-1 text-red-700">{error}</p>}
    </div>
  );
}

function ResolutionForm({ disabled, onSave }: { disabled: boolean; onSave: (kind: ResolutionKind, note: string) => Promise<boolean> }) {
  const [kind, setKind] = useState<ResolutionKind>("ACTION");
  const [note, setNote] = useState("");
  return (
    <form
      className="mt-1 space-y-1"
      onSubmit={async (event) => {
        event.preventDefault();
        if (await onSave(kind, note.trim())) setNote("");
      }}
    >
      <select aria-label="Kayıt türü" value={kind} onChange={(event) => setKind(event.target.value as ResolutionKind)} className="rounded border px-1 py-0.5">
        <option value="ACTION">Alınan aksiyon</option>
        <option value="DECISION">Gerekçeli avukat kararı</option>
      </select>
      <textarea
        aria-label={kind === "ACTION" ? "Alınan aksiyon" : "Kararın gerekçesi"} value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} rows={2}
        placeholder={kind === "ACTION" ? "Ne yapıldı?" : "Karar ve gerekçesi"} className="w-full rounded border p-1"
      />
      <button type="submit" disabled={disabled || !note.trim()} className="rounded border px-2 py-0.5 disabled:opacity-50">Kaydet</button>
    </form>
  );
}
