/** Bu sekmede görev uçlarına yapılan yazım bitti; görevden türeyen, sayfa dışındaki okumalar (kontrol uyarısı) bayatlamış olabilir. */
export const TASK_WRITE_EVENT = 'hukuk:task-write';

export const isTaskWrite = (endpoint: string, method = 'GET'): boolean =>
  method.toUpperCase() !== 'GET' && /^\/tasks(?:[/?]|$)/.test(endpoint);

/** Çağrıldığı yer: `sendApiRequest` (iki istemcinin ortak taşıma noktası). */
export function announceTaskWrite(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(TASK_WRITE_EVENT));
}
