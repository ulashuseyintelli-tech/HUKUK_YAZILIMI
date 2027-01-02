"use client";

/**
 * Seçilen faiz türünün uyarısı ve hesaplanmayan faiz türlerinin nedenleri; metinler sunucudaki listeden gelir.
 *
 * Çağrıldığı yerler: ProfessionalClaimItemForm, DueModal.
 */
import type { InterestTypeCatalog } from "@/lib/interest-type-catalog";

interface Props {
  katalog: InterestTypeCatalog | null;
  hata: string | null;
  onYenile: () => void;
  /** Formda seçili türler. */
  secili: Array<string | null | undefined>;
  currency: string;
}

export function InterestTypeNotes({ katalog, hata, onYenile, secili, currency }: Props) {
  if (!katalog) {
    return hata ? (
      <p aria-live="polite" className="mt-1 text-[11px] text-red-700">
        {hata}{" "}
        <button type="button" onClick={onYenile} className="underline">Yeniden dene</button>
      </p>
    ) : null;
  }
  const secilenler = katalog.turler.filter((tur) => secili.includes(tur.formKodu));
  const kodlu = katalog.turler.filter((tur) => !tur.destekleniyor);
  return (
    <div className="mt-1 text-[11px]">
      {secilenler.map((tur) => {
        const metin = !tur.destekleniyor
          ? tur.neden
          : !tur.paraBirimleri.includes(currency || "TRY")
            ? `${tur.ad}, ${currency} alacağına uygulanmaz. Bu alacağa uygun bir faiz türü seçin.`
            : tur.uyari;
        return metin ? <p key={tur.kod} role="note" data-testid="faiz-turu-uyarisi" className="text-amber-800">{metin}</p> : null;
      })}
      <details className="text-gray-600">
        <summary className="cursor-pointer">Hesaplanmayan faiz türleri</summary>
        <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto border-l pl-2">
          {[...kodlu, ...katalog.hesaplanmayanlar].map((tur) => (
            <li key={tur.kod}><span className="font-medium">{tur.ad}</span> ({tur.dayanak}): {tur.neden}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}
