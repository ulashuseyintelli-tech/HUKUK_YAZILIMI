"use client";

import { useState, type FormEvent } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

interface DismissalRow {
  id: string;
  receivedAt: string;
  notaryName: string | null;
  noticeDate: string | null;
  journalNo: string | null;
  sender: string | null;
  fileName: string;
  /** Benzediği daha önceki kayıtlar; yalnız uyarıdır, belge listeden düşmez. */
  duplicateCandidateOf: string[];
  decision: { decision: "SEPARATE" | "DUPLICATE"; duplicateOfId: string | null; reason: string; decidedAt: string } | null;
  canDecide: boolean;
}

const EMPTY = { notaryName: "", noticeDate: "", journalNo: "", sender: "" };
const day = (value: string) => new Date(value).toLocaleDateString("tr-TR");

/**
 * R06 / S31 — vekâlet için sonradan gelen azil belgesini incelemeye alma. Vekâletin durumu ve bitiş tarihi değişmez; sonucu
 * avukat belirler. Liste, kullanıcı bölümü açınca okunur. Öncekine benzeyen belge de kaydedilir; ayrı kayıt mı mükerrer mi
 * olduğuna avukat gerekçesiyle karar verir (owner kararı 27.12.2026, soru 31).
 */
export function PoaDismissalDocuments({ poaId }: { poaId: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<DismissalRow[] | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const response = await api.get<DismissalRow[]>(`/poa/${poaId}/dismissal-documents`);
      setRows(response.data ?? []);
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Azil belgeleri yüklenemedi."));
    }
  };

  const toggle = () => {
    setOpen(!open);
    setError(null);
    setMessage(null);
    if (!open) void load();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file || saving) return;
    const element = event.currentTarget;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const body = new FormData();
      body.append("file", file);
      for (const [name, value] of Object.entries(form)) if (value.trim()) body.append(name, value.trim());
      const response = await api.post<{ message: string }>(`/poa/${poaId}/dismissal-documents`, body);
      setMessage(response.data.message);
      setForm(EMPTY);
      setFile(null);
      element.reset();
      await load();
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Azil belgesi kaydedilemedi."));
    } finally {
      setSaving(false);
    }
  };

  const download = async (row: DismissalRow) => {
    setError(null);
    try {
      const response = await api.get(`/poa/${poaId}/dismissal-documents/${row.id}/download`, { responseType: "blob" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([response.data]));
      link.download = row.fileName;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Azil belgesi indirilemedi."));
    }
  };

  return (
    <div className="mt-2 border-t pt-2 text-xs">
      <button type="button" onClick={toggle} aria-expanded={open} className="rounded bg-gray-100 px-2 py-1 text-gray-700 hover:bg-gray-200">
        Azil belgesi al
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <p className="text-gray-600">Belge incelemeye alınır ve inceleme görevi açılır. Vekâletin durumu ve bitiş tarihi değişmez; sonucunu avukat belirler.</p>
          {rows && rows.length > 0 && (
            <ul className="space-y-1">
              {rows.map((row, index) => (
                <li key={row.id} className="flex flex-wrap items-center gap-2">
                  <span>
                    {[`${index + 1}. belge`, `${day(row.receivedAt)} tarihinde alındı`, row.notaryName, row.noticeDate && `azil tarihi ${day(row.noticeDate)}`, row.journalNo && `yevmiye ${row.journalNo}`, row.sender && `gönderen ${row.sender}`]
                      .filter(Boolean).join(" · ")}
                  </span>
                  <button type="button" onClick={() => download(row)} className="text-blue-700 underline">Belgeyi indir</button>
                  <DismissalReview poaId={poaId} row={row} rows={rows} onDecided={async (text) => { setError(null); setMessage(text); await load(); }} />
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <label>Noter<input value={form.notaryName} maxLength={200} onChange={(e) => setForm({ ...form, notaryName: e.target.value })} className="block rounded border px-2 py-1" /></label>
            <label>Azil tarihi<input type="date" value={form.noticeDate} onChange={(e) => setForm({ ...form, noticeDate: e.target.value })} className="block rounded border px-2 py-1" /></label>
            <label>Yevmiye no<input value={form.journalNo} maxLength={200} onChange={(e) => setForm({ ...form, journalNo: e.target.value })} className="block rounded border px-2 py-1" /></label>
            <label>Gönderen<input value={form.sender} maxLength={200} onChange={(e) => setForm({ ...form, sender: e.target.value })} className="block rounded border px-2 py-1" /></label>
            <label>Belge (PDF, JPG, PNG)<input type="file" accept=".pdf,.jpg,.jpeg,.png" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block" /></label>
            <button type="submit" disabled={!file || saving} className="rounded bg-blue-600 px-2 py-1 text-white disabled:opacity-50">
              {saving ? "Kaydediliyor..." : "İncelemeye al"}
            </button>
          </form>
          {message && <p role="status" className="text-green-700">{message}</p>}
          {error && <p role="alert" className="text-red-700">{error}</p>}
        </div>
      )}
    </div>
  );
}

/** Kaydın mükerrer durumu ve avukatın kararı. Karar belgeyi, görevini ve vekâleti değiştirmez. */
function DismissalReview({ poaId, row, rows, onDecided }: { poaId: string; row: DismissalRow; rows: DismissalRow[]; onDecided: (message: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameOf = (id: string | null) => `${rows.findIndex((candidate) => candidate.id === id) + 1}. belge`;
  const waiting = row.duplicateCandidateOf.length > 0 && !row.decision;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = choice === "SEPARATE" ? { decision: "SEPARATE", reason: reason.trim() } : { decision: "DUPLICATE", duplicateOfId: choice, reason: reason.trim() };
      const response = await api.post<{ message: string }>(`/poa/${poaId}/dismissal-documents/${row.id}/decision`, body);
      setOpen(false);
      setChoice("");
      setReason("");
      await onDecided(response.data.message);
    } catch (cause) {
      setError(toActionErrorMessage(cause, "Karar kaydedilemedi."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full space-y-1">
      {waiting && (
        <p className="text-amber-800">
          Mükerrer olabilir: {row.duplicateCandidateOf.map(nameOf).join(", ")} ile benziyor. Belge işlem dışı bırakılmadı; avukat incelemesi bekliyor.
        </p>
      )}
      {row.decision && (
        <p className="text-gray-700">
          Avukat kararı ({day(row.decision.decidedAt)}): {row.decision.decision === "DUPLICATE" ? `${nameOf(row.decision.duplicateOfId)} ile mükerrer` : "ayrı kayıt"}. Gerekçe: {row.decision.reason}
        </p>
      )}
      {waiting && !row.canDecide && <p className="text-gray-600">Karar yalnız yetkili avukatın hesabıyla verilebilir.</p>}
      {row.canDecide && rows.length > 1 && !open && (
        <button type="button" onClick={() => setOpen(true)} className="text-blue-700 underline">{row.decision ? "Kararı değiştir" : "Mükerrer mi, karar ver"}</button>
      )}
      {open && (
        <div className="flex flex-wrap items-end gap-2">
          <label>Karar
            <select value={choice} onChange={(e) => setChoice(e.target.value)} className="block rounded border px-2 py-1">
              <option value="">Seçin</option>
              <option value="SEPARATE">Ayrı kayıt</option>
              {rows.filter((candidate) => candidate.id !== row.id).map((candidate) => (
                <option key={candidate.id} value={candidate.id}>{nameOf(candidate.id)} ile mükerrer</option>
              ))}
            </select>
          </label>
          <label>Gerekçe (en az 10 karakter)<input value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} className="block rounded border px-2 py-1" /></label>
          <button type="button" onClick={save} disabled={!choice || reason.trim().length < 10 || saving} className="rounded bg-blue-600 px-2 py-1 text-white disabled:opacity-50">
            {saving ? "Kaydediliyor..." : "Kararı kaydet"}
          </button>
          <button type="button" onClick={() => setOpen(false)} className="px-2 py-1 text-gray-700">Vazgeç</button>
        </div>
      )}
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </div>
  );
}
