import type { IZipEntry } from 'adm-zip';

/** DEFLATE'in ulaşabildiği en yüksek oran (RFC 1951): 258 bayt / 2 bit. */
const MAX_DEFLATE_RATIO = 1032;
const STORED = 0;
const EMPTY_ENTRY_SLACK_BYTES = 64;

/**
 * UDF / DOCX içindeki dosyayı okumadan önce BEYAN edilen boyutu denetler. adm-zip 0.5 beyan kadar belleği okumadan
 * ayırır: 137 baytlık dosya yüzlerce MB isteyebilir; sıfır beyanı da açma tavanını kaldırır (GHSA-xcpc-8h2w-3j85,
 * GHSA-7q85-xj36-vmfc, GHSA-rcw4-f5rp-g42v). Sıkıştırılmış verinin üretemeyeceği beyan yalnız bozuk arşivde olur.
 * Çağıran: OcrService (extractTextFromUdf, extractTextFromDocx).
 */
export function readZipEntry(entry: IZipEntry): Buffer {
  const packed = entry.getCompressedData().length;
  const declared = entry.header.size;
  const max = entry.header.method === STORED ? packed : packed * MAX_DEFLATE_RATIO;
  if (declared > max || (declared === 0 && packed > EMPTY_ENTRY_SLACK_BYTES)) {
    throw new Error('Arşivdeki dosyanın bildirilen boyutu içeriğiyle uyuşmuyor');
  }
  return entry.getData();
}
