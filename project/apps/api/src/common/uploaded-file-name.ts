/**
 * Yüklenen dosyanın adı, okunur hâliyle. Tarayıcı `filename` alanını UTF-8 baytlarıyla yollar; multer (Busboy) bu baytları
 * latin1 sayar ve "ş" yerine "ÅŸ" üretir. Baytlar geçerli UTF-8 ise geri çevrilir; latin1'e sığmayan (zaten doğru çözülmüş)
 * ad ile UTF-8 olmayan gerçek latin1 ad aynen kalır. Yalnız kaydedilen / gösterilen ad içindir: uzantı ve yol denetimleri ham
 * adla çalışır (ASCII baytlar her iki okumada da aynıdır).
 * Çağıranlar: PortalController.uploadDocument, OcrController.classifyFile, CaseReceiptService.upload.
 */
export function readableUploadedFileName(originalName: string): string {
  const bytes = Buffer.from(originalName, 'latin1');
  if (bytes.toString('latin1') !== originalName) return originalName;
  const decoded = bytes.toString('utf8');
  return Buffer.from(decoded, 'utf8').equals(bytes) ? decoded : originalName;
}
