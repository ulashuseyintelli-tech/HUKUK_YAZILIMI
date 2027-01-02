"use client";

import { useEffect, useRef, useState } from "react";
import { toActionErrorMessage } from "@/lib/action-error";
import { createLimitationWarning, recordLimitationWarning, type LimitationWarningState } from "./limitation-warnings";

interface Props {
  warningId: string;
  caseType: string;
  startDate: string;
  instrumentType?: string;
}

/**
 * R06 / S30 — ekranda duran zamanaşımı uyarısının kaydı: oluştu ve gösterildi kendiliğinden, "gördüm" yalnız avukatın açık
 * tıklamasıyla yazılır. "Gördüm" riskin kabulü değildir. Kayıt yazılamazsa uyarı görünmeye devam eder ve bu açıkça söylenir.
 */
export function LimitationWarningTrail({ warningId, caseType, startDate, instrumentType }: Props) {
  const [state, setState] = useState<LimitationWarningState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const current = useRef(warningId);
  current.current = warningId;

  useEffect(() => {
    let alive = true;
    setState(null);
    setError(null);
    void (async () => {
      try {
        const created = await createLimitationWarning(warningId, { caseType, startDate, ...(instrumentType ? { instrumentType } : {}) });
        if (created?.recorded) await recordLimitationWarning(warningId, "SHOWN");
        if (alive) setState(created ?? null);
      } catch {
        if (alive) setError("Uyarının gösterildiği kaydedilemedi.");
      }
    })();
    return () => { alive = false; };
  }, [warningId, caseType, startDate, instrumentType]);

  const markSeen = async () => {
    setSaving(true);
    setError(null);
    try {
      await recordLimitationWarning(warningId, "SEEN");
      if (current.current === warningId) setState((previous) => previous && { ...previous, seen: true });
    } catch (cause) {
      if (current.current === warningId) setError(toActionErrorMessage(cause, "\"Gördüm\" kaydı yazılamadı."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-1">
      {state?.recorded && (state.seen ? (
        <p>Avukat uyarıyı gördü. Bu kayıt riskin kabulü değildir; dosya açılınca takip görevi yine oluşur.</p>
      ) : state.canMarkSeen ? (
        <button type="button" onClick={markSeen} disabled={saving} className="rounded border border-current px-2 py-0.5 disabled:opacity-50">
          {saving ? "Kaydediliyor..." : "Gördüm"}
        </button>
      ) : (
        <p>&quot;Gördüm&quot; işlemini yalnız avukat yapabilir. Dosya açılınca takip görevi oluşur.</p>
      ))}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
