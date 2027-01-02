"use client";

import { useId } from "react";
import { CLAIM_RATE_KIND_LABELS, emptyRateRow, rateKindsFor, type ClaimRateKind, type RateRowForm } from "@/lib/claim-rate-records";

const ALAN = "w-full rounded border px-2 py-1.5 text-xs";

/**
 * Oran çizelgesi satırları: tür, dönem, yıllık oran ve kaynak. Yalnız giriş; denetim `parseRateRows`.
 *
 * Kullanıldığı yerler: RateScheduleModal (dosya sayfası), ProfessionalClaimItemForm (sihirbaz ön izlemesi).
 */
export function RateScheduleRows({ rows, currency, interestType, onChange }: { rows: RateRowForm[]; currency: string; interestType?: string | null; onChange: (rows: RateRowForm[]) => void }) {
  const id = useId();
  const guncelle = (index: number, patch: Partial<RateRowForm>) => onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <div className="space-y-2">
      {rows.map((row, i) => {
        const alan = (ad: string) => `${id}-${i}-${ad}`;
        return (
          <fieldset key={i} className="rounded-lg border p-2" data-testid={`oran-satiri-${i}`}>
            <legend className="px-1 text-xs font-medium">{i + 1}. dönem</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <label htmlFor={alan("tur")} className="text-xs">
                Oran türü
                <select id={alan("tur")} value={row.kind} onChange={(e) => guncelle(i, { kind: e.target.value as ClaimRateKind | "" })} className={ALAN}>
                  <option value="">Seçin…</option>
                  {rateKindsFor(currency, interestType).map((kind) => <option key={kind} value={kind}>{CLAIM_RATE_KIND_LABELS[kind]}</option>)}
                </select>
              </label>
              <label htmlFor={alan("bas")} className="text-xs">
                Başlangıç günü
                <input id={alan("bas")} type="date" value={row.validFrom} onChange={(e) => guncelle(i, { validFrom: e.target.value })} className={ALAN} />
              </label>
              <label htmlFor={alan("bit")} className="text-xs">
                Bitiş günü (dahil)
                <input id={alan("bit")} type="date" value={row.validTo} onChange={(e) => guncelle(i, { validTo: e.target.value })} className={ALAN} />
              </label>
              <label htmlFor={alan("oran")} className="text-xs">
                Yıllık oran (%)
                <input id={alan("oran")} inputMode="decimal" value={row.annualRatePercent} onChange={(e) => guncelle(i, { annualRatePercent: e.target.value })} className={ALAN} />
              </label>
            </div>
            <div className="mt-2 flex items-end gap-2">
              <label htmlFor={alan("kaynak")} className="flex-1 text-xs">
                Kaynak (sözleşme maddesi ya da banka yazısının tarihi ve sayısı)
                <input id={alan("kaynak")} value={row.sourceReference} maxLength={300} onChange={(e) => guncelle(i, { sourceReference: e.target.value })} className={ALAN} />
              </label>
              <button type="button" onClick={() => onChange(rows.filter((_, j) => j !== i))} className="rounded border px-2 py-1.5 text-xs text-red-700" aria-label={`${i + 1}. dönemi kaldır`}>
                Kaldır
              </button>
            </div>
          </fieldset>
        );
      })}
      <button type="button" onClick={() => onChange([...rows, emptyRateRow()])} className="rounded border px-2 py-1 text-xs text-blue-700 hover:bg-blue-50">
        Dönem ekle
      </button>
    </div>
  );
}
