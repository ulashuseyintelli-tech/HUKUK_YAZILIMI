"use client";

import { useEffect, useState } from "react";
import { CASE_TASK_DECK_TYPE } from "@/lib/case-task-deck";
import { CASE_TASK_CREATE_DENIED } from "@/lib/case-task-create-permission";
import { ClientFinanceScopeNote } from "@/components/scope/ClientFinanceScopeNote";
import { ViewScopeBadge } from "@/components/scope/ViewScopeBadge";
import { collectionFinanceTotalCurrencies, splitCollectionFinanceTotals } from "@/lib/collection-allocation-hold";
import { resolveFinanceSourceView, type FinanceSourceStatus } from "@/lib/operation-deck-finance-sources";
import { recordCurrencySuffix } from "@/lib/record-currency-display";
import { resolveMoneyInput } from "@/lib/money-input";
import { FinanceSourceListNotice, FinanceSourceRefreshNote } from "./FinanceSourceNotice";
import { ExpenseDistributionDecisionRow, useExpenseDistributionDecisions } from "@/components/expense/ExpenseDistributionDecision";
import { AutomaticExpenseSetNotice } from "@/components/expense/AutomaticExpenseSetNotice";
import { ReimbursableExpenseSelect } from "@/components/expense/ReimbursableExpenseSelect";
import { ExpenseSendAction } from '@/components/expense/ExpenseSendAction';
import { ExpenseOverdueAction } from '@/components/expense/ExpenseOverdueAction';
import { ExpenseCancelAction } from '@/components/expense/ExpenseCancelAction';
import { ExpensePaymentReversalAction } from '@/components/expense/ExpensePaymentReversalAction';
import { ExpensePaymentAction } from '@/components/expense/ExpensePaymentAction';
import { ExpenseRequestRow } from '@/components/expense/ExpenseRequestRow';
import { expenseCardTotals, formatExpenseAmount, type ExpenseLastEmailAttempt } from '@/lib/expense-status-badge';
import { CaseFinanceCard, type CaseFinanceCardsContext } from '@/components/expense/CaseFinanceCard';
import {
  FileText, ListTodo, Receipt, Database, FolderOpen, MessageSquare,
  ChevronDown, Plus, AlertTriangle, Clock, Zap, User, Check, X,
  ArrowRight, Calendar, Tag, ExternalLink, MapPin, Loader2,
  Scale, Users, Wallet, Send, FileCheck, HourglassIcon, DollarSign, Trash2
} from "lucide-react";

// ============================================================================
// TYPES
// ============================================================================

type PanelId = "tasks" | "finance" | "uyap" | "related" | "icra-notes" | "client-requests" | "accounting" | null;

// İcra Notu (iç - hukuki strateji)
interface IcraNote {
  id: string;
  content: string;
  createdAt: string;
  createdBy?: { name: string };
  isEdited?: boolean;
  editedAt?: string;
}

// Müvekkil Talebi
interface ClientRequest {
  id: string;
  type: "BILGILENDIRME" | "MASRAF_TALEBI" | "EVRAK_TALEBI" | "ONAY_BEKLEYEN";
  content: string;
  amount?: number; // Masraf talebi için
  status: "BEKLIYOR" | "TAMAMLANDI" | "IPTAL";
  createdAt: string;
  createdBy?: { name: string };
  completedAt?: string;
  responseNote?: string;
}

// Dağıtım/Mutabakat Kaydı
interface AccountingRecord {
  id: string;
  type: "MASRAF_TALEBI_GONDERILDI" | "ODEME_BEKLENIYOR" | "ODEME_ALINDI" | "MAHSUP" | "IADE" | "DAGITIM_BEKLIYOR" | "MANUEL_REVERSAL_GEREKLI";
  description: string;
  amount?: number;
  createdAt: string;
  relatedRequestId?: string; // İlişkili talep
  disposition?: DispositionPostingRecord;
}

type DispositionPostingLineType =
  | "CLIENT_PAYABLE"
  | "CONTRACTUAL_FEE_WITHHELD"
  | "FIRM_EXPENSE_REIMBURSEMENT"
  | "CLIENT_EXPENSE_REIMBURSEMENT"
  | "OFFSET_CLIENT_ADVANCE"
  | "OTHER";

interface DispositionPostingLineInput {
  type: DispositionPostingLineType;
  amount: string | number;
  caseClientId?: string | null;
  note?: string;
  /** F06 R03 PR-4 — yalnız masraf iadesi / masraf mahsubu satırında: bağlanan onaylı masraf talebi. */
  expenseRequestId?: string;
}

interface DispositionPostingRecord {
  /** K3-L: kaynağı mahsubu bekletilen tahsilat — dağıtım önerisi / belirleme kapalı */
  allocationHeld?: boolean;
  id: string;
  collectionId: string;
  status: string;
  totalAmount: string | number;
  currency: string;
  beneficiaryScope: string;
  caseClientId?: string | null;
  manualReversalRequiredAt?: string | null;
}

// S8-B FAZ-1a — Dağıtım önerisi (advisory-only preview). Üretilen satırlar pre-fill edilir; otorite recommend().
interface DistributionRecommendationInput {
  attorneyFee?: { mode: "AMOUNT"; amount: string; note?: string };
}
interface DistributionRecommendationResult {
  suggestedLines: Array<{
    // Advisory kaynaktan gelir (CollectionDispositionLineType geniş kümesi); FAZ-1a yalnız
    // CONTRACTUAL_FEE_WITHHELD | CLIENT_PAYABLE döner — modal'a yazarken DispositionPostingLineType'a cast edilir.
    type: string;
    amount: string;
    caseClientId: string | null;
    origin?: string;
    note?: string;
    // FAZ-2 provenance: origin='FEE_AGREEMENT' ise kaynak CaseFeeAgreement id'si.
    feeAgreementId?: string;
  }>;
  warnings: string[];
  expenseModule: {
    candidates: Array<{ expenseRequestId: string; caseId: string; status: string; remaining: string }>;
  };
}

interface EligibleDispositionClient {
  id: string;
  name: string;
  role?: string;
}

interface DistributionDecisionLineState {
  id: string;
  type: DispositionPostingLineType;
  amount: string;
  caseClientId: string;
  note: string;
  // FAZ-2 — backend provenance (yalnız recommend()'den prefill edilen satırlarda dolu; FE hesaplamaz).
  origin?: "FEE_MANUAL" | "FEE_AGREEMENT" | "CLIENT_PAYABLE_RESIDUAL";
  feeAgreementId?: string;
  // F06 R03 PR-4 — iade satırına bağlanan masraf talebi ve sunucunun bildirdiği kalanı (FE hesaplamaz).
  expenseRequestId?: string;
  expenseRemaining?: string;
}

// Eski Note tipi (geriye uyumluluk)
interface Note {
  id: string;
  content: string;
  createdAt: string;
  createdBy?: { name: string };
  type?: "AVUKAT" | "MUVEKKIL" | "SISTEM";
}

interface Task {
  id: string;
  title: string;
  description?: string;
  source: "SISTEM" | "MANUEL";
  basis?: string; // Kanun maddesi veya UYAP olayı (taskType)
  status: "BEKLIYOR" | "YAPILDI" | "IPTAL";
  dueDate?: string;
  priority?: "HIGH" | "MEDIUM" | "LOW";
  /** F03-B2: kaynağın kendi öncelik adı (Task satırı: Acil / Yüksek / Orta / Düşük). Verilmezse üç kademeli varsayılan ad yazılır. */
  priorityLabel?: string;
  assigneeLabel?: string;
  canCancel?: boolean;
  /** Doluysa satırda tamamlama eylemi sunulmaz; bu metin gösterilir (F03-C: kontrolde bekleyen görev). */
  passiveText?: string;
  category?: "SONRAKI_HAMLE" | "SURE_BAGLI" | "RISK";
  taskType?: string; // Backend task type (CLIENT_REQUEST_DEBTOR_ADDRESSES vb.)
}

interface FinanceItem {
  id: string;
  type: "TAHSILAT" | "MASRAF_YAPILAN" | "MASRAF_TALEP";
  amount: number;
  date: string;
  description?: string;
  status?: string;
  /** K3-L: mahsubu bekletilen tahsilat — tahsilat toplamına girmez, ayrı gösterilir */
  allocationHeld?: boolean;
  /** Tahsilat kaydının kendi para birimi (yalnız TAHSILAT; masraf tutarları TL tarifesindendir) */
  currency?: string | null;
  // Expense-specific fields
  paidAmount?: number;
  hasPaymentHistory?: boolean;
  /** Karar 19: ödeme geçmişinden doğan iptal engeli (sunucunun kodu ve metni) */
  cancelBlock?: { code: string; message: string } | null;
  remainingAmount?: number;
  items?: Array<{ code: string; label: string; suggestedAmount?: number; finalAmount: number; wasOverridden?: boolean }>;
  // F07 R03 PR-5 (yalnız MASRAF_TALEP; sunucunun okuma anında verdiği alanlar — bkz. components/expense/ExpenseRequestRow.tsx)
  remaining?: string;
  remainingNeedsReview?: boolean;
  reservedForDistribution?: string;
  distributionBlocked?: boolean;
  dueDate?: string | null;
  pastDue?: boolean;
  hasSendEvidence?: boolean;
  lastEmailAttempt?: ExpenseLastEmailAttempt | null;
  auditInfoUnavailable?: boolean;
  reminderCount?: number;
  lastReminderAt?: string | null;
}

interface UyapQuery {
  id: string;
  queryType: string;
  status: "BEKLIYOR" | "TAMAMLANDI" | "HATA";
  createdAt: string;
  result?: string;
  canRepeat?: boolean;
}

interface RelatedCase {
  id: string;
  fileNumber: string;
  type: string;
  status: string;
  relation: "AYNI_BORCLU" | "ITIRAZ" | "MENFI_TESPIT" | "CEZA" | "DIGER";
  debtorName?: string;
}

/**
 * Bir alanın veri kaynağı durumu. Kaynak READY değilken alana sayı ya da "kayıt yok" beyanı YAZILMAZ:
 * bağlanmamış (ya da henüz okunmamış / okunamamış) alan sıfır ya da boş DEĞİLDİR.
 *  - NOT_CONNECTED: alan henüz hiçbir veri kaynağına bağlı değil (varsayılan — güvenli taraf)
 *  - LOADING / ERROR: kaynak bağlı ama değer henüz okunmadı / okunamadı
 *  - READY: değer kaynaktan okundu; sıfır ve boş liste GERÇEK sıfır / gerçek "kayıt yok"tur
 */
export type OperationDeckSourceStatus = "NOT_CONNECTED" | "LOADING" | "ERROR" | "READY";
type UnavailableSourceStatus = Exclude<OperationDeckSourceStatus, "READY">;

const KNOWN_SOURCE_STATUSES: readonly string[] = ["NOT_CONNECTED", "LOADING", "ERROR", "READY"];

/**
 * Bileşene verilen kaynak durumunu çözümler (izin listesi). Durum verilmemişse (`undefined` / `null`) alan bağlanmamıştır:
 * NOT_CONNECTED. Tanınmayan / geçersiz bir değer READY SAYILMAZ ve "bağlanmadı" da denmez: kaynak bağlı ama durumu
 * anlaşılamıyor — ERROR ("okunamadı"). İkisinde de sayı ve "kayıt yok" beyanı yazılmaz.
 */
function resolveSourceStatus(raw: unknown): OperationDeckSourceStatus {
  if (raw === undefined || raw === null) return "NOT_CONNECTED";
  return KNOWN_SOURCE_STATUSES.includes(raw as string) ? (raw as OperationDeckSourceStatus) : "ERROR";
}


// S8-B FAZ-2 — CaseFeeAgreement (akdi ücret sözleşmesi). Backend otoritesi; FE HESAPLAMAZ.
interface CaseFeeAgreementSummary {
  id: string;
  feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION";
  flatAmount: string | null;
  percentageBps: number | null;
  status: "DRAFT" | "ACTIVE" | "SUPERSEDED" | "TERMINATED";
  note?: string | null;
}
interface CaseFeeAgreementInput {
  feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION";
  flatAmount?: string;
  percentageBps?: number;
  note?: string;
}

interface OperationDeckProps {
  caseId: string;
  notes?: Note[]; // Geriye uyumluluk
  icraNotlar?: IcraNote[];
  muvekkilTalepleri?: ClientRequest[];
  muhasebeKayitlari?: AccountingRecord[];
  accountingEmptyMessage?: string;
  eligibleDispositionClients?: EligibleDispositionClient[];
  postingDispositionId?: string | null;
  // S8-B FAZ-0 — onay yaşam döngüsü: öner (HELD→RECOMMENDED) → onayla (→APPROVED) → kesinleştir (→POSTED).
  onRecommendDisposition?: (disposition: DispositionPostingRecord, lines: DispositionPostingLineInput[]) => Promise<void> | void;
  onApproveDisposition?: (disposition: DispositionPostingRecord) => Promise<void> | void;
  onPostDisposition?: (disposition: DispositionPostingRecord) => Promise<void> | void;
  // S8-B FAZ-1a — Dağıtım önerisi üreteci (preview; persist YOK). Üretilen satırlar modal'a pre-fill edilir.
  onPrepareDistributionRecommendation?: (
    dispositionId: string,
    input: DistributionRecommendationInput,
  ) => Promise<DistributionRecommendationResult>;
  // S8-B FAZ-2 — CaseFeeAgreement CRUD (controller hazır; PR-4 FE editörü). Yalnız ACTIVE düzenlenebilir.
  onFetchActiveFeeAgreement?: (caseClientId: string) => Promise<CaseFeeAgreementSummary | null>;
  onCreateFeeAgreement?: (caseClientId: string, input: CaseFeeAgreementInput) => Promise<CaseFeeAgreementSummary>;
  onUpdateFeeAgreement?: (agreementId: string, input: CaseFeeAgreementInput) => Promise<CaseFeeAgreementSummary>;
  onTerminateFeeAgreement?: (agreementId: string) => Promise<CaseFeeAgreementSummary>;
  tasks?: Task[];
  financeItems?: FinanceItem[];
  /** Dosyanın para birimi — tahsilat yokken "Tahsilat" kartındaki 0 tutarının etiketi */
  caseCurrency?: string | null;
  // Gerçek kaynağa BAĞLI iki alanın okuma durumu (FinanceSourceStatus). Verilmezse NOT_CONNECTED sayılır. Tutar ve
  // "kayıt yok" beyanı yalnız veri VARKEN yazılır: READY, ya da son başarılı veri + yenileme notu (REFRESHING /
  // REFRESH_FAILED). İlk okuma bitmeden (LOADING) ya da okuma düştüğünde (ERROR) sıfır / boş liste yazılmaz.
  /** "Tahsilat" kartı ve "Son İşlemler"deki tahsilat satırları (satırlar financeItems içinde gelir). */
  collectionsSource?: FinanceSourceStatus;
  /** "Masraf Talebi" kartı ve "Masraf Talepleri" bölümü (satırlar financeItems içinde gelir). */
  expenseRequestsSource?: FinanceSourceStatus;
  /** Finans sekmesindeki "Tekrar dene": ilgili kaynağı YENİDEN OKUR; yazma işlemi tetiklemez. */
  onRetryCollections?: () => void;
  onRetryExpenseRequests?: () => void;
  canCancelExpenseRequests?: boolean;
  financeCardsContext?: CaseFinanceCardsContext;
  // Aşağıdaki dört alanın veri kaynağı durumu (OperationDeckSourceStatus). Verilmezse NOT_CONNECTED sayılır ve
  // alan sayı / "kayıt yok" yerine "henüz bağlanmadı" yazar. Değer yalnız durum READY iken okunur.
  /** "Yapılan Masraf" kartı ve "Son İşlemler"deki MASRAF_YAPILAN satırları (satırlar financeItems içinde gelir). */
  actualExpenseSource?: OperationDeckSourceStatus;
  /** "UYAP Sorgu" sekmesindeki sorgu geçmişi. */
  uyapQueriesSource?: OperationDeckSourceStatus;
  uyapQueries?: UyapQuery[];
  /** "İlişkili" sekmesindeki dosya listesi. */
  relatedCasesSource?: OperationDeckSourceStatus;
  relatedCases?: RelatedCase[];
  /** "Müvekkil Bakiye" kartı. Hangi tutarın (avans, ödenecek, masraf talebi) gösterileceğini bileşen SEÇMEZ. */
  clientBalanceSource?: OperationDeckSourceStatus;
  clientBalance?: number;
  onAddNote?: () => void;
  onAddIcraNote?: () => void;
  onAddClientRequest?: (type: ClientRequest['type']) => void;
  onCompleteRequest?: (requestId: string) => void;
  caseTasksUnavailable?: boolean;
  /** Sunucu "dosyaya bağlı görev açma iznin yok" dedi: düğmelerin yerine nedeni yazılır. */
  caseTaskCreateDenied?: boolean;
  onAddTask?: () => void;
  onOpenChat?: () => void;
  onTaskAction?: (taskId: string, action: "complete" | "cancel") => void;
  onConfirmReceived?: (taskId: string) => void; // "Zaten aldık" butonu için
  onRunQuery?: (queryType: string) => void;
  onTriggerAddressWorkflow?: () => void;
  addressWorkflowLoading?: boolean;
}

// ============================================================================
// PANEL CONFIGS
// ============================================================================

const panels = [
  { id: "tasks" as PanelId, label: "Yapılacaklar", icon: ListTodo, color: "text-amber-600", bg: "bg-amber-50" },
  { id: "finance" as PanelId, label: "Finans", icon: Receipt, color: "text-emerald-600", bg: "bg-emerald-50" },
  { id: "uyap" as PanelId, label: "UYAP Sorgu", icon: Database, color: "text-blue-600", bg: "bg-blue-50" },
  { id: "related" as PanelId, label: "İlişkili", icon: FolderOpen, color: "text-purple-600", bg: "bg-purple-50" },
  { id: "icra-notes" as PanelId, label: "İcra Notları", icon: Scale, color: "text-slate-600", bg: "bg-slate-50" },
  { id: "client-requests" as PanelId, label: "Müvekkil Talepleri", icon: Users, color: "text-indigo-600", bg: "bg-indigo-50" },
  { id: "accounting" as PanelId, label: "Dağıtım & Mutabakat", icon: Wallet, color: "text-teal-600", bg: "bg-teal-50" },
];

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Masraf talebinden TÜRETİLEN görev (`taskType: "EXPENSE_REQUEST"`): sunucuda ayrı bir görev satırı yoktur, `ExpenseRequest`'ten
 * üretilir. Kimliği adres görevi ucunda (`/address-tasks/:id/complete`) bulunmaz (404) — bu satırda tamamlama eylemi sunulmaz;
 * görev, masraf talebi kapanınca (ödeme kaydı) listeden kalkar. Metin bilerek nötrdür: bugün web'de ödeme kaydı yolu olmadığından
 * "ödeme kaydedilince kapanır" vaadi yazılmaz.
 */
const isDerivedExpenseTask = (task: Task) => task.taskType === "EXPENSE_REQUEST";
const DERIVED_TASK_PASSIVE_TEXT = "Masraf talebinden türetildi; buradan kapatılamaz";

const formatDate = (d: string) => d ? new Date(d).toLocaleDateString("tr-TR") : "-";
const formatDateTime = (d: string) => d ? new Date(d).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "-";
const formatTL = (n: number) => n.toLocaleString("tr-TR", { minimumFractionDigits: 0 }) + " ₺";
// Tahsilat tutarı kaydın KENDİ para birimiyle yazılır (çevirme yok); TRY'de formatTL ile birebir aynı metni üretir.
const formatCollectionAmount = (n: number, currency?: string | null) =>
  n.toLocaleString("tr-TR", { minimumFractionDigits: 0 }) + recordCurrencySuffix(currency);
const MIXED_COLLECTION_CURRENCY_REASON =
  "Tahsilatlar birden fazla para biriminde; tutarlar çevrilmez ve tek toplamda birleştirilmez.";
// Kaynağı READY olmayan alanın metni: sayı ya da "kayıt yok" beyanı DEĞİLDİR.
const UNAVAILABLE_CARD_TEXT: Record<UnavailableSourceStatus | "DENIED", string> = {
  DENIED: "Mali bilgi görme izniniz yok; gösterilmiyor",
  NOT_CONNECTED: "Bu bilgi henüz bu ekrana bağlanmadı",
  LOADING: "Yükleniyor…",
  ERROR: "Bu bilgi okunamadı",
};
const UNAVAILABLE_ACTUAL_EXPENSE_ROWS_TEXT: Record<UnavailableSourceStatus, string> = {
  NOT_CONNECTED: "Yapılan masraf hareketleri henüz bu ekrana bağlanmadı; bu liste yalnız tahsilatları gösterir.",
  LOADING: "Yapılan masraf hareketleri yükleniyor; bu liste şimdilik yalnız tahsilatları gösterir.",
  ERROR: "Yapılan masraf hareketleri okunamadı; bu liste yalnız tahsilatları gösterir.",
};
const UNAVAILABLE_UYAP_QUERIES_TEXT: Record<UnavailableSourceStatus, { main: string; note?: string }> = {
  NOT_CONNECTED: {
    main: "UYAP sorgu kayıtlarının bu ekrana bağlantısı henüz hazır değil.",
    note: "Bu, sorgu yapılmadığı anlamına gelmez.",
  },
  LOADING: { main: "UYAP sorgu kayıtları yükleniyor…" },
  ERROR: { main: "UYAP sorgu kayıtları okunamadı.", note: "Bu, sorgu yapılmadığı anlamına gelmez." },
};
const UNAVAILABLE_RELATED_CASES_TEXT: Record<UnavailableSourceStatus, { main: string; note?: string }> = {
  NOT_CONNECTED: {
    main: "İlişkili dosyaların bu ekrana bağlantısı henüz hazır değil.",
    note: "Bu, ilişkili dosya bulunmadığı anlamına gelmez.",
  },
  LOADING: { main: "İlişkili dosyalar yükleniyor…" },
  ERROR: { main: "İlişkili dosyalar okunamadı.", note: "Bu, ilişkili dosya bulunmadığı anlamına gelmez." },
};
const distributionBucketOptions: Array<{ type: DispositionPostingLineType; label: string; description: string }> = [
  { type: "CLIENT_PAYABLE", label: "Müvekkile Ödenecek", description: "Müvekkil payı" },
  { type: "CLIENT_EXPENSE_REIMBURSEMENT", label: "Müvekkil Masraf İadesi", description: "Müvekkile iade edilecek masraf" },
  { type: "CONTRACTUAL_FEE_WITHHELD", label: "Sözleşmesel Ücret Mahsubu", description: "Avukatlık/firmaya kalan ücret" },
  { type: "FIRM_EXPENSE_REIMBURSEMENT", label: "Firma Masraf Mahsubu", description: "Firma tarafından karşılanan masraf" },
  { type: "OFFSET_CLIENT_ADVANCE", label: "Müvekkil Avans Mahsubu", description: "Mevcut avans bakiyesine mahsup" },
  { type: "OTHER", label: "Diğer", description: "Sınıflandırılmamış dağıtım satırı" },
];

const clientAttributedDistributionTypes = new Set<DispositionPostingLineType>([
  "CLIENT_PAYABLE",
  "CLIENT_EXPENSE_REIMBURSEMENT",
]);

const isClientAttributedDistributionType = (type: DispositionPostingLineType) =>
  clientAttributedDistributionTypes.has(type);

/** F06 R03 PR-4 — onaylı masraf talebine bağlanması zorunlu satır türleri. */
const isExpenseReimbursementDistributionType = (type: DispositionPostingLineType) =>
  type === "CLIENT_EXPENSE_REIMBURSEMENT" || type === "FIRM_EXPENSE_REIMBURSEMENT";

/** Sunucudan gelen tutarı kuruşa çevirir. Kullanıcının yazdığı tutar için KULLANILMAZ (bkz. enteredAmountCents). */
const parseAmountCents = (value: string | number | null | undefined) => {
  if (value === null || value === undefined || value === "") return 0;
  const numericValue = typeof value === "number" ? value : Number(String(value).replace(",", "."));
  if (!Number.isFinite(numericValue)) return Number.NaN;
  return Math.round(numericValue * 100);
};

const formatAmountInput = (cents: number) => (cents / 100).toFixed(2);

/** Kullanıcının yazdığı tutarın kuruşu: boş = 0, okunamayan (belirsiz ayraç dahil) = NaN; tahmin edilmez. */
const enteredAmountCents = (value: string) => {
  if (value.trim() === "") return 0;
  const resolved = resolveMoneyInput(value, { allowZero: true });
  return resolved.ok ? Number(resolved.amount.replace(".", "")) : Number.NaN;
};

const formatCents = (cents: number, currency = "TRY") =>
  (cents / 100).toLocaleString("tr-TR", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const createDistributionLineId = () =>
  `distribution-line-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const accountingTypeLabels: Record<AccountingRecord["type"], string> = {
  MASRAF_TALEBI_GONDERILDI: "Talep Gönderildi",
  ODEME_BEKLENIYOR: "Ödeme Bekleniyor",
  ODEME_ALINDI: "Dağıtım Kesinleşti",
  MAHSUP: "Mahsup",
  IADE: "İptal/Reversal",
  DAGITIM_BEKLIYOR: "Dağıtım Bekliyor",
  MANUEL_REVERSAL_GEREKLI: "Manuel Takip Gerekli",
};

const accountingTypeColors: Record<AccountingRecord["type"], string> = {
  MASRAF_TALEBI_GONDERILDI: "bg-blue-100 text-blue-700",
  ODEME_BEKLENIYOR: "bg-amber-100 text-amber-700",
  ODEME_ALINDI: "bg-emerald-100 text-emerald-700",
  MAHSUP: "bg-slate-100 text-slate-600",
  IADE: "bg-slate-100 text-slate-600",
  DAGITIM_BEKLIYOR: "bg-amber-100 text-amber-700",
  MANUEL_REVERSAL_GEREKLI: "bg-orange-100 text-orange-700",
};

const priorityColors = {
  HIGH: "bg-red-100 text-red-700 border-red-200",
  MEDIUM: "bg-amber-100 text-amber-700 border-amber-200",
  LOW: "bg-slate-100 text-slate-600 border-slate-200",
};

const statusColors = {
  BEKLIYOR: "bg-amber-100 text-amber-700",
  YAPILDI: "bg-emerald-100 text-emerald-700",
  IPTAL: "bg-slate-100 text-slate-500",
  TAMAMLANDI: "bg-emerald-100 text-emerald-700",
  HATA: "bg-red-100 text-red-700",
};

const relationLabels = {
  AYNI_BORCLU: "Aynı Borçlu",
  ITIRAZ: "İtiraz Davası",
  MENFI_TESPIT: "Menfi Tespit",
  CEZA: "Ceza Davası",
  DIGER: "Diğer",
};

const queryTypeLabels: Record<string, string> = {
  SGK: "SGK Sorgusu",
  TAPU: "Tapu Sorgusu",
  ARAC: "Araç Sorgusu",
  BANKA: "Banka Sorgusu",
  MERNIS: "Mernis Sorgusu",
  TICARET_SICIL: "Ticaret Sicil",
};


// ============================================================================
// MAIN COMPONENT
// ============================================================================

export function OperationDeck({
  caseId,
  notes = [],
  icraNotlar = [],
  muvekkilTalepleri = [],
  muhasebeKayitlari = [],
  accountingEmptyMessage = "Bu dosyada henüz dağıtım/mutabakat kaydı yok.",
  eligibleDispositionClients = [],
  postingDispositionId = null,
  onRecommendDisposition,
  onApproveDisposition,
  onPostDisposition,
  onPrepareDistributionRecommendation,
  onFetchActiveFeeAgreement,
  onCreateFeeAgreement,
  onUpdateFeeAgreement,
  onTerminateFeeAgreement,
  tasks = [],
  financeItems = [],
  caseCurrency,
  collectionsSource,
  expenseRequestsSource,
  onRetryCollections,
  onRetryExpenseRequests,
  canCancelExpenseRequests = false,
  financeCardsContext,
  actualExpenseSource = "NOT_CONNECTED",
  uyapQueriesSource = "NOT_CONNECTED",
  uyapQueries,
  relatedCasesSource = "NOT_CONNECTED",
  relatedCases,
  clientBalanceSource = "NOT_CONNECTED",
  clientBalance,
  onAddNote,
  onAddIcraNote,
  onAddClientRequest,
  onCompleteRequest,
  caseTasksUnavailable,
  caseTaskCreateDenied,
  onAddTask,
  onOpenChat,
  onTaskAction,
  onConfirmReceived,
  onRunQuery,
  onTriggerAddressWorkflow,
  addressWorkflowLoading = false,
}: OperationDeckProps) {
  const [activePanel, setActivePanel] = useState<PanelId>(null);
  const [confirmedExpenseCancellations, setConfirmedExpenseCancellations] = useState<{ caseId?: string; ids: string[] }>({ caseId, ids: [] });
  const [postingActionMessage, setPostingActionMessage] = useState<string | null>(null);
  const [distributionModalRecord, setDistributionModalRecord] = useState<AccountingRecord | null>(null);
  const [distributionLines, setDistributionLines] = useState<DistributionDecisionLineState[]>([]);
  const [distributionSubmitError, setDistributionSubmitError] = useState<string | null>(null);
  // S8-B FAZ-1a — dağıtım önerisi (advisory preview) state'i
  const [distributionFeeInput, setDistributionFeeInput] = useState("");
  const [recommendationLoading, setRecommendationLoading] = useState(false);
  const [recommendationWarnings, setRecommendationWarnings] = useState<string[]>([]);
  const [recommendationCandidates, setRecommendationCandidates] = useState<
    DistributionRecommendationResult["expenseModule"]["candidates"]
  >([]);
  const [recommendationError, setRecommendationError] = useState<string | null>(null);

  // S8-B FAZ-2 — CaseFeeAgreement (akdi ücret sözleşmesi) kartı state'i. Backend otoritesi; FE HESAPLAMAZ.
  // undefined=henüz çekilmedi · null=çekildi, ACTIVE sözleşme yok.
  const [feeAgreementsByCaseClientId, setFeeAgreementsByCaseClientId] = useState<
    Record<string, CaseFeeAgreementSummary | null | undefined>
  >({});
  const [feeAgreementLoadingId, setFeeAgreementLoadingId] = useState<string | null>(null);
  const [feeAgreementFormFor, setFeeAgreementFormFor] = useState<string | null>(null); // caseClientId
  const [feeAgreementFormMode, setFeeAgreementFormMode] = useState<"create" | "edit">("create");
  const [feeAgreementEditingId, setFeeAgreementEditingId] = useState<string | null>(null);
  const [feeAgreementFeeType, setFeeAgreementFeeType] = useState<"FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION">("FLAT_AMOUNT");
  const [feeAgreementAmountInput, setFeeAgreementAmountInput] = useState("");
  const [feeAgreementPercentInput, setFeeAgreementPercentInput] = useState("");
  const [feeAgreementNoteInput, setFeeAgreementNoteInput] = useState("");
  const [feeAgreementValidationError, setFeeAgreementValidationError] = useState<string | null>(null);
  const [feeAgreementSubmitError, setFeeAgreementSubmitError] = useState<string | null>(null);
  const [feeAgreementSubmitting, setFeeAgreementSubmitting] = useState(false);
  const [feeAgreementTerminatingId, setFeeAgreementTerminatingId] = useState<string | null>(null);

  // Panel açıldığında (accounting sekmesi) her uygun caseClient için ACTIVE sözleşmeyi lazy-fetch et.
  useEffect(() => {
    if (activePanel !== "accounting" || !onFetchActiveFeeAgreement) return;
    for (const client of eligibleDispositionClients) {
      if (feeAgreementsByCaseClientId[client.id] !== undefined) continue;
      setFeeAgreementLoadingId(client.id);
      onFetchActiveFeeAgreement(client.id)
        .then((agreement) => {
          setFeeAgreementsByCaseClientId((prev) => ({ ...prev, [client.id]: agreement }));
        })
        .catch(() => {
          // Read hatası sessizce yutulmaz ama kart "—" gösterip devam eder; kritik akış değil.
          setFeeAgreementsByCaseClientId((prev) => ({ ...prev, [client.id]: null }));
        })
        .finally(() => setFeeAgreementLoadingId(null));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel, eligibleDispositionClients, onFetchActiveFeeAgreement]);

  /** Backend hata mesajını kullanıcı diline çevirir (mesaj backend otoritesini değiştirmez). */
  const friendlyFeeAgreementError = (message: string): string => {
    const m = message || "";
    if (/zaten ACTIVE/i.test(m)) return "Bu müvekkil için zaten aktif bir ücret sözleşmesi var. Sayfayı yenileyin.";
    if (/eşzamanlı değişti/i.test(m)) return "Sözleşme başka bir işlemle değişti. Sayfayı yenileyip tekrar deneyin.";
    if (/Sonlandırılacak ACTIVE/i.test(m)) return "Sonlandırılacak aktif sözleşme bulunamadı (zaten değişmiş olabilir).";
    if (/Yalnız ACTIVE sözleşme güncellenebilir/i.test(m)) return "Bu sözleşme artık aktif değil (başka bir işlemle değişmiş olabilir). Sayfayı yenileyin.";
    if (/geçersiz\/yabancı/i.test(m)) return `Müvekkil doğrulaması başarısız: ${m}`;
    return m || "İşlem tamamlanamadı.";
  };

  const closeFeeAgreementForm = () => {
    setFeeAgreementFormFor(null);
    setFeeAgreementEditingId(null);
    setFeeAgreementFeeType("FLAT_AMOUNT");
    setFeeAgreementAmountInput("");
    setFeeAgreementPercentInput("");
    setFeeAgreementNoteInput("");
    setFeeAgreementValidationError(null);
    setFeeAgreementSubmitError(null);
  };

  const openCreateFeeAgreementForm = (caseClientId: string) => {
    closeFeeAgreementForm();
    setFeeAgreementFormMode("create");
    setFeeAgreementFormFor(caseClientId);
  };

  const openEditFeeAgreementForm = (caseClientId: string, agreement: CaseFeeAgreementSummary) => {
    closeFeeAgreementForm();
    setFeeAgreementFormMode("edit");
    setFeeAgreementFormFor(caseClientId);
    setFeeAgreementEditingId(agreement.id);
    setFeeAgreementFeeType(agreement.feeType);
    setFeeAgreementAmountInput(agreement.flatAmount != null ? formatAmountInput(parseAmountCents(agreement.flatAmount)) : "");
    setFeeAgreementPercentInput(
      agreement.percentageBps != null ? (agreement.percentageBps / 100).toString() : "",
    );
    setFeeAgreementNoteInput(agreement.note ?? "");
  };

  const submitFeeAgreementForm = async (caseClientId: string) => {
    setFeeAgreementValidationError(null);
    setFeeAgreementSubmitError(null);

    const input: CaseFeeAgreementInput = { feeType: feeAgreementFeeType, note: feeAgreementNoteInput.trim() || undefined };
    if (feeAgreementFeeType === "FLAT_AMOUNT") {
      const resolved = resolveMoneyInput(feeAgreementAmountInput);
      if (!resolved.ok) {
        setFeeAgreementValidationError(resolved.message);
        return;
      }
      input.flatAmount = resolved.amount;
    } else {
      // Kullanıcı yüzde (%) girer; basis-points'e ÇEVRİLİR (hesaplama DEĞİL — birim dönüşümü, backend faithful-int bekler).
      const pct = Number(feeAgreementPercentInput.trim().replace(",", "."));
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        setFeeAgreementValidationError("Geçerli bir yüzde girin (0-100 arası).");
        return;
      }
      input.percentageBps = Math.round(pct * 100);
    }

    setFeeAgreementSubmitting(true);
    try {
      let result: CaseFeeAgreementSummary;
      if (feeAgreementFormMode === "create" && onCreateFeeAgreement) {
        result = await onCreateFeeAgreement(caseClientId, input);
      } else if (feeAgreementFormMode === "edit" && feeAgreementEditingId && onUpdateFeeAgreement) {
        result = await onUpdateFeeAgreement(feeAgreementEditingId, input);
      } else {
        return;
      }
      setFeeAgreementsByCaseClientId((prev) => ({ ...prev, [caseClientId]: result }));
      closeFeeAgreementForm();
    } catch (error: any) {
      setFeeAgreementSubmitError(friendlyFeeAgreementError(error?.message));
    } finally {
      setFeeAgreementSubmitting(false);
    }
  };

  const handleTerminateFeeAgreement = async (caseClientId: string, agreement: CaseFeeAgreementSummary) => {
    if (!onTerminateFeeAgreement) return;
    const confirmed = typeof window === "undefined" || window.confirm("Bu ücret sözleşmesini sonlandırmak istediğinize emin misiniz?");
    if (!confirmed) return;
    setFeeAgreementTerminatingId(agreement.id);
    try {
      const result = await onTerminateFeeAgreement(agreement.id);
      setFeeAgreementsByCaseClientId((prev) => ({ ...prev, [caseClientId]: result.status === "ACTIVE" ? result : null }));
    } catch (error: any) {
      alert(friendlyFeeAgreementError(error?.message));
    } finally {
      setFeeAgreementTerminatingId(null);
    }
  };

  const feeAgreementSummaryLabel = (agreement: CaseFeeAgreementSummary): string => {
    if (agreement.feeType === "FLAT_AMOUNT") {
      return `Sabit ücret: ${formatCents(parseAmountCents(agreement.flatAmount ?? "0"))}`;
    }
    const pct = agreement.percentageBps != null ? (agreement.percentageBps / 100).toString() : "?";
    return `Tahsilatın %${pct}'i`;
  };

  const resetRecommendationState = () => {
    setDistributionFeeInput("");
    setRecommendationWarnings([]);
    setRecommendationCandidates([]);
    setRecommendationError(null);
    setRecommendationLoading(false);
  };

  const eligibleClientsForDisposition = eligibleDispositionClients.filter((client) => Boolean(client.id));

  const togglePanel = (id: PanelId) => {
    setActivePanel(activePanel === id ? null : id);
  };

  const getDispositionTotalCents = (record: AccountingRecord | null) =>
    parseAmountCents(record?.disposition?.totalAmount ?? record?.amount ?? 0);

  const createInitialDistributionLine = (record: AccountingRecord): DistributionDecisionLineState => {
    const totalCents = getDispositionTotalCents(record);
    const singleClientId = eligibleClientsForDisposition.length === 1 ? eligibleClientsForDisposition[0].id : "";
    const defaultType: DispositionPostingLineType = eligibleClientsForDisposition.length > 0 ? "CLIENT_PAYABLE" : "OTHER";

    return {
      id: createDistributionLineId(),
      type: defaultType,
      amount: totalCents > 0 ? formatAmountInput(totalCents) : "",
      caseClientId: singleClientId,
      note: "",
    };
  };

  const openDistributionDecisionModal = (record: AccountingRecord) => {
    if (!record.disposition || String(record.disposition.status || "").toUpperCase() !== "HELD_PENDING_DISTRIBUTION") return;

    setPostingActionMessage(null);
    setDistributionSubmitError(null);
    resetRecommendationState();
    setDistributionModalRecord(record);
    setDistributionLines([createInitialDistributionLine(record)]);
  };

  const closeDistributionDecisionModal = () => {
    setDistributionModalRecord(null);
    setDistributionLines([]);
    setDistributionSubmitError(null);
    resetRecommendationState();
  };

  /** Dağıtımın kendi alacaklısı (tek alacaklı kapsamı); çoklu alacaklıda boş. Sunucudaki kuralla aynı. */
  const getSingleCreditorId = () => {
    const disposition = distributionModalRecord?.disposition;
    return String(disposition?.beneficiaryScope || "").toUpperCase() === "SINGLE_CASE_CLIENT" ? disposition?.caseClientId || "" : "";
  };

  const hasMultipleCreditors = () =>
    eligibleClientsForDisposition.length > 1 ||
    String(distributionModalRecord?.disposition?.beneficiaryScope || "").toUpperCase().includes("CLUSTER");

  /**
   * Satır alacaklı taşır mı? Müvekkile atfedilen satırlar her zaman; büro (firma) masraf mahsubu ve avans mahsubu yalnız
   * çoklu alacaklıda (FINAL R01 D05-1, FINAL R04 K4-A: sunucu alacaklısız satırı reddeder).
   */
  const lineCarriesCreditor = (type: DispositionPostingLineType) =>
    isClientAttributedDistributionType(type) ||
    ((isExpenseReimbursementDistributionType(type) || type === "OFFSET_CLIENT_ADVANCE") && hasMultipleCreditors() && !getSingleCreditorId());

  const updateDistributionLine = (lineId: string, updates: Partial<DistributionDecisionLineState>) => {
    setDistributionLines((lines) =>
      lines.map((line) => {
        if (line.id !== lineId) return line;
        const nextLine = { ...line, ...updates };
        if (updates.type && !lineCarriesCreditor(updates.type)) {
          nextLine.caseClientId = "";
        }
        // F06 R03 PR-4: tür ya da alacaklı değişince masraf talebi seçimi temizlenir (aday listesi değişir).
        if (nextLine.type !== line.type || nextLine.caseClientId !== line.caseClientId) {
          nextLine.expenseRequestId = undefined;
          nextLine.expenseRemaining = undefined;
        }
        return nextLine;
      }),
    );
    setDistributionSubmitError(null);
  };

  const addDistributionLine = () => {
    const targetCents = getDispositionTotalCents(distributionModalRecord);
    const currentTotalCents = distributionLines.reduce((sum, line) => sum + enteredAmountCents(line.amount), 0);
    const remainingCents = targetCents - currentTotalCents;

    setDistributionLines((lines) => [
      ...lines,
      {
        id: createDistributionLineId(),
        type: "OTHER",
        amount: remainingCents > 0 ? formatAmountInput(remainingCents) : "",
        caseClientId: "",
        note: "",
      },
    ]);
    setDistributionSubmitError(null);
  };

  const removeDistributionLine = (lineId: string) => {
    setDistributionLines((lines) => (lines.length > 1 ? lines.filter((line) => line.id !== lineId) : lines));
    setDistributionSubmitError(null);
  };

  // F06 R03 PR-4 — iade satırının ETKİN alacaklısı (sunucudaki kuralla aynı): tek alacaklı kapsamında dağıtımın alacaklısı;
  // değilse satırın alacaklısı (büro satırı dahil; FINAL R01 D05-1).
  const getReimbursementCreditorId = (line: DistributionDecisionLineState) =>
    getSingleCreditorId() || (lineCarriesCreditor(line.type) ? line.caseClientId : "");

  const getDistributionValidationMessage = () => {
    const disposition = distributionModalRecord?.disposition;
    if (!distributionModalRecord || !disposition) return "Dağıtım kaydı bulunamadı.";
    if (!onRecommendDisposition) return "Dağıtım önerme aksiyonu bu görünümde kullanılamıyor.";
    if (String(disposition.status || "").toUpperCase() !== "HELD_PENDING_DISTRIBUTION") {
      return "Yalnız bekleyen dağıtım kayıtları kesinleştirilebilir.";
    }

    const targetCents = getDispositionTotalCents(distributionModalRecord);
    if (!Number.isFinite(targetCents) || targetCents <= 0) return "Dağıtım tutarı geçerli değil.";
    if (distributionLines.length === 0) return "En az bir dağıtım satırı gerekir.";

    const requiresClientSelection = hasMultipleCreditors();

    for (const line of distributionLines) {
      const resolvedAmount = resolveMoneyInput(line.amount);
      if (!resolvedAmount.ok) return `Dağıtım satırı: ${resolvedAmount.message}`;
      if (requiresClientSelection && isClientAttributedDistributionType(line.type) && !line.caseClientId) {
        return "Müvekkil payı ve müvekkil masraf iadesi için alacaklı seçimi zorunlu.";
      }
      if (line.type === "FIRM_EXPENSE_REIMBURSEMENT" && lineCarriesCreditor(line.type) && !line.caseClientId) {
        return "Çok alacaklı dosyada firma masraf mahsubu satırı için alacaklı seçimi zorunlu.";
      }
      if (line.type === "OFFSET_CLIENT_ADVANCE" && lineCarriesCreditor(line.type) && !line.caseClientId) {
        return "Çok alacaklı dosyada müvekkil avans mahsubu satırı için alacaklı seçimi zorunlu.";
      }
      if (isExpenseReimbursementDistributionType(line.type) && !line.expenseRequestId) {
        return "Masraf iadesi ve masraf mahsubu satırında masraf talebi seçimi zorunlu.";
      }
    }

    // Aynı talebe bağlanan satırların toplamı talebin kalanını aşamaz (kalan sunucudan gelir; otorite yine sunucudur).
    const reimbursementLines = distributionLines.filter((line) => isExpenseReimbursementDistributionType(line.type) && line.expenseRequestId);
    for (const line of reimbursementLines) {
      const requestedCents = reimbursementLines
        .filter((other) => other.expenseRequestId === line.expenseRequestId)
        .reduce((sum, other) => sum + enteredAmountCents(other.amount), 0);
      const remainingCents = parseAmountCents(line.expenseRemaining);
      if (!Number.isFinite(remainingCents) || requestedCents > remainingCents) {
        return "Masraf iadesi tutarı seçilen masraf talebinin kalanını aşamaz.";
      }
    }

    const totalCents = distributionLines.reduce((sum, line) => sum + enteredAmountCents(line.amount), 0);
    if (totalCents !== targetCents) return "Dağıtım toplamı tahsilat tutarıyla birebir eşit olmalı.";

    return null;
  };

  const handleDistributionDecisionSubmit = async () => {
    const validationMessage = getDistributionValidationMessage();
    if (validationMessage) {
      setDistributionSubmitError(validationMessage);
      return;
    }

    const disposition = distributionModalRecord?.disposition;
    if (!disposition || !onRecommendDisposition) return;

    const payloadLines: DispositionPostingLineInput[] = distributionLines.map((line) => {
      const payloadLine: DispositionPostingLineInput = {
        type: line.type,
        amount: formatAmountInput(enteredAmountCents(line.amount)),
      };
      if (lineCarriesCreditor(line.type) && line.caseClientId) {
        payloadLine.caseClientId = line.caseClientId;
      }
      if (line.note.trim()) {
        payloadLine.note = line.note.trim();
      }
      if (isExpenseReimbursementDistributionType(line.type) && line.expenseRequestId) {
        payloadLine.expenseRequestId = line.expenseRequestId;
      }
      return payloadLine;
    });

    try {
      await onRecommendDisposition(disposition, payloadLines);
      setPostingActionMessage("Dağıtım önerisi kaydedildi — onay bekliyor.");
      closeDistributionDecisionModal();
    } catch (error: any) {
      setDistributionSubmitError(error?.message || "Dağıtım önerisi kaydedilemedi.");
    }
  };

  // S8-B FAZ-1a — Dağıtım önerisi hazırla: BE generator'dan suggestedLines al → modal'a pre-fill et (advisory; persist YOK).
  // FE HESAPLAMAZ: tutarlar BE Decimal'inden gelir; yalnız mevcut format util'leriyle input'a normalize edilir.
  const handlePrepareRecommendation = async () => {
    const disposition = distributionModalRecord?.disposition;
    if (!disposition?.id || !onPrepareDistributionRecommendation) return;
    setRecommendationError(null);
    const input: DistributionRecommendationInput = {};
    if (distributionFeeInput.trim()) {
      const resolvedFee = resolveMoneyInput(distributionFeeInput, { allowZero: true });
      if (!resolvedFee.ok) {
        setRecommendationError(`Avukatlık ücreti: ${resolvedFee.message}`);
        return;
      }
      input.attorneyFee = { mode: "AMOUNT", amount: resolvedFee.amount };
    }
    setRecommendationLoading(true);
    try {
      const rec = await onPrepareDistributionRecommendation(disposition.id, input);
      if (rec.suggestedLines.length > 0) {
        setDistributionLines(
          rec.suggestedLines.map((line) => ({
            id: createDistributionLineId(),
            type: line.type as DispositionPostingLineType,
            amount: formatAmountInput(parseAmountCents(line.amount)),
            caseClientId: line.caseClientId ?? "",
            note: line.note ?? "",
            // FAZ-2 — backend provenance'ı aynen taşı (FE hesaplamaz, yalnız gösterir).
            origin: line.origin as DistributionDecisionLineState["origin"],
            feeAgreementId: line.feeAgreementId,
          })),
        );
      }
      setRecommendationWarnings(rec.warnings ?? []);
      setRecommendationCandidates(rec.expenseModule?.candidates ?? []);
      setDistributionSubmitError(null);
    } catch (error: any) {
      setRecommendationError(error?.message || "Dağıtım önerisi alınamadı.");
    } finally {
      setRecommendationLoading(false);
    }
  };

  // S8-B FAZ-0 — Hızlı öner: tek satır CLIENT_PAYABLE = tahsilatın tamamı → DISTRIBUTION_RECOMMENDED (onay bekler; finansal etki YOK).
  const handleRecommendShortcut = async (record: AccountingRecord) => {
    const disposition = record.disposition;
    if (!disposition || String(disposition.status || "").toUpperCase() !== "HELD_PENDING_DISTRIBUTION") return;

    setPostingActionMessage(null);
    const totalAmount = Number(disposition.totalAmount ?? record.amount ?? 0);
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      setPostingActionMessage("Dağıtım tutarı geçerli değil.");
      return;
    }

    const eligibleClients = eligibleClientsForDisposition;
    if (eligibleClients.length > 1) {
      setPostingActionMessage("Çoklu alacaklı dosyada 'Dağıtımı Belirle' ile alacaklı seçimi gerekir.");
      return;
    }
    if (eligibleClients.length === 0) {
      setPostingActionMessage("Dağıtım önermek için uygun alacaklı bulunamadı.");
      return;
    }
    if (!onRecommendDisposition) {
      setPostingActionMessage("Dağıtım önerme aksiyonu bu görünümde kullanılamıyor.");
      return;
    }

    const payloadAmount = typeof disposition.totalAmount === "string" ? disposition.totalAmount : totalAmount.toFixed(2);
    try {
      await onRecommendDisposition(disposition, [{ type: "CLIENT_PAYABLE", amount: payloadAmount, caseClientId: eligibleClients[0].id }]);
      setPostingActionMessage("Dağıtım önerisi kaydedildi — onay bekliyor.");
    } catch (error: any) {
      setPostingActionMessage(error?.message || "Dağıtım önerisi kaydedilemedi.");
    }
  };

  // S8-B FAZ-0 — Onayla: DISTRIBUTION_RECOMMENDED → DISTRIBUTION_APPROVED (yalnız Partner/Manager; yetki backend + P4'te).
  const handleApproveDispositionClick = async (record: AccountingRecord) => {
    const disposition = record.disposition;
    if (!disposition || String(disposition.status || "").toUpperCase() !== "DISTRIBUTION_RECOMMENDED") return;
    if (!onApproveDisposition) {
      setPostingActionMessage("Onay aksiyonu bu görünümde kullanılamıyor.");
      return;
    }
    const confirmed = typeof window === "undefined" || window.confirm("Bu dağıtım önerisini onaylıyor musunuz? Onay yetkisi yalnız Partner/Manager'dadır.");
    if (!confirmed) return;
    setPostingActionMessage(null);
    try {
      await onApproveDisposition(disposition);
      setPostingActionMessage("Dağıtım onaylandı — kesinleştirilebilir.");
    } catch (error: any) {
      setPostingActionMessage(error?.message || "Dağıtım onaylanamadı.");
    }
  };

  // S8-B FAZ-0 — Kesinleştir: DISTRIBUTION_APPROVED → POSTED (finansal etki burada doğar).
  const handlePostApprovedClick = async (record: AccountingRecord) => {
    const disposition = record.disposition;
    if (!disposition || String(disposition.status || "").toUpperCase() !== "DISTRIBUTION_APPROVED") return;
    if (!onPostDisposition) {
      setPostingActionMessage("Kesinleştirme aksiyonu bu görünümde kullanılamıyor.");
      return;
    }
    const confirmed = typeof window === "undefined" || window.confirm("Onaylı dağıtımı muhasebeleştirmek istediğinize emin misiniz? Müvekkile borç / mahsup kaynağı bu işlemle oluşur.");
    if (!confirmed) return;
    setPostingActionMessage(null);
    try {
      await onPostDisposition(disposition);
    } catch (error: any) {
      setPostingActionMessage(error?.message || "Dağıtım kesinleştirilemedi.");
    }
  };

  const activeDistributionDisposition = distributionModalRecord?.disposition ?? null;
  const activeDistributionCurrency = activeDistributionDisposition?.currency || "TRY";
  const activeDistributionTargetCents = getDispositionTotalCents(distributionModalRecord);
  const activeDistributionLineTotalCents = distributionLines.reduce((sum, line) => sum + enteredAmountCents(line.amount), 0);
  const activeDistributionDifferenceCents = activeDistributionTargetCents - activeDistributionLineTotalCents;
  /** Okunamayan satır varken toplam ve fark uydurulmaz. */
  const formatEnteredTotal = (cents: number) =>
    Number.isFinite(cents) ? formatCents(cents, activeDistributionCurrency) : "Hesaplanamadı";
  const distributionValidationMessage = distributionModalRecord ? getDistributionValidationMessage() : null;
  const distributionFeedbackMessage = distributionSubmitError || distributionValidationMessage;
  const isDistributionSubmitting = Boolean(
    activeDistributionDisposition?.id && postingDispositionId === activeDistributionDisposition.id,
  );
  const canSubmitDistributionDecision = Boolean(distributionModalRecord) && !distributionValidationMessage && !isDistributionSubmitting;

  // Counts for badges
  const pendingTasks = tasks.filter(t => t.status === "BEKLIYOR").length;
  const highPriorityTasks = tasks.filter(t => t.priority === "HIGH" && t.status === "BEKLIYOR").length;
  // Kaynağı bağlı olmayan alan sıfır ya da "kayıt yok" DEĞİLDİR: değer ve sayaç yalnız kaynak READY iken okunur.
  // `...Unavailable` null ise kaynak READY'dir; değilse gösterilecek durumdur.
  // READY denmiş ama değer kullanılamıyorsa (liste dizi değil, tutar sonlu sayı değil) sıfır / "kayıt yok" YAZILMAZ: "okunamadı".
  const actualExpenseResolved = resolveSourceStatus(actualExpenseSource);
  const actualExpenseAmountsValid = financeItems
    .filter(f => f.type === "MASRAF_YAPILAN")
    .every(f => typeof f.amount === "number" && Number.isFinite(f.amount));
  const actualExpenseEffective: OperationDeckSourceStatus =
    actualExpenseResolved === "READY" && !actualExpenseAmountsValid ? "ERROR" : actualExpenseResolved;
  const actualExpenseUnavailable: UnavailableSourceStatus | null =
    actualExpenseEffective === "READY" ? null : actualExpenseEffective;
  const uyapQueriesResolved = resolveSourceStatus(uyapQueriesSource);
  const uyapQueriesEffective: OperationDeckSourceStatus =
    uyapQueriesResolved === "READY" && !Array.isArray(uyapQueries) ? "ERROR" : uyapQueriesResolved;
  const uyapQueriesUnavailable: UnavailableSourceStatus | null =
    uyapQueriesEffective === "READY" ? null : uyapQueriesEffective;
  const relatedCasesResolved = resolveSourceStatus(relatedCasesSource);
  const relatedCasesEffective: OperationDeckSourceStatus =
    relatedCasesResolved === "READY" && !Array.isArray(relatedCases) ? "ERROR" : relatedCasesResolved;
  const relatedCasesUnavailable: UnavailableSourceStatus | null =
    relatedCasesEffective === "READY" ? null : relatedCasesEffective;
  const actualExpenseReady = actualExpenseUnavailable === null;
  const uyapQueriesReady = uyapQueriesUnavailable === null;
  const relatedCasesReady = relatedCasesUnavailable === null;
  const clientBalanceResolved = resolveSourceStatus(clientBalanceSource);
  const clientBalanceValue =
    clientBalanceResolved === "READY" && typeof clientBalance === "number" && Number.isFinite(clientBalance)
      ? (Object.is(clientBalance, -0) ? 0 : clientBalance) // -0 "−0 ₺" diye yazılmaz
      : null;
  // Değer yazılamadığında gösterilecek durum. READY denmiş ama geçerli sayı gelmemişse sıfır YAZILMAZ: "okunamadı".
  const clientBalanceUnavailable: UnavailableSourceStatus =
    clientBalanceResolved === "READY" ? "ERROR" : clientBalanceResolved;
  // Listeler yalnız kaynak READY ve değer gerçekten dizi iken okunur (aksi halde yukarıda "okunamadı" olur).
  const uyapQueryList: UyapQuery[] = uyapQueriesReady ? (uyapQueries as UyapQuery[]) : [];
  const relatedCaseList: RelatedCase[] = relatedCasesReady ? (relatedCases as RelatedCase[]) : [];
  const pendingQueries = uyapQueryList.filter(q => q.status === "BEKLIYOR").length;
  const pendingRequests = muvekkilTalepleri.filter(r => r.status === "BEKLIYOR").length;
  // "Son İşlemler": tahsilatlar ve — yalnız kaynağı READY ise — yapılan masraf satırları (masraf talepleri ayrı bölümde).
  const recentFinanceItems = financeItems.filter(
    f => f.type === "TAHSILAT" || (f.type === "MASRAF_YAPILAN" && actualExpenseReady),
  );

  // Finans kartı: tahsilat toplamları ve para birimleri. Para birimi null ise o toplam birden fazla para birimindedir
  // ve YAZILMAZ (REC-ALLOC-008: farklı para birimleri tek sayıda toplanmaz, tutar çevrilmez).
  const collectionTotals = splitCollectionFinanceTotals(financeItems);
  const collectionTotalCurrencies = collectionFinanceTotalCurrencies(financeItems, caseCurrency);
  const collectionTotalsMixed =
    !collectionTotalCurrencies.allocated || (collectionTotals.heldCount > 0 && !collectionTotalCurrencies.held);

  // Bağlı kaynaklar (tahsilat, masraf talebi): okunmamış / okunamamış kaynak sıfır ya da "kayıt yok" DEĞİLDİR. Tutar ve
  // satırlar yalnız veri varken yazılır; son başarılı veri ekranda kalıyorsa yenileme durumu yanında yazılır.
  const collectionsView = resolveFinanceSourceView(collectionsSource);
  const expenseRequestsView = resolveFinanceSourceView(expenseRequestsSource);
  const expenseRequestItems = expenseRequestsView.hasData ? financeItems.filter(f => f.type === "MASRAF_TALEP") : [];
  const expenseRequestTotals = expenseCardTotals(expenseRequestItems, confirmedExpenseCancellations.caseId === caseId ? confirmedExpenseCancellations.ids : []);
  // D4: masraf dağıtım uygunluğu durumu ve kararı. Durum yalnız Finans sekmesi açıkken ve bölümde talep varken okunur
  // (GET /expense-requests/by-case/:caseId); bölümün satır kaynağı (three-view) bu alanı taşımaz. Sekme her açıldığında
  // durum yeniden okunur.
  const expenseDistributionDecisions = useExpenseDistributionDecisions(
    caseId,
    caseId && activePanel === "finance" ? expenseRequestItems.map(item => item.id).join(",") : "",
  );
  const shownRecentFinanceItems = collectionsView.hasData
    ? recentFinanceItems
    : recentFinanceItems.filter(f => f.type !== "TAHSILAT");

  // Group tasks by category
  const nextMove = tasks.find(t => t.category === "SONRAKI_HAMLE" && t.status === "BEKLIYOR");
  const timeBoundTasks = tasks.filter(t => t.category === "SURE_BAGLI" && t.status === "BEKLIYOR");
  const riskTasks = tasks.filter(t => t.category === "RISK" && t.status === "BEKLIYOR");

  return (
    <div className="border-t border-slate-200 bg-white">
      {/* Panel Headers - Horizontal Tab Bar */}
      <div className="flex items-center gap-1 px-3 py-2 bg-slate-50 border-b overflow-x-auto">
        {panels.map((panel) => {
          const Icon = panel.icon;
          const isActive = activePanel === panel.id;
          const count = panel.id === "tasks" ? pendingTasks : 
                        panel.id === "uyap" ? pendingQueries :
                        panel.id === "related" ? relatedCaseList.length :
                        panel.id === "icra-notes" ? icraNotlar.length :
                        panel.id === "client-requests" ? muvekkilTalepleri.length :
                        panel.id === "accounting" ? muhasebeKayitlari.length : 0;
          const hasUrgent = (panel.id === "tasks" && highPriorityTasks > 0) || 
                           (panel.id === "client-requests" && pendingRequests > 0);

          return (
            <button
              key={panel.id}
              onClick={() => togglePanel(panel.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-all whitespace-nowrap ${
                isActive 
                  ? `${panel.bg} ${panel.color} shadow-sm ring-1 ring-inset ring-current/20` 
                  : "text-slate-500 hover:bg-white hover:text-slate-700"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{panel.label}</span>
              {count > 0 && (
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${
                  hasUrgent ? "bg-red-500 text-white" : isActive ? "bg-white/80" : "bg-slate-200"
                }`}>
                  {count}
                </span>
              )}
              <ChevronDown className={`w-3 h-3 transition-transform ${isActive ? "rotate-180" : ""}`} />
            </button>
          );
        })}

        {/* Chat Button - Always visible, opens drawer */}
        <button
          onClick={onOpenChat}
          className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-indigo-600 hover:bg-indigo-50 transition-colors"
        >
          <MessageSquare className="w-3.5 h-3.5" />
          <span>Müvekkil Chat</span>
        </button>
      </div>


      {/* Panel Content */}
      {activePanel && (
        <div className="animate-in slide-in-from-top-2 duration-200">
          {/* ═══════════════════════════════════════════════════════════════════
              YAPILACAKLAR PANELİ - EN KRİTİK
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "tasks" && (
            <div className="p-4 space-y-4">
              {/* Bir Sonraki Hamle */}
              {nextMove && (
                <div className="p-3 rounded-lg bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-200">
                  <div className="flex items-center gap-2 mb-2">
                    <Zap className="w-4 h-4 text-amber-600" />
                    <span className="text-xs font-semibold text-amber-700 uppercase tracking-wide">Bir Sonraki Hamle</span>
                    <span className={`ml-auto px-2 py-0.5 rounded text-[10px] font-medium ${
                      nextMove.source === "SISTEM" ? "bg-blue-100 text-blue-700" : "bg-slate-100 text-slate-600"
                    }`}>
                      {nextMove.source === "SISTEM" ? "Sistem Önerisi" : "Manuel"}
                    </span>
                  </div>
                  <p className="text-sm font-medium text-slate-800">{nextMove.title}</p>
                  {nextMove.basis && (
                    <p className="text-xs text-slate-500 mt-1 flex items-center gap-1">
                      <Tag className="w-3 h-3" /> {nextMove.basis}
                    </p>
                  )}
                  <div className="flex gap-2 mt-3">
                    <button
                      onClick={() => onTaskAction?.(nextMove.id, "complete")}
                      className="flex items-center gap-1 px-3 py-1.5 bg-emerald-600 text-white rounded text-xs font-medium hover:bg-emerald-700"
                    >
                      <Check className="w-3 h-3" /> Yapıldı
                    </button>
                    <button
                      onClick={() => onTaskAction?.(nextMove.id, "cancel")}
                      className="flex items-center gap-1 px-3 py-1.5 bg-slate-200 text-slate-700 rounded text-xs font-medium hover:bg-slate-300"
                    >
                      <X className="w-3 h-3" /> İptal
                    </button>
                  </div>
                </div>
              )}

              {/* Süreye Bağlı İşler */}
              {timeBoundTasks.length > 0 && (
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <Clock className="w-4 h-4 text-blue-600" />
                    <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Süreye Bağlı İşler</span>
                  </div>
                  <div className="space-y-2">
                    {timeBoundTasks.map(task => (
                      <div key={task.id} className="flex items-center justify-between p-2 rounded border border-slate-200 bg-white">
                        <div>
                          <p className="text-sm text-slate-700">{task.title}</p>
                          {task.taskType === CASE_TASK_DECK_TYPE && task.assigneeLabel && (
                            <p className="mt-0.5 flex items-center gap-1 text-xs text-slate-500">
                              <User aria-hidden="true" className="h-3 w-3" /> {task.assigneeLabel}
                            </p>
                          )}
                          {task.dueDate && (
                            <p className="text-xs text-slate-400 flex items-center gap-1 mt-0.5">
                              <Calendar className="w-3 h-3" /> {formatDate(task.dueDate)}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${priorityColors[task.priority || "LOW"]}`}>
                            {task.priorityLabel ?? (task.priority === "HIGH" ? "Acil" : task.priority === "MEDIUM" ? "Normal" : "Düşük")}
                          </span>
                          {/* "Zaten aldık" butonu - sadece adres talebi görevleri için */}
                          {(task.basis === 'CLIENT_REQUEST_DEBTOR_ADDRESSES' || task.taskType === 'CLIENT_REQUEST_DEBTOR_ADDRESSES') && onConfirmReceived && (
                            <button 
                              onClick={() => onConfirmReceived(task.id)} 
                              className="px-2 py-1 text-[10px] bg-purple-100 text-purple-700 rounded hover:bg-purple-200"
                              title="Adresler zaten alındı"
                            >
                              Zaten aldık
                            </button>
                          )}
                          {isDerivedExpenseTask(task) || task.passiveText ? (
                            <span
                              data-testid="task-passive-action"
                              title={task.passiveText ?? DERIVED_TASK_PASSIVE_TEXT}
                              className="flex items-center gap-1 text-[10px] text-slate-400 cursor-default"
                            >
                              <Check aria-hidden="true" className="w-4 h-4 text-slate-300" />
                              {task.passiveText ?? DERIVED_TASK_PASSIVE_TEXT}
                            </span>
                          ) : (
                            <button
                              onClick={() => onTaskAction?.(task.id, "complete")}
                              aria-label={`Görevi tamamla: ${task.title}`}
                              title="Görevi tamamla"
                              className="p-1 hover:bg-emerald-100 rounded"
                            >
                              <Check aria-hidden="true" className="w-4 h-4 text-emerald-600" />
                            </button>
                          )}
                          {task.taskType === CASE_TASK_DECK_TYPE && task.canCancel && onTaskAction && (
                            <button
                              type="button"
                              onClick={() => onTaskAction(task.id, "cancel")}
                              aria-label={`Görevi iptal et: ${task.title}`}
                              title="Görevi iptal et"
                              className="rounded p-1 hover:bg-red-100"
                            >
                              <X aria-hidden="true" className="h-4 w-4 text-red-600" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Risk Uyarıları */}
              {riskTasks.length > 0 && (
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <AlertTriangle className="w-4 h-4 text-red-600" />
                    <span className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Risk Uyarıları</span>
                  </div>
                  <div className="space-y-2">
                    {riskTasks.map(task => (
                      <div key={task.id} className="flex items-center justify-between p-2 rounded border border-red-200 bg-red-50">
                        <div>
                          <p className="text-sm text-red-800 font-medium">{task.title}</p>
                          {task.basis && <p className="text-xs text-red-600 mt-0.5">{task.basis}</p>}
                        </div>
                        <ArrowRight className="w-4 h-4 text-red-400" />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Boş durum */}
              {!caseTasksUnavailable && tasks.filter(t => t.status === "BEKLIYOR").length === 0 && (
                <div className="text-center py-6 text-slate-400">
                  <ListTodo className="w-8 h-8 mx-auto mb-2 opacity-50" />
                  <p className="text-sm">Bekleyen iş yok</p>
                </div>
              )}

              {caseTaskCreateDenied && <p role="note" className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-800">{CASE_TASK_CREATE_DENIED}</p>}

              {/* Görev Ekle */}
              {onAddTask && (
                <button
                  onClick={onAddTask}
                  className="w-full flex items-center justify-center gap-1 py-2 border border-dashed border-slate-300 rounded-lg text-xs text-slate-500 hover:border-slate-400 hover:text-slate-600"
                >
                  <Plus className="w-3 h-3" /> Manuel Görev Ekle
                </button>
              )}

              {/* Adres İş Akışını Başlat */}
              {onTriggerAddressWorkflow && (
                <button
                  onClick={onTriggerAddressWorkflow}
                  disabled={addressWorkflowLoading}
                  className={`w-full flex items-center justify-center gap-1 py-2 bg-purple-50 border border-purple-200 rounded-lg text-xs text-purple-700 font-medium ${
                    addressWorkflowLoading 
                      ? 'opacity-50 cursor-not-allowed' 
                      : 'hover:bg-purple-100 hover:border-purple-300'
                  }`}
                >
                  {addressWorkflowLoading ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin" /> İşleniyor...
                    </>
                  ) : (
                    <>
                      <MapPin className="w-3 h-3" /> Adres İş Akışını Başlat
                    </>
                  )}
                </button>
              )}
            </div>
          )}


          {/* ═══════════════════════════════════════════════════════════════════
              FİNANS PANELİ
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "finance" && (
            <div className="p-4 space-y-4">
              {/* Özet Kartları */}
              <div className="grid grid-cols-4 gap-3">
                {/* Tahsilat: kaynak okunmadan / okunamamışken sayı yazılmaz (okunmamış tahsilat sıfır değildir) */}
                {collectionsView.unavailable !== null ? (
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[10px] text-slate-600 uppercase tracking-wide">Tahsilat</p>
                    <p
                      className="text-xs leading-snug text-slate-500"
                      data-testid="finance-collection-source-unavailable"
                      data-source-status={collectionsView.status}
                    >
                      {UNAVAILABLE_CARD_TEXT[collectionsView.unavailable]}
                    </p>
                  </div>
                ) : (
                /* Tahsilat kaydın kendi para birimiyle yazılır; karma tahsilatta toplam yerine nedeni yazılır */
                <div
                  className="p-3 rounded-lg bg-emerald-50 border border-emerald-200"
                  title={collectionTotalsMixed ? MIXED_COLLECTION_CURRENCY_REASON : undefined}
                >
                  <p className="text-[10px] text-emerald-600 uppercase tracking-wide">
                    Tahsilat
                    {!collectionTotalCurrencies.allocated && <span className="normal-case"> (farklı para birimleri)</span>}
                  </p>
                  {collectionTotalCurrencies.allocated ? (
                    <p className="text-lg font-bold text-emerald-700" data-testid="finance-collection-total">
                      {formatCollectionAmount(collectionTotals.allocated, collectionTotalCurrencies.allocated)}
                    </p>
                  ) : (
                    <p className="text-lg font-bold text-slate-500" data-testid="finance-collection-total-unavailable">
                      gösterilemez
                    </p>
                  )}
                  {collectionTotals.heldCount > 0 && (collectionTotalCurrencies.held ? (
                    <p className="text-[9px] text-amber-700" data-testid="finance-collection-held">
                      Mahsubu bekleyen: {formatCollectionAmount(collectionTotals.held, collectionTotalCurrencies.held)} (borçtan düşülmedi)
                    </p>
                  ) : (
                    <p className="text-[9px] text-amber-700" data-testid="finance-collection-held">
                      Mahsubu bekleyen (farklı para birimleri): gösterilemez (borçtan düşülmedi)
                    </p>
                  ))}
                  {/* Son başarılı veri ekrandaysa güncel / hatasızmış gibi sunulmaz */}
                  <FinanceSourceRefreshNote view={collectionsView} testId="finance-collection-refresh" />
                </div>
                )}
                {/* Yapılan masraf: kaynak READY değilken sayı yazılmaz (bağlanmamış alan sıfır değildir) */}
                {financeCardsContext ? <CaseFinanceCard kind="actual" context={financeCardsContext} /> : actualExpenseUnavailable === null ? (
                  <div className="p-3 rounded-lg bg-red-50 border border-red-200">
                    <p className="text-[10px] text-red-600 uppercase tracking-wide">Yapılan Masraf</p>
                    <p className="text-lg font-bold text-red-700" data-testid="finance-actual-expense-total">
                      {formatTL(financeItems.filter(f => f.type === "MASRAF_YAPILAN").reduce((s, f) => s + f.amount, 0))}
                    </p>
                  </div>
                ) : (
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[10px] text-slate-600 uppercase tracking-wide">Yapılan Masraf</p>
                    <p
                      className="text-xs leading-snug text-slate-500"
                      data-testid="finance-actual-expense-unavailable"
                      data-source-status={actualExpenseUnavailable}
                    >
                      {UNAVAILABLE_CARD_TEXT[actualExpenseUnavailable]}
                    </p>
                  </div>
                )}
                {/* Masraf talebi: kaynak okunmadan / okunamamışken sayı yazılmaz (okunmamış masraf talebi sıfır değildir) */}
                {expenseRequestsView.unavailable !== null ? (
                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <p className="text-[10px] text-slate-600 uppercase tracking-wide">Masraf Talebi</p>
                    <p
                      className="text-xs leading-snug text-slate-500"
                      data-testid="finance-expense-request-source-unavailable"
                      data-source-status={expenseRequestsView.status}
                    >
                      {UNAVAILABLE_CARD_TEXT[expenseRequestsView.unavailable]}
                    </p>
                  </div>
                ) : (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200">
                  <p className="text-[10px] text-amber-600 uppercase tracking-wide">Masraf Talebi</p>
                  {/* Toplam para birimi başına ayrı yazılır; iptal edilmiş talep toplama girmez (F07 R03 PR-5). */}
                  {expenseRequestTotals.length <= 1 ? (
                    <p className="text-lg font-bold text-amber-700" data-testid="finance-expense-request-total">
                      {formatExpenseAmount(expenseRequestTotals[0]?.total ?? 0, expenseRequestTotals[0]?.currency)}
                    </p>
                  ) : (
                    <div className="font-bold text-amber-700" data-testid="finance-expense-request-total">
                      {expenseRequestTotals.map(line => <p key={line.currency} className="text-sm">{formatExpenseAmount(line.total, line.currency)}</p>)}
                    </div>
                  )}
                  <p className="text-[9px] text-amber-500" data-testid="finance-expense-request-paid">
                    Ödenen: {expenseRequestTotals.length === 0 ? formatTL(0) : expenseRequestTotals.map(line => formatExpenseAmount(line.paid, line.currency)).join(" · ")}
                  </p>
                  <FinanceSourceRefreshNote view={expenseRequestsView} testId="finance-expense-request-refresh" />
                </div>
                )}
                {/* Müvekkil bakiyesi: kaynak READY değilken sayı ve olumlu / olumsuz renk yazılmaz */}
                {financeCardsContext ? <CaseFinanceCard kind="payable" context={financeCardsContext} /> : <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <p className="text-[10px] text-slate-600 uppercase tracking-wide">Müvekkil Bakiye</p>
                  {clientBalanceValue !== null ? (
                    <p
                      className={`text-lg font-bold ${clientBalanceValue >= 0 ? "text-emerald-700" : "text-red-700"}`}
                      data-testid="finance-client-balance"
                    >
                      {formatTL(clientBalanceValue)}
                    </p>
                  ) : (
                    <p
                      className="text-xs leading-snug text-slate-500"
                      data-testid="finance-client-balance-unavailable"
                      data-source-status={clientBalanceUnavailable}
                    >
                      {UNAVAILABLE_CARD_TEXT[clientBalanceUnavailable]}
                    </p>
                  )}
                </div>}
              </div>

              {/* F06: oluşmamış otomatik masraf setleri ve nedeni (sunucu kararı); hedef seçilerek buradan oluşturulur */}
              {caseId && <AutomaticExpenseSetNotice caseId={caseId} onCreated={onRetryExpenseRequests} />}

              {/* Masraf Talepleri (Expense Requests): kaynak okunmadıkça bölüm "talep yok" gibi gizlenmez, durumu yazılır */}
              {(expenseRequestItems.length > 0 || expenseRequestsView.status !== "READY") && (
                <div>
                  <p className="text-xs font-semibold text-slate-600 uppercase tracking-wide mb-2">Masraf Talepleri</p>
                  {/* F02-B görünürlük: masraf listesine UYGULANAN kapsam (GET /office/view-scope); başlığın KARDEŞİ — bölüm DOM yapısı değişmez */}
                  <ViewScopeBadge area="expenses" className="mb-2" />
                  <ClientFinanceScopeNote className="mb-2" />
                  {expenseRequestItems.length > 0 && (
                  <div className="space-y-2 max-h-[360px] overflow-y-auto">
                    {expenseRequestItems.map(item => {
                      const rowStatus = confirmedExpenseCancellations.caseId === caseId && confirmedExpenseCancellations.ids.includes(item.id) ? 'CANCELLED' : item.status;
                      return <ExpenseRequestRow key={`${caseId}:${item.id}`} item={item} status={rowStatus}>
                        {/* D4: dağıtım uygunluğu durumu ve kararı (ödeme / müvekkile gönderim / finalize DEĞİL) */}
                        {caseId && (
                          <ExpenseDistributionDecisionRow expenseId={item.id} decisions={expenseDistributionDecisions} />
                        )}
                        {caseId && <ExpenseSendAction expenseId={item.id} status={rowStatus} lastSendUncertain={item.lastEmailAttempt?.result === 'UNCERTAIN'} onSent={onRetryExpenseRequests} />}
                        {caseId && canCancelExpenseRequests && <ExpenseOverdueAction expenseId={item.id} status={rowStatus} pastDue={item.pastDue} hasSendEvidence={item.hasSendEvidence} onMarked={onRetryExpenseRequests} />}
                        {caseId && financeCardsContext && rowStatus !== 'RECEIVED' && <ExpensePaymentAction expenseId={item.id} caseId={caseId} status={rowStatus ?? ''} onRecorded={onRetryExpenseRequests} />}
                        {caseId && item.hasPaymentHistory === true && <ExpensePaymentReversalAction expenseId={item.id} caseId={caseId} onReversed={onRetryExpenseRequests} />}
                        {caseId && canCancelExpenseRequests && <ExpenseCancelAction expenseId={item.id} status={rowStatus}
                          paidAmount={item.paidAmount} hasPaymentHistory={item.hasPaymentHistory} cancelBlock={item.cancelBlock} onCancelled={() => {
                            setConfirmedExpenseCancellations(previous => ({ caseId, ids: previous.caseId === caseId ? [...new Set([...previous.ids, item.id])] : [item.id] }));
                            onRetryExpenseRequests?.();
                          }} />}
                      </ExpenseRequestRow>;
                    })}
                  </div>
                  )}
                  <FinanceSourceListNotice
                    source="expenseRequests"
                    view={expenseRequestsView}
                    onRetry={onRetryExpenseRequests}
                    testId="finance-expense-requests-notice"
                    retryTestId="finance-expense-requests-retry"
                  />
                </div>
              )}

              {/* Son İşlemler (Tahsilatlar) */}
              <div>
                <p className="text-xs font-semibold text-slate-600 uppercase tracking-wide mb-2">Son İşlemler</p>
                <div className="space-y-1 max-h-[200px] overflow-y-auto">
                  {shownRecentFinanceItems.slice(0, 10).map(item => (
                    <div key={item.id} className="flex items-center justify-between py-2 px-3 rounded bg-slate-50 text-sm">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${
                          item.type === "TAHSILAT" ? "bg-emerald-500" : "bg-red-500"
                        }`} />
                        <span className="text-slate-700">{item.description || item.type}</span>
                        {item.type === "TAHSILAT" && item.allocationHeld && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                            mahsubu bekliyor
                          </span>
                        )}
                      </div>
                      <div className="text-right">
                        <span className={`font-medium ${
                          item.type === "TAHSILAT" ? (item.allocationHeld ? "text-amber-700" : "text-emerald-600") : "text-red-600"
                        }`}>
                          {item.type === "TAHSILAT" ? (item.allocationHeld ? "" : "+") : "-"}{item.type === "TAHSILAT" ? formatCollectionAmount(item.amount, item.currency) : formatTL(item.amount)}
                        </span>
                        <p className="text-[10px] text-slate-400">{formatDate(item.date)}</p>
                      </div>
                    </div>
                  ))}
                  {/* Masraf hareketleri bağlı değilken boş liste yalnız tahsilat için konuşur ("işlem yok" denmez).
                      Tahsilatlar okunmamış / okunamamışken "tahsilat yok" da denmez: durumu aşağıda yazılır. */}
                  {shownRecentFinanceItems.length === 0 && collectionsView.hasData && (
                    <p className="text-center py-4 text-slate-400 text-sm">
                      {actualExpenseReady ? "Henüz işlem yok" : "Henüz tahsilat yok"}
                    </p>
                  )}
                </div>
                <FinanceSourceListNotice
                  source="collections"
                  view={collectionsView}
                  onRetry={onRetryCollections}
                  testId="finance-recent-collections-notice"
                  retryTestId="finance-collections-retry"
                />
                {actualExpenseUnavailable !== null && (
                  <p
                    className="mt-2 text-[11px] leading-snug text-slate-500"
                    data-testid="finance-recent-actual-expense-unavailable"
                    data-source-status={actualExpenseUnavailable}
                  >
                    {UNAVAILABLE_ACTUAL_EXPENSE_ROWS_TEXT[actualExpenseUnavailable]}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════════
              UYAP SORGULAMA PANELİ
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "uyap" && (
            <div className="p-4 space-y-4">
              {/* Hızlı Sorgu: yalnız sorguyu başlatan bir işleyici bağlıysa çizilir — işlem yapmayan düğme gösterilmez */}
              {onRunQuery && (
              <div>
                <p className="text-xs font-semibold text-slate-600 uppercase tracking-wide mb-2">Hızlı Sorgu</p>
                <div className="flex flex-wrap gap-2">
                  {["SGK", "TAPU", "ARAC", "BANKA", "MERNIS"].map(type => (
                    <button
                      key={type}
                      onClick={() => onRunQuery(type)}
                      className="px-3 py-1.5 rounded border border-blue-200 bg-blue-50 text-blue-700 text-xs font-medium hover:bg-blue-100"
                    >
                      {queryTypeLabels[type] || type}
                    </button>
                  ))}
                </div>
              </div>
              )}

              {/* Sorgu Geçmişi: kayıtlar okunmadıkça "sorgu yapılmamış" denmez */}
              <div>
                <p className="text-xs font-semibold text-slate-600 uppercase tracking-wide mb-2">Sorgu Geçmişi</p>
                {uyapQueriesUnavailable !== null ? (
                  <div
                    className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-3 text-center"
                    data-testid="uyap-queries-unavailable"
                    data-source-status={uyapQueriesUnavailable}
                  >
                    <p className="text-sm text-slate-600">{UNAVAILABLE_UYAP_QUERIES_TEXT[uyapQueriesUnavailable].main}</p>
                    {UNAVAILABLE_UYAP_QUERIES_TEXT[uyapQueriesUnavailable].note && (
                      <p className="mt-1 text-[11px] text-slate-500">{UNAVAILABLE_UYAP_QUERIES_TEXT[uyapQueriesUnavailable].note}</p>
                    )}
                  </div>
                ) : (
                <div className="space-y-2 max-h-[200px] overflow-y-auto">
                  {uyapQueryList.map(query => (
                    <div key={query.id} className="flex items-center justify-between p-2 rounded border border-slate-200 bg-white">
                      <div>
                        <p className="text-sm text-slate-700">{queryTypeLabels[query.queryType] || query.queryType}</p>
                        <p className="text-[10px] text-slate-400">{formatDateTime(query.createdAt)}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${statusColors[query.status]}`}>
                          {query.status === "TAMAMLANDI" ? "Tamamlandı" : query.status === "BEKLIYOR" ? "Bekliyor" : "Hata"}
                        </span>
                        {query.canRepeat && onRunQuery && (
                          <button
                            onClick={() => onRunQuery(query.queryType)}
                            className="p-1 hover:bg-slate-100 rounded"
                            title="Tekrar Sorgula"
                          >
                            <ArrowRight className="w-3 h-3 text-slate-400" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {uyapQueryList.length === 0 && (
                    <p className="text-center py-4 text-slate-400 text-sm">Henüz sorgu yapılmamış</p>
                  )}
                </div>
                )}
              </div>
            </div>
          )}


          {/* ═══════════════════════════════════════════════════════════════════
              İLİŞKİLİ DAVALAR PANELİ
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "related" && (
            <div className="p-4">
              {/* İlişkili dosyalar okunmadıkça "ilişkili dosya yok" denmez */}
              {relatedCasesUnavailable !== null ? (
                <div
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-4 text-center"
                  data-testid="related-cases-unavailable"
                  data-source-status={relatedCasesUnavailable}
                >
                  <p className="text-sm text-slate-600">{UNAVAILABLE_RELATED_CASES_TEXT[relatedCasesUnavailable].main}</p>
                  {UNAVAILABLE_RELATED_CASES_TEXT[relatedCasesUnavailable].note && (
                    <p className="mt-1 text-[11px] text-slate-500">{UNAVAILABLE_RELATED_CASES_TEXT[relatedCasesUnavailable].note}</p>
                  )}
                </div>
              ) : (
              <div className="space-y-2 max-h-[250px] overflow-y-auto">
                {relatedCaseList.map(rc => (
                  <a
                    key={rc.id}
                    href={`/cases/${rc.id}`}
                    className="flex items-center justify-between p-3 rounded-lg border border-slate-200 bg-white hover:border-purple-300 hover:bg-purple-50/50 transition-colors"
                  >
                    <div>
                      <p className="text-sm font-medium text-slate-800">{rc.fileNumber}</p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {rc.type} • {relationLabels[rc.relation]}
                      </p>
                      {rc.debtorName && (
                        <p className="text-[10px] text-slate-400 mt-0.5">{rc.debtorName}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                        rc.status === "DERDEST" ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-600"
                      }`}>
                        {rc.status}
                      </span>
                      <ExternalLink className="w-4 h-4 text-slate-400" />
                    </div>
                  </a>
                ))}
                {relatedCaseList.length === 0 && (
                  <div className="text-center py-6 text-slate-400">
                    <FolderOpen className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm">İlişkili dosya yok</p>
                  </div>
                )}
              </div>
              )}
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════════
              İCRA NOTLARI PANELİ (İç - Hukuki Strateji)
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "icra-notes" && (
            <div className="p-4">
              <div className="mb-3 p-2 bg-slate-100 rounded-lg">
                <p className="text-[10px] text-slate-500 uppercase tracking-wide flex items-center gap-1">
                  <Scale className="w-3 h-3" />
                  Hukuki strateji ve değerlendirme notları • Müvekkile görünmez
                </p>
              </div>
              <div className="space-y-2 max-h-[250px] overflow-y-auto">
                {icraNotlar.map(note => (
                  <div key={note.id} className="p-3 rounded-lg border border-slate-200 bg-white">
                    <div className="flex items-center gap-2 mb-1">
                      <User className="w-3 h-3 text-slate-400" />
                      <span className="text-xs text-slate-500">{note.createdBy?.name || "Avukat"}</span>
                      <span className="text-[10px] text-slate-400">{formatDateTime(note.createdAt)}</span>
                      {note.isEdited && (
                        <span className="text-[10px] text-amber-500 italic">düzenlendi</span>
                      )}
                    </div>
                    <p className="text-sm text-slate-700 whitespace-pre-wrap">{note.content}</p>
                  </div>
                ))}
                {icraNotlar.length === 0 && (
                  <div className="text-center py-6 text-slate-400">
                    <Scale className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm">Henüz icra notu eklenmemiş</p>
                  </div>
                )}
              </div>

              {/* İcra Notu Ekle */}
              {onAddIcraNote && (
                <button
                  onClick={onAddIcraNote}
                  className="w-full mt-3 flex items-center justify-center gap-1 py-2 border border-dashed border-slate-300 rounded-lg text-xs text-slate-500 hover:border-slate-400 hover:text-slate-600"
                >
                  <Plus className="w-3 h-3" /> İcra Notu Ekle
                </button>
              )}
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════════
              MÜVEKKİL TALEPLERİ PANELİ
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "client-requests" && (
            <div className="p-4">
              <div className="mb-3 p-2 bg-indigo-50 rounded-lg">
                <p className="text-[10px] text-indigo-600 uppercase tracking-wide flex items-center gap-1">
                  <Users className="w-3 h-3" />
                  Müvekkil iletişimi ve talepler • Müvekkil portalında görünür
                </p>
              </div>

              {/* Hızlı Talep Butonları */}
              {onAddClientRequest && (
                <div className="flex flex-wrap gap-2 mb-3">
                  <button
                    onClick={() => onAddClientRequest("MASRAF_TALEBI")}
                    className="flex items-center gap-1 px-2 py-1 bg-amber-50 border border-amber-200 rounded text-xs text-amber-700 hover:bg-amber-100"
                  >
                    <DollarSign className="w-3 h-3" /> Masraf Talebi
                  </button>
                  <button
                    onClick={() => onAddClientRequest("EVRAK_TALEBI")}
                    className="flex items-center gap-1 px-2 py-1 bg-blue-50 border border-blue-200 rounded text-xs text-blue-700 hover:bg-blue-100"
                  >
                    <FileCheck className="w-3 h-3" /> Evrak Talebi
                  </button>
                  <button
                    onClick={() => onAddClientRequest("BILGILENDIRME")}
                    className="flex items-center gap-1 px-2 py-1 bg-slate-50 border border-slate-200 rounded text-xs text-slate-700 hover:bg-slate-100"
                  >
                    <Send className="w-3 h-3" /> Bilgilendirme
                  </button>
                </div>
              )}

              <div className="space-y-2 max-h-[200px] overflow-y-auto">
                {muvekkilTalepleri.map(request => (
                  <div key={request.id} className={`p-3 rounded-lg border ${
                    request.status === "BEKLIYOR" 
                      ? "border-amber-200 bg-amber-50/50" 
                      : request.status === "TAMAMLANDI"
                        ? "border-emerald-200 bg-emerald-50/50"
                        : "border-slate-200 bg-slate-50"
                  }`}>
                    <div className="flex items-center gap-2 mb-1">
                      {request.type === "MASRAF_TALEBI" && <DollarSign className="w-3 h-3 text-amber-600" />}
                      {request.type === "EVRAK_TALEBI" && <FileCheck className="w-3 h-3 text-blue-600" />}
                      {request.type === "BILGILENDIRME" && <Send className="w-3 h-3 text-slate-600" />}
                      {request.type === "ONAY_BEKLEYEN" && <HourglassIcon className="w-3 h-3 text-purple-600" />}
                      <span className="text-xs font-medium text-slate-700">
                        {request.type === "MASRAF_TALEBI" ? "Masraf Talebi" :
                         request.type === "EVRAK_TALEBI" ? "Evrak Talebi" :
                         request.type === "BILGILENDIRME" ? "Bilgilendirme" : "Onay Bekleyen"}
                      </span>
                      <span className="text-[10px] text-slate-400">{formatDateTime(request.createdAt)}</span>
                      <span className={`ml-auto px-1.5 py-0.5 rounded text-[10px] font-medium ${
                        request.status === "BEKLIYOR" ? "bg-amber-100 text-amber-700" :
                        request.status === "TAMAMLANDI" ? "bg-emerald-100 text-emerald-700" :
                        "bg-slate-100 text-slate-500"
                      }`}>
                        {request.status === "BEKLIYOR" ? "Bekliyor" : 
                         request.status === "TAMAMLANDI" ? "Tamamlandı" : "İptal"}
                      </span>
                    </div>
                    <p className="text-sm text-slate-700">{request.content}</p>
                    {request.amount && (
                      <p className="text-sm font-semibold text-amber-700 mt-1">
                        {request.amount.toLocaleString("tr-TR")} ₺
                      </p>
                    )}
                    {request.status === "BEKLIYOR" && onCompleteRequest && (
                      <button
                        onClick={() => onCompleteRequest(request.id)}
                        className="mt-2 flex items-center gap-1 px-2 py-1 bg-emerald-100 text-emerald-700 rounded text-xs hover:bg-emerald-200"
                      >
                        <Check className="w-3 h-3" /> Tamamlandı
                      </button>
                    )}
                  </div>
                ))}
                {muvekkilTalepleri.length === 0 && (
                  <div className="text-center py-6 text-slate-400">
                    <Users className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm">Henüz talep yok</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════════
              DAĞITIM & MUTABAKAT PANELİ
          ═══════════════════════════════════════════════════════════════════ */}
          {activePanel === "accounting" && (
            <div className="p-4">
              <div className="mb-3 p-2 bg-teal-50 rounded-lg">
                <p className="text-[10px] text-teal-600 uppercase tracking-wide flex items-center gap-1">
                  <Wallet className="w-3 h-3" />
                  Tahsilat dağıtım kayıtları
                </p>
                <p className="mt-1 text-[11px] text-teal-700">Tahsilatların müvekkil payı, ücret/masraf mahsubu ve payout öncesi dağıtım durumunu gösterir.</p>
              </div>

              {/* S8-B FAZ-2 — Ücret Sözleşmesi kartı (her uygun caseClient için bir kart; genelde tek). */}
              {eligibleDispositionClients.length > 0 && onFetchActiveFeeAgreement && (
                <div className="mb-4 space-y-2">
                  {eligibleDispositionClients.map((client) => {
                    const agreement = feeAgreementsByCaseClientId[client.id];
                    const isLoading = feeAgreementLoadingId === client.id && agreement === undefined;
                    const isFormOpen = feeAgreementFormFor === client.id;
                    const isActive = Boolean(agreement && agreement.status === "ACTIVE");
                    const isTerminating = isActive && feeAgreementTerminatingId === agreement!.id;

                    return (
                      <div key={client.id} className="rounded-lg border border-indigo-100 bg-indigo-50/40 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <p className="text-[10px] font-semibold uppercase tracking-wide text-indigo-600">
                              Ücret Sözleşmesi{eligibleDispositionClients.length > 1 ? ` — ${client.name}` : ""}
                            </p>
                            {isLoading && <p className="mt-1 text-xs text-slate-400">Yükleniyor…</p>}
                            {!isLoading && isActive && agreement && (
                              <p className="mt-1 text-sm font-medium text-slate-700">{feeAgreementSummaryLabel(agreement)}</p>
                            )}
                            {!isLoading && !isActive && (
                              <p className="mt-1 text-sm text-slate-500">Aktif ücret sözleşmesi yok.</p>
                            )}
                          </div>
                          {!isLoading && !isFormOpen && (
                            <div className="flex shrink-0 gap-2">
                              {isActive && agreement ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => openEditFeeAgreementForm(client.id, agreement)}
                                    className="rounded-md border border-indigo-200 bg-white px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                                  >
                                    Düzenle
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleTerminateFeeAgreement(client.id, agreement)}
                                    disabled={isTerminating}
                                    className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
                                  >
                                    {isTerminating && <Loader2 className="h-3 w-3 animate-spin" />}
                                    Sonlandır
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => openCreateFeeAgreementForm(client.id)}
                                  className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-white px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                                >
                                  <Plus className="h-3 w-3" /> Yeni Sözleşme
                                </button>
                              )}
                            </div>
                          )}
                        </div>

                        {isFormOpen && (
                          <div className="mt-3 space-y-2 rounded-md border border-indigo-200 bg-white p-3">
                            <div className="grid gap-2 sm:grid-cols-2">
                              <label className="text-xs font-medium text-slate-600">
                                Ücret türü
                                <select
                                  aria-label="Ücret türü"
                                  value={feeAgreementFeeType}
                                  onChange={(e) => setFeeAgreementFeeType(e.target.value as "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION")}
                                  className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                >
                                  <option value="FLAT_AMOUNT">Sabit tutar</option>
                                  <option value="PERCENTAGE_OF_COLLECTION">Tahsilat yüzdesi</option>
                                </select>
                              </label>
                              {feeAgreementFeeType === "FLAT_AMOUNT" ? (
                                <label className="text-xs font-medium text-slate-600">
                                  Tutar (₺)
                                  <input
                                    aria-label="Ücret tutarı"
                                    type="text"
                                    inputMode="decimal"
                                    value={feeAgreementAmountInput}
                                    onChange={(e) => setFeeAgreementAmountInput(e.target.value)}
                                    placeholder="0.00"
                                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                  />
                                </label>
                              ) : (
                                <label className="text-xs font-medium text-slate-600">
                                  Yüzde (%)
                                  <input
                                    aria-label="Ücret yüzdesi"
                                    type="number"
                                    min="0"
                                    max="100"
                                    step="0.01"
                                    value={feeAgreementPercentInput}
                                    onChange={(e) => setFeeAgreementPercentInput(e.target.value)}
                                    placeholder="0.00"
                                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                  />
                                </label>
                              )}
                            </div>
                            <label className="block text-xs font-medium text-slate-600">
                              Not (opsiyonel)
                              <input
                                aria-label="Sözleşme notu"
                                value={feeAgreementNoteInput}
                                onChange={(e) => setFeeAgreementNoteInput(e.target.value)}
                                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                              />
                            </label>
                            {feeAgreementValidationError && (
                              <p className="flex items-center gap-1 text-xs text-red-600">
                                <AlertTriangle className="h-3 w-3 shrink-0" /> {feeAgreementValidationError}
                              </p>
                            )}
                            {feeAgreementSubmitError && (
                              <p className="flex items-center gap-1 text-xs text-red-600">
                                <AlertTriangle className="h-3 w-3 shrink-0" /> {feeAgreementSubmitError}
                              </p>
                            )}
                            <p className="text-[11px] text-slate-400">
                              Tutar/yüzde geçerliliği ve tek-aktif kuralı backend tarafından kesin doğrulanır.
                            </p>
                            <div className="flex justify-end gap-2">
                              <button
                                type="button"
                                onClick={closeFeeAgreementForm}
                                disabled={feeAgreementSubmitting}
                                className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                Vazgeç
                              </button>
                              <button
                                type="button"
                                onClick={() => submitFeeAgreementForm(client.id)}
                                disabled={feeAgreementSubmitting}
                                className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                {feeAgreementSubmitting && <Loader2 className="h-3 w-3 animate-spin" />}
                                {feeAgreementFormMode === "create" ? "Oluştur" : "Kaydet (yeni versiyon)"}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {postingActionMessage && (
                <div className="mb-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  {postingActionMessage}
                </div>
              )}
              <div className="space-y-2 max-h-[250px] overflow-y-auto">
                {muhasebeKayitlari.map(record => (
                  <div key={record.id} className="p-3 rounded-lg border border-slate-200 bg-white">
                    <div className="flex items-center gap-2 mb-1">
                      <Wallet className="w-3 h-3 text-teal-500" />
                      <span className="text-[10px] text-slate-400">{formatDateTime(record.createdAt)}</span>
                      <span className={`ml-auto px-1.5 py-0.5 rounded text-[10px] font-medium ${accountingTypeColors[record.type]}`}>
                        {accountingTypeLabels[record.type]}
                      </span>
                    </div>
                    <p className="text-sm text-slate-700">{record.description}</p>
                    {/* Dağıtım kaydı tutarı kaydın kendi para birimiyle yazılır; dağıtım bilgisi taşımayan kayıt TL'dir */}
                    {record.amount && (
                      <p className={`text-sm font-semibold mt-1 ${
                        record.type === "ODEME_ALINDI" ? "text-emerald-600" : "text-slate-700"
                      }`}>
                        {record.type === "ODEME_ALINDI" ? "+" : ""}{record.amount.toLocaleString("tr-TR")}{recordCurrencySuffix(record.disposition?.currency)}
                      </p>
                    )}
                    {(() => {
                      const dispId = record.disposition?.id;
                      const st = String(record.disposition?.status || "").toUpperCase();
                      const busy = postingDispositionId === dispId;
                      const amt = Number(record.disposition?.totalAmount ?? record.amount ?? 0);
                      const amtOk = Number.isFinite(amt) && amt > 0;
                      const spin = busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />;
                      // S8-B FAZ-0 — HELD → öner; RECOMMENDED → onayla; APPROVED → kesinleştir; POSTED → dağıtıldı.
                      if (st === "HELD_PENDING_DISTRIBUTION" && record.disposition?.allocationHeld) {
                        return (
                          <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="disposition-allocation-held">
                            <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                              Mahsubu bekliyor — dağıtıma kapalı
                            </span>
                            <span className="text-[11px] text-slate-500">
                              Önce hesabına ödeme yapılan borçlu girilip mahsup tamamlanmalı.
                            </span>
                          </div>
                        );
                      }
                      if (st === "HELD_PENDING_DISTRIBUTION") {
                        return (
                          <div className="mt-2 flex flex-wrap gap-2">
                            <button type="button" onClick={() => handleRecommendShortcut(record)} disabled={busy || !amtOk}
                              className="inline-flex items-center gap-1.5 rounded-md border border-teal-200 bg-teal-50 px-2.5 py-1 text-xs font-medium text-teal-700 hover:bg-teal-100 disabled:cursor-not-allowed disabled:opacity-60">
                              {spin} Dağıtım Öner
                            </button>
                            <button type="button" onClick={() => openDistributionDecisionModal(record)} disabled={busy || !amtOk}
                              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-teal-300 hover:bg-teal-50 disabled:cursor-not-allowed disabled:opacity-60">
                              <ListTodo className="h-3 w-3" /> Dağıtımı Belirle
                            </button>
                          </div>
                        );
                      }
                      if (st === "DISTRIBUTION_RECOMMENDED") {
                        return (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">Öneri — onay bekliyor</span>
                            <button type="button" onClick={() => handleApproveDispositionClick(record)} disabled={busy}
                              className="inline-flex items-center gap-1.5 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-60">
                              {spin} Onayla
                            </button>
                          </div>
                        );
                      }
                      if (st === "DISTRIBUTION_APPROVED") {
                        return (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">Onaylandı</span>
                            <button type="button" onClick={() => handlePostApprovedClick(record)} disabled={busy}
                              className="inline-flex items-center gap-1.5 rounded-md border border-teal-300 bg-teal-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-60">
                              {spin} Kesinleştir (Muhasebeleştir)
                            </button>
                          </div>
                        );
                      }
                      if (st === "POSTED") {
                        return (
                          <div className="mt-2">
                            <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">Dağıtıldı</span>
                          </div>
                        );
                      }
                      return null;
                    })()}                  </div>
                ))}
                {muhasebeKayitlari.length === 0 && (
                  <div className="text-center py-6 text-slate-400">
                    <Wallet className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm">{accountingEmptyMessage}</p>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {distributionModalRecord?.disposition && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4 py-6" role="dialog" aria-modal="true" aria-labelledby="distribution-decision-title">
          <div className="w-full max-w-4xl overflow-hidden rounded-lg bg-white shadow-xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 id="distribution-decision-title" className="text-base font-semibold text-slate-900">Dağıtımı Belirle</h2>
                <p className="mt-1 text-sm text-slate-500">Tahsilat tutarını müvekkil payı, ücret/masraf mahsubu ve diğer dağıtım satırlarına ayırın.</p>
              </div>
              <button
                type="button"
                onClick={closeDistributionDecisionModal}
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                aria-label="Kapat"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[70vh] overflow-y-auto px-5 py-4">
              <div className="mb-4 grid gap-3 rounded-lg border border-teal-100 bg-teal-50 p-3 text-sm text-teal-900 sm:grid-cols-3">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-teal-600">Tahsilat toplamı</p>
                  <p className="mt-1 font-semibold">{formatCents(activeDistributionTargetCents, activeDistributionCurrency)}</p>
                </div>
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-teal-600">Dağıtılan</p>
                  <p className="mt-1 font-semibold">{formatEnteredTotal(activeDistributionLineTotalCents)}</p>
                </div>
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-teal-600">Kalan fark</p>
                  <p className={`mt-1 font-semibold ${activeDistributionDifferenceCents === 0 ? "text-teal-700" : "text-amber-700"}`}>
                    {formatEnteredTotal(activeDistributionDifferenceCents)}
                  </p>
                </div>
              </div>

              {onPrepareDistributionRecommendation && (
                <div className="mb-4 rounded-lg border border-indigo-100 bg-indigo-50/60 p-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
                    <label className="text-xs font-medium text-slate-600">
                      Avukatlık ücreti (opsiyonel)
                      <input
                        aria-label="Avukatlık ücreti"
                        type="text"
                        inputMode="decimal"
                        value={distributionFeeInput}
                        onChange={(event) => setDistributionFeeInput(event.target.value)}
                        placeholder="0.00"
                        className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 sm:w-44"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={handlePrepareRecommendation}
                      disabled={recommendationLoading}
                      className="inline-flex items-center justify-center gap-2 rounded-md border border-indigo-300 bg-white px-3 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {recommendationLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Dağıtım Önerisi Hazırla
                    </button>
                  </div>
                  <p className="mt-2 text-[11px] text-slate-500">
                    Brüt → ücret → müvekkile kalan satırlarını önerir. Satırlar düzenlenebilir; kesinleşmeden önce yetkili onayı gerekir.
                  </p>
                  {recommendationError && (
                    <p className="mt-2 text-xs text-red-600">{recommendationError}</p>
                  )}
                  {recommendationWarnings.length > 0 && (
                    <ul className="mt-2 space-y-1">
                      {recommendationWarnings.map((warning, warnIndex) => (
                        <li key={warnIndex} className="flex items-start gap-1 text-[11px] text-amber-700">
                          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                          <span>{warning}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {recommendationCandidates.length > 0 && (
                    <div className="mt-2 rounded-md border border-slate-200 bg-white p-2">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                        Masraf adayları (yalnız bilgi — otomatik uygulanmaz)
                      </p>
                      <ul className="mt-1 space-y-1">
                        {recommendationCandidates.map((candidate) => (
                          <li
                            key={candidate.expenseRequestId}
                            className="flex items-center justify-between gap-2 text-[11px] text-slate-600"
                          >
                            <span className="truncate">{candidate.expenseRequestId} · {candidate.status}</span>
                            <span className="font-medium text-slate-700">{candidate.remaining}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-3">
                {distributionLines.map((line, index) => {
                  const requiresClientField = lineCarriesCreditor(line.type);

                  return (
                    <div key={line.id} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-slate-600">Satır {index + 1}</span>
                          {line.origin === "FEE_AGREEMENT" && (
                            <span
                              className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-indigo-700"
                              title={line.feeAgreementId ? `Ücret sözleşmesi: ${line.feeAgreementId}` : "Ücret sözleşmesinden hesaplandı"}
                            >
                              Sözleşmeden hesaplandı
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeDistributionLine(line.id)}
                          disabled={distributionLines.length === 1}
                          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-white hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Trash2 className="h-3 w-3" />
                          Satırı Sil
                        </button>
                      </div>

                      <div className="grid gap-3 md:grid-cols-[1.5fr_1fr_1.3fr]">
                        <label className="text-xs font-medium text-slate-600">
                          Bucket
                          <select
                            aria-label="Dağıtım kalemi türü"
                            value={line.type}
                            onChange={(event) => updateDistributionLine(line.id, { type: event.target.value as DispositionPostingLineType })}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
                          >
                            {distributionBucketOptions.map((option) => (
                              <option key={option.type} value={option.type}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="text-xs font-medium text-slate-600">
                          Tutar
                          <input
                            aria-label="Dağıtım tutarı"
                            type="text"
                            inputMode="decimal"
                            value={line.amount}
                            onChange={(event) => updateDistributionLine(line.id, { amount: event.target.value })}
                            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
                          />
                        </label>

                        {requiresClientField ? (
                          <label className="text-xs font-medium text-slate-600">
                            Alacaklı
                            <select
                              aria-label="Alacaklı seçimi"
                              value={line.caseClientId}
                              onChange={(event) => updateDistributionLine(line.id, { caseClientId: event.target.value })}
                              className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
                            >
                              <option value="">Alacaklı seçin</option>
                              {eligibleClientsForDisposition.map((client) => (
                                <option key={client.id} value={client.id}>
                                  {client.name}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : (
                          <div className="rounded-md border border-slate-200 bg-white px-2 py-2 text-xs text-slate-500">
                            <span className="font-medium text-slate-600">Alacaklı</span>
                            <p className="mt-1">Bu bucket için caseClientId gerekmez.</p>
                          </div>
                        )}
                      </div>

                      {isExpenseReimbursementDistributionType(line.type) && (
                        <ReimbursableExpenseSelect
                          caseId={caseId}
                          currency={activeDistributionCurrency}
                          caseClientId={getReimbursementCreditorId(line)}
                          creditorRequired={requiresClientField}
                          value={line.expenseRequestId ?? ""}
                          onChange={(expenseRequestId, candidate) =>
                            updateDistributionLine(line.id, { expenseRequestId: expenseRequestId || undefined, expenseRemaining: candidate?.remaining })
                          }
                        />
                      )}

                      <label className="mt-3 block text-xs font-medium text-slate-600">
                        Not
                        <input
                          aria-label="Dağıtım notu"
                          value={line.note}
                          onChange={(event) => updateDistributionLine(line.id, { note: event.target.value })}
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 focus:border-teal-500 focus:outline-none focus:ring-1 focus:ring-teal-500"
                          placeholder="Opsiyonel"
                        />
                      </label>
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={addDistributionLine}
                className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-dashed border-slate-300 px-3 py-2 text-xs font-medium text-slate-600 hover:border-teal-300 hover:text-teal-700"
              >
                <Plus className="h-3.5 w-3.5" />
                Satır Ekle
              </button>

              {distributionFeedbackMessage && (
                <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                  {distributionFeedbackMessage}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-end">
              <button
                type="button"
                onClick={closeDistributionDecisionModal}
                className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
              >
                Vazgeç
              </button>
              <button
                type="button"
                onClick={handleDistributionDecisionSubmit}
                disabled={!canSubmitDistributionDecision}
                className="inline-flex items-center justify-center gap-2 rounded-md bg-teal-600 px-4 py-2 text-sm font-medium text-white hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isDistributionSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                Dağıtım Önerisini Kaydet
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default OperationDeck;
