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
  /** Kaynağı doğrulanamadığı için atanamıyorsa nedeni. */
  assignRefusal?: string;
  /** Alacaklısı yazılmamış eski mahsup: ayrı incelenir. */
  unattributedOffset?: boolean;
  /** Bu hareket için onay bekleyen atama talebi var. */
  pendingApproval?: boolean;
  /** Tahsilat dağıtımındaki avans mahsubu: kullanılabilir avansa eklenmedi, incelemede. */
  offsetInReview?: boolean;
  /** Bu kullanıcı mahsubu "borç kapattı" / "serbest avans" diye ayırma talebi açabilir (soru 12-A). */
  splittable?: boolean;
  /** Mahsubu ayırma talebi onay bekliyor. */
  splitPending?: boolean;
  /** Onaylanmış ayrım. `voided`: dağıtımın tahsilatı iptal edilmiş, serbest kısım kullanılamaz. */
  offsetSplit?: { closedAmount: string; freeAmount: string; reason: string; documentRef: string | null; supportingDocumentRef: string | null; createdAt: string; voided: boolean };
  /** En yeni kayıt başta. */
  history: LedgerOwnerRecord[];
}
export interface AdvanceOwnerPreview {
  currency: string;
  clients: { clientId: string; name: string; advanceBefore: string | null; advanceAfter: string | null; openAmount: string | null }[];
  /** Belirleme, burada adı geçmeyen müvekkillerin avansını da değiştiriyorsa (tutar ve ad içermez). */
  othersNote?: string;
  note: string;
}
export interface AdvanceOwnership {
  caseId: string;
  selectionRequired: boolean;
  /** Ortak dosyada yalnız istenen müvekkilin hareketleri geldi; sahip belirleme ve düzeltme bütün hareketlerde yapılır. */
  narrowed?: boolean;
  /** Sunucu kararı: bu kullanıcı hareket ekleyebilir / müvekkil belirleyebilir. */
  canWrite: boolean;
  /**
   * Hesap bakiyesi − kayıtlı hareketlerin toplamı (işaretli); fark yoksa, hesaplanamıyorsa ya da kişi düzeltemiyorsa gelmez.
   * Eksi fark belgeli düzeltmeyle kapatılır (soru 64-A).
   */
  balanceDifference?: string;
  /** Büronun üstlendiği avans eksikleri (S33-A) ve onay bekleyen talep sayısı; kayıt yoksa gelmez. */
  officeLosses?: { id: string; amount: string; currency: string; reason: string; documentRef: string | null; createdAt: string }[];
  officeLossPending?: number;
  /** Hesap rolü ADMIN mi: gerçekleşen masraf ucu ayrıca bunu ister. */
  canPostActualExpense: boolean;
  /**
   * `linked`: bugün dosyaya bağlı; yeni harekette yalnız bunlar seçilebilir. `detached`: dosyadan ayrılmış, bu dosyada kaydı var; yalnız
   * belgeli düzeltmede. `availableAdvance`: ortak dosyada yeni gider için kullanılabilir tutar (sunucunun ret sınırıyla aynı; eksi olabilir).
   * Tek müvekkilli dosyada, hesap yokken ya da hesaplanamadığında gelmez.
   * `offsetInReview`: müvekkilin incelemedeki avans mahsubu toplamı.
   * `availableAdvanceNote`: tutarın nedeni (sunucunun ret iletisindeki açıklamanın aynısı); yazılacak neden yoksa gelmez.
   */
  clients: { id: string; name: string; linked: boolean; detached?: boolean; availableAdvance?: string; availableAdvanceNote?: string; offsetInReview?: string }[];
  /** Atamada seçilebilen dosya evrakı; yalnız yazım yetkilisine gelir. */
  documents?: AdvanceEvidence[];
  /** Sahibi belirsiz hareketlerin net eksiği: belirlenene kadar her müvekkilin kullanılabilir avansından ayrılır. Yoksa gelmez. */
  unownedShortfall?: string;
  rows: AdvanceMovement[];
}

/** Gerçekleşen masrafın müvekkile bildirimi (S12); masraf her durumda yazılmıştır. */
export type ExpenseActualNotification =
  | { outcome: 'PREPARED_NOT_SENT' | 'ALREADY_POSTED_NO_NEW_INTENT' }
  | { outcome: 'NOT_PREPARED'; reason: 'CLIENT_INACTIVE' | 'RECIPIENT_MISSING' };

const base = (caseId: string) => `/cases/${encodeURIComponent(caseId)}/balance`;

export const caseBalanceOwnerApi = {
  /** `clientId` verilmezse bütün hareketler istenir; ortak dosyada onu yalnız sahip atayabilen kişi alır. */
  async get(caseId: string, clientId?: string): Promise<AdvanceOwnership> {
    return (await apiClient.get<AdvanceOwnership>(`${base(caseId)}/ownership${clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''}`)).data;
  },
  /** Eski ve yeni sahibin önce / sonra avansı; kayıt yazmaz. */
  async previewAssign(caseId: string, ledgerId: string, clientId: string): Promise<AdvanceOwnerPreview> {
    return (await apiClient.get<AdvanceOwnerPreview>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/owner/preview?clientId=${encodeURIComponent(clientId)}`)).data;
  },
  /** Atama talebi: sahip kaydı ancak ikinci kişi onaylayınca yazılır. `documentRef` dosyada kayıtlı evrakın kimliğidir. */
  async assign(caseId: string, ledgerId: string, input: { clientId: string; reason: string; documentRef: string; supersedesId?: string; offsetReviewed?: boolean; clientNamedInDocument?: boolean; supportingDocumentRef?: string }) {
    return (await apiClient.post<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/owner`, input)).data;
  },
  /** Mahsubun serbest kısmının müvekkilin avansına etkisi; kayıt yazmaz. */
  async previewOffsetSplit(caseId: string, ledgerId: string, freeAmount: string): Promise<AdvanceOwnerPreview> {
    return (await apiClient.get<AdvanceOwnerPreview>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/offset-split/preview?freeAmount=${encodeURIComponent(freeAmount)}`)).data;
  },
  /** Mahsubu ayırma talebi: ayrım ancak ikinci kişi onaylayınca yazılır. */
  async requestOffsetSplit(caseId: string, ledgerId: string, input: { closedAmount: string; freeAmount: string; reason: string; documentRef: string; clientNamedInDocument: boolean; supportingDocumentRef?: string }) {
    return (await apiClient.post<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`${base(caseId)}/ledger/${encodeURIComponent(ledgerId)}/offset-split`, input)).data;
  },
  /** Farkın seçilen müvekkile etkisi; kayıt yazmaz. */
  async previewDifference(caseId: string, clientId: string, amount: string): Promise<AdvanceOwnerPreview> {
    return (await apiClient.get<AdvanceOwnerPreview>(`${base(caseId)}/difference/preview?clientId=${encodeURIComponent(clientId)}&amount=${encodeURIComponent(amount)}`)).data;
  },
  /** Bakiye farkının düzeltme talebi: satır ancak ikinci kişi onaylayınca yazılır. */
  async requestDifference(caseId: string, input: { clientId: string; amount: string; reason: string; documentRef: string }) {
    return (await apiClient.post<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`${base(caseId)}/difference`, input)).data;
  },
  /** Eksiğin büroca üstlenilmesi talebi (S33-A): müvekkile hareket yazılmaz; ikinci kişi onaylayınca bakiyeye eklenir. */
  async requestOfficeLoss(caseId: string, input: { amount: string; reason: string; documentRef: string }) {
    return (await apiClient.post<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`${base(caseId)}/office-loss`, input)).data;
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
