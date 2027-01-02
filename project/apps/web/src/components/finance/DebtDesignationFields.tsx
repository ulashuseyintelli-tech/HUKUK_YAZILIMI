"use client";

import type { DebtDesignationDTO } from "@/lib/api";
import { turkeyToday } from "@/lib/turkey-calendar";

/** Dosyanın alacak kalemi; yalnız seçimde gereken alanlar. */
export interface DesignatableDebt {
  id: string;
  itemType?: string | null;
  status?: string | null;
  description?: string | null;
  amount?: number | string | null;
  demandedAmount?: number | string | null;
  currency?: string | null;
  dueDate?: string | null;
}

export interface DesignationForm {
  claimItemId: string;
  basis: "" | DebtDesignationDTO["basis"];
  noticeDate: string;
  receiptNo: string;
  noObjection: boolean;
}
export const EMPTY_DESIGNATION: DesignationForm = { claimItemId: "", basis: "", noticeDate: "", receiptNo: "", noObjection: false };

/** Seçim yalnız birden çok etkin asıl alacak varken anlamlıdır. */
export const designatableDebts = (items: readonly DesignatableDebt[] = []): DesignatableDebt[] => {
  const principals = items.filter((item) => item.itemType === "PRINCIPAL" && (!item.status || item.status === "ACTIVE"));
  return principals.length > 1 ? principals : [];
};

/** Eksik dayanağın nedeni; tamamsa ya da seçim yoksa null. Kesin denetim sunucudadır. */
export function designationProblem(form: DesignationForm, paymentDate: string): string | null {
  if (!form.claimItemId) return null;
  if (form.basis === "DEBTOR_NOTICE") {
    if (!form.noticeDate) return "Borçlunun bildirim gününü yazın.";
    return form.noticeDate > paymentDate ? "Bildirim ödeme gününden sonra olamaz (TBK 101). Bildirim daha sonraysa seçimi kaldırın." : null;
  }
  if (form.basis === "RECEIPT") {
    if (!form.receiptNo.trim()) return "Makbuz numarasını yazın.";
    return form.noObjection ? null : "Makbuzdaki alacak yalnız borçlu derhâl itiraz etmediyse geçerlidir (TBK 101). İtiraz ettiyse seçimi kaldırın.";
  }
  return "Alacak seçiminin dayanağını seçin.";
}

export function designationPayload(form: DesignationForm): { debtDesignation?: DebtDesignationDTO; receiptNo?: string } {
  if (!form.claimItemId) return {};
  return form.basis === "RECEIPT"
    ? { debtDesignation: { claimItemId: form.claimItemId, basis: "RECEIPT", noImmediateObjection: true }, receiptNo: form.receiptNo.trim() }
    : { debtDesignation: { claimItemId: form.claimItemId, basis: "DEBTOR_NOTICE", noticeDate: form.noticeDate } };
}

const FIELD = "w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500";
const debtLabel = (debt: DesignatableDebt) => [
  debt.description || "Asıl alacak",
  `${Number(debt.demandedAmount ?? debt.amount ?? 0).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${debt.currency || "TRY"}`,
  debt.dueDate ? `vade ${debt.dueDate.slice(0, 10).split("-").reverse().join(".")}` : null,
].filter(Boolean).join(" · ");

/**
 * S22-A (TBK 101): ödemenin hangi alacağa sayılacağını borçlunun bildirimi ya da makbuz gösteriyorsa seçilir; yoksa kanuni sıra uygulanır.
 *
 * <remarks>Çağrıldığı yerler: CollectionModal (Yeni Ödeme).</remarks>
 */
export function DebtDesignationFields({ debts, value, onChange }: { debts: DesignatableDebt[]; value: DesignationForm; onChange: (next: DesignationForm) => void }) {
  if (debts.length === 0) return null;
  return (
    <div className="space-y-2">
      <div>
        <label htmlFor="collection-debt" className="block text-xs font-medium text-gray-700 mb-1">Ödemenin sayılacağı alacak</label>
        <select
          id="collection-debt"
          value={value.claimItemId}
          onChange={(e) => onChange(e.target.value ? { ...value, claimItemId: e.target.value } : EMPTY_DESIGNATION)}
          className={FIELD}
        >
          <option value="">Kanuni sıra (TBK 102)</option>
          {debts.map((debt) => <option key={debt.id} value={debt.id}>{debtLabel(debt)}</option>)}
        </select>
        <p className="mt-1 text-[11px] text-gray-500">
          Yalnız borçlu bunu bildirdiyse ya da makbuzda yazıyorsa seçin. Masraf ve faiz yine önce ödenir (TBK 100).
        </p>
      </div>
      {value.claimItemId && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="collection-debt-basis" className="block text-xs font-medium text-gray-700 mb-1">Dayanak *</label>
            <select
              id="collection-debt-basis"
              value={value.basis}
              onChange={(e) => onChange({ ...EMPTY_DESIGNATION, claimItemId: value.claimItemId, basis: e.target.value as DesignationForm["basis"] })}
              className={FIELD}
            >
              <option value="">Seçin</option>
              <option value="DEBTOR_NOTICE">Borçlunun bildirimi</option>
              <option value="RECEIPT">Makbuz</option>
            </select>
          </div>
          {value.basis === "DEBTOR_NOTICE" && (
            <div>
              <label htmlFor="collection-debt-notice" className="block text-xs font-medium text-gray-700 mb-1">Bildirim günü *</label>
              <input id="collection-debt-notice" type="date" max={turkeyToday()} value={value.noticeDate} onChange={(e) => onChange({ ...value, noticeDate: e.target.value })} className={FIELD} />
            </div>
          )}
          {value.basis === "RECEIPT" && (
            <div>
              <label htmlFor="collection-debt-receipt" className="block text-xs font-medium text-gray-700 mb-1">Makbuz no *</label>
              <input id="collection-debt-receipt" type="text" value={value.receiptNo} onChange={(e) => onChange({ ...value, receiptNo: e.target.value })} className={FIELD} />
            </div>
          )}
        </div>
      )}
      {value.claimItemId && value.basis === "RECEIPT" && (
        <label className="flex items-start gap-2 text-xs text-gray-700">
          <input type="checkbox" checked={value.noObjection} onChange={(e) => onChange({ ...value, noObjection: e.target.checked })} className="mt-0.5" />
          Borçlu makbuzda yazan alacağa derhâl itiraz etmedi.
        </label>
      )}
    </div>
  );
}
