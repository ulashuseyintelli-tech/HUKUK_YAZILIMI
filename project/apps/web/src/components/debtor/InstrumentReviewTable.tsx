"use client";

// PR-3b/N4a — Çoklu borç enstrümanı inceleme tablosu (controlled).
// Kullanıcı seçer/düzenler (no/keşide/vade/tutar); seçilenler → instruments[] (page wiring N4b).
// N4a: documentNo + issueDate EDITABLE + eksik-zorunlu görsel uyarı (N3-pure invariant aynası).
// Yalnız wizardResult.instruments.length > 1 iken gösterilir (veri-bazlı kapı).

import React from "react";
import { AlertTriangle } from "lucide-react";
import {
  Instrument,
  INSTRUMENT_TYPE_LABELS,
  ReviewRow,
  isInstrumentComplete,
  effectiveIssueDate,
  shouldWarnCekDates,
  showsVade,
  formatDateTr,
} from "./ocr-instrument";
import { PRESENTMENT_SOURCE_EXAMPLE, presentmentDayProblem } from "@/lib/presentment-day";
import { ClientMatchBadge } from "./ClientMatchBadge";
import type { ClientMatchResult } from "@/lib/client-match";

interface InstrumentReviewTableProps {
  rows: ReviewRow[];
  onChange: (rows: ReviewRow[]) => void;
  // P4-3: satır-hizalı clientMatch sonucu (DebtorStep hesaplar; yoksa badge nötr "—"). Yalnız GÖSTERİM.
  clientMatches?: (ClientMatchResult | null)[];
}

function pageLabel(inst: Instrument): string {
  if (inst.pageRange) {
    const [from, to] = inst.pageRange;
    return from === to ? `Sayfa ${from}` : `Sayfa ${from}-${to}`;
  }
  if (inst.sourcePages && inst.sourcePages.length > 0) {
    return `Sayfa ${inst.sourcePages.join(", ")}`;
  }
  return "-";
}

function confidenceLabel(inst: Instrument): string {
  const parts: string[] = [];
  if (inst.confidence != null) parts.push(`%${inst.confidence}`);
  if (inst.groupConfidence != null) parts.push(`grup ${Math.round(inst.groupConfidence * 100)}%`);
  return parts.join(" · ") || "-";
}

export function InstrumentReviewTable({ rows, onChange, clientMatches }: InstrumentReviewTableProps) {
  const update = (index: number, mut: (row: ReviewRow) => ReviewRow) => {
    onChange(rows.map((r, i) => (i === index ? mut(r) : r)));
  };
  const toggle = (index: number) => update(index, (r) => ({ ...r, selected: !r.selected }));
  const editDocumentNo = (index: number, value: string) =>
    update(index, (r) => ({ ...r, instrument: { ...r.instrument, documentNo: value || undefined } }));
  const editIssueDate = (index: number, value: string) =>
    update(index, (r) => ({ ...r, instrument: { ...r.instrument, issueDate: value || undefined } }));
  const editDueDate = (index: number, value: string) =>
    update(index, (r) => ({ ...r, instrument: { ...r.instrument, dueDate: value || undefined } }));
  const editPresentment = (index: number, field: "presentmentDate" | "presentmentSource", value: string) =>
    update(index, (r) => ({ ...r, instrument: { ...r.instrument, [field]: value || undefined } }));
  const editAmount = (index: number, value: string) =>
    update(index, (r) => ({
      ...r,
      instrument: { ...r.instrument, amount: value === "" ? undefined : Number(value) },
    }));
  // C-PR: lehtar OCR taslağı (düzenlenebilir; ≠Client/Party, auto-match YOK).
  const editPayeeName = (index: number, value: string) =>
    update(index, (r) => ({ ...r, instrument: { ...r.instrument, payeeName: value || undefined } }));

  // BUG-X: "Vade" kolonu yalnız çek-DIŞI satır varsa görünür (tüm satırlar çekse kolon kalkar).
  const anyVade = rows.some((r) => showsVade(r.instrument));

  return (
    <div className="overflow-x-auto rounded border border-amber-200 bg-white">
      <table className="w-full text-xs" data-testid="instrument-review-table">
        <thead>
          <tr className="bg-amber-100 text-amber-900 text-left">
            <th className="px-2 py-1">Seç</th>
            <th className="px-2 py-1">Tür</th>
            <th className="px-2 py-1">No</th>
            <th className="px-2 py-1">Keşide</th>
            {anyVade && <th className="px-2 py-1">Vade</th>}
            <th className="px-2 py-1">Tutar</th>
            <th className="px-2 py-1">Keşideci</th>
            <th className="px-2 py-1">Lehtar</th>
            <th className="px-2 py-1">Müvekkil</th>
            <th className="px-2 py-1">Sayfa</th>
            <th className="px-2 py-1">Güven</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const inst = row.instrument;
            const review = inst.needsReview === true;
            const incomplete = !isInstrumentComplete(inst);
            const noMissing = !inst.documentNo || inst.documentNo.trim() === "";
            const issueMissing = !effectiveIssueDate(inst); // BUG-X: çek için dueDate fallback dahil
            const warnCek = shouldWarnCekDates(inst);
            const isCek = inst.type === "CEK";
            const amountMissing = inst.amount == null || inst.amount <= 0;
            return (
              <React.Fragment key={index}>
                <tr
                  className={`${review ? "bg-amber-50" : ""} ${incomplete ? "border-l-2 border-l-red-400" : ""}`}
                  data-testid={`instrument-row-${index}`}
                >
                  <td className="px-2 py-1">
                    <input
                      type="checkbox"
                      checked={row.selected}
                      onChange={() => toggle(index)}
                      aria-label={`Satır ${index + 1} seç`}
                    />
                  </td>
                  <td className="px-2 py-1">
                    {INSTRUMENT_TYPE_LABELS[inst.type] ?? inst.type}
                    {review && (
                      <span title={inst.duplicateCandidateReason} className="ml-1 inline-flex align-middle">
                        <AlertTriangle className="h-3 w-3 text-amber-600" />
                      </span>
                    )}
                    {incomplete && (
                      <span
                        data-testid={`instrument-incomplete-${index}`}
                        title="Zorunlu alan eksik: çek/senet no, tutar, keşide tarihi"
                        className="ml-1 inline-flex align-middle"
                      >
                        <AlertTriangle className="h-3 w-3 text-red-600" />
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-1">
                    <input
                      type="text"
                      value={inst.documentNo ?? ""}
                      onChange={(e) => editDocumentNo(index, e.target.value)}
                      className={`border rounded px-1 py-0.5 text-xs w-24 ${noMissing ? "border-red-400" : ""}`}
                      aria-label={`Satır ${index + 1} belge no`}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <div className="flex items-center">
                      <input
                        type="date"
                        value={effectiveIssueDate(inst) ?? ""}
                        onChange={(e) => editIssueDate(index, e.target.value)}
                        className={`border rounded px-1 py-0.5 text-xs ${issueMissing ? "border-red-400" : ""}`}
                        aria-label={`Satır ${index + 1} keşide`}
                      />
                      {warnCek && (
                        <span
                          data-testid={`cek-date-warn-${index}`}
                          title="Çekte vade bulunmaz. OCR farklı ikinci bir tarih buldu; bu tarih keşide olabilir, kontrol edin."
                          className="ml-1 inline-flex align-middle"
                        >
                          <AlertTriangle className="h-3 w-3 text-amber-600" />
                        </span>
                      )}
                    </div>
                  </td>
                  {anyVade && (
                    <td className="px-2 py-1">
                      {showsVade(inst) ? (
                        <input
                          type="date"
                          value={inst.dueDate ?? ""}
                          onChange={(e) => editDueDate(index, e.target.value)}
                          className="border rounded px-1 py-0.5 text-xs"
                          aria-label={`Satır ${index + 1} vade`}
                        />
                      ) : (
                        <span title="Çekte vade bulunmaz" className="text-slate-400">
                          —
                        </span>
                      )}
                    </td>
                  )}
                  <td className="px-2 py-1">
                    <input
                      type="number"
                      value={inst.amount ?? ""}
                      onChange={(e) => editAmount(index, e.target.value)}
                      className={`border rounded px-1 py-0.5 text-xs w-24 ${amountMissing ? "border-red-400" : ""}`}
                      aria-label={`Satır ${index + 1} tutar`}
                    />
                  </td>
                  <td className="px-2 py-1">{inst.drawerName ?? "-"}</td>
                  <td className="px-2 py-1">
                    <input
                      type="text"
                      value={inst.payeeName ?? ""}
                      onChange={(e) => editPayeeName(index, e.target.value)}
                      className="border rounded px-1 py-0.5 text-xs w-28"
                      aria-label={`Satır ${index + 1} lehtar`}
                      placeholder="—"
                    />
                  </td>
                  <td className="px-2 py-1">
                    <ClientMatchBadge result={clientMatches?.[index] ?? null} />
                  </td>
                  <td className="px-2 py-1">{pageLabel(inst)}</td>
                  <td className="px-2 py-1">{confidenceLabel(inst)}</td>
                </tr>
                {(isCek || inst.evidenceText || (review && inst.duplicateCandidateReason)) && (
                  <tr className={review ? "bg-amber-50" : ""}>
                    <td />
                    <td colSpan={anyVade ? 10 : 9} className="px-2 pb-1 text-[10px] text-slate-500">
                      {isCek && (
                        <label className="flex flex-wrap items-center gap-1">
                          İbraz günü (faiz bu günden başlar; bilinmiyorsa boş bırakın)
                          <input
                            type="date"
                            value={inst.presentmentDate ?? ""}
                            onChange={(e) => editPresentment(index, "presentmentDate", e.target.value)}
                            className="border rounded px-1 py-0.5 text-xs"
                            aria-label={`Satır ${index + 1} ibraz günü`}
                          />
                          <input
                            type="text"
                            maxLength={300}
                            value={inst.presentmentSource ?? ""}
                            onChange={(e) => editPresentment(index, "presentmentSource", e.target.value)}
                            placeholder={`Dayanağı (${PRESENTMENT_SOURCE_EXAMPLE})`}
                            className="w-64 border rounded px-1 py-0.5 text-xs"
                            aria-label={`Satır ${index + 1} ibraz gününün dayanağı`}
                          />
                        </label>
                      )}
                      {isCek && presentmentDayProblem(inst.presentmentDate, inst.presentmentSource) && (
                        <div role="alert" className="text-red-700">{presentmentDayProblem(inst.presentmentDate, inst.presentmentSource)}</div>
                      )}
                      {warnCek && (
                        <div className="text-amber-700" data-testid={`cek-date-warn-detail-${index}`}>
                          ⚠ Çekte vade olmaz. OCR ikinci bir tarih buldu:{" "}
                          <strong>{formatDateTr(inst.dueDate)}</strong>. Keşide tarihi bu olabilir; kontrol edin.{" "}
                          <button
                            type="button"
                            data-testid={`cek-date-apply-${index}`}
                            onClick={() => editIssueDate(index, inst.dueDate as string)}
                            className="ml-1 rounded border border-amber-400 px-1 py-0.5 font-medium text-amber-800 hover:bg-amber-100"
                          >
                            {formatDateTr(inst.dueDate)} keşide yap
                          </button>
                        </div>
                      )}
                      {review && inst.duplicateCandidateReason && (
                        <div className="text-amber-700">⚠ {inst.duplicateCandidateReason}</div>
                      )}
                      {inst.evidenceText && (
                        <div title="AI bunu nereden çıkardı?">Kanıt: {inst.evidenceText}</div>
                      )}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
