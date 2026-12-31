// Onay Kutusu — teknik kodların Türkçe karşılıkları (tek kaynak; liste + detay). Bilinmeyen kod UYDURULMAZ:
// "Tanımsız …" etiketi döner, ham kod yalnız "Teknik ayrıntı" bölümünde görünür.
import { isRecord } from "./summary/guards";

const ACTION_LABELS: Record<string, string> = {
  CHANGE_STATUS: "Dosya durumu değişikliği",
  FINANCIAL_CASE_CLOSE: "Mali dosya kapama",
  CLAIM_ITEM_HIGH_IMPACT_CHANGE: "Alacak kalemi — yüksek etkili değişiklik",
  COLLECTION_DISPOSITION_POST: "Tahsilat dağıtımının kesinleştirilmesi",
  COLLECTION_VOID: "Tahsilat iptali",
  CLIENT_PAYOUT_POST: "Müvekkile ödeme",
  CLIENT_FINANCIAL_DISCLOSURE_APPROVE: "Müvekkile mali bildirim onayı",
  EXPENSE_REQUEST_SEND: "Masraf talebinin müvekkile gönderilmesi",
  EXPENSE_PAYMENT_CORRECTION: "Hatalı masraf ödemesinin düzeltilmesi",
  BALANCE_LEDGER_OWNER_ASSIGNMENT: "Avans hareketinin müvekkilini belirleme",
  ADVANCE_BALANCE_DIFFERENCE: "Avans bakiyesi farkının düzeltilmesi",
  ADVANCE_OFFSET_SPLIT: "Avans mahsubunun ayrılması",
  UNOWNED_EXPENSE_RECORD: "Sahibi bekleyen gider kaydı",
  OFFICE_LOSS_RECORD: "Büro zararı kaydı",
  UNOWNED_EXPENSE_TRANSFER: "Sahibi bekleyen giderin aktarımı",
  MANUAL_JOURNAL_ENTRY: "Elle muhasebe fişi",
  JOURNAL_ENTRY_REVERSAL: "Elle muhasebe fişinin ters kaydı",
};

/** Aynı eylem kodu altında kayıtlı niyetin işlem türüne göre daha dar ad (yalnız tanınan sürüm). */
const OPERATION_LABELS: Record<string, Record<string, string>> = {
  CLAIM_ITEM_HIGH_IMPACT_CHANGE: {
    LIABILITY_SELECTION: "Borçlu sorumluluğu seçimi",
  },
};

const TARGET_TYPE_LABELS: Record<string, string> = {
  LegalCase: "Dosya",
  CLAIM_ITEM: "Alacak kalemi",
  CLAIM_ITEM_CASE: "Dosyanın alacak kalemleri (toplu)",
  COLLECTION: "Tahsilat",
  COLLECTION_DISPOSITION: "Tahsilat dağıtımı",
  CLIENT_PAYOUT_REQUEST: "Müvekkile ödeme talebi",
  ClientFinancialDisclosureVersion: "Mali bildirim sürümü",
  ExpenseRequest: "Masraf talebi",
  EXPENSE_PAYMENT: "Masraf ödemesi",
  BALANCE_LEDGER: "Masraf avansı hareketi",
  CASE_BALANCE: "Dosyanın masraf avansı hesabı",
  UNOWNED_EXPENSE_CASE: "Müvekkili kalmamış dosya",
  UNOWNED_EXPENSE: "Sahibi bekleyen gider",
  MANUAL_JOURNAL_ENTRY_DRAFT: "Yeni muhasebe fişi",
  ACCOUNTING_JOURNAL_ENTRY: "Muhasebe fişi",
};

const EXECUTION_STATUS_LABELS: Record<string, string> = {
  NOT_RUN: "Henüz yürütülmedi",
  RUNNING: "Yürütülüyor",
  SUCCEEDED: "Yürütüldü",
  FAILED: "Yürütme başarısız",
  STALE: "Yürütülemedi (kayıt değişmiş)",
};

/** Yürütme durumunun işleme özgü anlamı. Masraf gönderiminde STALE yalnız yetkilinin gerekçeli kapatmasıyla yazılır (F07 K2). */
const ACTION_EXECUTION_STATUS_LABELS: Record<string, Record<string, string>> = {
  EXPENSE_REQUEST_SEND: { STALE: "Kapatıldı (sonuç belirsiz)" },
};

export function actionLabel(actionCode: string, savedIntent?: unknown): string {
  if (isRecord(savedIntent) && typeof savedIntent.operation === "string") {
    const narrow = OPERATION_LABELS[actionCode]?.[savedIntent.operation];
    if (narrow) return narrow;
  }
  return ACTION_LABELS[actionCode] ?? "Tanımsız işlem türü";
}

export function targetTypeLabel(targetType: string): string {
  return TARGET_TYPE_LABELS[targetType] ?? "Tanımsız hedef türü";
}

export function executionStatusLabel(executionStatus: string, actionCode = ""): string {
  return ACTION_EXECUTION_STATUS_LABELS[actionCode]?.[executionStatus] ?? EXECUTION_STATUS_LABELS[executionStatus] ?? "Tanımsız yürütme durumu";
}

/**
 * Sunucunun SABİT İngilizce talep gerekçeleri (claim-item.service) → Türkçe. Yalnız birebir eşleşen sabit çevrilir; kullanıcı ya da
 * başka kaynaktan gelen gerekçe AYNEN gösterilir (uydurma yok). Ham metin "Teknik ayrıntı" bölümünde kalır.
 */
const FIXED_REASON_LABELS: Record<string, string> = {
  "ClaimItem high-impact update requires K4 four-eyes approval.": "Yüksek etkili alacak kalemi değişikliği; iki kişi onayı gerekir.",
  "Confirmed/posted tahsilat iptali K4 four-eyes onayı gerektirir.": "Onaylı tahsilatın iptali; iki kişi onayı gerekir.",
  "ClaimItem delete/cancel requires K4 four-eyes approval.": "Alacak kalemi iptali; iki kişi onayı gerekir.",
};

export function reasonLabel(reason: string): string {
  return FIXED_REASON_LABELS[reason] ?? reason;
}
