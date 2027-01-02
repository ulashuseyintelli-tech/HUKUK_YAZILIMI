/**
 * Faiz türü seçenekleri: liste sunucudan gelir (`GET /interest-engine/types`), ekranda ikinci bir liste tutulmaz (K-19, K-27).
 *
 * Çağrıldığı yerler: ProfessionalClaimItemForm, DueModal, InterestCalculator, InterestTypeNotes.
 */
import { useCallback, useEffect, useState } from "react";
import { apiClient } from "@/lib/api/client";
import type { ApiInterestTypeCode, InterestTypeCode } from "@/lib/interest-type-resolver";
import { INTEREST_TYPE_LABELS } from "@/lib/interest-type-resolver";

export interface InterestTypeCatalogItem {
  kod: ApiInterestTypeCode;
  formKodu: InterestTypeCode;
  ad: string;
  aciklama: string;
  dayanak: string;
  paraBirimleri: string[];
  oranKullanicidan: boolean;
  destekleniyor: boolean;
  /** Oranı yalnız alacağın oran çizelgesine yazılan banka yazısından gelir. */
  bankaYazisiyla?: boolean;
  neden?: string;
  uyari?: string;
}

export interface UnsupportedInterestClaim {
  kod: string;
  ad: string;
  dayanak: string;
  neden: string;
}

/** Dövizli alacakta talep biçimi seçeneği (sunucudaki `case/fx-claim/fx-claim.ts`). */
export interface FxClaimFormOption {
  kod: string;
  ad: string;
  aciklama: string;
  dovizFaiziSurer: boolean;
  uyari?: string;
}

export interface InterestTypeCatalog {
  turler: InterestTypeCatalogItem[];
  hesaplanmayanlar: UnsupportedInterestClaim[];
  dovizTalepBicimleri?: FxClaimFormOption[];
  dovizTlKarsiligiUyarisi?: string;
}

export interface InterestTypeOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export const CATALOG_UNAVAILABLE_MESSAGE = "Faiz türü listesi alınamadı. Yeniden deneyin; liste gelmeden yeni faiz türü seçilemez.";

/** Yanıt beklenen liste değilse hata verir; ekran boş liste göstermez. */
async function fetchInterestTypeCatalog(): Promise<InterestTypeCatalog> {
  const { data } = await apiClient.get("/interest-engine/types");
  if (!Array.isArray(data?.turler) || !Array.isArray(data?.hesaplanmayanlar)) throw new Error("Faiz türü listesi okunamadı");
  return data;
}

export function useInterestTypeCatalog(): { katalog: InterestTypeCatalog | null; hata: string | null; yenile: () => void } {
  const [katalog, setKatalog] = useState<InterestTypeCatalog | null>(null);
  const [hata, setHata] = useState<string | null>(null);
  const [deneme, setDeneme] = useState(0);
  useEffect(() => {
    let gecerli = true;
    fetchInterestTypeCatalog()
      .then((liste) => { if (gecerli) { setKatalog(liste); setHata(null); } })
      .catch(() => { if (gecerli) setHata(CATALOG_UNAVAILABLE_MESSAGE); });
    return () => { gecerli = false; };
  }, [deneme]);
  return { katalog, hata, yenile: useCallback(() => setDeneme((n) => n + 1), []) };
}

/**
 * Seçim alanının seçenekleri: alacağın para birimine uygulanabilen, hesaplanan türler. Kayıtta duran ama bugün seçilemeyen
 * tür (`secili`) listede kalır ki alan başka bir türü gösterip kayıt sessizce değişmesin; yeniden seçilemez.
 * `bankaYazisi`: oran çizelgesi yazılabilen ekranda (açılmış dosya) oranı banka yazısından gelen türler de seçilir.
 */
export function interestTypeOptions(katalog: InterestTypeCatalog | null, currency: string, secili?: string | null, bankaYazisi = false): InterestTypeOption[] {
  const secenekler: InterestTypeOption[] = (katalog?.turler ?? [])
    .filter((tur) => (tur.destekleniyor || (bankaYazisi && tur.bankaYazisiyla)) && tur.paraBirimleri.includes(currency || "TRY"))
    .map((tur) => ({ value: tur.formKodu, label: tur.destekleniyor ? tur.ad : `${tur.ad} (oranı banka yazısından)` }));
  if (secili && secili !== "YOK" && !secenekler.some((s) => s.value === secili)) {
    const tur = katalog?.turler.find((t) => t.formKodu === secili);
    const ad = tur?.ad ?? INTEREST_TYPE_LABELS[secili as InterestTypeCode] ?? secili;
    const ek = !katalog ? "" : tur?.destekleniyor ? ` (${currency} alacağına uygulanmaz)` : " (hesaplanmıyor)";
    secenekler.unshift({ value: secili, label: `${ad}${ek}`, disabled: Boolean(katalog) });
  }
  return secenekler;
}
