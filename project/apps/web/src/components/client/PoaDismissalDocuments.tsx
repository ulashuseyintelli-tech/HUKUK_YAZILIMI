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
  fileName: string;
}

const EMPTY = { notaryName: "", noticeDate: "", journalNo: "" };
const day = (value: string) => new Date(value).toLocaleDateString("tr-TR");

/**
 * R06 / S31 — vekâlet için sonradan gelen azil belgesini incelemeye alma. Vekâletin durumu ve bitiş tarihi değişmez; sonucu
 * avukat belirler. Liste, kullanıcı bölümü açınca okunur; mükerrer belgeyi sunucu belirler.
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
              {rows.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center gap-2">
                  <span>
                    {[`${day(row.receivedAt)} tarihinde alındı`, row.notaryName, row.noticeDate && `azil tarihi ${day(row.noticeDate)}`, row.journalNo && `yevmiye ${row.journalNo}`]
                      .filter(Boolean).join(" · ")}
                  </span>
                  <button type="button" onClick={() => download(row)} className="text-blue-700 underline">Belgeyi indir</button>
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <label>Noter<input value={form.notaryName} maxLength={200} onChange={(e) => setForm({ ...form, notaryName: e.target.value })} className="block rounded border px-2 py-1" /></label>
            <label>Azil tarihi<input type="date" value={form.noticeDate} onChange={(e) => setForm({ ...form, noticeDate: e.target.value })} className="block rounded border px-2 py-1" /></label>
            <label>Yevmiye no<input value={form.journalNo} maxLength={200} onChange={(e) => setForm({ ...form, journalNo: e.target.value })} className="block rounded border px-2 py-1" /></label>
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
