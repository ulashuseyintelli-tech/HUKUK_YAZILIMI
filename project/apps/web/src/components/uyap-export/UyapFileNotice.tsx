/** UYAP'a yüklenecek dosya sunucuda verilmez (API: `UYAP_DOSYASI_VERILMIYOR`); düğmeler yalnız dosyanın eksiklerini gösterir. */
export function UyapFileNotice() {
  return (
    <p role="note" className="p-2 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
      UYAP&apos;a yüklenecek dosya şu an verilmiyor; UYAP bazı zorunlu alanların nasıl yazılacağını açıklamadı. Buradaki
      düğmeler yalnız dosyanın eksiklerini gösterir. Takip talebini ve ödeme emrini bu programdan alıp UYAP&apos;a elle
      girebilirsiniz.
    </p>
  );
}
