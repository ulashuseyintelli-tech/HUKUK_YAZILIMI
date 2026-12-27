import { api } from '@/lib/api';

/** Ortak dosyada hazırlanıp bekletilen mali ileti (owner kararı 27.12.2026, soru 15-A). Metni, alıcıyı ve yetkiyi sunucu belirler. */
export interface HeldClientMessage {
  id: string;
  clientId: string;
  clientName: string;
  preparedAt: string;
  /** UNCERTAIN: önceki gönderimin sonucu belli değil, yeniden gönderilemez. RETRY: önceki deneme kesin gönderilmedi. */
  state: 'READY' | 'RETRY' | 'UNCERTAIN';
  /** Maskeli adres; kayıtlı adres yoksa null. */
  recipient: string | null;
  subject: string;
  body: string;
  /** Onaylanan önizlemenin özeti; alıcı ya da metin değiştiyse sunucu göndermez. */
  contentHash: string;
  blockedReason: string | null;
}
export interface HeldClientMessages { canSend: boolean; blockedReason: string | null; messages: HeldClientMessage[] }

const base = (caseId: string) => `/cases/${encodeURIComponent(caseId)}/held-client-messages`;

export const heldClientMessagesApi = {
  async list(caseId: string): Promise<HeldClientMessages> {
    return (await api.get<HeldClientMessages>(base(caseId))).data;
  },
  /** Yalnız kullanıcının önizleyip onayladığı ileti; aynı ileti ikinci kez gönderilmez. */
  async send(caseId: string, message: Pick<HeldClientMessage, 'id' | 'contentHash'>) {
    return (await api.post<{ status: 'SENT'; clientId: string }>(`${base(caseId)}/${encodeURIComponent(message.id)}/send`, { confirmed: true, contentHash: message.contentHash })).data;
  },
};
