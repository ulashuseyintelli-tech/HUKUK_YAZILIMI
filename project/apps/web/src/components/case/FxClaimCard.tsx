"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { useInterestTypeCatalog } from "@/lib/interest-type-catalog";
import { fxClaimGap, fxClaimPayload, FX_RATE_TYPE_LABELS, type FxClaimValue } from "@/lib/fx-claim";
import { FxClaimFields } from "./FxClaimFields";

interface Props {
  caseId: string;
  currency?: string | null;
  /** Dosya kaydının döviz talep alanları; boş alan "belirlenmedi" gösterilir. */
  record: Partial<Record<keyof FxClaimValue, unknown>>;
  /** Dosyanın döviz cinsinden asıl alacağı; Türk Lirası karşılığı kurla karşılaştırılır. */
  principal?: number | null;
  onSaved: () => void;
}

const metin = (deger: unknown): string => (deger == null ? "" : String(deger));
const toValue = (record: Props["record"]): FxClaimValue => ({
  fxClaimForm: metin(record.fxClaimForm),
  exchangeDate: metin(record.exchangeDate).slice(0, 10),
  fxRateType: metin(record.fxRateType),
  fxRate: metin(record.fxRate),
  fxRateSource: metin(record.fxRateSource),
  fxTlEquivalent: metin(record.fxTlEquivalent),
});
const sayi = (deger: string, enCok: number) => Number(deger).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: enCok });

/** Dövizli dosyanın talep biçimi ve kur bilgisi: gösterir, düzenler. Türk Lirası dosyada görünmez. */
export function FxClaimCard({ caseId, currency, record, principal, onSaved }: Props) {
  const { katalog } = useInterestTypeCatalog();
  const [taslak, setTaslak] = useState<FxClaimValue | null>(null);
  const [hata, setHata] = useState<string | null>(null);
  const [kaydediliyor, setKaydediliyor] = useState(false);
  if (!currency || currency === "TRY") return null;
  const kayit = toValue(record);
  const bicim = katalog?.dovizTalepBicimleri?.find((s) => s.kod === kayit.fxClaimForm);

  const kaydet = async () => {
    if (!taslak) return;
    const eksik = fxClaimGap(taslak, principal);
    if (eksik) return setHata(eksik);
    setKaydediliyor(true);
    setHata(null);
    try {
      await api.updateCase(caseId, fxClaimPayload(taslak, true));
      setTaslak(null);
      onSaved();
    } catch (error) {
      setHata(error instanceof Error && error.message ? error.message : "Döviz talep bilgisi kaydedilemedi. Yeniden deneyin.");
    } finally {
      setKaydediliyor(false);
    }
  };

  const satirlar: Array<[string, string]> = [
    ["Talep biçimi", kayit.fxClaimForm ? bicim?.ad ?? kayit.fxClaimForm : ""],
    ["Kur günü", kayit.exchangeDate.split("-").reverse().join(".")],
    ["Kur türü", FX_RATE_TYPE_LABELS[kayit.fxRateType] ?? ""],
    ["Kur", kayit.fxRate ? `${sayi(kayit.fxRate, 6)}${kayit.fxRateSource ? ` (${kayit.fxRateSource})` : ""}` : ""],
    ["Türk Lirası karşılığı", kayit.fxTlEquivalent ? `${sayi(kayit.fxTlEquivalent, 2)} TL` : ""],
  ];
  return (
    <section aria-label="Döviz talebi" data-testid="doviz-talebi" className="rounded-lg border bg-white px-3 py-2 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="font-medium">Döviz talebi ({currency})</h3>
        {!taslak && <button type="button" onClick={() => { setTaslak(kayit); setHata(null); }} className="text-blue-700 hover:underline">Düzenle</button>}
      </div>
      {taslak ? (
        <>
          <FxClaimFields value={taslak} currency={currency} principal={principal} onChange={(patch) => setTaslak((onceki) => onceki && { ...onceki, ...patch })} />
          {hata && <p role="alert" className="mt-2 text-red-700">{hata}</p>}
          <div className="mt-2 flex gap-2">
            <button type="button" onClick={kaydet} disabled={kaydediliyor} className="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-50">{kaydediliyor ? "Kaydediliyor" : "Kaydet"}</button>
            <button type="button" onClick={() => setTaslak(null)} disabled={kaydediliyor} className="rounded border px-3 py-1.5">Vazgeç</button>
          </div>
        </>
      ) : (
        <>
          <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-2">
            {satirlar.map(([ad, deger]) => (
              <div key={ad} className="flex justify-between gap-2">
                <dt className="text-gray-600">{ad}</dt>
                <dd className={deger ? "text-right font-medium" : "text-amber-800"}>{deger || "belirlenmedi"}</dd>
              </div>
            ))}
          </dl>
          {bicim?.uyari && <p className="mt-1 text-[11px] text-amber-800">{bicim.uyari}</p>}
          {!kayit.fxTlEquivalent && katalog?.dovizTlKarsiligiUyarisi && <p className="mt-1 text-[11px] text-amber-800">{katalog.dovizTlKarsiligiUyarisi}</p>}
        </>
      )}
    </section>
  );
}
