import type { IZipEntry } from 'adm-zip';
import { inflateRawSync } from 'zlib';

const DEFLATED = 8;

/** Bir arşivden okunan dosyaların açılmış boyutlarının TOPLAM sınırı. */
export const ZIP_CONTENT_LIMIT_BYTES = 200 * 1024 * 1024;

/**
 * Tek arşiv için okuyucu. adm-zip 0.5 BEYAN edilen boyut kadar belleği okumadan ayırır, sıfır beyanı da açma tavanını
 * kaldırır (GHSA-xcpc-8h2w-3j85, GHSA-7q85-xj36-vmfc, GHSA-rcw4-f5rp-g42v). Bu yüzden içerik önce beyana güvenmeden
 * ve sınırlı açılıp ölçülür; beyan ölçüme eşitse dosyayı (ve CRC denetimini) yine adm-zip okur.
 * Çağıran: OcrService (extractTextFromUdf, extractTextFromDocx).
 */
export function zipEntryReader(): (entry: IZipEntry) => Buffer {
  let remaining = ZIP_CONTENT_LIMIT_BYTES;
  return (entry) => {
    const actual = measure(entry, remaining);
    if (actual > remaining) throw new Error('Arşivin içeriği çok büyük');
    if (actual !== entry.header.size) throw new Error('Arşivdeki dosyanın bildirilen boyutu içeriğiyle uyuşmuyor');
    remaining -= actual;
    return entry.getData();
  };
}

function measure(entry: IZipEntry, limit: number): number {
  const packed = entry.getCompressedData();
  if (entry.header.method !== DEFLATED || packed.length === 0) return packed.length;
  try {
    return inflateRawSync(packed, { maxOutputLength: limit + 1 }).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return limit + 1;
    throw error;
  }
}
