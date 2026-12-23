"use client";

/**
 * Dağıtım kararındaki masraf iadesi satırına bağlanacak masraf talebi seçicisi — F06 R03 PR-4.
 *
 * Aday listesi SUNUCUDANDIR (`GET /expense-requests/case/:caseId/reimbursable`): aynı dosya, dağıtım için onaylı, aynı para
 * birimi, kalanı olan ve (alacaklı verildiyse) o alacaklının müvekkiline ait talepler. İstemci süzgeç uydurmaz, kalan
 * hesaplamaz. "Uygun talep yok" ile "okunamadı" AYRI metinlerdir: okuma düştüğünde "talep yok" denmez.
 */

import { useEffect, useState } from "react";
import { apiClient } from "@/lib/api/client";
import { formatExpenseAmount } from "@/lib/expense-status-badge";

export interface ReimbursableExpenseCandidate {
  expenseRequestId: string;
  description: string;
  stageCode: string | null;
  clientId: string;
  clientName: string;
  currency: string;
  totalAmount: string;
  /** Bu satıra bağlanabilecek en çok tutar (ondalık dizge; sunucunun hesabı: kalan − dağıtıma ayrılan). */
  remaining: string;
  /** Kalan ve kesinleşmemiş dağıtımlara ayrılan tutar; dosya satırı ve ödeme ekranındaki iki sayının aynısı. Eski yanıtta yoktur. */
  commonRemaining?: string;
  reservedForDistribution?: string;
  createdAt: string;
}

/** Ayrılan tutar varsa üç sayı ayrı yazılır (FINAL R03 B02-EK-1); yoksa bağlanabilir tutar kalanın kendisidir. */
function amountText({ remaining, commonRemaining, reservedForDistribution, currency }: ReimbursableExpenseCandidate): string {
  if (!commonRemaining || !(Number(reservedForDistribution) > 0)) return `kalan ${remaining} ${currency}`;
  const money = (value?: string) => formatExpenseAmount(Number(value), currency);
  return `kalan ${money(commonRemaining)}, dağıtıma ayrılan ${money(reservedForDistribution)}, bağlanabilir ${money(remaining)}`;
}

type LoadState =
  | { status: "IDLE" | "LOADING" | "ERROR" }
  | { status: "READY"; candidates: ReimbursableExpenseCandidate[] };

interface Props {
  caseId: string;
  /** Dağıtımın para birimi. */
  currency: string;
  /** Satırın etkin alacaklısı (CaseClient.id). Boşsa liste alacaklıya göre daraltılmaz. */
  caseClientId?: string | null;
  /** Alacaklı seçilmeden okunmayacak satır (çoklu alacaklıda müvekkil masraf iadesi). */
  creditorRequired?: boolean;
  /** Seçili masraf talebi kimliği; seçim yoksa boş dizge. */
  value: string;
  onChange: (expenseRequestId: string, candidate: ReimbursableExpenseCandidate | null) => void;
}

export const REIMBURSABLE_EXPENSE_TEXT = {
  creditorRequired: "Masraf talebini seçmek için önce alacaklı seçin.",
  loading: "Masraf talepleri okunuyor…",
  error: "Masraf talepleri okunamadı. Bu, uygun masraf talebi bulunmadığı anlamına gelmez.",
  empty: "Bu satıra bağlanabilecek uygun onaylı masraf talebi yok.",
} as const;

export function reimbursableExpensesPath(caseId: string, currency: string, caseClientId?: string | null): string {
  const query = `currency=${encodeURIComponent(currency)}${caseClientId ? `&caseClientId=${encodeURIComponent(caseClientId)}` : ""}`;
  return `/expense-requests/case/${encodeURIComponent(caseId)}/reimbursable?${query}`;
}

export function ReimbursableExpenseSelect({ caseId, currency, caseClientId, creditorRequired, value, onChange }: Props) {
  const [state, setState] = useState<LoadState>({ status: "IDLE" });
  const [reloadTick, setReloadTick] = useState(0);
  const waitingForCreditor = Boolean(creditorRequired) && !caseClientId;

  useEffect(() => {
    if (!caseId || !currency || waitingForCreditor) {
      setState({ status: "IDLE" });
      return;
    }
    let active = true;
    setState({ status: "LOADING" });
    (async () => {
      try {
        const response = await apiClient.get<ReimbursableExpenseCandidate[]>(reimbursableExpensesPath(caseId, currency, caseClientId));
        if (!active) return;
        // Liste biçiminde olmayan yanıt "talep yok" sayılmaz: okunamadı.
        setState(Array.isArray(response?.data) ? { status: "READY", candidates: response.data } : { status: "ERROR" });
      } catch {
        if (active) setState({ status: "ERROR" });
      }
    })();
    return () => {
      active = false;
    };
  }, [caseId, currency, caseClientId, waitingForCreditor, reloadTick]);

  const candidates = state.status === "READY" ? state.candidates : [];

  // Seçili talep güncel listede yoksa seçim geçersizdir: temizlenir (bayat kimlik gönderilmez).
  const selectionMissing = state.status === "READY" && Boolean(value) && !candidates.some((c) => c.expenseRequestId === value);
  useEffect(() => {
    if (selectionMissing) onChange("", null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionMissing]);

  const statusText = waitingForCreditor
    ? REIMBURSABLE_EXPENSE_TEXT.creditorRequired
    : state.status === "LOADING"
      ? REIMBURSABLE_EXPENSE_TEXT.loading
      : state.status === "ERROR"
        ? REIMBURSABLE_EXPENSE_TEXT.error
        : state.status === "READY" && candidates.length === 0
          ? REIMBURSABLE_EXPENSE_TEXT.empty
          : null;

  return (
    <div className="mt-3">
      <label className="block text-xs font-medium text-slate-600">
        Masraf talebi
        <select
          aria-label="Masraf talebi seçimi"
          value={candidates.some((c) => c.expenseRequestId === value) ? value : ""}
          disabled={state.status !== "READY" || candidates.length === 0}
          onChange={(event) => {
            const id = event.target.value;
            onChange(id, candidates.find((c) => c.expenseRequestId === id) ?? null);
          }}
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500 disabled:cursor-not-allowed disabled:bg-slate-100"
        >
          <option value="">Masraf talebi seçin</option>
          {candidates.map((candidate) => (
            <option key={candidate.expenseRequestId} value={candidate.expenseRequestId}>
              {candidate.description}{candidate.clientName ? ` · ${candidate.clientName}` : ""} — {amountText(candidate)}
            </option>
          ))}
        </select>
      </label>
      {statusText && (
        <p
          role={state.status === "ERROR" ? "alert" : "status"}
          className={`mt-1 text-[11px] ${state.status === "ERROR" ? "text-red-600" : "text-slate-500"}`}
        >
          {statusText}
          {state.status === "ERROR" && (
            <button
              type="button"
              onClick={() => setReloadTick((tick) => tick + 1)}
              className="ml-2 font-medium text-red-700 underline hover:text-red-800"
            >
              Yeniden dene
            </button>
          )}
        </p>
      )}
    </div>
  );
}

export default ReimbursableExpenseSelect;
