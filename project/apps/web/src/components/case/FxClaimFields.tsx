"use client";

import { useId } from "react";
import { useInterestTypeCatalog } from "@/lib/interest-type-catalog";
import { FX_RATE_TYPE_LABELS, fxEquivalentNote, type FxClaimValue } from "@/lib/fx-claim";

const ALAN = "w-full rounded border px-2 py-1.5 text-xs outline-none focus:border-primary";

/** Döviz talep biçimi, kur günü, kur ve Türk Lirası karşılığı. Hiçbir alan kendiliğinden dolmaz. */
export function FxClaimFields({ value, currency, principal, onChange }: { value: FxClaimValue; currency: string; principal?: number | null; onChange: (patch: Partial<FxClaimValue>) => void }) {
  const id = useId();
  const { katalog, hata, yenile } = useInterestTypeCatalog();
  const secenekler = katalog?.dovizTalepBicimleri ?? [];
  const secili = secenekler.find((s) => s.kod === value.fxClaimForm);
  const karsilikUyarisi = fxEquivalentNote(value, principal);
  const alan = (ad: keyof FxClaimValue, etiket: string, input: React.InputHTMLAttributes<HTMLInputElement>) => (
    <div>
      <label htmlFor={`${id}-${ad}`} className="block text-xs font-medium mb-0.5">{etiket}</label>
      <input id={`${id}-${ad}`} value={value[ad]} onChange={(e) => onChange({ [ad]: e.target.value })} className={ALAN} {...input} />
    </div>
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <div>
          <label htmlFor={`${id}-bicim`} className="block text-xs font-medium mb-0.5">Döviz talep biçimi <span className="text-red-500">*</span></label>
          <select id={`${id}-bicim`} value={value.fxClaimForm} onChange={(e) => onChange({ fxClaimForm: e.target.value })} className={ALAN}>
            <option value="">Seçiniz</option>
            {value.fxClaimForm && !secili && <option value={value.fxClaimForm}>{value.fxClaimForm}</option>}
            {secenekler.map((s) => <option key={s.kod} value={s.kod}>{s.ad}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-kurTuru`} className="block text-xs font-medium mb-0.5">Kur türü</label>
          <select id={`${id}-kurTuru`} value={value.fxRateType} onChange={(e) => onChange({ fxRateType: e.target.value })} className={ALAN}>
            <option value="">Belirlenmedi</option>
            {Object.entries(FX_RATE_TYPE_LABELS).map(([kod, ad]) => <option key={kod} value={kod}>{ad}</option>)}
          </select>
        </div>
        {alan("exchangeDate", "Kur günü", { type: "date" })}
        {alan("fxRate", `Kur (1 ${currency} kaç TL)`, { type: "number", min: 0, step: "any", inputMode: "decimal" })}
        {alan("fxRateSource", "Kurun kaynağı", { type: "text", maxLength: 200, placeholder: "Yayımlayan kurum ve yayım günü" })}
        {alan("fxTlEquivalent", "Türk Lirası karşılığı", { type: "number", min: 0, step: "0.01", inputMode: "decimal" })}
      </div>
      <div aria-live="polite" className="space-y-1 text-[11px]">
        {hata && !katalog && (
          <p className="text-red-700">Döviz talep biçimleri alınamadı. <button type="button" onClick={yenile} className="underline">Yeniden dene</button></p>
        )}
        {secili && <p className="text-gray-600">{secili.aciklama}</p>}
        {secili?.uyari && <p data-testid="doviz-talep-uyarisi" className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-amber-900">{secili.uyari}</p>}
        {karsilikUyarisi && <p data-testid="doviz-karsilik-uyarisi" className={karsilikUyarisi.low ? "text-red-700" : "text-amber-800"}>{karsilikUyarisi.text}</p>}
        {!value.fxTlEquivalent && katalog?.dovizTlKarsiligiUyarisi && <p className="text-amber-800">{katalog.dovizTlKarsiligiUyarisi}</p>}
      </div>
    </div>
  );
}
