import { apiClient } from "./client";

export type TextDecision = "ONAY" | "GERI_ALMA";
export interface DocumentTextRow {
  anahtar: string;
  baslik: string;
  neZaman: string;
  dayanak: string;
  surum: string;
  ozet: string;
  ornek: string;
  durum: "ONAYLI" | "ONAY_BEKLIYOR" | "METIN_DEGISTI";
  /** false: metin onaysızken belge yine çıkar, yalnız bu açıklama yazılmaz. */
  onaysizkenBelgeDurur: boolean;
  gecmis: Array<{ karar: TextDecision; surum: string; kim: string; ne_zaman: string; not: string | null; metin: string }>;
}
export interface DocumentTextList {
  kararVerebilir: boolean;
  metinler: DocumentTextRow[];
}

/// <remarks>Çağrıldığı yerler: Ayarlar > Belge Metinleri.</remarks>
export const getDocumentTexts = async (): Promise<DocumentTextList> => (await apiClient.get<DocumentTextList>("/document-texts")).data;

/** Karar ekranda görülen sürüm ve özetle gönderilir; metin değiştiyse sunucu yazmaz. */
/// <remarks>Çağrıldığı yerler: Ayarlar > Belge Metinleri.</remarks>
export const decideDocumentText = async (row: Pick<DocumentTextRow, "anahtar" | "surum" | "ozet">, karar: TextDecision, not: string): Promise<DocumentTextList> =>
  (await apiClient.post<DocumentTextList>(`/document-texts/${row.anahtar}/karar`, { surum: row.surum, ozet: row.ozet, karar, ...(not.trim() ? { not: not.trim() } : {}) })).data;
