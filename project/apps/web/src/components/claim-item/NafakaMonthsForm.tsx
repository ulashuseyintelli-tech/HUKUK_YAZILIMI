"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { dueApprovalNotice } from "@/components/finance/DueModal";
import { NAFAKA_KIND_LABELS, buildNafakaMonths, nafakaDueRequest, type NafakaKind, type NafakaMonth, type NafakaMonthsInput } from "@/lib/nafaka-months";

const EMPTY: NafakaMonthsInput = { kind: "TEDBIR", label: "", firstMonth: "", lastMonth: "", amount: "", paymentDay: "1", decisionDate: "", noInterest: false, noInterestReason: "" };
const FIELD = "w-full rounded-lg border px-3 py-2 text-sm";
/** Açık dosyada bir seferde açılacak onay talebi sınırı. */
const MAX_REQUESTS = 24;
const day = (iso: string) => iso.split("-").reverse().join(".");

interface Props {
  existingKeys?: readonly string[];
  busy?: boolean;
  /** false dönerse form dolu kalır. */
  onSubmit: (rows: NafakaMonth[]) => boolean | Promise<boolean>;
}

/**
 * Nafakayı ay ay alacak kalemlerine böler (S27).
 *
 * Çağrıldığı yerler: takip açılış sihirbazı (cases/new), NafakaMonthsDialog
 */
export function NafakaMonthsForm({ existingKeys = [], busy = false, onSubmit }: Props) {
  const [form, setForm] = useState<NafakaMonthsInput>(EMPTY);
  const set = (patch: Partial<NafakaMonthsInput>) => setForm((prev) => ({ ...prev, ...patch }));
  const result = buildNafakaMonths(form, existingKeys);
  const rows = "rows" in result ? result.rows : [];
  const submit = async () => {
    if (rows.length > 0 && (await onSubmit(rows))) setForm((prev) => ({ ...prev, firstMonth: "", lastMonth: "" }));
  };
  return (
    <section aria-label="Nafaka aylarını ekle" className="space-y-3 rounded-lg border p-3">
      <h3 className="text-sm font-semibold">Nafaka aylarını ekle</h3>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <label className="text-xs">
          Nafaka türü
          <select className={FIELD} value={form.kind} onChange={(e) => set({ kind: e.target.value as NafakaKind })}>
            {Object.entries(NAFAKA_KIND_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </label>
        <label className="text-xs">
          Ayırt edici ad (isteğe bağlı)
          <input className={FIELD} value={form.label} placeholder="1. çocuk" onChange={(e) => set({ label: e.target.value })} />
        </label>
        <label className="text-xs">
          Aylık tutar (TL)
          <input className={FIELD} inputMode="decimal" value={form.amount} onChange={(e) => set({ amount: e.target.value })} />
        </label>
        <label className="text-xs">
          İlk ay
          <input type="month" className={FIELD} value={form.firstMonth} onChange={(e) => set({ firstMonth: e.target.value })} />
        </label>
        <label className="text-xs">
          Son ay
          <input type="month" className={FIELD} value={form.lastMonth} onChange={(e) => set({ lastMonth: e.target.value })} />
        </label>
        <label className="text-xs">
          Ayın kaçında ödenir
          <input type="number" min={1} max={31} className={FIELD} value={form.paymentDay} onChange={(e) => set({ paymentDay: e.target.value })} />
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.noInterest} onChange={(e) => set({ noInterest: e.target.checked })} />
        Faiz istenmiyor
      </label>
      {form.noInterest ? (
        <label className="block text-xs">
          Faiz istenmeme gerekçesi
          <input className={FIELD} value={form.noInterestReason} onChange={(e) => set({ noInterestReason: e.target.value })} />
        </label>
      ) : (
        <label className="block text-xs">
          Karar tarihi (isteğe bağlı)
          <input type="date" className={FIELD} value={form.decisionDate} onChange={(e) => set({ decisionDate: e.target.value })} />
          <span className="mt-1 block text-gray-500">
            Yasal faiz her ayın vadesinden başlar. Karar tarihini yazarsanız o güne kadar birikmiş aylarda faiz karar tarihinden başlar. İlamda ayrı bir faiz hükmü varsa kalemi ona göre düzenleyin.
          </span>
        </label>
      )}
      {rows.length > 0 ? (
        <table className="w-full text-xs">
          <thead><tr className="text-left text-gray-500"><th>Kalem</th><th>Vade</th><th>Faiz başlangıcı</th><th className="text-right">Tutar</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="border-t">
                <td className="py-1">{row.description}</td>
                <td>{day(row.dueDate)}</td>
                <td>{row.interestStartDate ? day(row.interestStartDate) : "Faiz istenmiyor"}</td>
                <td className="text-right">{row.amount.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} TL</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-xs text-gray-600">{"error" in result ? result.error : null}</p>
      )}
      <button type="button" disabled={busy || rows.length === 0} onClick={submit} className="rounded-lg bg-primary px-4 py-2 text-sm text-white disabled:opacity-50">
        {rows.length > 0 ? `${rows.length} ayı ekle` : "Ayları ekle"}
      </button>
    </section>
  );
}

/**
 * Açık dosyada nafaka aylarını ekleme penceresi; her ay ayrı onaya gider.
 *
 * Çağrıldığı yerler: dosya ayrıntısı (cases/[id]) → "Nafaka ayları"
 */
export function NafakaMonthsDialog({ caseId, onClose, onChanged }: { caseId: string; onClose: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failures, setFailures] = useState<string[]>([]);
  const [sentKeys, setSentKeys] = useState<string[]>([]);
  const send = async (rows: NafakaMonth[]) => {
    if (rows.length > MAX_REQUESTS) {
      setNotice(null);
      setFailures([`Her ay ayrı onaya gider; bir seferde en çok ${MAX_REQUESTS} ay gönderilir. Aralığı bölün.`]);
      return false;
    }
    setBusy(true);
    setNotice(null);
    const failed: string[] = [];
    const sent: NafakaMonth[] = [];
    const waiting: NafakaMonth[] = [];
    const added: NafakaMonth[] = [];
    for (const row of rows) {
      try {
        const result = await api.createDue(caseId, nafakaDueRequest(row));
        // Sonucu sunucu söyler: doğrudan eklendi, talebi zaten bekliyordu ya da şimdi onaya gönderildi
        if (!dueApprovalNotice(result)) added.push(row);
        else if (result.alreadyPending === true) waiting.push(row);
        else sent.push(row);
      } catch (error) {
        failed.push(`${row.description}: ${error instanceof Error && error.message ? error.message : "gönderilemedi"}`);
      }
    }
    setSentKeys((prev) => [...prev, ...[...sent, ...waiting, ...added].map((row) => row.key)]);
    setFailures(failed);
    setNotice([
      sent.length > 0 && `${sent.length} ay onaya gönderildi. İkinci kişi onaylayınca dosyaya ayrı kalemler olarak eklenir.`,
      waiting.length > 0 && `${waiting.length} ayın talebi zaten onay bekliyor; yeni talep açılmadı: ${waiting.map((row) => row.description).join(", ")}.`,
      added.length > 0 && `${added.length} ay dosyaya eklendi.`,
    ].filter(Boolean).join(" ") || null);
    if (added.length > 0) onChanged();
    setBusy(false);
    return failed.length === 0;
  };
  return (
    <div role="dialog" aria-modal="true" aria-label="Nafaka ayları" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl space-y-3 overflow-y-auto rounded-xl bg-white p-4">
        <NafakaMonthsForm existingKeys={sentKeys} busy={busy} onSubmit={send} />
        {notice && <p role="status" className="text-sm text-green-800">{notice}</p>}
        {failures.length > 0 && (
          <ul role="alert" className="list-disc pl-5 text-sm text-red-700">{failures.map((text) => <li key={text}>{text}</li>)}</ul>
        )}
        <button type="button" onClick={onClose} disabled={busy} className="rounded-lg border px-4 py-2 text-sm">Kapat</button>
      </div>
    </div>
  );
}
