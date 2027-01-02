/** Gövde izin verilen boyutu aştı; okunan kısım kullanılmaz. */
export class ResponseBodyTooLargeError extends Error {
  constructor() { super('Yanıt gövdesi izin verilen boyutu aştı.'); }
}

/**
 * Yanıt gövdesini boyut ve süre sınırıyla okur. `fetchWithTimeout` süreyi yalnız yanıt başlığı gelene kadar sayar: damla damla gelen
 * ya da sonu gelmeyen gövde onun dışında kalır. Boyut her parçada denetlenir, sınır aşılınca kalan gövde indirilmez.
 *
 * <remarks>Çağrıldığı yerler: RateSyncService.readPage, RateSyncService.fetchSeries.</remarks>
 */
export async function readLimitedBody(response: Pick<Response, 'body'>, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Yanıt gövdesi süresinde tamamlanmadı.')), timeoutMs);
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), expired]);
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) throw new ResponseBodyTooLargeError();
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    // Tamamlanan gövdede etkisizdir; yarıda bırakılan gövdenin bağlantısını kapatır.
    reader.cancel().catch(() => undefined);
  }
}
