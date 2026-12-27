import * as AdmZip from 'adm-zip';
import { inflateRawSync } from 'zlib';

const DEFLATED = 8;

/** Bir arşivden okunan dosyaların açılmış boyutlarının TOPLAM sınırı. */
export const ZIP_CONTENT_LIMIT_BYTES = 200 * 1024 * 1024;

export interface ZipFile {
  readonly name: string;
  read(): Buffer;
}

/**
 * adm-zip 0.6.1 aynı adı iki kez taşıyan arşivi bütünüyle reddeder. Gelen belgelerde böyle arşiv okunmaya devam etsin
 * diye yinelenen ad kütüphaneye konumuyla birlikte gösterilir. Reddin koruduğu durum (ada göre arama ile diske
 * çıkarmanın farklı dosyayı seçmesi) burada yoktur: dosyalar yalnız sırayla ve bellekte okunur.
 */
function repeatedNameDecoder() {
  const firstOffset = new Map<string, number>();
  return {
    encode: (name: string) => Buffer.from(name, 'utf8'),
    decode: (raw: Uint8Array) => {
      const name = Buffer.from(raw).toString('utf8');
      if (!firstOffset.has(name)) firstOffset.set(name, raw.byteOffset);
      return firstOffset.get(name) === raw.byteOffset ? name : `${name} (${raw.byteOffset})`;
    },
  };
}

/**
 * Arşivdeki dosyalar, arşivdeki sırayla. İçerik, beyan edilen boyuta güvenmeden ve arşivin toplamı için sınırlı açılıp
 * ölçülür; beyan ölçüme eşitse dosyayı (ve CRC denetimini) adm-zip okur.
 * Çağıran: OcrService (extractTextFromUdf, extractTextFromDocx).
 */
export function openZip(buffer: Buffer): ZipFile[] {
  let remaining = ZIP_CONTENT_LIMIT_BYTES;
  return new AdmZip(buffer, { decoder: repeatedNameDecoder() }).getEntries().map((entry) => ({
    name: entry.rawEntryName.toString('utf8'),
    read: () => {
      const actual = measure(entry, remaining);
      if (actual > remaining) throw new Error('Arşivin içeriği çok büyük');
      if (actual !== entry.header.size) throw new Error('Arşivdeki dosyanın bildirilen boyutu içeriğiyle uyuşmuyor');
      remaining -= actual;
      return entry.getData();
    },
  }));
}

function measure(entry: AdmZip.IZipEntry, limit: number): number {
  const packed = entry.getCompressedData();
  if (entry.header.method !== DEFLATED || packed.length === 0) return packed.length;
  try {
    return inflateRawSync(packed, { maxOutputLength: limit + 1 }).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return limit + 1;
    throw error;
  }
}
