import type { AdvanceEvidence } from '@/lib/api';
import { apiClient } from './client';

/** FINAL R04 K2-A — avans hareketinin müvekkili: elle yazım, sahip durumu ve belgeli atama. Kuralı sunucu uygular. */
export type AdvanceMovementKind = 'credit' | 'debit' | 'expense-actual';
export type LedgerOwnerState = 'DERIVED' | 'RECORDED' | 'UNDETERMINED' | 'SOURCE_UNVERIFIED';

export interface LedgerOwnerRecord {
  id: string;
  clientId: string;
  basis: 'SOLE_CLIENT' | 'SELECTED' | 'DOCUMENTED';
  version: number;
  reason: string | null;
  documentRef: string | null;
  createdAt: string;
}
export interface AdvanceMovement {
  id: string;
  type: string;
  entryKind: string | null;
  amount: string;
  currency: string;
  description: string | null;
  createdAt: string;
  state: LedgerOwnerState;
  clientId: string | null;
  assignable: boolean;
  /** Alacaklısı yazılmamış eski mahsup: ayrı incelenir. */
  unattributedOffset?: boolean;
  /** Bu hareket için onay bekleyen atama talebi var. */
  pendingApproval?: boolean;
  /** En yeni kayıt başta. */
  history: LedgerOwnerRecord[];
}
export interface AdvanceOwnerPreview {
  currency: string;
  clients: { clientId: string; name: string; advanceBefore: string | null; advanceAfter: string | null; openAmount: string | null }[];
  note: string;
}
export interface AdvanceOwnership {
  caseId: string;
  selectionRequired: boolean;
  /** Sunucu kararı: bu kullanıcı hareket ekleyebilir / müvekkil belirleyebilir. */
  canWrite: boolean;
  /** Hesap rolü ADMIN mi: gerçekleşen masraf ucu ayrıca bunu ister. */
  canPostActualExpense: boolean;
  /**
   * `linked`: bugün dosyaya bağlı; yeni harekette yalnız bunlar seçilebilir. `detached`: dosyadan ayrılmış, bu dosyada kaydı var; yalnız belgeli düzeltmede. `availableAdvance`: ortak dosyada yeni gider için kullanılabilir tutar
   * (sunucunun ret sınırıyla aynı; eksi olabilir). Tek müvekkilli dosyada, hesap yokken ya da hesaplanamadığında gelmez.
   * `availableAdvanceNote`: tutarın nedeni (sunucunun ret iletisindeki açıklamanın aynısı); yazılacak neden yoksa gelmez.
   */
  clients: { id: string; name: string; linked: boolean; detached?: boolean; availableAdvance?: string; availableAdvanceNote?: string }[];
  /** Atamada seçilebilen dosya evrakı; yalnız yazım yetkilisine gelir. */
  documents?: AdvanceEvidence[];
  rows: AdvanceMovement[];
}

const base = (caseId: string) => `/cases/${encodeURIComponent(caseId)}/balance`;

export const caseBalanceOwnerApi = {
  async get(caseId: string): Promise<AdvanceOwnership> {
    return (await apiClient.get<AdvanceOwnership>(`${base(caseId)}/ownership`)).data;
  },
  /** Eski ve yeni sahibin önce / sonra avansı; kayıt yazmaz. */
  async previewAssign(caseId: string, ledgerId: string, clientId: string): Promise<AdvanceOwnerPreview> {
    return (await apiClient.get<AdvanceOwnerPreview>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/owner/preview?clientId=${encodeURIComponent(clientId)}`)).data;
  },
  /** Atama talebi: sahip kaydı ancak ikinci kişi onaylayınca yazılır. `documentRef` dosyada kayıtlı evrakın kimliğidir. */
  async assign(caseId: string, ledgerId: string, input: { clientId: string; reason: string; documentRef: string; supersedesId?: string; offsetReviewed?: boolean }) {
    return (await apiClient.post<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/owner`, input)).data;
  },
  /** Aynı anahtar + aynı içerik tek kayıttır; gerçekleşen masrafta anahtar gövdede (`postingKey`), ötekilerde başlıktadır. */
  async write(
    caseId: string,
    kind: AdvanceMovementKind,
    input: { amount: number; currency: string; description?: string; clientId?: string },
    key: string,
  ): Promise<{ ledgerId: string }> {
    // `apiClient.post` başlık taşımaz; anahtar başlığı için `request` kullanılır.
    return apiClient.request<{ ledgerId: string }>(`${base(caseId)}/${kind}`, {
      method: 'POST',
      ...(kind === 'expense-actual'
        ? { body: JSON.stringify({ ...input, postingKey: key }) }
        : { headers: { 'Idempotency-Key': key }, body: JSON.stringify({ ...input, source: 'manual' }) }),
    });
  },
};
