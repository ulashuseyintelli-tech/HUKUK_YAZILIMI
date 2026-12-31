"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { useSubmitLock } from "@/lib/use-submit-lock";

export type ServiceDateWarning = { id: string; text: string };

/** 89 ihbarnamesi görevi gereksiz kaldıysa nedeni; neden ortadan kalkınca sunucu notu göndermez, bu yüzden "gördüm" düğmesi yoktur. */
export function NoticeTaskNote({ text }: { text?: string }) {
  if (!text) return null;
  return <p role="status" data-testid="notice-task-note" className="mb-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">{text}</p>;
}

/**
 * S35-A: tebliğ günü düzeltildiği için vadesi kontrol edilecek görevin uyarısı. Görevin vadesini program taşımaz; kişi kontrol edince uyarı
 * kapanır. Bu sırada yazılan yeni uyarı sunucudan döner ve ekranda kalır.
 */
export function ServiceDateWarnings({ taskId, warnings }: { taskId: string; warnings?: ServiceDateWarning[] }) {
  const [answered, setAnswered] = useState<{ source?: ServiceDateWarning[]; rows: ServiceDateWarning[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { run } = useSubmitLock();
  const rows = answered && answered.source === warnings ? answered.rows : warnings ?? [];
  if (!rows.length) return null;

  const seen = () => run(async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.post<{ serviceDateWarnings: ServiceDateWarning[] }>(
        `/tasks/${encodeURIComponent(taskId)}/service-date-warnings/seen`, { warningIds: rows.map((row) => row.id) },
      );
      setAnswered({ source: warnings, rows: Array.isArray(res?.data?.serviceDateWarnings) ? res.data.serviceDateWarnings : rows });
    } catch (e) {
      setError(toActionErrorMessage(e, "Uyarı kapatılamadı. Yeniden deneyin."));
    } finally {
      setSaving(false);
    }
  });

  return (
    <div role="status" data-testid="task-service-date-warning" className="mb-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
      {rows.map((row) => <p key={row.id}>{row.text}</p>)}
      <button type="button" onClick={() => void seen()} disabled={saving} className="mt-1 rounded border border-amber-400 px-2 py-0.5 text-xs hover:bg-amber-100 disabled:opacity-60">
        Vadeyi kontrol ettim
      </button>
      {error && <p role="alert" className="mt-1 text-red-700">{error}</p>}
    </div>
  );
}
