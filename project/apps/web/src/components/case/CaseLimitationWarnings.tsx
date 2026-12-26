"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { recordLimitationWarning } from "@/components/limitation/limitation-warnings";

interface WarningRow {
  warningId: string;
  message: string;
  createdAt: string;
  firstShownAt: string | null;
  seenBy: { name: string | null; at: string }[];
  seenByMe: boolean;
}
interface WarningList {
  available: boolean;
  canMarkSeen: boolean;
  warnings: WarningRow[];
}

const at = (value: string) => new Date(value).toLocaleString("tr-TR", { dateStyle: "short", timeStyle: "short" });

/** R06 / S30 — dosyanın zamanaşımı uyarıları. Kapalı gelir; kullanıcı açınca okunur ve gösterildiği kaydedilir. */
export function CaseLimitationWarnings({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<WarningList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const load = async () => {
    try {
      const list = (await api.get<WarningList>(`/limitation-engine/cases/${caseId}/warnings`)).data;
      setData(list);
      return list;
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Zamanaşımı uyarıları yüklenemedi."));
      return null;
    }
  };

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

  return (
    <div className="mb-2 rounded border bg-white p-2 text-[11px]">
      <button type="button" onClick={toggle} aria-expanded={open} className="flex w-full items-center justify-between gap-2">
        <span className="font-semibold text-gray-700">Zamanaşımı uyarıları</span>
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
                {row.seenBy.length > 0 ? row.seenBy.map((entry) => `${entry.name ?? "Kullanıcı"}, ${at(entry.at)}`).join("; ") : "yanıt yok"}
              </p>
              {data.canMarkSeen && !row.seenByMe && (
                <button type="button" onClick={() => markSeen(row.warningId)} disabled={saving !== null} className="mt-1 rounded border px-2 py-0.5 disabled:opacity-50">
                  Gördüm
                </button>
              )}
            </div>
          ))}
          {data?.available && data.warnings.length > 0 && <p className="text-gray-500">&quot;Gördüm&quot; riskin kabulü değildir ve takip görevini kapatmaz.</p>}
          {error && <p role="alert" className="text-red-700">{error}</p>}
        </div>
      )}
    </div>
  );
}
