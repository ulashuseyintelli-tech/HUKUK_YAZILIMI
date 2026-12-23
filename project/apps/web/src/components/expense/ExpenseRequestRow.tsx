"use client";

import type { ReactNode } from "react";
import {
  EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT,
  EXPENSE_NO_DUE_DATE_TEXT,
  expenseLastSendText,
  expensePastDueText,
  expenseOverdueWithoutDueDate,
  expenseReminderText,
  expenseRowPastDue,
  expenseStatusBadge,
  formatExpenseAmount,
  type ExpenseLastEmailAttempt,
} from "@/lib/expense-status-badge";
import { expenseReservationNote, type ExpenseReservationFields } from "./expense-reservation-note";
import { expenseSettlementNote } from "./expense-settlement-note";

/**
 * F07 R03 PR-5 — dosya ekranı "Finans" sekmesindeki masraf talebi satırı (yalnız gösterim; istek atmaz).
 *
 * Satır dört ayrı bilgiyi ayrı yazar: (1) talebin kayıtlı durumu (rozet), (2) sunucunun okuma anında verdiği vade
 * göstergesi, (3) son gönderim sonucu, (4) tutarlar (talebin kendi para birimiyle; kalan sunucunun ortak kalanıdır).
 * Kalan mahsup / iade ile bittiyse nasıl kapandığı ayrıca yazılır (FINAL R03 B02-EK-3); rozet değişmez. Kesinleşmemiş dağıtıma
 * ayrılan tutar kalanın yanında ayrı sayıdır; dağıtım takıldıysa uyarı her durumda görünür (FINAL R03 B02-EK-1).
 * Satırın eylemleri (gönderim, ödeme, ters kayıt, iptal, dağıtım kararı) `children` olarak çağırandan gelir.
 *
 * Yeni alanları taşımayan satır (eski yanıt) eskisi gibi çizilir: para birimi TRY sayılır, kalan / son gönderim satırı
 * yazılmaz.
 *
 * Kullanıldığı yer: `components/case-detail/OperationDeck.tsx` ("Masraf Talepleri" bölümü).
 */
export interface ExpenseRequestRowItem extends ExpenseReservationFields {
  id: string;
  amount: number;
  date: string;
  description?: string;
  status?: string;
  currency?: string | null;
  paidAmount?: number;
  /** Ortak kalan (sunucu; iki ondalıklı metin). */
  remaining?: string;
  remainingNeedsReview?: boolean;
  dueDate?: string | null;
  pastDue?: boolean;
  /** Sunucunun gönderim kanıtı (EK-4); `undefined`: sunucu alanı göndermedi. */
  hasSendEvidence?: boolean;
  /** `undefined`: sunucu alanı göndermedi (satır yazılmaz); `null`: gönderim denemesi yok. */
  lastEmailAttempt?: ExpenseLastEmailAttempt | null;
  /** Sunucu gönderim denemesini ve ödeme geri almayı bu kurulumda okuyamıyor (FINAL R03 Y-38). */
  auditInfoUnavailable?: boolean;
  reminderCount?: number;
  lastReminderAt?: string | null;
  items?: Array<{ code: string; label: string; suggestedAmount?: number; finalAmount: number; wasOverridden?: boolean }>;
}

const formatDate = (value: string) => (value ? new Date(value).toLocaleDateString("tr-TR") : "-");

export function ExpenseRequestRow({ item, status, children }: {
  item: ExpenseRequestRowItem;
  /** Gösterilen durum (ekranda iptali doğrulanmış satırda `CANCELLED`; aksi halde talebin kayıtlı durumu). */
  status: string | undefined;
  children?: ReactNode;
}) {
  const badge = expenseStatusBadge(status);
  const amount = (value: number) => formatExpenseAmount(value, item.currency);
  const remaining = typeof item.remaining === "string" && item.remaining !== "" && Number.isFinite(Number(item.remaining)) ? Number(item.remaining) : null;
  const pastDue = expenseRowPastDue(item, status);
  const reminder = expenseReminderText(item.reminderCount, item.lastReminderAt);
  const settlement = expenseSettlementNote({ status, totalAmount: item.amount, paidAmount: item.paidAmount ?? 0, remaining }, amount);
  const reservation = expenseReservationNote({ ...item, status }, amount);

  return (
    <div
      data-testid="expense-request-row"
      data-expense-id={item.id}
      className={`p-3 rounded-lg border ${
        status === "PAID" ? "border-emerald-200 bg-emerald-50/50" :
        status === "PARTIAL" ? "border-amber-200 bg-amber-50/50" :
        "border-slate-200 bg-white"
      }`}
    >
      <div className="flex items-center justify-between mb-2">
        <span className="text-sm font-medium text-slate-700">{item.description}</span>
        <div className="flex items-center gap-1">
          {pastDue && (
            <span data-testid="expense-row-past-due" className="px-2 py-0.5 rounded text-[10px] font-medium bg-red-50 text-red-700 border border-red-200">
              {expensePastDueText(item)}
            </span>
          )}
          <span data-testid="expense-row-status-badge" data-status={status ?? ""} className={`px-2 py-0.5 rounded text-[10px] font-medium ${badge.className}`}>
            {badge.label}
          </span>
          {expenseOverdueWithoutDueDate(item, status) && (
            <span data-testid="expense-row-no-due-date" className="text-[10px] text-slate-500">{EXPENSE_NO_DUE_DATE_TEXT}</span>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between text-xs">
        <span className="text-slate-500">{formatDate(item.date)}</span>
        <div className="text-right">
          <span className="font-semibold text-slate-700">{amount(item.amount)}</span>
          {item.paidAmount !== undefined && item.paidAmount > 0 && item.paidAmount < item.amount && (
            <span className="text-emerald-600 ml-2">({amount(item.paidAmount)} ödendi)</span>
          )}
        </div>
      </div>
      {remaining !== null && status !== "CANCELLED" && (
        <p className="mt-1 text-right text-[11px] text-slate-600">
          <span data-testid="expense-row-remaining">Kalan: {amount(remaining)}</span>
          {item.remainingNeedsReview === true && (
            <span data-testid="expense-row-remaining-review" className="ml-2 text-amber-700">
              Uygulanan tutarlar talebi aşıyor; kayıt için inceleme gerekir.
            </span>
          )}
        </p>
      )}
      {reservation && <p data-testid="expense-row-reserved" className="mt-0.5 text-right text-[11px] text-slate-600">{reservation.reserved}</p>}
      {settlement && <p data-testid="expense-row-settlement" className="mt-0.5 text-right text-[11px] text-slate-600">{settlement}</p>}
      {reservation?.warning && <p data-testid="expense-row-distribution-blocked" className="mt-1 text-[11px] text-amber-700">{reservation.warning}</p>}
      {(item.dueDate || reminder) && (
        <p className="mt-1 text-[11px] text-slate-500">
          {item.dueDate && <span data-testid="expense-row-due-date">Vade: {formatDate(item.dueDate)}</span>}
          {item.dueDate && reminder && " · "}
          {reminder && <span data-testid="expense-row-reminder">{reminder}</span>}
        </p>
      )}
      {item.lastEmailAttempt !== undefined && (
        <p
          data-testid="expense-row-last-send"
          data-send-result={item.lastEmailAttempt?.result ?? "NONE"}
          className={`mt-1 text-[11px] ${item.lastEmailAttempt && item.lastEmailAttempt.result !== "SENT" ? "text-amber-700" : "text-slate-500"}`}
        >
          {expenseLastSendText(item.lastEmailAttempt)}
        </p>
      )}
      {item.auditInfoUnavailable === true && (
        <p data-testid="expense-row-audit-unavailable" role="note" className="mt-1 text-[11px] text-slate-500">{EXPENSE_AUDIT_INFO_UNAVAILABLE_TEXT}</p>
      )}
      {/* Kalem detayları */}
      {item.items && item.items.length > 0 && (
        <div className="mt-2 pt-2 border-t border-slate-100">
          <div className="space-y-1">
            {item.items.slice(0, 3).map((subItem, idx) => (
              <div key={idx} className="flex justify-between text-[10px] text-slate-500">
                <span>{subItem.label}</span>
                <span>{amount(subItem.finalAmount)}</span>
              </div>
            ))}
            {item.items.length > 3 && (
              <p className="text-[10px] text-slate-400 italic">+{item.items.length - 3} kalem daha</p>
            )}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}
