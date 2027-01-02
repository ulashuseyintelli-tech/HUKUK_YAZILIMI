"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { sourceMissing, trDay } from "@/lib/claim-rate-records";
import { turkeyToday } from "@/lib/turkey-calendar";

interface CheckRecord {
  id: string;
  instrumentType: string;
  serialNo: string;
  bankName?: string | null;
  presentmentDate?: string | null;
  presentmentDateSource?: string | null;
}

/**
 * Açılmış dosyada çeklerin ibraz günü. Çekte faiz ibraz gününden önce başlayamaz; gün yazılmadan hesap durur. Kalemin faiz
 * başlangıcı buradan değişmez. Yazılmış günün değişikliği gerekçe ister ve ikinci kişinin onayına gider (S32).
 *
 * Çağrıldığı yer: ClaimItemPanel (kaleme bağlı çek / senet kaydı olan dosya).
 */
export function CheckPresentmentDays({ caseId, onSaved }: { caseId: string; onSaved: () => void | Promise<void> }) {
  const id = useId();
  const [checks, setChecks] = useState<CheckRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [day, setDay] = useState("");
  const [source, setSource] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const response = (await api.get(`/case-instruments/case/${caseId}`)) as { data?: unknown };
    const body = response?.data as { data?: unknown } | unknown[] | undefined;
    const rows = Array.isArray(body) ? body : body?.data;
    if (!Array.isArray(rows)) throw new Error("MALFORMED_LIST_RESPONSE");
    setChecks((rows as CheckRecord[]).filter((row) => row.instrumentType === "CEK"));
  }, [caseId]);
  useEffect(() => {
    load().catch((cause) => setError(toActionErrorMessage(cause, "Çek kayıtları okunamadı. Sayfayı yenileyin.")));
  }, [load]);

  const isChange = (check: CheckRecord) => Boolean(check.presentmentDate) && check.presentmentDate?.slice(0, 10) !== day;

  const save = async (check: CheckRecord) => {
    if (!day) return setError("İbraz gününü yazın.");
    if (day > turkeyToday()) return setError("İbraz günü bugünden sonra olamaz.");
    if (sourceMissing(source)) return setError("İbraz gününün dayanağını yazın (ör. çekin arkasındaki banka şerhi).");
    if (isChange(check) && reason.trim().length < 5) return setError("Yazılmış gün değişiyor; değişikliğin gerekçesini yazın (en az beş karakter).");
    setSaving(true);
    setError(null);
    try {
      const response = (await api.put(`/case-instruments/${check.id}/presentment-day`, {
        presentmentDate: day, sourceReference: source.trim(), ...(isChange(check) ? { changeReason: reason.trim() } : {}),
      })) as { data?: { applied?: boolean; message?: string } } | undefined;
      if (response?.data?.applied === false) {
        setOpen(null);
        setNotice(response.data.message ?? "İbraz günü değişikliği onaya gönderildi; onaylanana kadar kayıtlı gün değişmez.");
        return;
      }
      setChecks((rows) => rows.map((row) => (row.id === check.id ? { ...row, presentmentDate: day, presentmentDateSource: source.trim() } : row)));
      setOpen(null);
      setNotice(`${check.serialNo} numaralı çekin ibraz günü ${trDay(day)} olarak kaydedildi. Faiz başlangıcı bu günden önceyse kalemde ayrıca düzeltin.`);
      await onSaved();
    } catch (cause) {
      setError(toActionErrorMessage(cause, "İbraz günü kaydedilemedi. Girdiğiniz bilgi duruyor; yeniden deneyin."));
    } finally {
      setSaving(false);
    }
  };

  if (checks.length === 0 && !error) return null;
  return (
    <section aria-label="Çeklerin ibraz günü" data-testid="cek-ibraz-gunleri" className="rounded-xl border bg-white p-4 text-sm">
      <h3 className="font-semibold">Çeklerin ibraz günü</h3>
      <p className="text-xs text-gray-600">Çekte faiz ibraz gününden önce başlamaz. Gün yazılmadan bu çekin faizi hesaplanmaz.</p>
      {notice && <p role="status" className="mt-2 text-xs text-green-800">{notice}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
      <ul className="mt-2 space-y-2">
        {checks.map((check) => (
          <li key={check.id} className="rounded-lg border p-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="break-words">
                {check.serialNo}{check.bankName ? `, ${check.bankName}` : ""}:{" "}
                {check.presentmentDate ? trDay(check.presentmentDate) : <strong className="text-amber-800">ibraz günü yazılmamış</strong>}
                {check.presentmentDate && (check.presentmentDateSource?.trim()
                  ? <span className="text-gray-600"> ({check.presentmentDateSource})</span>
                  : <strong className="text-amber-800">, dayanağı yazılmamış; faiz hesaplanmaz</strong>)}
              </span>
              {open !== check.id && (
                <button
                  type="button"
                  aria-label={`${check.serialNo} numaralı çekin ibraz gününü ${check.presentmentDate ? "düzelt" : "yaz"}`}
                  onClick={() => { setOpen(check.id); setDay(check.presentmentDate?.slice(0, 10) ?? ""); setSource(check.presentmentDateSource ?? ""); setReason(""); setError(null); setNotice(null); }}
                  className="rounded-lg px-2 py-1 text-xs text-blue-600 hover:bg-blue-50"
                >
                  {check.presentmentDate ? "Düzelt" : "İbraz gününü yaz"}
                </button>
              )}
            </div>
            {open === check.id && (
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label htmlFor={`${id}-gun`} className="text-xs">
                  İbraz günü
                  <input id={`${id}-gun`} type="date" value={day} onChange={(e) => setDay(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs" />
                </label>
                <label htmlFor={`${id}-dayanak`} className="text-xs sm:col-span-2">
                  Dayanak (ör. çekin arkasındaki banka şerhi)
                  <input id={`${id}-dayanak`} maxLength={300} value={source} onChange={(e) => setSource(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs" />
                </label>
                {isChange(check) && (
                  <label htmlFor={`${id}-gerekce`} className="text-xs sm:col-span-3">
                    Değişikliğin gerekçesi (ikinci bir kişinin onayına gider; onaylanana kadar kayıtlı gün geçerlidir)
                    <input id={`${id}-gerekce`} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className="w-full rounded border px-2 py-1.5 text-xs" />
                  </label>
                )}
                <div className="flex justify-end gap-2 sm:col-span-3">
                  <button type="button" disabled={saving} onClick={() => { setOpen(null); setError(null); }} className="rounded-lg border px-3 py-1 text-xs">Vazgeç</button>
                  <button type="button" disabled={saving} onClick={() => save(check)} className="rounded-lg bg-primary px-3 py-1 text-xs text-white disabled:opacity-50">
                    {saving ? "Kaydediliyor" : isChange(check) ? "Onaya gönder" : "Kaydet"}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
