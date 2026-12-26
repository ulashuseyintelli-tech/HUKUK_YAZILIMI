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
  /** Tahsilat dağıtımındaki avans mahsubu: kullanılabilir avansa eklenmedi, incelemede. */
  offsetInReview?: boolean;
  /** En yeni kayıt başta. */
  history: LedgerOwnerRecord[];
}
export interface AdvanceOwnership {
  caseId: string;
  selectionRequired: boolean;
  /** Ortak dosyada yalnız istenen müvekkilin hareketleri geldi; sahip belirleme ve düzeltme bütün hareketlerde yapılır. */
  narrowed?: boolean;
  /** Sunucu kararı: bu kullanıcı hareket ekleyebilir / müvekkil belirleyebilir. */
  canWrite: boolean;
  /** Hesap rolü ADMIN mi: gerçekleşen masraf ucu ayrıca bunu ister. */
  canPostActualExpense: boolean;
  /**
   * `linked`: bugün dosyaya bağlı; yalnız bunlar seçilebilir. `availableAdvance`: ortak dosyada yeni gider için kullanılabilir tutar
   * (sunucunun ret sınırıyla aynı; eksi olabilir). Tek müvekkilli dosyada, hesap yokken, hesaplanamadığında ya da
   * tutarı dosyanın bakiyesi belirlediğinde gelmez; son durumda yalnız `availableAdvanceNote` gelir.
   * `offsetInReview`: müvekkilin incelemedeki avans mahsubu toplamı.
   * `availableAdvanceNote`: tutarın nedeni (sunucunun ret iletisindeki açıklamanın aynısı); yazılacak neden yoksa gelmez.
   */
  clients: { id: string; name: string; linked: boolean; availableAdvance?: string; availableAdvanceNote?: string; offsetInReview?: string }[];
  /** Sahibi belirsiz hareketlerin net eksiği: belirlenene kadar her müvekkilin kullanılabilir avansından ayrılır. Yoksa gelmez. */
  unownedShortfall?: string;
  rows: AdvanceMovement[];
}

/** Gerçekleşen masrafın müvekkile bildirimi (S12); masraf her durumda yazılmıştır. */
export type ExpenseActualNotification =
  | { outcome: 'QUEUED_AND_DISPATCHED' | 'QUEUED' | 'PREPARED_NOT_SENT' | 'ALREADY_POSTED_NO_NEW_INTENT' }
  | { outcome: 'NOT_PREPARED'; reason: 'CLIENT_INACTIVE' | 'RECIPIENT_MISSING' };

const base = (caseId: string) => `/cases/${encodeURIComponent(caseId)}/balance`;

export const caseBalanceOwnerApi = {
  /** `clientId` verilmezse bütün hareketler istenir; ortak dosyada onu yalnız sahip atayabilen kişi alır. */
  async get(caseId: string, clientId?: string): Promise<AdvanceOwnership> {
    return (await apiClient.get<AdvanceOwnership>(`${base(caseId)}/ownership${clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''}`)).data;
  },
  async assign(caseId: string, ledgerId: string, input: { clientId: string; reason: string; documentRef: string; supersedesId?: string }) {
    return (await apiClient.post<{ id: string; clientId: string; version: number }>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/owner`, input)).data;
  },
  /** Aynı anahtar + aynı içerik tek kayıttır; gerçekleşen masrafta anahtar gövdede (`postingKey`), ötekilerde başlıktadır. */
  async write(
    caseId: string,
    kind: AdvanceMovementKind,
    input: { amount: number; currency: string; description?: string; clientId?: string },
    key: string,
  ): Promise<{ ledgerId: string; notification?: ExpenseActualNotification }> {
    // `apiClient.post` başlık taşımaz; anahtar başlığı için `request` kullanılır.
    return apiClient.request<{ ledgerId: string; notification?: ExpenseActualNotification }>(`${base(caseId)}/${kind}`, {
      method: 'POST',
      ...(kind === 'expense-actual'
        ? { body: JSON.stringify({ ...input, postingKey: key }) }
        : { headers: { 'Idempotency-Key': key }, body: JSON.stringify({ ...input, source: 'manual' }) }),
    });
  },
};
