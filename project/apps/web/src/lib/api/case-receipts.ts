import { api } from '@/lib/api';

/** Dosyaya yüklenen dekontlar (owner kararı 27.12.2026, soru 8-A). Kuralı sunucu uygular; değiştirme ve silme ucu yoktur; yanlış dekont geçersiz işaretlenir. */
export interface CaseReceipt {
  id: string;
  title: string;
  fileName: string;
  fileSize: number | null;
  mimeType: string | null;
  createdAt: string;
  clientId: string;
  clientName: string;
  uploadedBy: string;
  /** Geçersiz işaretli dekont (soru 63-A): saklanır, yeni işlemde dayanak olmaz. */
  invalid?: { reason: string; by: string; at: string };
}
export interface CaseReceipts {
  /** Yükleme bu kurulumda ve dosyada açık mı; kapalıysa nedeni `notice`. */
  canUpload: boolean;
  /** Kişi yanlış dekontu geçersiz işaretleyebilir (sunucu kararı). */
  canInvalidate?: boolean;
  notice?: string;
  selectionRequired: boolean;
  /** Bütün müvekkillerin dekontları istenebilir (sunucu kararı). */
  canSeeAll: boolean;
  /** `detached`: dosyadan ayrılmış, bu dosyada kaydı olan müvekkil. */
  clients: { id: string; name: string; detached: boolean }[];
  receipts: CaseReceipt[];
}

const base = (caseId: string) => `/cases/${encodeURIComponent(caseId)}/receipts`;

export const caseReceiptsApi = {
  async list(caseId: string, clientId?: string): Promise<CaseReceipts> {
    return (await api.get<CaseReceipts>(`${base(caseId)}${clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''}`)).data;
  },
  /** Aynı dosya aynı müvekkile ikinci kez kaydedilmez; sonucu belirsiz kalan yükleme güvenle yinelenir. */
  async upload(caseId: string, input: { file: File; clientId?: string; title?: string }) {
    const body = new FormData();
    if (input.clientId) body.append('clientId', input.clientId);
    if (input.title) body.append('title', input.title);
    body.append('file', input.file);
    return (await api.post<{ status: 'UPLOADED' | 'ALREADY_UPLOADED'; receiptId: string; clientId: string; message: string }>(base(caseId), body)).data;
  },
  async invalidate(caseId: string, receiptId: string, reason: string) {
    return (await api.post<{ status: 'INVALIDATED' | 'ALREADY_INVALID'; receiptId: string; message: string }>(`${base(caseId)}/${encodeURIComponent(receiptId)}/invalidate`, { reason })).data;
  },
  async content(caseId: string, receiptId: string): Promise<Blob> {
    return (await api.get<Blob>(`${base(caseId)}/${encodeURIComponent(receiptId)}/content`, { responseType: 'blob' })).data;
  },
};
