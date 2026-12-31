/** Faiz oranı ekranının ortak biçimleri. */
export const day = (iso: string | null) => (iso ? iso.slice(0, 10).split("-").reverse().join(".") : "—");
export const period = (row: { validFrom: string; validTo: string | null }) => `${day(row.validFrom)} – ${row.validTo ? day(row.validTo) : "bitişi yok"}`;
export const percent = (rate: number) => `%${(rate * 100).toFixed(2).replace(".", ",")}`;
export const lira = (amount: number) => `${amount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`;
/** Kayıt anının Türkiye'deki günü. */
export const turkishDay = (instant: string) => new Date(instant).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" });

export const CALCULATION_METHOD: Record<string, string> = {
  ILAN_EDILEN_DEGER: "İlan edildiği gibi",
  AVANS_DONEM_KURALI: "31 Aralık avans oranı; 30 Haziran oranı en az beş puan farklıysa ikinci yarıda o oran (3095 m.2/2)",
  REESKONT_YUZDE_80: "31 Aralık reeskont oranının yüzde sekseni; 30 Haziran oranı en az beş puan farklıysa ikinci yarıda onun yüzde sekseni (3095 m.1)",
  ONCEKI_SURUMDEN: "Önceki sürümden aynen",
};
