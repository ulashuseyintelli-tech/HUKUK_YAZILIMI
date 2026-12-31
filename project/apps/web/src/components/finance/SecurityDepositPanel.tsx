"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { turkeyToday } from "@/lib/turkey-calendar";
import { DEPOSIT_BASIS, DEPOSIT_FORM, DEPOSIT_STATUS, listSecurityDeposits, type SecurityDeposit } from "@/lib/security-deposit";

type Payment = { id: string; status?: string; date?: string; amount?: number | string; currency?: string | null };
type Outcome = "RETURNED" | "PAID_TO_CREDITOR" | "CANCELLED";
const OUTCOMES: Record<Outcome, string> = { RETURNED: "İade edildi", PAID_TO_CREDITOR: "Alacaklıya ödendi", CANCELLED: "Kayıt yanlış, iptal et" };
const input = "w-full rounded border border-gray-300 px-2 py-1 text-xs";
const money = (amount: number | string | undefined, currency?: string | null) =>
  `${Number(amount ?? 0).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || "TRY"}`;
const date = (value?: string | null) => (value ? value.slice(0, 10).split("-").reverse().join(".") : "");
const emptyForm = (currency: string) => ({ basis: "STAY_OF_EXECUTION", form: "CASH", amount: "", currency, depositedAt: turkeyToday(), depositorName: "", heldBy: "", documentNo: "", notes: "" });

/**
 * Soru 25-A: dosyadaki teminatlar. Ödemelerden ayrı listedir; kalan borcu değiştirmez.
 *
 * <remarks>Çağrıldığı yerler: cases/[id]/page.tsx (Ödemeler sütununun altı; yalnız mali bilgiyi görebilen kişiye).</remarks>
 */
export function SecurityDepositPanel({ caseId, currency, payments }: { caseId: string; currency?: string | null; payments: Payment[] }) {
  const [rows, setRows] = useState<SecurityDeposit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<ReturnType<typeof emptyForm> | null>(null);
  const [closing, setClosing] = useState<{ id: string; outcome: Outcome; closedAt: string; reason: string; collectionId: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await listSecurityDeposits(caseId));
    } catch (e) {
      setRows(null);
      setError(toActionErrorMessage(e, "Teminatlar okunamadı"));
    }
  }, [caseId]);
  useEffect(() => { void load(); }, [load]);

  const save = async (event: React.FormEvent, work: () => Promise<unknown>, done: () => void, fallback: string) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await work();
      done();
      await load();
    } catch (e) {
      setError(toActionErrorMessage(e, fallback));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="Teminatlar" className="mt-2">
      <div className="mb-1 flex items-center justify-between">
        <h4 className="text-[11px] font-semibold text-gray-700">Teminatlar <span className="font-normal text-gray-500">(ödeme sayılmaz, borçtan düşülmez)</span></h4>
        {!form && <button type="button" className="text-[9px] text-green-600 hover:underline" onClick={() => setForm(emptyForm(currency || "TRY"))}>+ Teminat Ekle</button>}
      </div>
      {error && (
        <div role="alert" className="mb-1 rounded border border-red-200 bg-red-50 px-2 py-1 text-[10px] text-red-700">
          {error}{rows === null && <button type="button" onClick={() => void load()} className="ml-2 underline">Tekrar dene</button>}
        </div>
      )}
      {form && (
        <form
          aria-label="Teminat ekle"
          className="mb-2 grid grid-cols-2 gap-1 rounded border border-gray-200 p-2"
          onSubmit={(e) => void save(e, () => api.createSecurityDeposit(caseId, {
            basis: form.basis, form: form.form, amount: Number(form.amount.replace(",", ".")), currency: form.currency.trim().toUpperCase(), depositedAt: form.depositedAt,
            depositorName: form.depositorName, heldBy: form.heldBy, ...(form.documentNo.trim() ? { documentNo: form.documentNo } : {}), ...(form.notes.trim() ? { notes: form.notes } : {}),
          }), () => setForm(null), "Teminat kaydedilemedi")}
        >
          <label className="text-[10px]">Neden
            <select className={input} value={form.basis} onChange={(e) => setForm({ ...form, basis: e.target.value })}>{Object.entries(DEPOSIT_BASIS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          </label>
          <label className="text-[10px]">Biçim
            <select className={input} value={form.form} onChange={(e) => setForm({ ...form, form: e.target.value })}>{Object.entries(DEPOSIT_FORM).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          </label>
          <label className="text-[10px]">Teminat tutarı<input required inputMode="decimal" pattern="\d+([.,]\d{1,2})?" title="Örnek: 45000,00" className={input} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
          <label className="text-[10px]">Para birimi<input required pattern="[A-Za-z]{3}" className={input} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })} /></label>
          <label className="text-[10px]">Yatırıldığı gün<input required type="date" max={turkeyToday()} className={input} value={form.depositedAt} onChange={(e) => setForm({ ...form, depositedAt: e.target.value })} /></label>
          <label className="text-[10px]">Yatıran<input required maxLength={200} className={input} value={form.depositorName} onChange={(e) => setForm({ ...form, depositorName: e.target.value })} /></label>
          <label className="text-[10px]">Yatırıldığı yer<input required maxLength={200} className={input} value={form.heldBy} onChange={(e) => setForm({ ...form, heldBy: e.target.value })} /></label>
          <label className="text-[10px]">Belge no<input maxLength={100} className={input} value={form.documentNo} onChange={(e) => setForm({ ...form, documentNo: e.target.value })} /></label>
          <label className="col-span-2 text-[10px]">Not<input maxLength={1000} className={input} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
          <div className="col-span-2 flex justify-end gap-2 text-[10px]">
            <button type="button" onClick={() => setForm(null)}>Vazgeç</button>
            <button type="submit" disabled={saving} className="rounded bg-green-600 px-2 py-1 text-white disabled:opacity-50">Teminatı Kaydet</button>
          </div>
        </form>
      )}
      <ul className="space-y-1 rounded-lg border border-[#E5E7EB] bg-[#FAFAFB] p-2 text-[10px]">
        {rows === null ? (!error && <li className="text-gray-400">Yükleniyor...</li>) : rows.length === 0 ? <li className="text-gray-400">Teminat kaydı yok</li> : rows.map((row) => (
          <li key={row.id}>
            <div className="flex justify-between gap-2">
              <span>{date(row.depositedAt)} · {DEPOSIT_BASIS[row.basis]} · {DEPOSIT_FORM[row.form]} · {row.heldBy} · {row.depositorName}{row.documentNo ? ` · ${row.documentNo}` : ""}</span>
              <span className="whitespace-nowrap font-medium">{money(row.amount, row.currency)} · {DEPOSIT_STATUS[row.status]}</span>
            </div>
            {row.closeReason && <p className="text-gray-500">{date(row.closedAt)}: {row.closeReason}</p>}
            {row.collection && (
              <p className={row.collection.status === "CONFIRMED" ? "text-gray-500" : "text-red-700"}>
                Bağlı tahsilat: {date(row.collection.date)}, {money(row.collection.amount, row.collection.currency)}
                {row.collection.status === "CONFIRMED" ? "" : " (artık geçerli değil; borçtan düşülmez)"}
              </p>
            )}
            {(row.status === "HELD" || (row.status === "PAID_TO_CREDITOR" && row.collection?.status === "CANCELLED")) && closing?.id !== row.id && (
              <button type="button" className="text-blue-600 hover:underline" onClick={() => setClosing({ id: row.id, outcome: "RETURNED", closedAt: turkeyToday(), reason: "", collectionId: "" })}>Teminatı kapat</button>
            )}
            {closing?.id === row.id && (
              <form
                aria-label="Teminatı kapat"
                className="mt-1 grid grid-cols-2 gap-1"
                onSubmit={(e) => void save(e, () => api.closeSecurityDeposit(caseId, row.id, {
                  outcome: closing.outcome, closedAt: closing.closedAt, reason: closing.reason, ...(closing.outcome === "PAID_TO_CREDITOR" ? { collectionId: closing.collectionId } : {}),
                }), () => setClosing(null), "Teminat kapatılamadı")}
              >
                <label>Sonuç<select className={input} value={closing.outcome} onChange={(e) => setClosing({ ...closing, outcome: e.target.value as Outcome })}>{Object.entries(OUTCOMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
                <label>Gün<input required type="date" max={turkeyToday()} className={input} value={closing.closedAt} onChange={(e) => setClosing({ ...closing, closedAt: e.target.value })} /></label>
                {closing.outcome === "PAID_TO_CREDITOR" && (
                  <label className="col-span-2">Bu paranın tahsilat kaydı
                    <select required className={input} value={closing.collectionId} onChange={(e) => setClosing({ ...closing, collectionId: e.target.value })}>
                      <option value="">Seçin</option>
                      {payments.filter((p) => p.status === "CONFIRMED" && (p.currency || "TRY") === row.currency).map((p) => <option key={p.id} value={p.id}>{date(p.date)} · {money(p.amount, p.currency)}</option>)}
                    </select>
                    <span className="text-gray-500">Önce Yeni Ödeme ile tahsilatı yazın; teminat kendiliğinden ödeme sayılmaz.</span>
                  </label>
                )}
                <label className="col-span-2">Neden<input required maxLength={500} className={input} value={closing.reason} onChange={(e) => setClosing({ ...closing, reason: e.target.value })} /></label>
                <div className="col-span-2 flex justify-end gap-2">
                  <button type="button" onClick={() => setClosing(null)}>Vazgeç</button>
                  <button type="submit" disabled={saving} className="rounded bg-blue-600 px-2 py-1 text-white disabled:opacity-50">Kapat</button>
                </div>
              </form>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
