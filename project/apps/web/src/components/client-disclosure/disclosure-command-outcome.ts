/**
 * F09 Y-32 — bildirim komutunun sonucu. Yüzeyler yenilenince komutu veren panel kalkabilir; sonuç bu yüzden panelde değil,
 * çalışma alanında tutulur. `openVersionId`: komutun açtığı yeni sürüm (düzeltme / yeni bildirim).
 */
export interface DisclosureCommandOutcome {
  readonly clientId: string;
  readonly versionId: string;
  readonly error: boolean;
  readonly text: string;
  readonly openVersionId?: string;
}
