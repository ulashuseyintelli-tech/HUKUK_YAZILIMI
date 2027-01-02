import { turkeyToday } from "./turkey-calendar";

/**
 * S41 — çekin ibraz günü boş gelir, vadeden kopyalanmaz ve yalnız dayanağıyla birlikte geçerlidir. Sunucudaki karşılığı:
 * apps/api/src/common/presentment-day.ts ve caseInstrumentRejectionReason().
 */
export interface PresentmentFields {
  ibrazTarihi?: string;
  ibrazDayanagi?: string;
}

export const PRESENTMENT_MISSING_NOTE =
  "Çekin ibraz günü ve dayanağı yazılmadı; çekte faiz ibraz gününden başladığı için faiz hesaplanmadı.";
export const PRESENTMENT_SOURCE_EXAMPLE = "ör. çekin arkasındaki banka şerhi";

/** Yazılan ibraz günündeki sorun; boş bırakılması sorun değildir. Çağrıldığı yerler: kalem formu, OCR tablosu, assertPresentmentDay(). */
export function presentmentDayProblem(day: string | undefined, source: string | undefined, today: string = turkeyToday()): string | null {
  const length = source?.trim().length ?? 0;
  if (!day) return length > 0 ? "İbraz gününün dayanağı yazılmış ama günü boş. İbraz gününü yazın ya da dayanağı silin." : null;
  if (day.slice(0, 10) > today) return "Çekin ibraz günü bugünden sonra yazılmış; ibraz gününü düzeltin.";
  if (length < 3) return `İbraz gününün dayanağı yazılmamış (${PRESENTMENT_SOURCE_EXAMPLE}). Dayanağı yazın ya da ibraz gününü boş bırakın.`;
  return length > 300 ? "İbraz gününün dayanağı en çok 300 karakter olabilir." : null;
}

/** Kalem formundaki çekin ibraz günü sorunu; gün keşide gününden önce de olamaz. Çağrıldığı yerler: kalem formu, assertPresentmentDay(). */
export function claimPresentmentProblem(
  item: { kalemTuru?: string; vadeTarihi?: string; cekBilgileri?: PresentmentFields | null },
  today: string = turkeyToday(),
): string | null {
  if (item.kalemTuru !== "CEK") return null;
  const day = item.cekBilgileri?.ibrazTarihi;
  return presentmentDayProblem(day, item.cekBilgileri?.ibrazDayanagi, today)
    ?? (day && item.vadeTarihi && day < item.vadeTarihi ? "Çekin ibraz günü keşide gününden önce yazılmış; günleri düzeltin." : null);
}

/** Faize esas alınabilecek ibraz günü; dayanağı yoksa undefined. Çağrıldığı yerler: kalem formu, sihirbaz, elle girilen çek yükü. */
export function documentedPresentmentDay(cek: PresentmentFields | null | undefined): string | undefined {
  return cek?.ibrazTarihi && !presentmentDayProblem(cek.ibrazTarihi, cek.ibrazDayanagi) ? cek.ibrazTarihi : undefined;
}

/** Bu kural gelmeden kaydedilmiş taslakta ibraz günü vadeden kopyalanmıştır: boşaltılır. Çağrıldığı yerler: sihirbaz taslağı, kalem formu. */
export function withoutCopiedPresentmentDay<T>(raw: T): T {
  const item = raw as { kalemTuru?: string; cekBilgileri?: PresentmentFields } | null | undefined;
  if (item?.kalemTuru !== "CEK" || !item.cekBilgileri || item.cekBilgileri.ibrazDayanagi !== undefined) return raw;
  return { ...raw, cekBilgileri: { ...item.cekBilgileri, ibrazTarihi: "", ibrazDayanagi: "" } };
}
