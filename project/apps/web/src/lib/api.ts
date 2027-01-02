import type { SecurityDeposit } from "./security-deposit";
import type { InstrumentChain, ChainAnalysis } from "./instrument-chain";
import type { CekFormationPreviewRequest, CekFormationPreviewResult } from "./check-penalty-formation";
import type { CostPackageIncompleteSuggestion, CostPackageNotice } from "./cost-package-suggestion";
import { createIdempotencyKey } from "./idempotency-key";
import { buildResponsibilityAtPath, type CombinedResponsibilityResult } from "./responsibility-at";
import { buildResponsibilityHistoryPath, type ResponsibilityHistoryResult, type ResponsibilityHistoryParams } from "./responsibility-history";
import { buildApiHttpError, readErrorBody } from './api-error'; // OWN-12 ADIM A: kanonik hata sozlesmesi
// OWN-12 ADIM A (Faz 2): ortak tasima katmani — URL/baslik/ok-kontrolu tek yerde.
// `try` SINIRI burada KALIR: fetch ve ok-kontrolu bu istemcide AYNI try icindedir.
import { API_BASE_URL, sendApiRequest, assertApiResponseOk, buildApiUrl, readApiSuccessBody } from './api-transport';
import { resolveApiBaseUrl } from './api-base-url';
import { reportClientError, shouldReportNetworkError } from "./error-reporter"; // PR-4: yalnız network-failure

const API_URL = API_BASE_URL;

/** Sunucudaki `/documents/case/:caseId/<ad>` belgeleri. */
export type CaseLetter = 'seizure-notice' | 'sale-request' | 'ihbarname-89-1' | 'ihbarname-89-2' | 'ihbarname-89-3' | 'alacak-haczi-talebi';
export type LetterFormat = 'pdf' | 'docx';

export interface ExpensePaymentCommand {
  idempotencyKey: string;
  amount: number;
  paymentDate: string;
  method: string;
  reference?: string;
  notes?: string;
}

/** Sonucu belirsiz kalmış masraf gönderimleri; gönderildiği ya da gönderilmediği kesin olanlar gelmez (F07 K2). */
export interface ExpenseSendClosureView {
  canClose: boolean;
  sends: Array<{ notificationId: string; purpose: 'REQUEST' | 'REMINDER'; attemptedAt: string } & (
    | { state: 'AVAILABLE' }
    | { state: 'SEND_IN_PROGRESS'; availableAt: string }
    | { state: 'CLOSED'; closedAt: string; reason: string }
  )>;
}

export interface ActualExpenseSummary {
  caseId: string;
  basis: 'TYPED_EXPENSE_ACTUAL';
  scope: 'CASE';
  exists: boolean;
  totals: Array<{ currency: string; amount: string; count: number }>;
}

function generateClientWorkspaceIdempotencyKey() {
  // WSMR-A4c: Math.random fallback KALDIRILDI — bu anahtar backend dedupe
  // sozlesmesine (`Idempotency-Key`) gider; guvenli entropy yoksa ATAR.
  return createIdempotencyKey("cw");
}

// Debug: Log API URL on client side
if (typeof window !== "undefined") {
  console.log("[API] Base URL:", API_URL);
}

// PR-5: ErrorLog UI tipleri (backend ErrorLog modeliyle hizalı; metadata backend-redacted gelir).

export type ClientActionKey =
  | 'contact.update_missing_info'
  | 'intake.link.create'
  | 'intake.link.send'
  | 'poa.reminder.send'
  | 'notification.template.send'
  | 'document.request.send'
  | 'case.open_related'
  | 'activity.view_timeline';

export interface ClientActionCatalogItem {
  key: ClientActionKey;
  label: string;
  description: string;
  category: 'intake' | 'poa' | 'notification' | 'document' | 'contact' | 'case' | 'activity';
  enabled: boolean;
  disabledReason?: string;
  visibility: 'visible' | 'hidden' | 'forbidden';
  dangerLevel: 'low' | 'medium' | 'high';
  requiredRole?: string;
  requiredState?: string;
  target?: { clientId: string; caseId?: string | null };
  href?: string;
  order: number;
}

export interface ClientActionCatalogResponse {
  data: ClientActionCatalogItem[];
}

export interface ClientOperatingSignal {
  key: string;
  label: string;
  description: string;
  severity: 'info' | 'warning' | 'critical';
  actionKey?: ClientActionKey;
  target: { clientId: string; caseId?: string | null };
}

export interface ClientOperatingSnapshot {
  clientId: string;
  health: 'healthy' | 'attention' | 'blocked';
  riskLevel: 'low' | 'medium' | 'high';
  contact: {
    status: 'complete' | 'missing' | 'waived';
    missingFields: string[];
    followUpStatus: string | null;
    openTaskCount: number;
    overdueTaskCount: number;
    nextFollowUpAt: string | null;
    escalationLevel: string | null;
  };
  poa: {
    status: 'active' | 'missing' | 'expiring' | 'expired_or_inactive';
    activeCount: number;
    nearestValidUntil: string | null;
  };
  intake: {
    status: 'none' | 'link_active' | 'submitted' | 'in_review' | 'completed' | 'rejected';
    latestSubmission: { id: string; status: string; caseId: string | null; occurredAt: string } | null;
    latestLink: { id: string; status: string; caseId: string | null; expiresAt: string | null } | null;
  };
  notification: {
    status: 'none' | 'healthy' | 'pending' | 'failed';
    latest: { id: string; status: string; type: string | null; channel: string | null; caseId: string | null; occurredAt: string } | null;
  };
  signals: ClientOperatingSignal[];
}

export interface FinanceAuthorityHistory {
  items: Array<{ id: string; action: string; personName: string; actorName: string; reason: string; reopenedApprovals: number; at: string }>;
  managers: Array<{ id: string; personName: string; reason: string | null; from: string; until: string | null }>;
}

/** S17 (owner 31.12.2026) — etkin mali izinler ve eski mali işaretler; yalnız mali yetki sahibi okur. */
export interface FinanceGrantReport {
  grants: Array<{
    id: string; kind: "MANAGER" | "SECOND_APPROVER" | "CLIENT_VIEW"; effect: string; personName: string; accountActive: boolean; clientName: string | null;
    grantedByName: string; byManager: boolean; reason: string | null; from: string; until: string | null;
  }>;
  legacy: Array<{ cardType: "LAWYER" | "STAFF"; cardId: string; personName: string; flags: string[]; caseCount: number | null }>;
}

/** F02-B-1: görev / masraf / (P3-D1) dosya "büro geneli görünüm" izin anahtarları (API: PermissionGrant GLOBAL). */
export type WorkScopeViewAllKey = "office.tasks.view_all" | "office.expenses.view_all" | "office.cases.view_all";
/** Kişi kartından yönetilen bütün izinler: üç görünüm izni + dosyaya bağlı görev açma (owner kararı 27.12.2026, soru 5). */
export type WorkScopeKey = WorkScopeViewAllKey | "office.case_tasks.create";
/** Müvekkil bazında mali görme izni (owner kararı 27.12.2026, soru 17); anahtar müvekkil kimliğini taşır. */
export type ClientFinanceKey = `office.client_finance.view:${string}`;
/** İkinci mali yetkili (owner kararı 27.12.2026, soru 51); yalnız mali yetki sahibi verir ve geri alır. */
export type SecondFinanceApproverKey = "office.finance.second_approver";
export type ManagedPermissionKey = WorkScopeKey | ClientFinanceKey | SecondFinanceApproverKey;
export type WorkScopeResolution = "ALLOW" | "DENY" | "NONE";
export interface WorkScopePermissionState {
  personType: "lawyer" | "staff";
  personId: string;
  /** Kişi kartına bağlı giriş hesabı var mı (yoksa izin verilemez: önce davet). */
  linked: boolean;
  permissions: Array<{ key: WorkScopeKey; effect: WorkScopeResolution; validUntil: string | null }>;
  /** Mali bilgisi açılmış ya da açıkça kapatılmış müvekkiller; listede olmayan müvekkil kapalıdır. */
  clientFinance: Array<{ clientId: string; clientName: string; identityMasked?: string | null; effect: "ALLOW" | "DENY"; validUntil: string | null }>;
  /** Mali yetki durumu; giriş hesabı olmayan kişide null, eski sunucuda alan yoktur (ikisinde de mali izin düzenlenemez). */
  financeAuthority?: { canManage: boolean; managerAssigned: boolean; secondApprover: { assigned: boolean; isPerson: boolean; recorded: boolean } } | null;
}

// F02 K-A1 B-1 (owner kararı 31.10.2026): kartsız hesabı kişi kartına bağlama (ADMIN; yeni kimlik mimarisi yok; e-posta yok).
export interface UnlinkedAccountRow { id: string; email: string; name: string; surname: string; role: string; pendingInvite: boolean }
export interface AccountCardLinkResult { userId: string; cardType: "LAWYER" | "STAFF"; cardId: string; identityProofReady: boolean }

export interface ClientOperatingSnapshotResponse {
  data: ClientOperatingSnapshot;
}
/** F06 R03 PR-6 (CL-R06): GET /clients/:clientId/cases satırı — müvekkilin dosyası (ortak alacaklı dahil). */
export interface ClientCaseListRow {
  id: string;
  fileNumber: string;
  status: string;
  caseStatus: string;
  currency: string;
  principalAmount: number | null;
  caseDate: string;
  updatedAt: string;
  lastAutoActionAt: string | null;
  lastActionDate: string | null;
  daysUntilPassive: number | null;
  /** Dosyanın para biriminde tek toplam; kalemlerden biri başka para birimindeyse null (bkz. claimTotals). */
  totalClaim: number | null;
  claimTotals: Array<{ currency: string; total: number }>;
  totalCollected: number;
  /** Dosyanın para biriminde tek toplam; taleplerden biri başka para birimindeyse null (bkz. expenseTotals). */
  totalExpense: number | null;
  expenseCollected: number | null;
  /** Para birimi başına masraf (iptal hariç; collected = kayıtlı ödemeler). null → masraf talepleri kullanıcının kapsamı dışında (Y-4). */
  expenseTotals: Array<{ currency: string; total: number; collected: number }> | null;
  clientRole: "ALACAKLI" | "ORTAK_ALACAKLI";
  /** Dosyanın birden çok alacaklısı var; totalClaim / totalCollected dosyanın bütünüdür, müvekkilin payı değil (D05-3). */
  hasMultipleCreditors: boolean;
}
export interface ClientCasesResponse {
  cases: ClientCaseListRow[];
  total: number;
  page: number;
  limit: number;
}
export interface ErrorLogRecord {
  id: string;
  tenantId?: string | null;
  level: string;
  source: string;
  message: string;
  stack?: string | null;
  endpoint?: string | null;
  method?: string | null;
  statusCode?: number | null;
  userId?: string | null;
  userIp?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
  isResolved: boolean;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  resolution?: string | null;
  createdAt: string;
  fingerprint?: string | null;
  occurrenceCount?: number | null;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
}
export interface ErrorLogListResponse {
  logs: ErrorLogRecord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}
export interface ErrorLogStats {
  total: number;
  errors: number;
  warnings: number;
  unresolved: number;
}
export interface ErrorLogQuery {
  level?: string;
  source?: string;
  page?: number;
  limit?: number;
}

export interface ExpensePaymentReversalOption {
  expensePaymentId: string;
  originalAmount: string;
  currency: string;
  paymentDate: string;
  completedAt: string | null;
  eligible: boolean;
  blockedReason: string | null;
  /** Düzeltilebilir ödemede: düzeltmenin etkisi. Avans yetse de belge ve ikinci kişi onayı gerekir. */
  correction?: { note: string };
}
/** Avans düzeltmesinin dayanağı olarak seçilebilen dosya evrakı. */
/** Müvekkili kalmamış dosyanın sahibi bekleyen giderleri (soru 14-A). */
export interface UnownedExpenses {
  /** Dosyada bugün bağlı müvekkil yok. */
  clientless: boolean;
  /** Bu kişi yeni gider talebi açabilir. */
  canRecord: boolean;
  /** Bu kişi gideri müvekkile ya da büroya aktarma talebi açabilir (S33-A). */
  canTransfer?: boolean;
  /** Aktarımda seçilebilen, bugün dosyaya bağlı alacaklılar. */
  clients?: { id: string; name: string }[];
  /** Onay bekleyen talep sayısı. */
  pending: number;
  documents?: AdvanceEvidence[];
  rows: {
    id: string; amount: string; currency: string; expenseDate: string; description: string; reason: string; documentRef: string; createdAt: string;
    transferPending?: boolean;
    transfer?: { target: 'CLIENT' | 'OFFICE'; clientName: string | null; reason: string; documentRef: string; createdAt: string };
  }[];
}

/** Dosyanın elle yazılmış muhasebe fişleri (S16-A). */
export interface ManualJournalEntry {
  id: string;
  currency: string;
  postedAt: string;
  reason: string | null;
  documentTitle: string | null;
  /** false: belge ve ikinci kişi onayı aranmadan yazılmış eski kayıt. */
  secondPersonApproved: boolean;
  reversed: boolean;
  reversalPending: boolean;
  lines: { accountCode: string; direction: string; amount: string; label: string | null }[];
}
export interface ManualJournalEntries {
  canRequest: boolean;
  pendingEntries: number;
  documents?: AdvanceEvidence[];
  parties?: { caseClientId: string; clientId: string; name: string }[];
  rows: ManualJournalEntry[];
}
export interface ManualJournalRequest {
  idempotencyKey: string; sourceName: string; reason: string; caseId: string; evidenceRef: string; amount: string; currency: string;
  lines: { accountCode: string; direction: 'DEBIT' | 'CREDIT'; amount: string; caseId?: string; clientId?: string; caseClientId?: string }[];
}

export interface AdvanceEvidence {
  id: string;
  title: string;
  createdAt: string;
  /** Yalnız büronun yüklediği dekontta: ait olduğu müvekkil (soru 8-A). */
  clientId?: string;
}
export interface ExpensePaymentReversalOptions {
  expenseRequestId: string;
  caseId: string;
  payments: ExpensePaymentReversalOption[];
  /** Yalnız düzeltilebilir ödeme varken gelir. */
  documents?: AdvanceEvidence[];
}
export interface ExpensePaymentCorrectionRequest {
  status: 'PENDING_APPROVAL';
  officeApprovalRequestId: string;
  expensePaymentId: string;
  expenseRequestId: string;
  originalAmount: string;
  currency: string;
  message: string;
}
export interface ExpensePaymentReversalResult {
  status: 'CREATED' | 'REPLAYED';
  expensePaymentReversalId: string;
  expensePaymentId: string;
  expenseRequestId: string;
  originalAmount: string;
  currency: string;
  completedAt: string;
}

/** Sunucunun indirilen belgeye koyduğu adres uyarısı kodları (X-Adres-Uyari); borçlu adı ve ayrıntı dosya borçlusu ekranındadır. */
const ADDRESS_WARNING_TEXTS: Record<string, string> = {
  SYSTEM_SELECTION_REPLACED: "Sistemin seçtiği adres kullanılamadığı için yerine borçlunun başka adresi kullanıldı ya da adres boş bırakıldı.",
  SELECTION_NOT_USABLE: "Kullanıcının seçtiği adres tebligata elverişsiz ya da borçluya ait sayılmıyor; belgede bu adres kullanıldı.",
  NO_USABLE_ADDRESS: "Borçlunun kayıtlı adresleri tebligata elverişsiz ya da borçluya ait sayılmıyor; belgede adres boş bırakıldı.",
  DECISION_UNAVAILABLE: "Belgede kullanılan adresin tebligata elverişlilik kararı bu profilde okunamıyor.",
  SELECTION_SOURCE_UNKNOWN: "Kimin seçtiği kayıtlı olmayan bir adres tebligata elverişsiz ya da borçluya ait sayılmıyor; belgede bu adres kullanıldı.",
};

/** Sunucunun `X-Takip-Yolu-Uyari` başlığındaki kodlardan kullanıcıya söylenen; öteki kodlar söylenmez. */
const PATH_WARNING_CODE = "ILAMSIZ_SECILDI_ILAM_KAYDI_VAR";
const PATH_WARNING_TEXT = "Dosyada ilam kaydı var ama takip yolu ilamsız seçilmiş; belge ilamsız takip olarak hazırlandı ve ilam bölümü yazılmadı. Takip türünü kontrol edin.";

function alertOutputWarnings(response: Response): void {
  const codes = response.headers?.get?.("X-Adres-Uyari")?.split(",") ?? [];
  if (codes.length) window.alert(["Belgedeki borçlu adresini kontrol edin:", ...codes.map((code) => ADDRESS_WARNING_TEXTS[code] ?? code)].join("\n"));
  if (response.headers?.get?.("X-Takip-Yolu-Uyari")?.split(",").includes(PATH_WARNING_CODE)) window.alert(PATH_WARNING_TEXT);
}

class ApiClient {
  private token: string | null = null;

  /**
   * OFFICE-AUTH-P01: tek merkezi token yazım noktası. `persist=false` (Beni hatırla
   * işaretsiz) → yalnız sessionStorage (tarayıcı kapanınca kaybolur). `persist=true`
   * (varsayılan, Beni hatırla işaretli) → yalnız localStorage (mevcut 7 günlük JWT TTL).
   * Aynı token iki storage'a birden yazılmaz — her yazımdan önce ikisi de temizlenir.
   */
  setToken(token: string, persist: boolean = true) {
    this.token = token;
    if (typeof window !== "undefined") {
      sessionStorage.removeItem("token");
      localStorage.removeItem("token");
      if (persist) {
        localStorage.setItem("token", token);
      } else {
        sessionStorage.setItem("token", token);
      }
    }
  }

  /** OFFICE-AUTH-P01: tek merkezi token çözümleme — hem sessionStorage hem localStorage kontrol edilir. */
  getToken(): string | null {
    if (this.token) return this.token;
    if (typeof window !== "undefined") {
      return sessionStorage.getItem("token") ?? localStorage.getItem("token");
    }
    return null;
  }

  clearToken() {
    this.token = null;
    if (typeof window !== "undefined") {
      sessionStorage.removeItem("token");
      localStorage.removeItem("token");
    }
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const token = this.getToken();

    try {
      // OWN-12 ADIM A: URL + baslik kurma ORTAK katmanda; `try` SINIRI DEGISMEDI — ok-kontrolu
      // bilerek bu try'in ICINDEDIR, cunku asagidaki catch HTTP hatasini da ele alir
      // (ag-hatasi raporlama filtresi + kullanici mesaji donusumu). `apiClient` bunu YAPMAZ.
      const response = await sendApiRequest(endpoint, options, token);

      // PR-D: hata gövdesini KORU (code/candidates gibi yapısal alanlar) — review akışları için.
      await assertApiResponseOk(response);

      // Bos govdeli basarili yanit (sunucu `null` dondu / 204) hata DEGIL, `null`dur. Eskisi gibi
      // BEKLENMEDEN donulur: govde cozum hatasi asagidaki `catch`e GIRMEZ (try siniri degismedi).
      return readApiSuccessBody<T>(response);
    } catch (err: any) {
      // PR-4: YALNIZ gerçek ağ hatası ErrorLog'a (HTTP response hatası DEĞİL → backend zaten loglar;
      // /error-logs/log self-skip). best-effort, davranış değişmez (aşağıdaki rethrow korunur).
      if (shouldReportNetworkError(err, endpoint)) {
        reportClientError({
          level: 'ERROR',
          message: `Network error: ${err?.message ?? 'fetch failed'}`,
          stack: err?.stack,
          endpoint: `web:api ${endpoint}`,
          metadata: { safeErrorCode: 'NETWORK_ERROR' },
        });
      }
      // Network hatası - API'ye bağlanılamıyor
      if (err.name === 'TypeError' && err.message === 'Failed to fetch') {
        throw new Error('Sunucuya bağlanılamıyor. İnternet bağlantınızı denetleyip yeniden deneyin; sorun sürerse büro yöneticisine bildirin.');
      }
      // ERR_CONNECTION_REFUSED
      if (err.message?.includes('ERR_CONNECTION_REFUSED') || err.message?.includes('ECONNREFUSED')) {
        throw new Error('Sunucu yanıt vermiyor. Biraz sonra yeniden deneyin; sorun sürerse büro yöneticisine bildirin.');
      }
      throw err;
    }
  }

  // Auth
  // AUTH-01: tenantSlug zorunlu — normal login akışı artık tenant-aware.
  async login(email: string, password: string, tenantSlug: string, rememberMe: boolean = true) {
    const data = await this.request<{ token: string; user: any; tenant: any }>(
      "/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ email, password, tenantSlug }),
      }
    );
    this.setToken(data.token, rememberMe);
    return data;
  }

  /** OFFICE-AUTH-P01: authenticated kullanıcının kendi parolasını değiştirmesi. */
  async changeMyPassword(currentPassword: string, newPassword: string, newPasswordConfirmation: string) {
    return this.request<{ ok: boolean }>("/users/me/password", {
      method: "PATCH",
      body: JSON.stringify({ currentPassword, newPassword, newPasswordConfirmation }),
    });
  }

  // AUTH-01 — Account/Tenant Recovery: yalnız kullanıcı "kurumumu bilmiyorum" dediğinde
  // çağrılır, normal login akışının parçası DEĞİLDİR.
  async findTenantsForEmail(email: string) {
    return this.request<
      | { status: "NONE" }
      | { status: "SINGLE"; tenantSlug: string; tenantName: string }
      | { status: "MULTIPLE"; tenants: { tenantSlug: string; tenantName: string }[] }
    >("/auth/account-recovery/find-tenants", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
  }

  // OFFICE-AUTH-P02 — credential-recovery (şifremi unuttum). Normal login akışının parçası
  // DEĞİLDİR. tenantSlug zorunlu (User @@unique([tenantId,email])). Backend her zaman generic
  // yanıt döner (enumeration-safe) — burada da özel bir dallanma yapılmaz.
  async forgotPassword(email: string, tenantSlug: string) {
    return this.request<{ success: true }>("/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email, tenantSlug }),
    });
  }

  async resetPassword(token: string, password: string, passwordConfirmation: string) {
    return this.request<{ ok: true }>("/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token, password, passwordConfirmation }),
    });
  }

  /** OFFICE-AUTH-P02-HARDENING-R01: auth gerektirmeyen public capability sorgusu. */
  async getAuthCapabilities() {
    return this.request<{ passwordRecoveryEnabled: boolean }>("/auth/capabilities");
  }

  async register(data: {
    firmName: string;
    name: string;
    email: string;
    password: string;
  }) {
    const result = await this.request<{ token: string; user: any; tenant: any }>(
      "/auth/register",
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    );
    this.setToken(result.token);
    return result;
  }

  async me() {
    return this.request<{ user: any }>("/auth/me");
  }

  // ErrorLog (PR-5). Backend AdminGuard; non-admin → request() .status=403 fırlatır.
  async getErrorLogs(params: ErrorLogQuery = {}): Promise<ErrorLogListResponse> {
    const q = new URLSearchParams();
    if (params.level) q.set("level", params.level);
    if (params.source) q.set("source", params.source);
    if (params.page) q.set("page", String(params.page));
    if (params.limit) q.set("limit", String(params.limit));
    const qs = q.toString();
    return this.request<ErrorLogListResponse>(`/error-logs${qs ? `?${qs}` : ""}`);
  }

  async getErrorLogStats(): Promise<ErrorLogStats> {
    return this.request<ErrorLogStats>("/error-logs/stats");
  }

  async resolveErrorLog(id: string, resolution: string): Promise<ErrorLogRecord> {
    return this.request<ErrorLogRecord>(`/error-logs/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ resolution }),
    });
  }

  // K1-7: davet kabul — ham token + kullanıcının belirlediği parola. Auth gerekmez.
  async acceptInvite(token: string, password: string) {
    return this.request<{ ok: boolean; userId: string }>("/auth/accept-invite", {
      method: "POST",
      body: JSON.stringify({ token, password }),
    });
  }

  // K1-7-4: admin login-davet yönetimi (self-service). Tümü ADMIN + JWT gerektirir
  // (backend: JwtAuthGuard + AdminGuard + LOGIN_INVITE_PROVISIONING_ENABLED). Ham token
  // asla bu yanıtlarda dönmez; e-posta backend tarafından otomatik gönderilir.
  // OWN-01: lawyerId/staffMemberId verilirse (karşılıklı dışlayıcı), backend oluşan User'ı o
  // profile deterministik bağlar (Lawyer.userId/StaffMember.userId).
  async createInvite(data: {
    email: string;
    name: string;
    surname?: string;
    role?: string;
    lawyerId?: string;
    staffMemberId?: string;
  }) {
    return this.request<{ inviteId: string; userId: string; email: string; expiresAt: string; delivery?: "ACCEPTED" | "REJECTED" | "INDETERMINATE" }>(
      "/auth/invites",
      { method: "POST", body: JSON.stringify(data) }
    );
  }

  async listInvites(status?: string) {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.request<
      Array<{
        inviteId: string;
        userId: string;
        email: string;
        expiresAt: string;
        createdAt: string;
        consumed: boolean;
        revoked: boolean;
      }>
    >(`/auth/invites${query}`);
  }

  async resendInvite(inviteId: string) {
    return this.request<{ inviteId: string; expiresAt: string; delivery?: "ACCEPTED" | "REJECTED" | "INDETERMINATE" }>(
      `/auth/invites/${inviteId}/resend`,
      { method: "POST" }
    );
  }

  async revokeInvite(inviteId: string) {
    return this.request<{ inviteId: string; revoked: boolean }>(
      `/auth/invites/${inviteId}/revoke`,
      { method: "POST" }
    );
  }

  // F02 K-A1 B-1 (owner kararı 31.10.2026): mevcut kartsız hesabı kişi kartına bağla (ADMIN). Backend: lawyerId XOR staffMemberId; aynı kiracı;
  // hesap ve kart aktif + bağsız; audit; hesabın ad / soyad / rol / parola DEĞİŞMEZ; e-posta GÖNDERİLMEZ.
  async listUnlinkedAccounts() {
    return this.request<UnlinkedAccountRow[]>("/auth/account-card-links/unlinked-users");
  }

  async linkAccountToCard(data: { userId: string; lawyerId?: string; staffMemberId?: string }) {
    return this.request<AccountCardLinkResult>("/auth/account-card-links", { method: "POST", body: JSON.stringify(data) });
  }

  // F02-B-1 (owner kararı 29–30.10.2026): görev / masraf "büro geneli görünüm" izinleri (PermissionGrant GLOBAL;
  // office.tasks.view_all / office.expenses.view_all). Yalnız ADMIN (backend tx içinde güncel DB rolü). DENY > ALLOW > varsayılan.
  // Bu izinler MÜVEKKİL okuma ya da dosyaya bağlama yetkisi VERMEZ; liste kapsamını da henüz genişletmez (ayrı dilim/yayın).
  async getWorkScopePermissions(personType: "lawyer" | "staff", personId: string) {
    return this.request<WorkScopePermissionState>(
      `/office/view-all-permissions?personType=${personType}&personId=${encodeURIComponent(personId)}`
    );
  }

  /** İzin verilecek müvekkili seçme listesi (yalnız yönetici): dosyada görevi olmayan yönetici de büronun bütün müvekkillerini görür. */
  async getPermissionClients(search: string, page: number) {
    return this.request<{ items: Array<{ clientId: string; clientName: string; identityMasked: string | null }>; page: number; hasMore: boolean }>(
      `/office/view-all-permissions/clients?search=${encodeURIComponent(search)}&page=${page}`
    );
  }

  /** S2 (owner 31.12.2026) — ikinci mali yetkilinin atanma / görevden alınma geçmişi ve mali yetki sahibi kayıtları (yalnız yönetici). */
  async getFinanceAuthorityHistory() {
    return this.request<FinanceAuthorityHistory>("/office/view-all-permissions/finance-authority-history");
  }

  async getFinanceGrantReport() {
    return this.request<FinanceGrantReport>("/office/view-all-permissions/finance-grants");
  }

  async setWorkScopePermission(data: { personType: "lawyer" | "staff"; personId: string; key: ManagedPermissionKey; effect: "ALLOW" | "DENY"; validUntil?: string; reason?: string; replaceExisting?: true }) {
    return this.request<{ key: ManagedPermissionKey; effect: "ALLOW" | "DENY"; validUntil: string | null; supersededCount: number; reopenedApprovals?: number }>(
      "/office/view-all-permissions",
      { method: "POST", body: JSON.stringify(data) }
    );
  }

  async revokeWorkScopePermission(data: { personType: "lawyer" | "staff"; personId: string; key: ManagedPermissionKey; reason?: string }) {
    return this.request<{ key: ManagedPermissionKey; revoked: number; reopenedApprovals?: number }>(
      "/office/view-all-permissions/revoke",
      { method: "POST", body: JSON.stringify(data) }
    );
  }

  // Cases
  async getCases(params?: { status?: string; clientId?: string; noOwner?: boolean; legalResponsibleMissing?: boolean; responsibleLawyerId?: string; responsibleStaffId?: string; includeArchived?: boolean; page?: number; limit?: number }) {
    const query = new URLSearchParams();
    if (params?.status) query.set("status", params.status);
    if (params?.clientId) query.set("clientId", params.clientId);
    if (params?.noOwner) query.set("noOwner", "1"); // SAHIPSIZ-DOSYALAR-G1
    if (params?.legalResponsibleMissing) query.set("legalResponsibleMissing", "1"); // WP-3a
    // M2-G5d-1b: gerçek kişi owner filtresi (server-side; backend G5a hazır). K1 bridge yok → cross-map yok.
    if (params?.responsibleLawyerId) query.set("responsibleLawyerId", params.responsibleLawyerId);
    if (params?.responsibleStaffId) query.set("responsibleStaffId", params.responsibleStaffId);
    // CS4: önceden burada hiç okunmuyordu — çağıran (cases/page.tsx) params.includeArchived set etse
    // bile query string'e hiç girmiyordu (uçtan uca no-op).
    if (params?.includeArchived) query.set("includeArchived", "1");
    if (params?.page) query.set("page", params.page.toString());
    if (params?.limit) query.set("limit", params.limit.toString());
    return this.request<any>(`/cases?${query}`);
  }

  async getCase(id: string) {
    return this.request<any>(`/cases/${id}`);
  }

  async createCase(data: any) {
    return this.request<any>("/cases", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Açılış önizlemesi — kayıt OLUŞTURMAZ. Yeni dosya formundaki kalemler, borçlular ve kalem beyanları için kalem
   * tutarları toplamı, borçlu başına dağılım, girdi hataları ve açılış isteğine eklenecek önizleme özeti.
   *
   * /// <remarks>Çağrıldığı yerler: cases/new/page.tsx (Alacak Kalemleri adımı, açılış önizleme kartı)</remarks>
   */
  async previewCaseOpeningClaims(payload: {
    currency: string;
    dues: unknown[];
    caseDebtors: Array<{ debtorId: string }>;
    openingClaimRequests?: import("./case-opening-claims").OpeningClaimDeclarationsPayload;
  }) {
    return this.request<import("./case-opening-claims").OpeningClaimPreviewDTO>("/cases/opening-claim-preview", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  // A2-min/A3 — OCR extraction feedback (PII'siz telemetri). Fire-and-forget caller'da .catch ile çağrılır.
  async recordOcrExtractionFeedback(payload: any) {
    return this.request<{ success: boolean; recorded: number }>("/ocr/extraction-feedback", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async updateCase(id: string, data: any) {
    return this.request<any>(`/cases/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async getCaseStats() {
    return this.request<any>("/cases/stats");
  }

  async getNextFileNumber() {
    const res = await this.request<{ fileNumber: string }>("/cases/next-file-number");
    return res.fileNumber;
  }

  // Case Lawyers
  async getCaseLawyers(caseId: string) {
    return this.request<any>(`/cases/${caseId}/lawyers`);
  }

  async addCaseLawyer(caseId: string, data: {
    lawyerId: string;
    role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
    canSign?: boolean;
  }) {
    return this.request<any>(`/cases/${caseId}/lawyers`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async removeCaseLawyer(caseId: string, caseLawyerId: string) {
    return this.request<any>(`/cases/${caseId}/lawyers/${caseLawyerId}`, {
      method: "DELETE",
    });
  }

  async updateCaseLawyer(caseId: string, caseLawyerId: string, data: {
    role?: 'RESPONSIBLE' | 'ASSIGNED' | 'ASSISTANT' | 'INTERN';
    canSign?: boolean;
    casePermissions?: {
      canEditCase?: boolean;
      canGenerateDocs?: boolean;
      canSyncUYAP?: boolean;
      canViewFinance?: boolean;
      canEditFinance?: boolean;
      canChangeStatus?: boolean;
      canEditParties?: boolean;
    };
    receiveNotifications?: boolean;
  }) {
    return this.request<any>(`/cases/${caseId}/lawyers/${caseLawyerId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  // Case Staff
  async getCaseStaff(caseId: string) {
    return this.request<any>(`/cases/${caseId}/staff`);
  }

  async addCaseStaff(caseId: string, data: {
    staffMemberId: string;
    roleOnCase?: string;
  }) {
    return this.request<any>(`/cases/${caseId}/staff`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async removeCaseStaff(caseId: string, caseStaffId: string) {
    return this.request<any>(`/cases/${caseId}/staff/${caseStaffId}`, {
      method: "DELETE",
    });
  }

  // WP-1d-4a: read-only temporal sorumluluk (asOf tarihinde owner + hukuki sorumlu avukat).
  async getCaseResponsibilityAt(caseId: string, asOf?: string) {
    return this.request<CombinedResponsibilityResult>(buildResponsibilityAtPath(caseId, asOf));
  }

  // WP-1d-4c-2: read-only sorumluluk değişim geçmişi (timeline).
  async getCaseResponsibilityHistory(caseId: string, params: ResponsibilityHistoryParams = {}) {
    return this.request<ResponsibilityHistoryResult>(buildResponsibilityHistoryPath(caseId, params));
  }

  // WP-1d-5-5: Hukuki Sorumlu Avukat KONTROLLÜ değişikliği. Mevcut #474 backend endpoint'ini tüketir
  // (ADMIN-only hard guard + validasyon + audit + tek-tx BACKEND'de). Frontend yalnız çağırır.
  // "Devir" DEĞİL — hukuki sorumlu avukat kaydı kurallı şekilde değiştirilir.
  async changeLegalResponsibleLawyer(
    caseId: string,
    payload: { lawyerId: string; reason: string; note?: string }
  ) {
    return this.request(`/cases/${caseId}/legal-responsible-lawyer`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  }

  // Debtors
  async getDebtors(params?: { page?: number; limit?: number; search?: string }) {
    const query = new URLSearchParams();
    if (params?.page) query.set("page", params.page.toString());
    if (params?.limit) query.set("limit", params.limit.toString());
    if (params?.search) query.set("search", params.search);
    return this.request<any>(`/debtors?${query}`);
  }

  async getDebtor(id: string) {
    return this.request<any>(`/debtors/${id}`);
  }

  async createDebtor(data: any) {
    return this.request<any>("/debtors", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // Case Debtors (FAZ 1 - Borçlu Modülü)
  async getCaseDebtors(caseId: string, options?: { includePassive?: boolean }) {
    const query = options?.includePassive ? "?includePassive=true" : "";
    return this.request<CaseDebtorsResponse>(`/debtors/case/${caseId}${query}`);
  }

  /**
   * K3-L Faz 2b — TASLAK çek tazminatı önizlemesi (sunucu hesabı; yazma/onay YOK). Dosya henüz açılmamışken
   * sihirbazda kullanılır; kesin kalem yalnız K3 onayıyla oluşur.
   */
  async previewCekFormation(payload: CekFormationPreviewRequest) {
    const res = await this.request<{ success: boolean; data: CekFormationPreviewResult }>(
      `/claim-items/cek-formation/preview`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return res.data;
  }

  /** K3-L Faz 1c — borçlu bazlı bakiye (kalıcı defterden; işleyen faiz hariç). */
  async getCaseDebtorLedgerBalances(caseId: string) {
    return this.request<DebtorLedgerBalanceResultDTO>(`/cases/${caseId}/debtor-balances`);
  }

  /**
   * Seçimlik borçlu sorumluluğu — kalem başına sorumluluk durumu (salt okuma; bayraktan bağımsız).
   * Cagrildigi yerler:
   * - ClaimItemPanel.loadData() -> GET /cases/:caseId/claim-liability
   */
  async getCaseClaimLiability(caseId: string) {
    return this.request<ClaimLiabilityStateDTO>(`/cases/${caseId}/claim-liability`);
  }

  /**
   * Seçimlik borçlu sorumluluğu — önce / sonra önizlemesi. DB'ye kayıt yazmaz.
   * Cagrildigi yerler:
   * - ClaimLiabilitySelectionDrawer.handlePreview() -> POST /cases/:caseId/claim-liability/preview
   */
  async previewClaimLiability(caseId: string, selections: ClaimLiabilitySelectionInputDTO[]) {
    return this.request<ClaimLiabilityPreviewDTO>(`/cases/${caseId}/claim-liability/preview`, {
      method: "POST",
      body: JSON.stringify({ selections }),
    });
  }

  /**
   * Seçimlik borçlu sorumluluğu — seçim talebi (mevcut yüksek etkili kalem değişikliği onayına gider).
   * Cagrildigi yerler:
   * - ClaimLiabilitySelectionDrawer.handleRequest() -> POST /cases/:caseId/claim-liability/request
   */
  async requestClaimLiability(caseId: string, payload: { selections: ClaimLiabilitySelectionInputDTO[]; onizlemeOzeti: string }) {
    return this.request<{
      applied: false;
      approvalRequired: true;
      approvalRequestId: string;
      status: string;
      /** Onaya giden kalem sayısı. */
      uygulanacakKalemSayisi?: number;
      /** Etkin seçimiyle aynı olduğu için talebe girmeyen kalemler. */
      atlananKalemler?: string[];
    }>(
      `/cases/${caseId}/claim-liability/request`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  }

  /**
   * Seçimlik borçlu sorumluluğu — seçim geçmişi (salt okuma).
   * Cagrildigi yerler:
   * - ClaimLiabilitySelectionDrawer -> GET /cases/:caseId/claim-liability/history
   */
  async getClaimLiabilityHistory(caseId: string, claimItemId?: string) {
    const query = claimItemId ? `?claimItemId=${encodeURIComponent(claimItemId)}` : "";
    return this.request<ClaimLiabilityHistoryDTO>(`/cases/${caseId}/claim-liability/history${query}`);
  }

  /**
   * K3-L — bekletilen mahsubu tamamla: hesabına ödeme yapılan borçlu girilir; sunucu aynı transaction'da mahsup
   * eder ve bekletmeyi kapatır. Tahsilat kaydıyla AYNI yetki kapısı (zarf dönebilir → runGuarded ile çağrılır).
   */
  async completeCollectionAllocation(
    caseId: string,
    collectionId: string,
    data: {
      caseDebtorId?: string;
      /** S7-A, S52-A: ödeme günü kuru; `basis` (kurun dayanağı) Türk Lirasına çevrilmiş alacakta zorunludur */
      paymentRate?: { rate: number; rateDate: string; rateType: string; source: string; noRateOnPaymentDay: boolean; basis?: string };
      confirmationToken?: string;
    },
  ) {
    return this.request<CollectionAllocationCompletionDTO>(
      `/cases/${caseId}/collections/${collectionId}/allocation/complete`,
      { method: 'POST', body: JSON.stringify(data) },
    );
  }

  async getCaseDebtorDetail(caseId: string, caseDebtorId: string) {
    return this.request<DebtorDetailDTO>(`/debtors/case/${caseId}/${caseDebtorId}`);
  }

  // DBND-D6A-1: pull/MVP — push bildirim DEĞİL, drawer açılışında çağrılır.
  async getCrossFileDebtorAlerts(debtorId: string, excludeCaseId?: string) {
    const qs = excludeCaseId ? `?excludeCaseId=${encodeURIComponent(excludeCaseId)}` : "";
    return this.request<CrossFileDebtorAlertDTO>(`/debtors/${debtorId}/cross-file-alerts${qs}`);
  }

  async updateDebtorQuickNote(caseId: string, caseDebtorId: string, text: string) {
    return this.request<{ quickNote: string | null; updatedAt: string }>(
      `/debtors/case/${caseId}/${caseDebtorId}/note`,
      {
        method: "PUT",
        body: JSON.stringify({ text }),
      }
    );
  }

  // FAZ 2 - Tebligat Yönetimi
  async updateServiceStatus(
    caseId: string,
    caseDebtorId: string,
    data: UpdateServiceStatusDTO
  ) {
    return this.request<DebtorDetailDTO>(
      `/debtors/case/${caseId}/${caseDebtorId}/service`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    );
  }

  async getServiceHistory(caseId: string, caseDebtorId: string) {
    return this.request<ServiceHistoryItem[]>(
      `/debtors/case/${caseId}/${caseDebtorId}/service/history`
    );
  }

  async startNewServiceAttempt(
    caseId: string,
    caseDebtorId: string,
    newAddressId?: string
  ) {
    return this.request<DebtorDetailDTO>(
      `/debtors/case/${caseId}/${caseDebtorId}/service/retry`,
      {
        method: "POST",
        body: JSON.stringify({ newAddressId }),
      }
    );
  }

  // ==================== ADDRESS API (Tebligat Kanunu) ====================

  async getDebtorAddresses(debtorId: string) {
    return this.request<AddressDTO[]>(`/debtors/${debtorId}/addresses`);
  }

  async createAddress(debtorId: string, data: CreateAddressDTO) {
    return this.request<AddressDTO>(`/debtors/${debtorId}/addresses`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateAddress(addressId: string, data: UpdateAddressDTO) {
    return this.request<AddressDTO>(`/addresses/${addressId}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  /** Karar penceresi: kullanıcı karar yazabilir mi */
  async getAddressEligibility(addressId: string) {
    return this.request<AddressEligibilityContextDTO>(`/addresses/${addressId}/eligibility`);
  }

  /** Tebligata elverişlilik ve TK 21/2 kararı; gerekçe zorunlu, yalnız görevli avukat */
  async decideAddressEligibility(addressId: string, data: AddressEligibilityDTO) {
    return this.request<AddressDTO>(`/addresses/${addressId}/eligibility`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  /** Adresin değişiklik geçmişi (önceki metin, doğrulama, karar) */
  async getAddressChanges(addressId: string) {
    return this.request<AddressChangeDTO[]>(`/addresses/${addressId}/changes`);
  }

  /** Borçlunun silinmiş adreslerinin geçmişi, yeniden eskiye (son hâli, kararı, sileni) */
  async getDeletedAddresses(debtorId: string) {
    return this.request<AddressChangeDTO[]>(`/debtors/${debtorId}/deleted-addresses`);
  }

  async deleteAddress(addressId: string) {
    return this.request<{ success: boolean }>(`/addresses/${addressId}`, {
      method: "DELETE",
    });
  }

  async setActiveAddress(caseDebtorId: string, addressId: string, justification?: AddressJustification) {
    return this.request<{ success: boolean }>(
      `/case-debtors/${caseDebtorId}/active-address`,
      {
        method: "POST",
        body: JSON.stringify({ addressId, ...justification }),
      }
    );
  }

  async getAddressHistory(addressId: string) {
    return this.request<ServiceHistoryItem[]>(`/addresses/${addressId}/history`);
  }

  async addAddressRiskFlag(addressId: string, flag: AddressRiskFlag, reason?: string) {
    return this.request<AddressDTO>(`/addresses/${addressId}/risk-flags`, {
      method: "POST",
      body: JSON.stringify({ flag, reason }),
    });
  }

  async removeAddressRiskFlag(addressId: string, flag: AddressRiskFlag) {
    return this.request<AddressDTO>(`/addresses/${addressId}/risk-flags/${flag}`, {
      method: "DELETE",
    });
  }

  async recordTK21_2(addressId: string, data: TK21_2RecordDTO) {
    return this.request<AddressDTO>(`/addresses/${addressId}/tk21-2`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // Address Verification
  async verifyAddressViaMernis(addressId: string, tckn: string) {
    return this.request<VerificationResultDTO>(`/addresses/${addressId}/verify/mernis`, {
      method: "POST",
      body: JSON.stringify({ tckn }),
    });
  }

  async verifyAddressViaMersis(addressId: string, vkn: string) {
    return this.request<VerificationResultDTO>(`/addresses/${addressId}/verify/mersis`, {
      method: "POST",
      body: JSON.stringify({ vkn }),
    });
  }

  async verifyAllAddresses(debtorId: string) {
    return this.request<BulkVerificationResultDTO>(`/debtors/${debtorId}/addresses/verify-all`, {
      method: "POST",
    });
  }

  // Phase 2: Next Address Suggestion
  async suggestNextAddress(addressId: string, debtorId: string, returnReason: ServiceReturnReason) {
    return this.request<NextAddressSuggestionDTO>(`/addresses/${addressId}/suggest-next`, {
      method: "POST",
      body: JSON.stringify({ debtorId, returnReason }),
    });
  }

  // Phase 3: Address Success Stats
  async getAddressStats(addressId: string) {
    return this.request<AddressStatsDTO>(`/addresses/${addressId}/stats`);
  }

  async getAddressesSortedBySuccess(debtorId: string) {
    return this.request<AddressWithStatsDTO[]>(`/debtors/${debtorId}/addresses/sorted`);
  }

  // Phase 4: Notification Chain
  async getNotificationChain(debtorId: string) {
    return this.request<NotificationChainDTO>(`/debtors/${debtorId}/notification-chain`);
  }

  // Tasks
  async getTasks(params?: { status?: string; caseId?: string; page?: number; limit?: number }) {
    const query = new URLSearchParams();
    if (params?.status) query.set("status", params.status);
    // F03-B2: dosya sayfası o dosyanın görevlerini okur (GET /tasks?caseId=).
    if (params?.caseId) query.set("caseId", params.caseId);
    if (params?.page) query.set("page", params.page.toString());
    if (params?.limit) query.set("limit", params.limit.toString());
    return this.request<any>(`/tasks?${query}`);
  }

  async createTask(data: any, signal?: AbortSignal) {
    return this.request<any>("/tasks", {
      signal,
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateTask(id: string, data: any) {
    return this.request<any>(`/tasks/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async cancelTask(id: string, reason: string) {
    return this.request<any>(`/tasks/${id}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  }

  /**
   * F03-C: bağımsız ilk kontrol kararı (POST /tasks/:id/review). Ret ve revizyonda `note` zorunludur; gövde güncel görevdir.
   */
  async reviewTask(id: string, decision: "APPROVE" | "REQUEST_REVISION" | "REJECT", note?: string) {
    return this.request<any>(`/tasks/${id}/review`, {
      method: "POST",
      body: JSON.stringify(note ? { decision, note } : { decision }),
    });
  }

  /**
   * F03-C: "kontrol gerekli" işareti (POST /tasks/:id/review-requirement). Koyma yalnız görevi oluşturanındır; kaldırmada
   * `reason` zorunludur.
   */
  async setTaskReviewRequirement(id: string, required: boolean, reason?: string) {
    return this.request<any>(`/tasks/${id}/review-requirement`, {
      method: "POST",
      body: JSON.stringify(reason ? { required, reason } : { required }),
    });
  }

  async getTaskCancellations(id: string, page = 1) {
    return this.request<any>(`/tasks/${id}/cancellations?page=${page}&limit=20`);
  }

  /**
   * F03-A2: görevin genel geçmişi + gerekçeli iptalleri tek sıralı listede. Gövde olduğu gibi döner:
   * `{ data: TaskHistoryItem[], meta: { page, limit, total, totalPages, coverage } }` (ek zarf YOK).
   */
  async getTaskHistory(id: string, page = 1, signal?: AbortSignal) {
    return this.request<any>(`/tasks/${id}/history?page=${page}&limit=20`, { signal });
  }

  // Clients
  async getClients(search?: string) {
    const query = search ? `?search=${encodeURIComponent(search)}` : "";
    return this.request<any>(`/clients${query}`);
  }

  // Task 4A: tekil müvekkil (GET /clients/:id → { data: client }). Backend findOne soft-deleted'i
  // hariç tutar (arşivlenmiş müvekkil 404). contacts + bankAccounts + powerOfAttorneys dahil;
  // cases bu yanıtta YOK → ayrıca getCases({ clientId }) ile çekilir.
  async getClient(id: string) {
    return this.request<{ data: any }>(`/clients/${id}`);
  }


  async getClientActionCatalog(id: string) {
    return this.request<ClientActionCatalogResponse>(`/clients/${id}/action-catalog`);
  }

  async getClientOperatingSnapshot(id: string) {
    return this.request<ClientOperatingSnapshotResponse>(`/clients/${id}/operating-snapshot`);
  }

  /**
   * F06 R03 PR-6 (CL-R06): müvekkilin dosyaları — Case.clientId YA DA alacaklı / ortak alacaklı CaseClient.
   * Cagrildigi yerler:
   * - ClientProfile.loadCases -> GET /clients/:clientId/cases (Dosyalar sekmesi, "Dosya" kartı)
   * - ClientActionsTab dosya durumu bildirimi dosya seçimi (`assigned`: yalnız komutun kabul edeceği dosyalar)
   * - DraftIdentityCaseSelect taslak takip talebinde kimlik numarası için dosya seçimi (`assigned`)
   */
  async getClientCases(clientId: string, params?: { page?: number; limit?: number; assigned?: boolean }) {
    const query = new URLSearchParams();
    if (params?.page) query.set("page", params.page.toString());
    if (params?.limit) query.set("limit", params.limit.toString());
    if (params?.assigned) query.set("assigned", "true");
    const suffix = query.toString();
    return this.request<ClientCasesResponse>(`/clients/${encodeURIComponent(clientId)}/cases${suffix ? `?${suffix}` : ""}`);
  }

  async createClientWorkspaceIntakeLink(clientId: string, caseId: string, input: CreateClientWorkspaceIntakeLinkInput) {
    const body: CreateClientWorkspaceIntakeLinkInput = {
      scope: input.scope,
      expiresAt: input.expiresAt,
      maxUses: input.maxUses,
    };
    const response = await this.request<{ data: CreateIntakeLinkResult }>(`/clients/${clientId}/cases/${caseId}/intake-links`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return response.data;
  }

  async createClientWorkspaceIntakeLinkAndDeliver(clientId: string, caseId: string, input: CreateClientWorkspaceIntakeLinkInput) {
    const body: CreateClientWorkspaceIntakeLinkInput = {
      scope: input.scope,
      expiresAt: input.expiresAt,
      maxUses: input.maxUses,
    };
    const response = await this.request<{ data: ClientWorkspaceCreateAndDeliverResult }>(`/clients/${clientId}/cases/${caseId}/intake-links/create-and-deliver`, {
      method: "POST",
      headers: { "Idempotency-Key": generateClientWorkspaceIdempotencyKey() },
      body: JSON.stringify(body),
    });
    return response.data;
  }

  async sendClientWorkspacePoaReminder(clientId: string) {
    const response = await this.request<{ data: ClientWorkspacePoaReminderResult }>(`/clients/${clientId}/poa-reminders/send`, {
      method: "POST",
    });
    return response.data;
  }

  async getPoaCaseLinks(poaId: string): Promise<PoaCaseLinksResult> {
    return this.request<PoaCaseLinksResult>(`/poa/${encodeURIComponent(poaId)}/cases`);
  }

  async getPoaCaseCandidates(poaId: string, input: { page?: number; limit?: number; q?: string } = {}): Promise<PoaCaseCandidatesResult> {
    const query = new URLSearchParams({ page: String(input.page ?? 1), limit: String(input.limit ?? 20) });
    if (input.q?.trim()) query.set('q', input.q.trim());
    return this.request<PoaCaseCandidatesResult>(`/poa/${encodeURIComponent(poaId)}/case-candidates?${query}`);
  }

  async linkPoaCase(poaId: string, caseId: string, input: { expectedPoaUpdatedAt: string }): Promise<PoaCaseLinkMutationResult> {
    return this.request<PoaCaseLinkMutationResult>(`/poa/${encodeURIComponent(poaId)}/cases/${encodeURIComponent(caseId)}`, {
      method: 'PUT', body: JSON.stringify({ expectedPoaUpdatedAt: input.expectedPoaUpdatedAt }),
    });
  }

  async unlinkPoaCase(poaId: string, caseId: string, input: { expectedPoaUpdatedAt: string }): Promise<PoaCaseLinkMutationResult> {
    return this.request<PoaCaseLinkMutationResult>(`/poa/${encodeURIComponent(poaId)}/cases/${encodeURIComponent(caseId)}`, {
      method: 'DELETE', body: JSON.stringify({ expectedPoaUpdatedAt: input.expectedPoaUpdatedAt }),
    });
  }


  async uploadClientWorkspacePoaFile(clientId: string, poaId: string, file: File) {
    const body = new FormData();
    body.append("file", file);
    const response = await this.post<{ data: ClientWorkspacePoaUploadResult }>(`/clients/${clientId}/poas/${poaId}/file`, body);
    const data = response.data.data;
    return {
      clientId: data.clientId,
      poaId: data.poaId,
      hasFile: data.hasFile,
      fileSize: data.fileSize ?? null,
      mimeType: data.mimeType ?? null,
    };
  }
  async sendClientWorkspaceTemplateNotification(clientId: string, input: ClientWorkspaceTemplateNotificationInput) {
    const body: ClientWorkspaceTemplateNotificationInput = {
      templateCode: input.templateCode,
      ...(input.caseId ? { caseId: input.caseId } : {}),
    };
    const response = await this.request<{ data: ClientWorkspaceTemplateNotificationResult }>(`/clients/${clientId}/template-notifications/send`, {
      method: "POST",
      headers: { "Idempotency-Key": generateClientWorkspaceIdempotencyKey() },
      body: JSON.stringify(body),
    });
    return response.data;
  }

  async sendClientWorkspaceDocumentRequest(clientId: string, input: ClientWorkspaceDocumentRequestInput) {
    const body: ClientWorkspaceDocumentRequestInput = {
      documentCodes: input.documentCodes,
      ...(input.caseId ? { caseId: input.caseId } : {}),
    };
    const response = await this.request<{ data: ClientWorkspaceDocumentRequestResult }>(`/clients/${clientId}/document-requests/send`, {
      method: "POST",
      headers: { "Idempotency-Key": generateClientWorkspaceIdempotencyKey() },
      body: JSON.stringify(body),
    });
    return response.data;
  }
  async createClient(data: any) {
    return this.request<any>("/clients", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ClientAddress-4: çok-adres CRUD (dedicated endpoint, {data} zarfı YOK — servis satırını doğrudan döner).
  async createClientAddress(clientId: string, data: any) {
    return this.request<any>(`/clients/${clientId}/addresses`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateClientAddress(clientId: string, addressId: string, data: any) {
    return this.request<any>(`/clients/${clientId}/addresses/${addressId}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async deleteClientAddress(clientId: string, addressId: string) {
    return this.request<any>(`/clients/${clientId}/addresses/${addressId}`, {
      method: "DELETE",
    });
  }

  // ARC-07 I03: staff-only aktif/arşiv adres okuma. `status` sunucuda da doğrulanır —
  // bilinmeyen değer sessizce 'active'e DÜŞMEZ, 400 döner.
  async getClientAddresses(clientId: string, status: "active" | "archived" | "all" = "active") {
    return this.request<any[]>(
      `/clients/${clientId}/addresses?status=${encodeURIComponent(status)}`
    );
  }

  // ARC-07 I02 aksiyonları (I03 UI'ı bunları YENİDEN TANIMLAMAZ, aynen tüketir).
  async archiveClientAddress(
    clientId: string,
    addressId: string,
    data: { replacementPrimaryAddressId?: string } = {}
  ) {
    return this.request<any>(`/clients/${clientId}/addresses/${addressId}/archive`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async restoreClientAddress(
    clientId: string,
    addressId: string,
    data: { makePrimary?: boolean } = {}
  ) {
    return this.request<any>(`/clients/${clientId}/addresses/${addressId}/restore`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Yeni dosya sihirbazı — dosya ekibi için DAR avukat aday listesi (GET /cases/lawyer-candidates). `getLawyers` büro
   * yönetimi kapısındadır (yönetici / delege olmayan avukat 403 alır); bu uç yalnız seçim alanlarını döndürür.
   */
  async getCaseLawyerCandidates() {
    const res = await this.request<{ data: any[] }>("/cases/lawyer-candidates");
    return res?.data ?? [];
  }

  // Lawyers
  async getLawyers(search?: string) {
    const query = search ? `?search=${encodeURIComponent(search)}` : "";
    return this.request<any[]>(`/lawyers${query}`);
  }

  async createLawyer(data: any) {
    return this.request<any>("/lawyers", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateLawyer(id: string, data: {
    phone?: string;
    email?: string;
    address?: string;
    bankName?: string;
    branchName?: string;
    iban?: string;
  }) {
    return this.request<any>(`/lawyers/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
  }

  // Staff Members
  async getStaffMembers(search?: string) {
    const query = search ? `?search=${encodeURIComponent(search)}` : "";
    return this.request<any[]>(`/staff${query}`);
  }

  // Execution Offices (İcra Daireleri)
  async getExecutionOffices(city?: string) {
    const query = city ? `?city=${encodeURIComponent(city)}` : "";
    return this.request<any[]>(`/execution-offices${query}`);
  }

  // Debtors - search için güncelleme
  async searchDebtors(search?: string) {
    const query = search ? `?search=${encodeURIComponent(search)}` : "";
    return this.request<any>(`/debtors${query}`);
  }

  // Form Types
  async getFormTypes(category?: string) {
    const query = category ? `?category=${encodeURIComponent(category)}` : "";
    return this.request<any[]>(`/form-types${query}`);
  }

  async getFormType(code: string) {
    return this.request<any>(`/form-types/${code}`);
  }

  async getFormTypeCategories() {
    return this.request<string[]>("/form-types/categories");
  }

  async getFrequentFormTypes(limit?: number) {
    const query = limit ? `?limit=${limit}` : "";
    return this.request<any[]>(`/form-types/frequent${query}`);
  }

  // Generic HTTP methods
  async get<T = any>(endpoint: string, options?: { signal?: AbortSignal; responseType?: "json" | "blob" }): Promise<{ data: T }> {
    if (options?.responseType === "blob") {
      const token = this.getToken();
      const headers: HeadersInit = {
        ...(token && { Authorization: `Bearer ${token}` }),
      };
      const response = await fetch(`${API_URL}/api${endpoint}`, { headers });
      if (!response.ok) {
        // OWN-12 ADIM A (Faz 4): kanonik hata sozlesmesi — mesaj metni KORUNUR, `body` ve
        // `status` EKLENIR (eskiden bu yolda tumuyle kayboluyordu).
        throw buildApiHttpError(await readErrorBody(response), response.status, "İndirme hatası");
      }
      const blob = await response.blob();
      alertOutputWarnings(response);
      return { data: blob as unknown as T };
    }
    const data = await this.request<T>(endpoint, { signal: options?.signal });
    return { data };
  }

  async post<T = any>(endpoint: string, body?: any, options?: { signal?: AbortSignal; headers?: Record<string, string> }): Promise<{ data: T }> {
    // FormData için özel işlem
    if (body instanceof FormData) {
      const token = this.getToken();
      const headers: HeadersInit = {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...options?.headers,
      };
      // Content-Type'ı kaldır, browser otomatik ayarlasın
      delete (headers as any)["Content-Type"];
      
      const response = await fetch(`${API_URL}/api${endpoint}`, {
        method: "POST",
        headers,
        body,
      });
      
      if (!response.ok) {
        // OWN-12 ADIM A (Faz 4): kanonik hata sozlesmesi. Multipart `Content-Type` YUKARIDA
        // bilerek silinir (boundary'yi tarayici koyar) — o davranis DEGISMEDI.
        throw buildApiHttpError(await readErrorBody(response), response.status);
      }
      
      const data = await response.json();
      return { data };
    }
    
    const data = await this.request<T>(endpoint, {
      signal: options?.signal,
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
    });
    return { data };
  }

  async put<T = any>(endpoint: string, body?: any): Promise<{ data: T }> {
    const data = await this.request<T>(endpoint, {
      method: "PUT",
      body: body ? JSON.stringify(body) : undefined,
    });
    return { data };
  }

  // O-1: gövde YALNIZ verildiğinde eklenir (ör. avukat pasifleştirmede `replacementLawyerId`);
  // gövdesiz çağrılar öncekiyle aynı isteği gönderir.
  async delete<T = any>(endpoint: string, body?: unknown): Promise<{ data: T }> {
    const data = await this.request<T>(endpoint, {
      method: "DELETE",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { data };
  }

  // Automation
  async getAutomationStats() {
    return this.request<any>("/automation/stats");
  }

  async toggleAutoMode(caseId: string) {
    return this.request<any>(`/automation/cases/${caseId}/toggle-auto`, {
      method: "POST",
    });
  }

  // AI
  async getAiStats() {
    return this.request<any>("/ai/stats");
  }

  async getAiSuggestions(caseId: string) {
    return this.request<any>(`/ai/case/${caseId}/suggest`);
  }

  async getAiPrediction(caseId: string) {
    return this.request<any>(`/ai/case/${caseId}/predict`);
  }

  // Case Status
  async getStatusList() {
    return this.request<any>("/case-status/list");
  }

  // P3-2C-FE: confirmationToken OPSİYONEL — guarded-edge CONFIRM_REQUIRED retry'ında envelope.confirmation.token
  // body'ye eklenir (backend P3-2C consume eder). Verilmezse mevcut davranış AYNEN (backend default OFF → zarf dönmez).
  async changeCaseStatus(caseId: string, status: string, reason?: string, confirmationToken?: string) {
    return this.request<any>(`/case-status/${caseId}/change`, {
      method: "POST",
      body: JSON.stringify({ status, reason, ...(confirmationToken ? { confirmationToken } : {}) }),
    });
  }

  async getCaseStatusHistory(caseId: string) {
    return this.request<any>(`/case-status/${caseId}/history`);
  }

  // Generic PATCH
  async patch<T = any>(endpoint: string, body?: any): Promise<{ data: T }> {
    const data = await this.request<T>(endpoint, {
      method: "PATCH",
      body: body ? JSON.stringify(body) : undefined,
    });
    return { data };
  }

  // ============================================
  // ValidationGate API
  // ============================================

  /**
   * Belirli bir gate icin dosyayi validate et
   */
  async validateGate(caseId: string, gateId: string, additionalData?: Record<string, any>) {
    return this.request<ValidationGateResult>(`/validation-gate/${caseId}/validate/${gateId}`, {
      method: "POST",
      body: additionalData ? JSON.stringify(additionalData) : undefined,
    });
  }

  /**
   * Tum gate'leri validate et
   */
  async validateAllGates(caseId: string, additionalData?: Record<string, any>) {
    return this.request<Record<string, ValidationGateResult>>(`/validation-gate/${caseId}/validate-all`, {
      method: "POST",
      body: additionalData ? JSON.stringify(additionalData) : undefined,
    });
  }

  /**
   * Gate 1 - Takip Olusturma validasyonu
   */
  async validateCaseCreation(caseId: string, additionalData?: Record<string, any>) {
    return this.request<ValidationGateResult>(`/validation-gate/${caseId}/case-creation`, {
      method: "POST",
      body: additionalData ? JSON.stringify(additionalData) : undefined,
    });
  }

  /**
   * Gate 2 - Ornek 1 Uretimi validasyonu
   */
  async validateOrnek1Generation(caseId: string, additionalData?: Record<string, any>) {
    return this.request<ValidationGateResult>(`/validation-gate/${caseId}/ornek1-generation`, {
      method: "POST",
      body: additionalData ? JSON.stringify(additionalData) : undefined,
    });
  }

  /**
   * Gate 3 - Tebligat validasyonu
   */
  async validateServiceOfProcess(caseId: string, additionalData?: Record<string, any>) {
    return this.request<ValidationGateResult>(`/validation-gate/${caseId}/service-of-process`, {
      method: "POST",
      body: additionalData ? JSON.stringify(additionalData) : undefined,
    });
  }

  /**
   * Gate 4 - UYAP Gonderimi validasyonu
   */
  async validateUyapIntegration(caseId: string, additionalData?: Record<string, any>) {
    return this.request<ValidationGateResult>(`/validation-gate/${caseId}/uyap-integration`, {
      method: "POST",
      body: additionalData ? JSON.stringify(additionalData) : undefined,
    });
  }

  /**
   * Validasyon kurallarini getir
   */
  async getValidationRules() {
    return this.request<ValidationRulesResponse>("/validation-gate/rules");
  }

  /**
   * PR-D4e-3c/D4e-4: Haciz öncesi saha istihbaratı soft-uyarıları + risk read-model (read-only, blok yok).
   * warnings[] geriye uyum için kalır; debtors[] borçlu-bazlı seviye+nedenler, overallLevel rollup.
   */
  async getPreHacizIntelligence(caseId: string) {
    return this.request<{
      caseId: string;
      isValid: boolean;
      warnings: { id: string; path: string; severity: string; message: string }[];
      debtors: { debtorId: string; name: string; level: PreHacizRiskLevel; score: number; reasons: { id: string; message: string; severity: string }[] }[];
      overallLevel: PreHacizRiskLevel;
    }>(`/validation-gate/${caseId}/pre-haciz-intelligence`);
  }

  /**
   * Politika degerini getir
   */
  async getValidationPolicy(key: string) {
    return this.request<{ key: string; value: any }>(`/validation-gate/policy?key=${encodeURIComponent(key)}`);
  }

  /**
   * PR-D4e-7: Dosyanın haciz gönderim KARAR-ANI audit kayıtları (read-only, salt görüntü).
   * Mevcut GET /audit/logs yeniden kullanılır (tenant-scoped); yeni endpoint yok.
   */
  async getCaseHacizAudits(caseId: string, page = 1, limit = 20) {
    const params = new URLSearchParams({
      entityType: "CASE",
      entityId: caseId,
      action: "HACIZ_REQUEST_SUBMITTED",
      page: String(page),
      limit: String(limit),
    });
    return this.request<{
      logs: HacizAuditLog[];
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    }>(`/audit/logs?${params.toString()}`);
  }

  /**
   * Cek tazminati bilgisi
   */
  async getCheckCompensationInfo() {
    return this.request<CheckCompensationInfo>("/validation-gate/check-compensation-info");
  }

  /**
   * Adres onerileri
   */
  async getAddressSuggestions() {
    return this.request<AddressSuggestionsResponse>("/validation-gate/address-suggestions");
  }

  // ============================================
  // Case Instrument (Cek/Senet) API
  // ============================================

  async createInstrument(data: Omit<CaseInstrument, 'id' | 'createdAt'>) {
    return this.request<CaseInstrument>("/case-instruments", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getInstrumentsByCase(caseId: string) {
    return this.request<CaseInstrument[]>(`/case-instruments/case/${caseId}`);
  }

  async getInstrument(id: string) {
    return this.request<CaseInstrument>(`/case-instruments/${id}`);
  }

  async updateInstrument(id: string, data: Partial<CaseInstrument>) {
    return this.request<CaseInstrument>(`/case-instruments/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async deleteInstrument(id: string) {
    return this.request<void>(`/case-instruments/${id}`, { method: "DELETE" });
  }

  async getInstrumentsTotal(caseId: string) {
    return this.request<{ total: number }>(`/case-instruments/case/${caseId}/total`);
  }

  /**
   * A1 Faz 2b-B — SAF kambiyo zinciri analizi (hamil + ADAY müracaat borçluları).
   * POST /case-instruments/chain/analyze (2a motoru; #384). DB'ye dokunmaz, kayıt YARATMAZ.
   * Kalıcılık ayrıdır: zinciri kaydetmek için updateInstrument(id, { endorsers, avals }).
   */
  async analyzeInstrumentChain(chain: InstrumentChain) {
    return this.request<ChainAnalysis>("/case-instruments/chain/analyze", {
      method: "POST",
      body: JSON.stringify(chain),
    });
  }

  // ============================================
  // Case Lease (Kira) API
  // ============================================

  async createLease(data: Omit<CaseLease, 'id' | 'createdAt'>) {
    return this.request<CaseLease>("/case-leases", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getLeaseByCase(caseId: string) {
    return this.request<CaseLease | null>(`/case-leases/case/${caseId}`);
  }

  async getLease(id: string) {
    return this.request<CaseLease>(`/case-leases/${id}`);
  }

  async updateLease(id: string, data: Partial<CaseLease>) {
    return this.request<CaseLease>(`/case-leases/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async deleteLease(id: string) {
    return this.request<void>(`/case-leases/${id}`, { method: "DELETE" });
  }

  async getLeaseDebt(caseId: string) {
    return this.request<{ total: number; months: number; monthlyRent: number }>(`/case-leases/case/${caseId}/debt`);
  }

  // ============================================
  // Case Judgment (Ilam) API
  // ============================================

  async createJudgment(data: Omit<CaseJudgment, 'id' | 'createdAt'>) {
    return this.request<CaseJudgment>("/case-judgments", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getJudgmentByCase(caseId: string) {
    return this.request<CaseJudgment | null>(`/case-judgments/case/${caseId}`);
  }

  async getJudgment(id: string) {
    return this.request<CaseJudgment>(`/case-judgments/${id}`);
  }

  async updateJudgment(id: string, data: Partial<CaseJudgment>) {
    return this.request<CaseJudgment>(`/case-judgments/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async deleteJudgment(id: string) {
    return this.request<void>(`/case-judgments/${id}`, { method: "DELETE" });
  }

  async getJudgmentTotal(caseId: string) {
    return this.request<{ total: number; judgmentAmount: number; monthlyNafaka: number }>(`/case-judgments/case/${caseId}/total`);
  }

  // ============================================
  // Case Collateral (Rehin/Ipotek) API
  // ============================================

  async createCollateral(data: Omit<CaseCollateral, 'id' | 'createdAt'>) {
    return this.request<CaseCollateral>("/case-collaterals", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getCollateralsByCase(caseId: string) {
    return this.request<CaseCollateral[]>(`/case-collaterals/case/${caseId}`);
  }

  /** Dosya sayfasındaki rehin bölümü: boş bırakılan alan boş metin olarak gider ve kayıtta silinir. */
  async createPledge(caseId: string, data: Record<string, string>) {
    return this.request<CaseCollateral>("/case-collaterals", { method: "POST", body: JSON.stringify({ caseId, ...data }) });
  }

  async updatePledge(id: string, data: Record<string, string>) {
    return this.request<CaseCollateral>(`/case-collaterals/${id}`, { method: "PUT", body: JSON.stringify(data) });
  }

  async getCollateral(id: string) {
    return this.request<CaseCollateral>(`/case-collaterals/${id}`);
  }

  async updateCollateral(id: string, data: Partial<CaseCollateral>) {
    return this.request<CaseCollateral>(`/case-collaterals/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async deleteCollateral(id: string) {
    return this.request<void>(`/case-collaterals/${id}`, { method: "DELETE" });
  }

  async getCollateralsTotal(caseId: string) {
    return this.request<{ totalEstimated: number; totalMortgage: number; count: number }>(`/case-collaterals/case/${caseId}/total`);
  }

  // ============================================
  // Template Engine API
  // ============================================

  /**
   * Takip Talebi oluştur (text formatında)
   */
  async generateTakipTalebi(data: TemplateData): Promise<GeneratedDocument> {
    return this.request<GeneratedDocument>("/template-engine/takip-talebi", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Takip Talebi oluştur - Case ID ile
   */
  async generateTakipTalebiFromCase(caseId: string): Promise<GeneratedDocument> {
    return this.request<GeneratedDocument>(`/template-engine/takip-talebi/case/${caseId}`);
  }

  /**
   * Takip Talebi önizleme (HTML formatında)
   */
  async previewTakipTalebi(data: TemplateData): Promise<{ html: string }> {
    return this.request<{ html: string }>("/template-engine/takip-talebi/preview", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Takip talebi taslak belgesi (PDF / Word / XML) — ortak kimlik doğrulama (`getToken`: "Beni hatırla" açıkken
   * localStorage, kapalıyken sessionStorage) ve kanonik hata sözleşmesi (sunucu mesajı + `code` KORUNUR; ör.
   * `BELGE_TURU_BELIRSIZ`). Sihirbaz düğmeleri önceden yalnız localStorage'a bakıyor, oturum saklanmadığında
   * "Oturum süresi dolmuş" diyordu.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - downloadTakipTalebiPdf / downloadTakipTalebiWord / downloadTakipTalebiXml
   * /// </remarks>
   */
  private async postTemplateBlob(path: string, data: unknown, fallbackMessage: string): Promise<Blob> {
    const token = this.getToken();
    const response = await fetch(`${this.getApiUrl()}/api/template-engine/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(data),
    });
    if (!response.ok) throw buildApiHttpError(await readErrorBody(response), response.status, fallbackMessage);
    return response.blob();
  }

  /**
   * Takip Talebi PDF indir
   * /// <remarks>Çağrıldığı yerler: ProfessionalClaimItemForm (sihirbaz taslak belge düğmeleri)</remarks>
   */
  async downloadTakipTalebiPdf(data: TemplateData | Record<string, unknown>): Promise<Blob> {
    return this.postTemplateBlob("takip-talebi/pdf", data, "PDF indirme hatası");
  }

  /**
   * Takip Talebi Word indir
   * /// <remarks>Çağrıldığı yerler: ProfessionalClaimItemForm (sihirbaz taslak belge düğmeleri)</remarks>
   */
  async downloadTakipTalebiWord(data: TemplateData | Record<string, unknown>): Promise<Blob> {
    return this.postTemplateBlob("takip-talebi/word", data, "Word indirme hatası");
  }

  /**
   * Takip Talebi UYAP XML indir (istemci verisiyle taslak)
   * /// <remarks>Çağrıldığı yerler: ProfessionalClaimItemForm (sihirbaz taslak belge düğmeleri)</remarks>
   */
  async downloadTakipTalebiXml(data: TemplateData | Record<string, unknown>): Promise<Blob> {
    return this.postTemplateBlob("takip-talebi/xml", data, "XML indirme hatası");
  }

  /**
   * Takip Talebi UDF oluştur (UYAP için)
   */
  async generateTakipTalebiUdf(data: TemplateData): Promise<UdfDocument> {
    return this.request<UdfDocument>("/template-engine/takip-talebi/udf", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Dosyadan belge (GET /api/template-engine/case/:id/:format?type=…). Oturum anahtarı merkezi depolamadan
   * (sessionStorage / localStorage); hata yanıtında sunucunun metni taşınır (F02 kabul UB-6).
   */
  private async getCaseTemplateBlob(
    caseId: string,
    format: 'pdf' | 'word' | 'xml',
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
    fallbackMessage: string,
  ): Promise<Blob> {
    const token = this.getToken();
    const response = await fetch(`${this.getApiUrl()}/api/template-engine/case/${caseId}/${format}?type=${documentType}`, {
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
      },
    });
    if (!response.ok) throw buildApiHttpError(await readErrorBody(response), response.status, fallbackMessage);
    alertOutputWarnings(response);
    return response.blob();
  }

  /**
   * Case ID'den PDF indir
   * /// <remarks>Çağrıldığı yerler: dosya detay başlığı "PDF İndir"</remarks>
   */
  async downloadPdfFromCase(caseId: string, documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi'): Promise<Blob> {
    return this.getCaseTemplateBlob(caseId, 'pdf', documentType, "PDF indirme hatası");
  }

  /**
   * Case ID'den Word indir
   * /// <remarks>Çağrıldığı yerler: dosya detay başlığı "Word İndir"</remarks>
   */
  async downloadWordFromCase(caseId: string, documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi'): Promise<Blob> {
    return this.getCaseTemplateBlob(caseId, 'word', documentType, "Word indirme hatası");
  }

  /**
   * Case ID'den XML indir
   * /// <remarks>Çağrıldığı yerler: dosya detay başlığı "XML İndir"</remarks>
   */
  async downloadXmlFromCase(caseId: string, documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi'): Promise<Blob> {
    return this.getCaseTemplateBlob(caseId, 'xml', documentType, "XML indirme hatası");
  }

  /**
   * Onay bekleyen belge metninin filigranlı taslağı; belge kaydı oluşmaz.
   * /// <remarks>Çağrıldığı yerler: PendingTextPreview (dosya sayfası, belge ekranı)</remarks>
   */
  async downloadApprovalPreview(caseId: string, documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri', format: 'pdf' | 'docx'): Promise<Blob> {
    const token = this.getToken();
    const response = await fetch(`${this.getApiUrl()}/api/template-engine/case/${caseId}/onay-taslagi?type=${documentType}&format=${format}`, {
      headers: { ...(token && { Authorization: `Bearer ${token}` }) },
    });
    if (!response.ok) throw buildApiHttpError(await readErrorBody(response), response.status, "Taslak alınamadı");
    return response.blob();
  }

  /**
   * Haciz müzekkeresi, satış talebi, 89 ihbarnamesi ve alacak haczi talebi. `draft`: metni onay bekleyen belgenin taslak ibareli hâli.
   * /// <remarks>Çağrıldığı yerler: LetterDownloadButtons (dosya sayfası)</remarks>
   */
  async downloadCaseLetter(caseId: string, letter: CaseLetter, body: Record<string, unknown>, format: LetterFormat, draft = false): Promise<Blob> {
    const token = this.getToken();
    const suffix = draft ? `/taslak?format=${format}` : format === 'docx' ? '/word' : '';
    const response = await fetch(`${this.getApiUrl()}/api/documents/case/${caseId}/${letter}${suffix}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw buildApiHttpError(await readErrorBody(response), response.status, "Belge oluşturulamadı");
    return response.blob();
  }

  /**
   * Case ID'den UDF oluştur (UYAP için)
   */
  async generateUdfFromCase(caseId: string, documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi'): Promise<UdfDocument> {
    return this.request<UdfDocument>(`/template-engine/case/${caseId}/udf?type=${documentType}`);
  }

  /**
   * Mevcut şablon listesi
   */
  async getTemplates(): Promise<Array<{ code: string; name: string; category: string }>> {
    return this.request<Array<{ code: string; name: string; category: string }>>("/template-engine/templates");
  }

  // ============================================
  // İhtiyati Haciz API
  // ============================================

  /**
   * İhtiyati haciz kararı oluştur
   */
  async createPrecautionaryOrder(data: {
    caseId: string;
    orderType?: string;
    courtName: string;
    courtCity?: string;
    decisionDate: string;
    decisionNo?: string;
    scopeNote?: string;
    coveredDebtorIds?: string[];
    securedAmount: number;
    currency?: string;
    requiresSecurityDeposit?: boolean;
    securityDepositAmount?: number;
    securityDepositType?: 'NAKIT' | 'TEMINAT_MEKTUBU' | 'GAYRIMENKUL' | 'KEFALET' | 'DIGER';
    securityDepositNote?: string;
    notes?: string;
  }) {
    return this.request<any>("/precautionary-orders", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * İhtiyati haciz kararını getir
   */
  async getPrecautionaryOrder(id: string) {
    return this.request<any>(`/precautionary-orders/${id}`);
  }

  /**
   * Dosyaya ait ihtiyati haciz kararlarını getir
   */
  async getPrecautionaryOrdersByCase(caseId: string) {
    return this.request<any[]>(`/precautionary-orders/case/${caseId}`);
  }

  /**
   * İhtiyati haciz kararını güncelle
   */
  async updatePrecautionaryOrder(id: string, data: any) {
    return this.request<any>(`/precautionary-orders/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  /**
   * İhtiyati haciz kararını uygula
   */
  async applyPrecautionaryOrder(id: string) {
    return this.request<any>(`/precautionary-orders/${id}/apply`, {
      method: "POST",
    });
  }

  /**
   * İhtiyati haciz kararını kaldır
   */
  async liftPrecautionaryOrder(id: string, reason?: string) {
    return this.request<any>(`/precautionary-orders/${id}/lift`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  }

  /**
   * İhtiyati haciz kararını sil
   */
  async deletePrecautionaryOrder(id: string) {
    return this.request<any>(`/precautionary-orders/${id}`, {
      method: "DELETE",
    });
  }

  /**
   * İhtiyati haciz masraf kalemi ekle
   */
  async addPrecautionaryCost(orderId: string, data: {
    costType: 'HARC' | 'POSTA' | 'VEKALET' | 'TEMINAT' | 'YEDIEMIN' | 'BILIRKISI' | 'MUHAFAZA' | 'DIGER';
    amount: number;
    currency?: string;
    description?: string;
    label?: string;
    isClaimedInEnforcement?: boolean;
  }) {
    return this.request<any>(`/precautionary-orders/${orderId}/costs`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * İhtiyati haciz masraf kalemini güncelle
   */
  async updatePrecautionaryCost(costId: string, data: any) {
    return this.request<any>(`/precautionary-orders/costs/${costId}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  /**
   * İhtiyati haciz masraf kalemini sil
   */
  async deletePrecautionaryCost(costId: string) {
    return this.request<any>(`/precautionary-orders/costs/${costId}`, {
      method: "DELETE",
    });
  }

  /**
   * İhtiyati haciz masraflarının toplamını hesapla
   */
  async getPrecautionaryCostsTotal(orderId: string) {
    return this.request<{ total: number; claimedTotal: number; count: number; claimedCount: number }>(`/precautionary-orders/${orderId}/costs/total`);
  }

  // ============================================
  // İlgili Davalar (Related Lawsuits) API
  // ============================================

  /**
   * Tüm dava türlerini getir
   */
  async getRelatedLawsuitTypes() {
    return this.request<{ types: any[] }>('/related-lawsuits/types');
  }

  /**
   * Takip türüne göre dava türlerini getir
   */
  async getRelatedLawsuitTypesByCaseType(caseType: string) {
    return this.request<{ caseType: string; types: any[] }>(`/related-lawsuits/types/by-case-type?caseType=${caseType}`);
  }

  /**
   * Aşamaya göre dava türlerini getir
   */
  async getRelatedLawsuitTypesByStage(stage: string) {
    return this.request<{ stage: string; types: any[] }>(`/related-lawsuits/types/by-stage?stage=${stage}`);
  }

  /**
   * Dosya için açılabilecek davaları kontrol et
   */
  async checkAvailableLawsuits(data: {
    caseType: string;
    stage: string;
    instrumentType?: string;
    instrumentDates?: {
      presentationDate?: string;
      maturityDate?: string;
      objectionDate?: string;
    };
  }) {
    return this.request<{ lawsuits: any[] }>('/related-lawsuits/check-available', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Dosya için dava önerileri al
   */
  async getRelatedLawsuitRecommendations(data: {
    caseType: string;
    stage: string;
    instrumentType?: string;
    instrumentDates?: {
      presentationDate?: string;
      maturityDate?: string;
      objectionDate?: string;
    };
  }) {
    return this.request<{ recommendations: any[] }>('/related-lawsuits/recommendations', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Karşılıksız çek şikayet dilekçesi verilerini hazırla
   */
  async prepareKarsiliksizCekPetition(data: {
    creditor: { name: string; identityNo?: string; address?: string };
    debtor: { name: string; identityNo?: string; address?: string };
    instrument: {
      serialNo: string;
      amount: number;
      currency?: string;
      bank: string;
      branch?: string;
      presentationDate: string;
      dishonorDate?: string;
      issuePlace?: string;
    };
    lawyer?: { name: string; barNumber: string };
  }) {
    return this.request<{
      data: any;
      templateInfo: any;
      uyapDavaTuru: string;
      courtType: string;
    }>('/related-lawsuits/prepare/karsiliksiz-cek', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * UYAP dava türü kodunu getir
   */
  async getUyapLawsuitCode(lawsuitCode: string) {
    return this.request<{
      lawsuitCode: string;
      uyapDavaTuru: string;
      courtType: string;
    }>(`/related-lawsuits/uyap-code/${lawsuitCode}`);
  }

  /**
   * API URL'ini al (private helper)
   */
  private getApiUrl(): string {
    return resolveApiBaseUrl();
  }

  // ============================================
  // Tebligat API
  // ============================================

  async createTebligat(data: Omit<Tebligat, 'id' | 'createdAt' | 'status'>) {
    return this.request<Tebligat>("/tebligat", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getTebligatsByCase(caseId: string) {
    return this.request<Tebligat[]>(`/tebligat/case/${caseId}`);
  }

  async getTebligatsByCaseDebtor(caseDebtorId: string) {
    return this.request<Tebligat[]>(`/tebligat/case-debtor/${caseDebtorId}`);
  }

  async getTebligat(id: string) {
    return this.request<Tebligat>(`/tebligat/${id}`);
  }

  async updateTebligat(id: string, data: Partial<Tebligat>) {
    return this.request<Tebligat>(`/tebligat/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async markTebligatAsSent(id: string, barcodeNo?: string) {
    return this.request<Tebligat>(`/tebligat/${id}/send`, {
      method: "POST",
      body: JSON.stringify({ barcodeNo }),
    });
  }

  async recordPttResult(id: string, data: {
    /** Yalnız borçlu bağı olmayan eski tebligatta: sonucun ait olduğu dosya borçlusu */
    caseDebtorId?: string;
    pttResult: TebligatPttResult;
    pttResultDate?: string;
    pttResultNote?: string;
    barcodeNo?: string;
    tk21Type?: 'TK_21_1' | 'TK_21_2' | 'TK_20';
    muhtarlikDate?: string;
    ilanDate?: string;
    /** Kullanıcının açık işareti: ihbarname muhtara bırakıldığı gün kapıya yapıştırıldı */
    noticeSameDay?: boolean;
    tk20CompletionMode?: Tk20CompletionMode;
    tk20CompletionDate?: string;
    substituteRecipientBasis?: SubstituteRecipientBasis;
  }) {
    return this.request<{ tebligat: Tebligat; nextAction: TebligatNextAction; message: string }>(`/tebligat/${id}/ptt-result`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /** Tebliğ gününü evrakın üzerinde düzeltir; elektronik ve ilanen tebligatta ilk günü yazar. Verilmeyen gün değişmez. */
  async correctServiceDate(id: string, data: CorrectServiceDateInput) {
    return this.request<{ serviceTerm: ServiceTermDTO | null; cardFollowed: boolean; message: string }>(`/tebligat/${id}/service-date`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async checkAddressPriority(caseId: string, caseDebtorId?: string, addressType?: TebligatAddressType) {
    const params = new URLSearchParams();
    if (caseDebtorId) params.set('caseDebtorId', caseDebtorId);
    if (addressType) params.set('addressType', addressType);
    return this.request<{
      currentAddressType: TebligatAddressType;
      canUseMernis: boolean;
      mustUseBilinen: boolean;
      suggestedAction: TebligatNextAction;
      message: string;
    }>(`/tebligat/check-priority/${caseId}?${params}`);
  }

  async createMernisTebligat(id: string, mernisAddress: string) {
    return this.request<Tebligat>(`/tebligat/${id}/create-mernis`, {
      method: "POST",
      body: JSON.stringify({ mernisAddress }),
    });
  }

  async getTebligatSummary(caseId?: string) {
    const query = caseId ? `?caseId=${caseId}` : '';
    return this.request<TebligatSummary>(`/tebligat/summary${query}`);
  }

  async getPendingTebligatActions() {
    return this.request<Tebligat[]>("/tebligat/pending-actions");
  }

  // PTT Barkod Sorgulama
  async trackPttBarcode(barcodeNo: string) {
    return this.request<PttTrackingResult>(`/tebligat/ptt-track/${barcodeNo}`);
  }

  async trackPttBarcodesBulk(barcodeNos: string[]) {
    return this.request<Record<string, PttTrackingResult>>("/tebligat/ptt-track-bulk", {
      method: "POST",
      body: JSON.stringify({ barcodeNos }),
    });
  }

  // UETS/KEP
  async checkUetsRegistration(tcVkn: string) {
    return this.request<UetsRecipient>(`/tebligat/uets-check/${tcVkn}`);
  }

  async sendTebligatViaUets(id: string, subject: string, content: string) {
    return this.request<{ success: boolean; uetsNo?: string; errorMessage?: string }>(`/tebligat/${id}/send-uets`, {
      method: "POST",
      body: JSON.stringify({ subject, content }),
    });
  }

  async sendTebligatViaKep(id: string, subject: string, content: string) {
    return this.request<{ success: boolean; kepNo?: string; errorMessage?: string }>(`/tebligat/${id}/send-kep`, {
      method: "POST",
      body: JSON.stringify({ subject, content }),
    });
  }

  async checkUetsDeliveryStatus(uetsNo: string) {
    return this.request<{ uetsNo: string; status: string; deliveredAt?: string; readAt?: string }>(`/tebligat/uets-status/${uetsNo}`);
  }

  async determineElectronicChannel(tcVkn: string) {
    return this.request<TebligatChannel | null>(`/tebligat/electronic-channel/${tcVkn}`);
  }

  // ============================================
  // UYAP API
  // ============================================

  async getUyapStatus() {
    return this.request<UyapStatus>("/uyap/status");
  }

  async getUyapStats() {
    return this.request<{ total: number; pending: number; success: number; failed: number }>("/uyap/stats");
  }

  async validateUyapPoa(clientId: string, lawyerId: string) {
    return this.request<UyapPoaValidation>(`/uyap/poa/validate?clientId=${clientId}&lawyerId=${lawyerId}`);
  }

  async validateUyapCasePoa(caseId: string) {
    return this.request<UyapCasePoaValidation>(`/uyap/poa/validate/case/${caseId}`);
  }

  async submitUyapDocument(data: {
    caseId: string;
    documentType: UyapDocumentType;
    documentContent: string;
    documentName: string;
    clientId?: string;
    lawyerId?: string;
  }) {
    return this.request<UyapResponse>("/uyap/document/submit", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async queryUyapCaseStatus(caseId: string, uyapDosyaId?: string) {
    const query = uyapDosyaId ? `?uyapDosyaId=${uyapDosyaId}` : '';
    return this.request<UyapResponse<UyapCaseStatus>>(`/uyap/case/${caseId}/status${query}`);
  }

  async queryUyapDebtorAssets(debtorIdentityNo: string, caseId: string) {
    return this.request<UyapResponse<UyapDebtorAssets>>("/uyap/debtor/assets", {
      method: "POST",
      body: JSON.stringify({ debtorIdentityNo, caseId }),
    });
  }

  async getUyapRequestHistory(caseId?: string, limit?: number) {
    const params = new URLSearchParams();
    if (caseId) params.set('caseId', caseId);
    if (limit) params.set('limit', limit.toString());
    const query = params.toString() ? `?${params}` : '';
    return this.request<UyapRequestLog[]>(`/uyap/history${query}`);
  }

  async sendUyapPaymentOrder(data: {
    caseId: string;
    executionOfficeCode: string;
    creditor: { id?: string; name: string; identityNo?: string; address?: string };
    debtor: { name: string; identityNo?: string; address?: string };
    lawyerId?: string;
    amount: number;
    currency: string;
    interestType?: string;
    interestStartDate?: string;
  }) {
    return this.request<UyapResponse>("/uyap/test/payment-order", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async sendUyapHacizRequest(data: {
    caseId: string;
    // I15-D1-R1: owner-ratified TRIGGER_HACIZ_CASE_DEBTOR_TARGET_UNBOUND düzeltmesi —
    // hangi TAM borçlunun hedeflendiği artık zorunlu ve açık. clientId/lawyerId
    // kaldırıldı (hiçbir zaman authority girdisi değildi, backend artık kabul etmiyor).
    caseDebtorId: string;
    targetType: HacizTargetType;
    targetDetails: Record<string, any>;
    amount: number;
  }) {
    return this.request<UyapResponse>("/uyap/haciz", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async checkUyapTebligat(tebligatId: string) {
    return this.request<UyapResponse>(`/uyap/tebligat/${tebligatId}`);
  }

  async checkUyapMts(referenceNo: string) {
    return this.request<UyapResponse>(`/uyap/mts/${referenceNo}`);
  }

  async retryUyapFailedRequests() {
    return this.request<{ message: string; retriedCount: number }>("/uyap/retry-failed", {
      method: "POST",
    });
  }

  // ============================================
  // Reports API
  // ============================================

  async getDashboardStats() {
    return this.request<DashboardStats>("/reports/dashboard");
  }

  async getClientReport(clientId?: string) {
    const query = clientId ? `?clientId=${clientId}` : '';
    return this.request<ClientReport>(`/reports/client${query}`);
  }

  async getPersonelReport(filters?: { personelId?: string; startDate?: string; endDate?: string }) {
    const params = new URLSearchParams();
    if (filters?.personelId) params.set('personelId', filters.personelId);
    if (filters?.startDate) params.set('startDate', filters.startDate);
    if (filters?.endDate) params.set('endDate', filters.endDate);
    const query = params.toString() ? `?${params}` : '';
    return this.request<import("./work-distribution-api").PersonelReportResponse>(`/reports/personel${query}`);
  }

  async getRiskReport(riskId?: string) {
    const query = riskId ? `?riskId=${riskId}` : '';
    return this.request<RiskReport>(`/reports/risk${query}`);
  }

  async getRiskSummary() {
    return this.request<RiskSummary>("/reports/risk-summary");
  }

  async getGroupReport(groupId: string) {
    return this.request<GroupReport>(`/reports/group/${groupId}`);
  }

  async getCaseDebtReport(caseId: string, calculationDate?: string) {
    const query = calculationDate ? `?calculationDate=${calculationDate}` : '';
    return this.request<CaseDebtReport>(`/reports/case-debt/${caseId}${query}`);
  }

  async getInterestReport(caseId: string, startDate?: string, endDate?: string) {
    const params = new URLSearchParams();
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    const query = params.toString() ? `?${params}` : '';
    return this.request<InterestReport>(`/reports/interest/${caseId}${query}`);
  }

  async getCollectionHistoryReport(filters?: {
    caseId?: string;
    startDate?: string;
    endDate?: string;
    channels?: string[];
    statuses?: string[];
    currency?: string;
  }) {
    const params = new URLSearchParams();
    if (filters?.caseId) params.set('caseId', filters.caseId);
    if (filters?.startDate) params.set('startDate', filters.startDate);
    if (filters?.endDate) params.set('endDate', filters.endDate);
    if (filters?.channels?.length) params.set('channels', filters.channels.join(','));
    if (filters?.statuses?.length) params.set('statuses', filters.statuses.join(','));
    if (filters?.currency) params.set('currency', filters.currency);
    const query = params.toString() ? `?${params}` : '';
    return this.request<CollectionHistoryReport>(`/reports/collection-history${query}`);
  }

  async getCollectionSummary(period?: 'week' | 'month' | 'year', currency?: string) {
    const params = new URLSearchParams();
    if (period) params.set('period', period);
    if (currency) params.set('currency', currency);
    const query = params.size ? `?${params}` : '';
    return this.request<CollectionSummary>(`/reports/collection-summary${query}`);
  }

  async exportCasesAsCsv(filters?: {
    takipTuruId?: string;
    riskId?: string;
    caseStatus?: string;
  }) {
    const params = new URLSearchParams();
    if (filters?.takipTuruId) params.set('takipTuruId', filters.takipTuruId);
    if (filters?.riskId) params.set('riskId', filters.riskId);
    if (filters?.caseStatus) params.set('caseStatus', filters.caseStatus);
    const query = params.toString() ? `?${params}` : '';
    return this.request<{ data: string; contentType: string }>(`/reports/export/cases${query}`);
  }

  // ============================================
  // E-Sign Methods
  // ============================================

  async signDocument(data: ESignRequest): Promise<ESignResponse> {
    return this.request<ESignResponse>("/esign/sign", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getSignStatus(requestId: string): Promise<ESignStatusResponse> {
    return this.request<ESignStatusResponse>(`/esign/status/${requestId}`);
  }

  async getSignLogs(caseId?: string): Promise<ESignLog[]> {
    const query = caseId ? `?caseId=${caseId}` : '';
    return this.request<ESignLog[]>(`/esign/logs${query}`);
  }

  async getAvailableSignProviders(): Promise<{ providers: ESignProvider[]; default: ESignProvider }> {
    return this.request<{ providers: ESignProvider[]; default: ESignProvider }>("/esign/providers");
  }

  async cancelSignRequest(requestId: string): Promise<{ success: boolean; message: string }> {
    return this.request<{ success: boolean; message: string }>(`/esign/cancel/${requestId}`, {
      method: "POST",
    });
  }

  // ============================================
  // Summary Engine Methods (Hesap Özeti Motoru)
  // ============================================

  /**
   * Dosya için hesap özeti hesapla
   */
  async getCaseSummary(caseId: string, asOfDate?: string): Promise<SummaryResult> {
    const query = asOfDate ? `?asOfDate=${asOfDate}` : '';
    return this.request<SummaryResult>(`/summary-engine/case/${caseId}${query}`);
  }

  /**
   * Tahsilat kaydet (TBK 100 ile otomatik dağıtım)
   */
  async recordPayment(caseId: string, data: {
    amount: number;
    entryDate?: string;
    description?: string;
    referenceNo?: string;
    sourceType?: string;
  }): Promise<{ ledgerEntry: any; allocations: any[] }> {
    return this.request<{ ledgerEntry: any; allocations: any[] }>(`/summary-engine/case/${caseId}/payment`, {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /**
   * Kısmi talep güncelle (demandedAmount)
   */
  async updateDemandedAmount(claimItemId: string, demandedAmount: number): Promise<any> {
    return this.request<any>(`/summary-engine/claim-item/${claimItemId}/demanded-amount`, {
      method: "PUT",
      body: JSON.stringify({ demandedAmount }),
    });
  }

  /**
   * Hesap motoru kurallarını getir
   */
  async getSummaryEngineRules(): Promise<{
    rules: any;
    buckets: Record<string, { label: string; include_types: string[]; color?: string }>;
    allocationOrder: string[];
  }> {
    return this.request<any>("/summary-engine/rules");
  }

  /**
   * Bucket listesini getir
   */
  async getSummaryBuckets(): Promise<Record<string, { label: string; include_types: string[]; color?: string }>> {
    return this.request<any>("/summary-engine/buckets");
  }

  /**
   * TBK 100 mahsup sırasını getir
   */
  async getAllocationOrder(): Promise<{ order: string[]; description: string }> {
    return this.request<any>("/summary-engine/allocation-order");
  }

  // ============================================
  // Bank Methods
  // ============================================

  async getBankAccounts(filters?: {
    ownerType?: string;
    ownerId?: string;
    isActive?: boolean;
    isIntegrated?: boolean;
  }): Promise<BankAccount[]> {
    const params = new URLSearchParams();
    if (filters?.ownerType) params.set("ownerType", filters.ownerType);
    if (filters?.ownerId) params.set("ownerId", filters.ownerId);
    if (filters?.isActive !== undefined) params.set("isActive", String(filters.isActive));
    if (filters?.isIntegrated !== undefined) params.set("isIntegrated", String(filters.isIntegrated));
    const query = params.toString() ? `?${params}` : "";
    return this.request<BankAccount[]>(`/bank/accounts${query}`);
  }

  async createBankAccount(data: Omit<BankAccount, 'id' | 'tenantId' | 'createdAt' | 'lastSyncAt'>): Promise<BankAccount> {
    return this.request<BankAccount>("/bank/accounts", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getBankBalance(accountId: string): Promise<BankBalanceResponse> {
    return this.request<BankBalanceResponse>(`/bank/accounts/${accountId}/balance`);
  }

  async getBankTransactions(accountId: string, filters?: {
    startDate?: string;
    endDate?: string;
    transactionType?: BankTransactionType;
    isMatched?: boolean;
    limit?: number;
  }): Promise<BankTransaction[]> {
    const params = new URLSearchParams();
    if (filters?.startDate) params.set("startDate", filters.startDate);
    if (filters?.endDate) params.set("endDate", filters.endDate);
    if (filters?.transactionType) params.set("transactionType", filters.transactionType);
    if (filters?.isMatched !== undefined) params.set("isMatched", String(filters.isMatched));
    if (filters?.limit !== undefined) params.set("limit", String(filters.limit));
    const query = params.toString() ? `?${params}` : "";
    return this.request<BankTransaction[]>(`/bank/accounts/${accountId}/transactions${query}`);
  }

  async syncBankTransactions(accountId: string, startDate?: string, endDate?: string): Promise<BankSyncResult> {
    const body: { startDate?: string; endDate?: string } = {};
    if (startDate) body.startDate = startDate;
    if (endDate) body.endDate = endDate;
    return this.request<BankSyncResult>(`/bank/accounts/${accountId}/sync`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async matchTransactionToCase(transactionId: string, caseId: string): Promise<{ success: boolean; collectionId?: string }> {
    return this.request<{ success: boolean; collectionId?: string }>(`/bank/transactions/${transactionId}/match`, {
      method: "POST",
      body: JSON.stringify({ caseId }),
    });
  }

  async getUnmatchedBankTransactions(limit?: number): Promise<BankTransaction[]> {
    const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return this.request<BankTransaction[]>(`/bank/transactions/unmatched${query}`);
  }

  async sendBankTransfer(data: BankTransferRequest): Promise<BankTransferResponse> {
    return this.request<BankTransferResponse>("/bank/transfer", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getBankStats(): Promise<BankStats> {
    return this.request<BankStats>("/bank/stats");
  }

  // ============================================
  // Payment Instruction API
  // ============================================

  /**
   * Ödeme talimatı oluştur
   */
  async createPaymentInstruction(data: {
    caseId: string;
    payerType: 'DEBTOR' | 'CREDITOR' | 'LAWYER';
    purpose: string;
    amount: number;
    payerName?: string;
    description?: string;
  }) {
    return this.request<PaymentInstructionResult>('/payment-instructions', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Borçlu ödeme talimatı oluştur (kısayol)
   */
  async createDebtorPaymentInstruction(caseId: string, amount: number, debtorName: string) {
    return this.request<PaymentInstructionResult>('/payment-instructions/debtor', {
      method: 'POST',
      body: JSON.stringify({ caseId, amount, debtorName }),
    });
  }

  /**
   * Harç/Masraf ödeme talimatı oluştur (kısayol)
   */
  async createFeePaymentInstruction(caseId: string, purpose: string, amount: number) {
    return this.request<PaymentInstructionResult>('/payment-instructions/fee', {
      method: 'POST',
      body: JSON.stringify({ caseId, purpose, amount }),
    });
  }

  /**
   * Ödeme türlerini listele
   */
  async getPaymentPurposes() {
    return this.request<Array<{
      value: string;
      label: string;
      targetAccount: 'EMANET' | 'HARC' | 'CEZAEVI';
      allowedPayers: Array<'DEBTOR' | 'CREDITOR' | 'LAWYER'>;
    }>>('/payment-instructions/purposes');
  }

  /**
   * Ödeme türlerini ödeyene göre filtrele
   */
  async getPaymentPurposesByPayer(payerType: 'DEBTOR' | 'CREDITOR' | 'LAWYER') {
    return this.request<Array<{ value: string; label: string }>>(
      `/payment-instructions/purposes-by-payer?payerType=${payerType}`
    );
  }

  // ============================================
  // Expense Request API
  // ============================================

  async getExpenseRequest(id: string) {
    return this.request<any>(`/expense-requests/${id}`);
  }

  async getExpenseRequestsByCase(caseId: string) {
    return this.request<any[]>(`/expense-requests/by-case/${caseId}`);
  }

  async getPendingDistributionDecisions(page = 1) {
    return this.request<any>(`/expense-requests/pending-distribution-decisions?page=${page}`);
  }

  async createExpenseRequest(data: { caseId: string; clientId?: string; items: any[]; dueDate?: string; notes?: string; paidByLawyer?: boolean; closedCaseReason?: string; idempotencyKey: string }) {
    return this.request<any>('/expense-requests', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async createExpenseRequestFromPackage(data: {
    caseId: string;
    clientId?: string;
    packageCode: string;
    items: Array<{
      itemCode: string;
      label: string;
      suggestedAmount: number;
      finalAmount: number;
      wasOverridden?: boolean;
    }>;
    dueDate?: string;
    notes?: string;
    sendEmail?: boolean;
    sendSms?: boolean;
    sendWhatsapp?: boolean;
    paidByLawyer?: boolean;
    closedCaseReason?: string;
    idempotencyKey: string;
  }) {
    return this.request<any>('/expense-requests/from-package', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async cancelExpenseRequest(id: string, reason: string) {
    return this.request<any>(`/expense-requests/${id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async getExpensePaymentReversalOptions(id: string, caseId: string): Promise<ExpensePaymentReversalOptions> {
    const value = await this.request<ExpensePaymentReversalOptions>(`/expense-requests/${encodeURIComponent(id)}/payments/reversal-options`);
    if (!value || value.expenseRequestId !== id || value.caseId !== caseId || !Array.isArray(value.payments)
      || new Set(value.payments.map(row => row?.expensePaymentId)).size !== value.payments.length
      || value.payments.some(row => !row || typeof row.expensePaymentId !== 'string' || !row.expensePaymentId
        || typeof row.originalAmount !== 'string' || !/^\d+\.\d{2}$/.test(row.originalAmount)
        || typeof row.currency !== 'string' || !row.currency.trim() || typeof row.paymentDate !== 'string' || !Number.isFinite(Date.parse(row.paymentDate))
        || typeof row.eligible !== 'boolean' || !(row.blockedReason === null || typeof row.blockedReason === 'string')
        || !(row.completedAt === null || (typeof row.completedAt === 'string' && Number.isFinite(Date.parse(row.completedAt))))
        || (row.eligible && (row.completedAt !== null || row.blockedReason !== null))
        || (row.correction !== undefined && (row.eligible || row.completedAt !== null || typeof row.correction?.note !== 'string' || !row.correction.note)))
      || (value.payments.some(row => row.correction) && (!Array.isArray(value.documents)
        || value.documents.some(row => typeof row?.id !== 'string' || !row.id || typeof row.title !== 'string')))) {
      throw new Error('Ödeme düzeltme kaynağı doğrulanamadı');
    }
    return value;
  }

  /** Ödeme düzeltmesi: belgeyle ikinci kişinin onayına gider. Ödeme daha önce düzeltilmişse sunucu o kaydı döner. */
  async requestExpensePaymentCorrection(id: string, paymentId: string, reason: string, documentId: string): Promise<ExpensePaymentReversalResult | ExpensePaymentCorrectionRequest> {
    const value = await this.request<ExpensePaymentReversalResult | ExpensePaymentCorrectionRequest>(`/expense-requests/${encodeURIComponent(id)}/payments/${encodeURIComponent(paymentId)}/reverse`, {
      method: 'POST', body: JSON.stringify({ reason, documentId }),
    });
    if (value?.status !== 'PENDING_APPROVAL') return this.verifiedReversal(id, paymentId, value);
    if (value.expenseRequestId !== id || value.expensePaymentId !== paymentId || typeof value.officeApprovalRequestId !== 'string'
      || !value.officeApprovalRequestId || typeof value.message !== 'string' || !value.message) {
      throw new Error('Onay talebinin sonucu doğrulanamadı; güncel kayıtları yeniden okuyun');
    }
    return value;
  }

  private verifiedReversal(id: string, paymentId: string, value: ExpensePaymentReversalResult): ExpensePaymentReversalResult {
    if (!value || value.expenseRequestId !== id || value.expensePaymentId !== paymentId
      || !['CREATED', 'REPLAYED'].includes(value.status) || typeof value.expensePaymentReversalId !== 'string' || !value.expensePaymentReversalId
      || typeof value.originalAmount !== 'string' || !/^\d+\.\d{2}$/.test(value.originalAmount)
      || typeof value.currency !== 'string' || !value.currency.trim() || typeof value.completedAt !== 'string' || !Number.isFinite(Date.parse(value.completedAt))) {
      throw new Error('Ters kayıt sonucu doğrulanamadı; güncel kayıtları yeniden okuyun');
    }
    return value;
  }

  // ============================================
  // NEW Expense Request API Methods
  // ============================================

  /**
   * Aşama bazlı masraf seti oluştur
   *
   * `idempotencyKey` ZORUNLUDUR ve KULLANICI İŞLEMİ başına bir kez üretilir (`createIdempotencyKey('stage-expense')`):
   * çift tıklama / yeniden deneme AYNI anahtarı, meşru yeni işlem (ikinci haciz masrafı gibi) YENİ anahtarı gönderir.
   * Sunucu aynı büro + anahtar + aynı içerikte yeni talep yazmaz, mevcut talebi `idempotentReplay: true` ile döndürür;
   * aynı anahtar farklı dosya / aşamayla gelirse 409. OPENING aşaması anahtar kabul etmez (açılış ucu kullanılır).
   */
  async createStageExpenses(caseId: string, stageCode: string, idempotencyKey: string, clientId?: string) {
    return this.request<any>(`/expense-requests/case/${caseId}/stage/${stageCode}`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey, clientId }),
    });
  }

  /**
   * Ödeme kaydet
   */
  async recordExpensePayment(id: string, payment: ExpensePaymentCommand) {
    return this.request<any>(`/expense-requests/${id}/payment`, {
      method: 'POST',
      body: JSON.stringify(payment),
    });
  }

  async getActualExpenseSummary(caseId: string) {
    return this.request<ActualExpenseSummary>(`/cases/${encodeURIComponent(caseId)}/balance/expense-actual-summary`);
  }

  /**
   * Gate durumu kontrol et
   */
  async checkExpenseGate(caseId: string) {
    return this.request<{
      isBlocked: boolean;
      blockingExpenses: any[];
      // Sunucu sözleşmesi (GateCheckResult): bloklayan talepler birden çok para birimindeyse tek sayı YOKTUR (null);
      // ayrım `totalPendingByCurrency` alanındadır. Yalnız TRY talepte alan gelmez ve `totalPending` TL toplamıdır.
      totalPending: number | null;
      totalPendingByCurrency?: Array<{ currency: string; amount: number }>;
      message?: string;
    }>(`/expense-requests/case/${caseId}/gate-status`);
  }

  /**
   * UYAP işlem izni kontrol et
   */
  async canPerformUyapAction(caseId: string, actionType: string) {
    return this.request<{ canPerform: boolean; actionType: string }>(`/expense-requests/case/${caseId}/can-perform/${actionType}`);
  }

  /**
   * E-posta gönder
   */
  async sendExpenseEmail(id: string) {
    return this.request<any>(`/expense-requests/${id}/send-email`, {
      method: 'POST',
    });
  }

  /**
   * Hatırlatma gönder
   */
  async sendExpenseReminder(id: string) {
    return this.request<any>(`/expense-requests/${id}/send-reminder`, {
      method: 'POST',
    });
  }

  /** Talebin sonucu belirsiz kalmış gönderimleri ve kullanıcının bunları kapatıp kapatamayacağı (F07 K2). */
  async getExpenseSendClosure(id: string) {
    return this.request<ExpenseSendClosureView>(`/expense-requests/${id}/send-closure`);
  }

  /** Sonucu belirsiz gönderimi gerekçeyle kapatır; hiçbir şey göndermez, güncel durumu döner. */
  async closeExpenseSend(id: string, command: { notificationId: string; reason: string }) {
    return this.request<ExpenseSendClosureView>(`/expense-requests/${id}/close-send`, {
      method: 'POST',
      body: JSON.stringify(command),
    });
  }

  /**
   * Gecikme görevi oluştur
   */
  async createExpenseOverdueTask(id: string) {
    return this.request<any>(`/expense-requests/${id}/create-overdue-task`, {
      method: 'POST',
    });
  }

  /**
   * Tek masraf için 3 görünüm
   */
  async getExpenseThreeView(id: string) {
    return this.request<{
      task: any;
      finance: any;
      clientRequest: any;
    }>(`/expense-requests/${id}/three-view`);
  }

  /**
   * Dosya için tüm masrafların 3 görünümü
   */
  async getExpenseThreeViewForCase(caseId: string) {
    return this.request<Array<{
      task: any;
      finance: any;
      clientRequest: any;
    }>>(`/expense-requests/case/${caseId}/three-view`);
  }

  // ============================================
  // Cost Package API (Masraf Paketleri)
  // ============================================

  async getCostPackages() {
    return this.request<any[]>('/cost-packages');
  }

  /** W4 D1 — kanonik masraf kalemi kataloğu (API tek kaynak; web sabit liste taşımaz). */
  async getExpenseCatalog() {
    return this.request<Array<{ code: string; officeLabel: string; clientLabel: string; group: string; manualDescriptionRequired: boolean }>>('/expense-requests/catalog');
  }

  async getCostPackage(code: string) {
    return this.request<any>(`/cost-packages/${code}`);
  }

  /**
   * `acceptIncomplete`: çağıran, hesaplanamayan kalem içeren (eksik) öneriyi gösterebildiğini beyan eder. Beyan yoksa
   * sunucu dövizli / karma dosyada eksik öneri döndürmez, gerekçesiyle reddeder (409). Eksik öneride `items` ve
   * `totalSuggested` yalnız hesaplanabilen kalemleri taşır; eksik kalan `incompleteSuggestion` ile bildirilir.
   */
  async computeExpenseRequest(caseId: string, packageCode: string, params?: {
    debtorCount?: number;
    tebligatCount?: number;
    principalAmount?: number;
    acceptIncomplete?: boolean;
  }) {
    return this.request<{
      packageCode: string;
      packageName: string;
      items: Array<{
        itemCode: string;
        label: string;
        suggestedAmount: number;
        finalAmount: number;
        isEditable: boolean;
        calcParams?: any;
        sortOrder: number;
      }>;
      totalSuggested: number;
      messageTemplateCode: string | null;
      incompleteSuggestion?: CostPackageIncompleteSuggestion;
      notices?: CostPackageNotice[];
    }>('/cost-packages/compute', {
      method: 'POST',
      body: JSON.stringify({ caseId, packageCode, ...params }),
    });
  }

  // ============================================
  // Case Balance API (Masraf Bakiyesi)
  // ============================================

  /** İzni eksik kişiye kayıt olsa da olmasa da aynı 403 döner. */
  async getUnownedExpenses(caseId: string): Promise<UnownedExpenses> {
    return this.request<UnownedExpenses>(`/cases/${encodeURIComponent(caseId)}/unowned-expenses`);
  }

  /** Kayıt talebi; ikinci kişi onaylayınca yazılır. */
  async requestUnownedExpense(caseId: string, input: { amount: string; currency: string; expenseDate: string; description: string; reason: string; documentRef: string }) {
    return this.request<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`/cases/${encodeURIComponent(caseId)}/unowned-expenses`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  /** Aktarım talebi (S33-A); ikinci kişi onaylayınca yazılır. */
  async requestUnownedExpenseTransfer(caseId: string, expenseId: string, input: { target: 'CLIENT' | 'OFFICE'; clientId?: string; reason: string; documentRef: string }) {
    return this.request<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`/cases/${encodeURIComponent(caseId)}/unowned-expenses/${encodeURIComponent(expenseId)}/transfer`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  async getManualJournalEntries(caseId: string): Promise<ManualJournalEntries> {
    return this.request<ManualJournalEntries>(`/accounting-journal/cases/${encodeURIComponent(caseId)}/manual-adjustments`);
  }

  /** Fiş talebi; ikinci kişi onaylayınca yazılır. */
  async requestManualJournalEntry(input: ManualJournalRequest) {
    return this.request<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>('/accounting-journal/entries/manual-adjustments', {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  /** Elle yazılmış fişin ters kayıt talebi; ikinci kişi onaylayınca yazılır. */
  async requestJournalReversal(entryId: string, input: { reason: string; caseId: string; evidenceRef: string }) {
    return this.request<{ status: 'PENDING_APPROVAL'; officeApprovalRequestId: string; message: string }>(`/accounting-journal/entries/${encodeURIComponent(entryId)}/reverse`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  async getCaseBalance(caseId: string) {
    return this.request<{
      id: string;
      caseId: string;
      /** Ortak dosyada null; nedeni balanceNotice taşır (S41). */
      balance: number | null;
      lowThreshold: number | null;
      isLow: boolean | null;
      recentLedger: any[];
      balanceNotice?: string;
    }>(`/cases/${caseId}/balance`);
  }

  async getCaseBalanceLedger(caseId: string) {
    return this.request<any[]>(`/cases/${caseId}/balance/ledger`);
  }

  async creditCaseBalance(caseId: string, data: {
    amount: number;
    currency: string;
    source: string;
    sourceId?: string;
    description?: string;
    /** Birden çok müvekkilli dosyada zorunlu (FINAL R04 K2-A). */
    clientId?: string;
  }, idempotencyKey: string) {
    // Dosyanın bütün masraflarını göremeyen kişiye (Y-78) ve ortak dosyada (S41) bakiye null döner, nedeni balanceNotice taşır.
    return this.request<{ success: boolean; newBalance: number | null; ledgerId: string; balanceNotice?: string }>(`/cases/${caseId}/balance/credit`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(data),
    });
  }

  async debitCaseBalance(caseId: string, data: {
    amount: number;
    currency: string;
    source: string;
    sourceId?: string;
    description?: string;
    /** Birden çok müvekkilli dosyada zorunlu (FINAL R04 K2-A). */
    clientId?: string;
  }) {
    return this.request<{ success: boolean; newBalance: number | null; ledgerId: string; isLow: boolean | null; balanceNotice?: string }>(`/cases/${caseId}/balance/debit`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ============================================
  // Stage Trigger API (Aşama Tetikleyici)
  // ============================================

  async triggerStage(caseId: string, eventCode: string, params?: {
    estimatedAmount?: number;
    tebligatCount?: number;
    debtorCount?: number;
    notes?: string;
  }) {
    return this.request<{
      action: 'OPEN_EXPENSE_MODAL' | 'READY' | 'OFFER_DEBIT_OR_REQUEST' | 'DEBIT_FROM_BALANCE' | 'SUGGEST_ONLY' | 'BLOCKED';
      expenseRequestId?: string;
      caseStatus?: string;
      debitedAmount?: number;
      newBalance?: number;
      suggestion?: {
        title: string;
        description: string;
        packageCode?: string;
      };
      blockReason?: string;
    }>(`/cases/${caseId}/stage-trigger`, {
      method: 'POST',
      body: JSON.stringify({ eventCode, params }),
    });
  }

  async prepareForUyap(caseId: string) {
    return this.request<{
      action: 'OPEN_EXPENSE_MODAL' | 'READY' | 'BLOCKED';
      expenseRequestId?: string;
      caseStatus?: string;
      blockReason?: string;
    }>(`/cases/${caseId}/uyap/prepare`, {
      method: 'POST',
    });
  }

  async executeOperation(caseId: string, operationCode: string, amount: number, description?: string) {
    return this.request<any>(`/cases/${caseId}/operations`, {
      method: 'POST',
      body: JSON.stringify({ operationCode, amount, description }),
    });
  }

  // ============================================
  // Message Template API
  // ============================================

  async getMessageTemplates(params?: { category?: string; channel?: string; isActive?: boolean }) {
    const query = new URLSearchParams();
    if (params?.category) query.set('category', params.category);
    if (params?.channel) query.set('channel', params.channel);
    if (params?.isActive !== undefined) query.set('isActive', String(params.isActive));
    return this.request<any[]>(`/message-templates?${query}`);
  }

  async getMessageTemplate(id: string) {
    return this.request<any>(`/message-templates/${id}`);
  }

  async getMessageTemplateByCode(code: string) {
    return this.request<any>(`/message-templates/by-code/${code}`);
  }

  async createMessageTemplate(data: any) {
    return this.request<any>('/message-templates', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateMessageTemplate(id: string, data: any) {
    return this.request<any>(`/message-templates/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async deleteMessageTemplate(id: string) {
    return this.request<{ success: boolean }>(`/message-templates/${id}`, {
      method: 'DELETE',
    });
  }

  async renderMessageTemplate(id: string, tokens: Record<string, string>) {
    return this.request<{ subject?: string; body: string }>(`/message-templates/${id}/render`, {
      method: 'POST',
      body: JSON.stringify(tokens),
    });
  }

  async seedMessageTemplates() {
    return this.request<{ success: boolean; message: string; added: Array<{ code: string; name: string }>; keptCount: number }>('/message-templates/seed', {
      method: 'POST',
    });
  }

  // ==================== ADDRESS DISCOVERY API ====================

  // Client Info Request
  async createClientInfoRequest(data: CreateClientInfoRequestDTO) {
    return this.request<ClientInfoRequestDTO>('/address-discovery/client-info-request', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getClientInfoRequestsForCase(caseId: string, clientId?: string) {
    const query = clientId === undefined ? '' : `?clientId=${encodeURIComponent(clientId)}`;
    return this.request<ClientInfoRequestDTO[]>(`/address-discovery/client-info-request/case/${encodeURIComponent(caseId)}${query}`);
  }

  async getClientInfoRequest(id: string) {
    return this.request<ClientInfoRequestDTO>(`/address-discovery/client-info-request/${id}`);
  }

  async markClientInfoRequestAsResponded(id: string, notes?: string, scope?: { clientId: string; caseId: string }) {
    const query = scope ? `?${new URLSearchParams(scope)}` : '';
    return this.request<ClientInfoRequestDTO>(`/address-discovery/client-info-request/${encodeURIComponent(id)}/respond${query}`, {
      method: 'PUT',
      body: JSON.stringify({ notes }),
    });
  }

  async sendClientInfoRequestReminder(id: string, scope?: { clientId: string; caseId: string }) {
    const query = scope ? `?${new URLSearchParams(scope)}` : '';
    return this.request<ClientInfoRequestDTO>(`/address-discovery/client-info-request/${encodeURIComponent(id)}/reminder${query}`, {
      method: 'POST',
    });
  }

  async markClientInfoRequestAsNoResponse(id: string, scope?: { clientId: string; caseId: string }) {
    const query = scope ? `?${new URLSearchParams(scope)}` : '';
    return this.request<ClientInfoRequestDTO>(`/address-discovery/client-info-request/${encodeURIComponent(id)}/no-response${query}`, {
      method: 'PUT',
    });
  }

  // UYAP Queries
  async createUyapQuery(data: CreateUyapQueryDTO) {
    return this.request<UyapQueryDTO>('/address-discovery/uyap-query', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getUyapQueriesForDebtor(caseDebtorId: string) {
    return this.request<UyapQueryDTO[]>(`/address-discovery/uyap-query/debtor/${caseDebtorId}`);
  }

  async getUyapQuery(id: string) {
    return this.request<UyapQueryDTO>(`/address-discovery/uyap-query/${id}`);
  }

  async recordUyapQueryResponse(id: string, data: UpdateUyapQueryResponseDTO) {
    return this.request<UyapQueryDTO & { addressNotices?: AddressNoticeDTO[]; registryDecision?: RegistryDecisionDTO }>(`/address-discovery/uyap-query/${id}/response`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async processUyapQueryAddresses(id: string, addresses: AddressFromQueryDTO[]) {
    return this.request<{ addresses: any[]; addressNotices: AddressNoticeDTO[] }>(`/address-discovery/uyap-query/${id}/process-addresses`, {
      method: 'POST',
      body: JSON.stringify({ addresses }),
    });
  }

  async getSuggestedUyapQueries(caseDebtorId: string) {
    return this.request<UyapQuerySuggestion[]>(`/address-discovery/uyap-query/debtor/${caseDebtorId}/suggestions`);
  }

  async getUyapQueryTypes() {
    return this.request<UyapQueryTypeInfo[]>('/address-discovery/uyap-query-types');
  }

  // Institution Letters
  async createInstitutionLetter(data: CreateInstitutionLetterDTO) {
    return this.request<InstitutionLetterDTO>('/address-discovery/institution-letter', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getInstitutionLettersForDebtor(caseDebtorId: string) {
    return this.request<InstitutionLetterDTO[]>(`/address-discovery/institution-letter/debtor/${caseDebtorId}`);
  }

  async getInstitutionLetter(id: string) {
    return this.request<InstitutionLetterDTO>(`/address-discovery/institution-letter/${id}`);
  }

  async markInstitutionLetterAsSent(id: string, data: MarkLetterAsSentDTO) {
    return this.request<InstitutionLetterDTO>(`/address-discovery/institution-letter/${id}/sent`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async markInstitutionLetterAsResponded(id: string, data: MarkLetterAsRespondedDTO) {
    return this.request<InstitutionLetterDTO & { addressNotices?: AddressNoticeDTO[]; registryDecision?: RegistryDecisionDTO }>(`/address-discovery/institution-letter/${id}/responded`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async markInstitutionLetterAsNoResponse(id: string) {
    return this.request<InstitutionLetterDTO>(`/address-discovery/institution-letter/${id}/no-response`, {
      method: 'PUT',
    });
  }

  async deleteInstitutionLetter(id: string) {
    return this.request<{ success: boolean }>(`/address-discovery/institution-letter/${id}`, {
      method: 'DELETE',
    });
  }

  async getInstitutionTemplates() {
    return this.request<InstitutionTemplateInfo[]>('/address-discovery/institution-templates');
  }

  // Cross-File
  async findSameDebtor(debtorId: string) {
    return this.request<CrossFileMatch[]>(`/address-discovery/cross-file/${debtorId}`);
  }

  async getCrossFileAddresses(debtorId: string, currentCaseId: string) {
    return this.request<CrossFileAddressDTO[]>(
      `/address-discovery/cross-file/${debtorId}/addresses?currentCaseId=${currentCaseId}`
    );
  }

  async copyAddressToCase(sourceAddressId: string, targetDebtorId: string) {
    return this.request<{ success: boolean; message?: string; newAddressId?: string; existingAddressId?: string }>('/address-discovery/cross-file/copy-address', {
      method: 'POST',
      body: JSON.stringify({ sourceAddressId, targetDebtorId }),
    });
  }

  async getCrossFileAddressCount(debtorId: string, currentCaseId: string) {
    return this.request<{ count: number }>(
      `/address-discovery/cross-file/${debtorId}/count?currentCaseId=${currentCaseId}`
    );
  }

  // Confidence Score
  async getConfidenceScore(addressId: string) {
    return this.request<{ score: number }>(`/address-discovery/confidence/${addressId}`);
  }

  async getConfidenceScoreBreakdown(addressId: string) {
    return this.request<ConfidenceScoreBreakdown>(`/address-discovery/confidence/${addressId}/breakdown`);
  }

  async updateAllConfidenceScores(debtorId: string) {
    return this.request<{ success: boolean }>(`/address-discovery/confidence/debtor/${debtorId}/update-all`, {
      method: 'POST',
    });
  }

  // Research Status
  async getResearchStatus(caseDebtorId: string) {
    return this.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}`);
  }

  async startResearch(caseDebtorId: string) {
    return this.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}/start`, {
      method: 'POST',
    });
  }

  async getResearchSuggestions(caseDebtorId: string) {
    return this.request<ResearchSuggestion[]>(`/address-discovery/research/${caseDebtorId}/suggestions`);
  }

  async getResearchTimeline(caseDebtorId: string) {
    return this.request<ResearchTimelineItem[]>(`/address-discovery/research/${caseDebtorId}/timeline`);
  }

  async completeResearch(caseDebtorId: string) {
    return this.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}/complete`, {
      method: 'PUT',
    });
  }

  async markResearchAsExhausted(caseDebtorId: string) {
    return this.request<AddressResearchDTO>(`/address-discovery/research/${caseDebtorId}/exhausted`, {
      method: 'PUT',
    });
  }

  // ============================================
  // Asset Query API (FAZ 4)
  // ============================================

  async runAssetQueries(caseDebtorId: string, data: RunAssetQueriesDTO) {
    return this.request<{ jobId: string; queries: AssetQueryDTO[] }>(
      `/asset-queries/debtor/${caseDebtorId}/run`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      }
    );
  }

  async getAssetQueriesForDebtor(caseDebtorId: string) {
    return this.request<AssetQueryDTO[]>(`/asset-queries/debtor/${caseDebtorId}`);
  }

  async getAssetSummary(caseDebtorId: string) {
    return this.request<AssetSummaryDTO>(`/asset-queries/debtor/${caseDebtorId}/summary`);
  }

  async getAssetQuery(queryId: string) {
    return this.request<AssetQueryDTO>(`/asset-queries/${queryId}`);
  }

  async updateAssetQueryResult(queryId: string, data: UpdateAssetQueryResultDTO) {
    return this.request<AssetQueryDTO>(`/asset-queries/${queryId}/result`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async cancelAssetQuery(queryId: string) {
    return this.request<{ success: boolean }>(`/asset-queries/${queryId}`, {
      method: 'DELETE',
    });
  }

  // ============================================
  // UYAP Export API
  // ============================================

  /**
   * Tek dosyayı UYAP XML formatında export et
   */
  async exportCaseToUyap(caseId: string, includeDocuments = false) {
    return this.request<UyapExportResult>('/uyap-export/single', {
      method: 'POST',
      body: JSON.stringify({ caseId, includeDocuments }),
    });
  }

  /**
   * Tek dosyayı UYAP XML olarak indir
   */
  async downloadCaseXml(caseId: string): Promise<Blob> {
    const token = this.getToken();
    const response = await fetch(`${API_URL}/api/uyap-export/download/${caseId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      throw buildApiHttpError(await readErrorBody(response), response.status, 'XML indirme hatası');
    }
    return response.blob();
  }

  /**
   * Birden fazla dosyayı toplu UYAP XML formatında export et
   */
  async exportBatchToUyap(caseIds: string[], batchName?: string, includeDocuments = false) {
    return this.request<UyapExportResult>('/uyap-export/batch', {
      method: 'POST',
      body: JSON.stringify({ caseIds, batchName, includeDocuments }),
    });
  }

  /**
   * Toplu dosyaları UYAP XML olarak indir
   */
  async downloadBatchXml(caseIds: string[], batchName?: string): Promise<Blob> {
    const token = this.getToken();
    const response = await fetch(`${API_URL}/api/uyap-export/batch/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ caseIds, batchName }),
    });
    if (!response.ok) {
      throw buildApiHttpError(
        await readErrorBody(response),
        response.status,
        'Toplu XML indirme hatası',
      );
    }
    return response.blob();
  }

  /**
   * Dosyanın UYAP export için uygun olup olmadığını kontrol et
   */
  async validateCaseForUyapExport(caseId: string) {
    return this.request<UyapValidationResult>(`/uyap-export/validate/${caseId}`);
  }

  /**
   * Export edilebilir dosyaları listele
   */
  async getExportableCases(limit = 100) {
    return this.request<UyapExportableCasesResult>(`/uyap-export/exportable?limit=${limit}`);
  }

  // ============================================
  // Due (Alacak Kalemi) Methods
  // ============================================

  /**
   * Dosyanın alacak kalemlerini getir
   */
  async getCaseDues(caseId: string) {
    return this.request<DueDTO[]>(`/cases/${caseId}/dues`);
  }

  /**
   * Alacak kalemi ekleme TALEBİ: kalem oluşmaz, iki kişi onayına talep açılır (yanıt: DueChangePendingDTO).
   */
  async createDue(caseId: string, data: CreateDueDTO) {
    return this.request<DueChangePendingDTO>(`/cases/${caseId}/dues`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Alacak kalemi güncelle
   */
  async updateDue(caseId: string, dueId: string, data: UpdateDueDTO) {
    // Hesap ve dışa aktarım çıktısını etkileyen değişiklik onaya gider (DueChangePendingDTO); ötekiler doğrudan uygulanır.
    return this.request<DueDTO | DueChangePendingDTO>(`/cases/${caseId}/dues/${dueId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Alacak kalemi sil
   */
  async deleteDue(caseId: string, dueId: string) {
    // Bağlı alacak kalemi olmayan dosya kaleminin silinmesi onaya gider (DueChangePendingDTO).
    return this.request<{ success: boolean } | DueChangePendingDTO>(`/cases/${caseId}/dues/${dueId}`, {
      method: 'DELETE',
    });
  }

  // ============================================
  // Collection (Tahsilat) Methods
  // ============================================

  /**
   * Dosyanın tahsilatlarını getir
   */
  async getCaseCollections(caseId: string) {
    return this.request<CollectionDTO[]>(`/cases/${caseId}/collections`);
  }

  /**
   * Dosyanın muhasebe/dağıtım kayıtlarını getir.
   * Çağrıldığı yerler:
   * - CaseDetailPage.fetchFinanceData() → GET /collection-dispositions/case/:caseId (OperationDeck muhasebe paneli)
   */
  async getCollectionDispositionsByCase(caseId: string, status?: CollectionDispositionStatus) {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    const response = await this.request<{ data: CollectionDispositionDTO[] }>(
      `/collection-dispositions/case/${caseId}${query}`,
    );
    return response.data || [];
  }

  /**
   * S8-B FAZ-0 — Dağıtım önerisi (line'lar yazılır, finansal etki YOK; P4 onay talebi açılır). HELD → DISTRIBUTION_RECOMMENDED.
   * Çağrıldığı yerler:
   * - CaseDetailPage.handleRecommendCollectionDisposition() → POST /collection-dispositions/:id/recommend (OperationDeck)
   */
  async recommendCollectionDisposition(dispositionId: string, payload: PostCollectionDispositionDTO) {
    const response = await this.request<{ data: { recommended: boolean; dispositionId: string; lineCount: number; approvalRequestId: string } }>(
      `/collection-dispositions/${dispositionId}/recommend`,
      { method: "POST", body: JSON.stringify(payload) },
    );
    return response.data;
  }

  /**
   * S8-B FAZ-0 — Dağıtım onayı (yalnız Partner/Manager + P4 4-göz). DISTRIBUTION_RECOMMENDED → DISTRIBUTION_APPROVED.
   * Çağrıldığı yerler:
   * - CaseDetailPage.handleApproveCollectionDisposition() → POST /collection-dispositions/:id/approve (OperationDeck)
   */
  async approveCollectionDisposition(dispositionId: string, payload: { note?: string } = {}) {
    const response = await this.request<{ data: { approved: boolean; dispositionId: string } }>(
      `/collection-dispositions/${dispositionId}/approve`,
      { method: "POST", body: JSON.stringify(payload) },
    );
    return response.data;
  }

  /**
   * S8-B FAZ-0 — Dağıtımı muhasebeleştir (YALNIZ DISTRIBUTION_APPROVED; finansal etki burada). DISTRIBUTION_APPROVED → POSTED.
   * Çağrıldığı yerler:
   * - CaseDetailPage.handlePostCollectionDisposition() → POST /collection-dispositions/:id/post (OperationDeck dağıtım aksiyonu)
   */
  async postCollectionDisposition(dispositionId: string) {
    const response = await this.request<{ data: PostCollectionDispositionResultDTO }>(
      `/collection-dispositions/${dispositionId}/post`,
      { method: "POST" },
    );
    return response.data;
  }

  /**
   * S8-B FAZ-1a — Dağıtım önerisi üreteci (PREVIEW; persist YOK, P4 YOK, finansal etki YOK).
   * Üretilen suggestedLines FE'de pre-fill edilir → kullanıcı düzenler → recommendCollectionDisposition persist eder.
   * Çağrıldığı yerler:
   * - OperationDeck "Dağıtım Önerisi Hazırla" → POST \collection-dispositions:id/distribution-recommendation
   */
  async getDistributionRecommendation(
    dispositionId: string,
    payload: GenerateDistributionRecommendationDTO = {},
  ) {
    const response = await this.request<{ data: DistributionRecommendationDTO }>(
      `/collection-dispositions/${dispositionId}/distribution-recommendation`,
      { method: "POST", body: JSON.stringify(payload) },
    );
    return response.data;
  }

  /**
   * S8-B FAZ-2 — caseClient için ACTIVE ücret sözleşmesi (yoksa null). Read-only; FE HESAPLAMAZ.
   * Çağrıldığı yerler:
   * - OperationDeck "Ücret Sözleşmesi" kartı → GET /case-fee-agreements/case-client/:caseClientId/active
   */
  async getActiveCaseFeeAgreement(caseClientId: string) {
    return this.request<CaseFeeAgreementDTO | null>(
      `/case-fee-agreements/case-client/${caseClientId}/active`,
    );
  }

  /**
   * S8-B FAZ-2 — caseClient sözleşme geçmişi (yeni → eski). Read-only.
   * Çağrıldığı yerler:
   * - (henüz YOK) geçmiş görünümü ayrı bir FE ihtiyacı olursa kullanılacak.
   */
  async listCaseFeeAgreements(caseClientId: string) {
    const response = await this.request<{ data: CaseFeeAgreementDTO[] }>(
      `/case-fee-agreements/case-client/${caseClientId}`,
    );
    return response.data;
  }

  /**
   * S8-B FAZ-2 — yeni ücret sözleşmesi (ACTIVE). Aynı caseClient için zaten ACTIVE varsa 409.
   * Çağrıldığı yerler:
   * - OperationDeck "Yeni Sözleşme" → POST /case-fee-agreements
   */
  async createCaseFeeAgreement(input: CreateCaseFeeAgreementDTO) {
    const response = await this.request<{ data: CaseFeeAgreementDTO }>(`/case-fee-agreements`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return response.data;
  }

  /**
   * S8-B FAZ-2 — düzenleme = yeni versiyon (eski SUPERSEDED + yeni ACTIVE). Yalnız ACTIVE sözleşme düzenlenebilir (aksi 409).
   * Çağrıldığı yerler:
   * - OperationDeck "Düzenle" (yalnız ACTIVE satır) → POST /case-fee-agreements/:agreementId
   */
  async updateCaseFeeAgreement(agreementId: string, input: UpdateCaseFeeAgreementDTO) {
    const response = await this.request<{ data: CaseFeeAgreementDTO }>(
      `/case-fee-agreements/${agreementId}`,
      { method: "POST", body: JSON.stringify(input) },
    );
    return response.data;
  }

  /**
   * S8-B FAZ-2 — sözleşmeyi sonlandır: ACTIVE → TERMINATED. Yeni satır yazılmaz.
   * Çağrıldığı yerler:
   * - OperationDeck "Sonlandır" → POST /case-fee-agreements/:agreementId/terminate
   */
  async terminateCaseFeeAgreement(agreementId: string) {
    const response = await this.request<{ data: CaseFeeAgreementDTO }>(
      `/case-fee-agreements/${agreementId}/terminate`,
      { method: "POST" },
    );
    return response.data;
  }

  /**
   * A2B — Portal erişimi aç (Task 10-S capability-gate + audit backend'de; davranış değişmedi).
   * Çağrıldığı yerler:
   * - ClientPortalTab "Portal erişimini aç" → POST /portal/admin/create-user
   */
  async enablePortalAccess(clientId: string, email: string, password: string) {
    return this.post<{ success: boolean; portalUserId: string; _reactivated?: boolean }>(
      "/portal/admin/create-user",
      { clientId, email, password },
    );
  }

  /**
   * A2B — Portal erişimini kapat (Task 10-S capability-gate + audit backend'de; davranış değişmedi).
   * Çağrıldığı yerler:
   * - ClientPortalTab "Portal erişimini kaldır" → POST /portal/admin/disable-user
   */
  async disablePortalAccess(clientId: string) {
    return this.post<{ success: boolean }>("/portal/admin/disable-user", { clientId });
  }

  /**
   * Tahsilat/odeme onizlemesi. DB'ye kayit yazmaz.
   * Cagrildigi yerler:
   * - CollectionModal.handlePreview() -> POST /cases/:caseId/payment-preview (tahsilat formundan non-persistent onizleme)
   */
  async previewCasePayment(caseId: string, payload: PaymentPreviewRequestDTO) {
    return this.request<PaymentPreviewResponseDTO>(`/cases/${caseId}/payment-preview`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  /**
   * Soru 25-A: dosyadaki teminatlar (ödeme sayılmaz).
   * Çağrıldığı yerler: SecurityDepositPanel (dosya ekranı, Ödemeler sütununun altı)
   */
  async getSecurityDeposits(caseId: string) {
    return this.request<SecurityDeposit[]>(`/cases/${caseId}/security-deposits`);
  }

  async createSecurityDeposit(caseId: string, data: object) {
    return this.request<SecurityDeposit>(`/cases/${caseId}/security-deposits`, { method: 'POST', body: JSON.stringify(data) });
  }

  async closeSecurityDeposit(caseId: string, id: string, data: object) {
    return this.request<SecurityDeposit>(`/cases/${caseId}/security-deposits/${id}/close`, { method: 'POST', body: JSON.stringify(data) });
  }

  /**
   * Tahsilat ekle
   */
  async createCollection(caseId: string, data: CreateCollectionDTO) {
    return this.request<CollectionDTO>(`/cases/${caseId}/collections`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Tahsilat güncelle
   */
  async updateCollection(caseId: string, collectionId: string, data: UpdateCollectionDTO) {
    return this.request<CollectionDTO>(`/cases/${caseId}/collections/${collectionId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Tahsilat iptali için onay talebi oluştur
   */
  async cancelCollection(caseId: string, collectionId: string, reason?: string) {
    return this.request<CollectionCancelApprovalDTO>(`/cases/${caseId}/collections/${collectionId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  /**
   * S32-A: iptal edilmiş tahsilatı gerekçeyle yeniden kaydet
   */
  async reenterCollection(caseId: string, collectionId: string, data: { reason: string; confirmedNotSecurityDeposit?: true; confirmationToken?: string }) {
    return this.request<CollectionDTO>(`/cases/${caseId}/collections/${collectionId}/reentry`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Tahsilat sil
   */
  async deleteCollection(caseId: string, collectionId: string) {
    return this.request<{ success: boolean }>(`/cases/${caseId}/collections/${collectionId}`, {
      method: 'DELETE',
    });
  }

  /**
   * Dosya finans özeti
   */
  async getCaseFinanceSummary(caseId: string) {
    return this.request<CaseFinanceSummaryDTO>(`/cases/${caseId}/finance-summary`);
  }

  // ============================================
  // Address Task API
  // ============================================

  /**
   * Dosya için bekleyen adres görevlerini getir
   */
  async getAddressTasksForCase(caseId: string) {
    return this.request<{ tasks: AddressTaskDTO[] }>(`/address-tasks/case/${caseId}`);
  }

  /**
   * Dosya için tüm adres görevlerini getir
   */
  async getAllAddressTasksForCase(caseId: string) {
    return this.request<{ tasks: AddressTaskDTO[] }>(`/address-tasks/case/${caseId}/all`);
  }

  /**
   * Dosya için notları getir (audit log'lardan)
   */
  async getAddressNotesForCase(caseId: string) {
    return this.request<{ notes: AddressNoteDTO[] }>(`/address-tasks/case/${caseId}/notes`);
  }

  /**
   * Adres iş akışını başlat (takip yenilendiğinde)
   */
  async triggerAddressWorkflow(caseId: string, tenantId: string) {
    return this.request<{ tasksCreated: number; debtorsProcessed: number; notificationSent: boolean; skippedDuplicate?: boolean }>(
      `/address-tasks/case/${caseId}/trigger-address-workflow`,
      {
        method: 'POST',
        body: JSON.stringify({ tenantId }),
      }
    );
  }

  /**
   * Adres görevini tamamla
   */
  async completeAddressTask(taskId: string, data: CompleteAddressTaskDTO) {
    return this.request<{ task: AddressTaskDTO }>(`/address-tasks/${taskId}/complete`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  /**
   * Adres görevini iptal et
   */
  async cancelAddressTask(taskId: string, reason: string) {
    return this.request<{ task: AddressTaskDTO }>(`/address-tasks/${taskId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  /**
   * "Zaten aldık" - Görevi operatör olarak tamamla
   */
  async confirmAddressTaskReceived(taskId: string, operatorId?: string) {
    return this.request<{ task: AddressTaskDTO }>(`/address-tasks/${taskId}/confirm-received`, {
      method: 'POST',
      body: JSON.stringify({ operatorId }),
    });
  }

  /**
   * Borçlunun yararlı adresi var mı kontrol et
   */
  async hasUsefulAddresses(debtorId: string) {
    return this.request<{ hasUsefulAddresses: boolean }>(`/address-tasks/debtor/${debtorId}/has-useful-addresses`);
  }

  /**
   * Adres geldiğinde görevleri otomatik tamamla
   */
  async notifyAddressReceived(caseId: string, debtorId: string, tenantId: string, source: 'CLIENT_REPLY' | 'CLIENT_CONFIRMED_UI' | 'MANUAL_ENTRY') {
    return this.request<{ tasksCompleted: number; tasksCancelled: number }>(
      `/address-tasks/case/${caseId}/debtor/${debtorId}/address-received`,
      {
        method: 'POST',
        body: JSON.stringify({ tenantId, source }),
      }
    );
  }

  // ============================================
  // Client Intake Links (Faz 4.7 PR-B) — personel/JWT
  // Public intake formu (lib/intake-api.ts) AYRI ve AUTH'suz tutulur;
  // BU metodlar authed (request() Bearer token ekler).
  // ============================================

  /**
   * Müvekkil bilgi formu linki üret (+ best-effort INTAKE_LINK maili).
   * rawToken/intakeUrl YALNIZ bu yanıtta döner (tek sefer); liste DÖNDÜRMEZ.
   */
  async createIntakeLink(caseId: string, input: CreateIntakeLinkInput) {
    return this.request<CreateIntakeLinkResult>(`/client-intake-links/case/${caseId}`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  /** Dosyanın intake linkleri (token/URL DÖNMEZ — güvenlik). */
  async listIntakeLinks(caseId: string, status?: IntakeLinkStatus) {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request<IntakeLink[]>(`/client-intake-links/case/${caseId}${query}`);
  }

  /** Linki iptal et (ACTIVE → REVOKED). */
  async revokeIntakeLink(id: string) {
    return this.request<IntakeLink>(`/client-intake-links/${id}/revoke`, {
      method: 'POST',
    });
  }

  // ============================================
  // Client Intake Review Queue (Faz 4.7 PR-C1) — personel/JWT, REVIEW-ONLY
  // ⛔ Kanoniğe yazım YOK / promote YOK (4.6 PromotionModule AYRI ve bu istemcide
  // BİLİNÇLİ olarak yer almaz). Bu metodlar yalnız submission/field lifecycle işaretler.
  // ============================================

  /** ADMIN-only bounded subject selector for the single intake-review permission. */
  async listIntakeReviewPermissionSubjects(cursor?: string) {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    return this.request<{ items: IntakeReviewPermissionSubject[]; nextCursor: string | null }>(`/client-intake-review-permissions/subjects${query}`);
  }

  async getIntakeReviewPermission(subjectUserId: string) {
    return this.request<IntakeReviewPermissionState>(`/client-intake-review-permissions/${encodeURIComponent(subjectUserId)}`);
  }

  async grantIntakeReviewPermission(subjectUserId: string, input: { validFrom?: string; validUntil?: string; reason?: string }) {
    return this.request<{ id: string }>(`/client-intake-review-permissions/${encodeURIComponent(subjectUserId)}`, { method: 'POST', body: JSON.stringify(input) });
  }

  async revokeIntakeReviewPermission(subjectUserId: string, reason?: string) {
    return this.request<{ revoked: number }>(`/client-intake-review-permissions/${encodeURIComponent(subjectUserId)}/revoke`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  async getIntakePromotionCapability(submissionId: string) {
    return this.request<{ canPromote: boolean }>(`/client-intake-submissions/${encodeURIComponent(submissionId)}/promotion-capability`);
  }

  /** İnceleme kuyruğu (default CLIENT_SUBMITTED+IN_REVIEW). */
  async listIntakeSubmissions(params?: { status?: IntakeSubmissionStatus; caseId?: string }) {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.caseId) q.set('caseId', params.caseId);
    const qs = q.toString();
    return this.request<IntakeSubmission[]>(`/client-intake-submissions${qs ? `?${qs}` : ''}`);
  }

  /** Tek gönderim + alanlar. */
  async getIntakeSubmission(id: string) {
    return this.request<IntakeSubmissionDetail>(`/client-intake-submissions/${id}`);
  }

  /** İncelemeyi üstlen (CLIENT_SUBMITTED → IN_REVIEW). */
  async claimIntakeSubmission(id: string) {
    return this.request<IntakeSubmission>(`/client-intake-submissions/${id}/claim`, { method: 'POST' });
  }

  /** Tek alan review (APPROVE/REJECT). Döner: güncel submission + alanlar. */
  async reviewIntakeField(fieldId: string, decision: IntakeReviewDecision, note?: string) {
    return this.request<IntakeSubmissionDetail>(`/client-intake-fields/${fieldId}/review`, {
      method: 'POST',
      body: JSON.stringify({ decision, note }),
    });
  }

  /** Toplu alan review (YALNIZ aynı submission). */
  async bulkReviewIntakeFields(id: string, fieldIds: string[], decision: IntakeReviewDecision, note?: string) {
    return this.request<IntakeSubmissionDetail>(`/client-intake-submissions/${id}/fields/bulk-review`, {
      method: 'POST',
      body: JSON.stringify({ fieldIds, decision, note }),
    });
  }

  /** Gönderimi reddet (→ REJECTED; PENDING alanlar REJECTED, APPROVED'a dokunmaz). */
  async rejectIntakeSubmission(id: string, note?: string) {
    return this.request<IntakeSubmissionDetail>(`/client-intake-submissions/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
  }

  // ============================================
  // Client Intake PROMOTE (Faz 4.7 PR-C2b) — personel/JWT, YALNIZ FIELD-LEVEL.
  // ⛔ KIRMIZI ÇİZGİ: submission-level (toplu / gönderim-düzeyi) promote ucu bu istemciye
  //    EKLENMEZ; UI yalnız alan-bazlı promote eder (CI-7 gate'i yapısal enforce eder).
  //    soft-6 → promote-soft (#178) · ADDRESS → promote-address HYBRID (#168).
  //    ASSET/CONTACT promote ucu YOK (4.6c) → UI'da rozet+disabled.
  // ============================================

  /**
   * TEK soft-intel alanını ClientIntelStatement'a promote et (field-level).
   * <remarks>Çağrıldığı yerler:
   * - intake/[id]/promote/page.tsx (C2b promote ekranı) → POST /client-intake-fields/:fieldId/promote-soft</remarks>
   */
  async promoteSoftField(fieldId: string, debtorId: string) {
    return this.request<PromoteSoftResult>(`/client-intake-fields/${fieldId}/promote-soft`, {
      method: 'POST',
      body: JSON.stringify({ debtorId }),
    });
  }

  /**
   * TEK ADDRESS alanını DebtorAddress'e promote et (HYBRID: ham value korunur, personel structured girer).
   * <remarks>Çağrıldığı yerler:
   * - intake/[id]/promote/page.tsx (C2b promote ekranı) → POST /client-intake-fields/:fieldId/promote-address</remarks>
   */
  async promoteAddressField(fieldId: string, input: PromoteAddressInput) {
    return this.request<PromoteAddressResult>(`/client-intake-fields/${fieldId}/promote-address`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
}

// ============================================
// Client Intake Link Types (Faz 4.7 PR-B)
// ============================================
export type IntakeLinkStatus = 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED';

export interface IntakeReviewPermissionSubject {
  id: string;
  displayName: string;
  isActive: boolean;
  profileActive: boolean;
  canReceiveGrant: boolean;
}

export interface IntakeReviewPermissionState {
  subject: IntakeReviewPermissionSubject;
  permissionKey: 'client.intake.review';
  scope: 'GLOBAL';
  effectiveEffect: 'ALLOW' | 'DENY' | 'NONE';
  canReview: boolean;
  revocableAllowCount: number;
  scheduledAllowCount: number;
}

export type IntakeFieldCategory =
  | 'INCOME_SOURCE'
  | 'COMMERCIAL_RELATION'
  | 'FAMILY_CIRCLE'
  | 'DIGITAL_FOOTPRINT'
  | 'PAYMENT_HISTORY'
  | 'STRATEGY'
  | 'ADDRESS'
  | 'ASSET'
  | 'CONTACT';

export interface IntakeLink {
  id: string;
  tenantId: string;
  caseId: string;
  clientId: string;
  status: IntakeLinkStatus;
  scope: IntakeFieldCategory[];
  expiresAt: string | null;
  maxUses: number;
  useCount: number;
  createdById: string;
  createdAt: string;
}

export interface CreateIntakeLinkInput {
  clientId: string;
  scope: IntakeFieldCategory[];
  expiresAt?: string;
  maxUses?: number;
}

export interface CreateClientWorkspaceIntakeLinkInput {
  scope: IntakeFieldCategory[];
  expiresAt?: string;
  maxUses?: number;
}

export interface CreateIntakeLinkResult {
  link: IntakeLink;
  rawToken: string;
  intakeUrl: string;
  /** Older API responses omit this field; absence is not proof of email delivery. */
  emailDispatchStatus?: 'sent' | 'failed' | 'skipped' | 'unknown';
}

export type ClientWorkspaceDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed';

export interface ClientWorkspaceCreateAndDeliverResult {
  link: IntakeLink;
  delivery: {
    id: string;
    status: ClientWorkspaceDeliveryStatus;
    channel: string;
    notificationId?: string;
    attemptCount: number;
    error?: string;
  };
}

export type ClientWorkspacePoaReminderStatus = 'sent' | 'partial' | 'failed' | 'skipped';

export interface ClientWorkspacePoaReminderResult {
  clientId: string;
  status: ClientWorkspacePoaReminderStatus;
  scanned: number;
  recipients: number;
  sent: number;
  failed: number;
  skipped: number;
}

export interface ClientWorkspacePoaUploadResult {
  clientId: string;
  poaId: string;
  hasFile: boolean;
  fileSize: number | null;
  mimeType: string | null;
}

export interface PoaCaseCandidate {
  caseId: string;
  fileNumber: string | null;
}

export interface PoaCaseLink extends PoaCaseCandidate {
  sourcePoaUpdatedAt: string;
  sourceChanged: boolean;
}

export interface PoaCaseLinksResult {
  data: PoaCaseLink[];
  poaUpdatedAt: string;
  visibility: 'AUTHORIZED_CASES_ONLY';
  canManageLinks: boolean;
}

export interface PoaCaseCandidatesResult {
  data: PoaCaseCandidate[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export interface PoaCaseLinkMutationResult {
  caseId: string;
  linked: boolean;
  changed: boolean;
  sourcePoaUpdatedAt: string;
}
export type ClientWorkspaceTemplateNotificationCode = 'GENEL_BILGILENDIRME' | 'DOSYA_DURUMU';
export type ClientWorkspaceTemplateNotificationStatus = 'sent' | 'skipped' | 'failed';

export interface ClientWorkspaceTemplateNotificationInput {
  templateCode: ClientWorkspaceTemplateNotificationCode;
  caseId?: string;
}

export interface ClientWorkspaceTemplateNotificationResult {
  clientId: string;
  caseId: string | null;
  templateCode: ClientWorkspaceTemplateNotificationCode;
  status: ClientWorkspaceTemplateNotificationStatus;
  notificationId?: string;
}

export type ClientWorkspaceDocumentRequestCode = 'GENEL_BELGE' | 'DOSYA_EVRAKI';
export type ClientWorkspaceDocumentRequestStatus = 'sent' | 'skipped' | 'failed';

export interface ClientWorkspaceDocumentRequestInput {
  documentCodes: ClientWorkspaceDocumentRequestCode[];
  caseId?: string;
}

export interface ClientWorkspaceDocumentRequestResult {
  clientId: string;
  caseId: string;
  documentCodes: ClientWorkspaceDocumentRequestCode[];
  status: ClientWorkspaceDocumentRequestStatus;
  documentRequestId: string;
  notificationId?: string;
}
// ============================================
// Client Intake Review Types (Faz 4.7 PR-C1) — review-only (promote tipleri YOK)
// ============================================
export type IntakeSubmissionStatus =
  | 'CLIENT_SUBMITTED'
  | 'IN_REVIEW'
  | 'PARTIALLY_PROMOTED'
  | 'COMPLETED'
  | 'REJECTED';

export type IntakeFieldReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export type IntakeReviewDecision = 'APPROVE' | 'REJECT';

export interface IntakeSubmission {
  id: string;
  tenantId: string;
  intakeLinkId: string;
  caseId: string;
  clientId: string;
  status: IntakeSubmissionStatus;
  submittedAt: string;
  claimedById: string | null;
  claimedAt: string | null;
  reviewedById: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface IntakeSubmissionField {
  id: string;
  submissionId: string;
  category: IntakeFieldCategory;
  label: string | null;
  value: string;
  note: string | null;
  reviewStatus: IntakeFieldReviewStatus;
  reviewNote: string | null;
  promotedRefType: string | null;
  promotedRefId: string | null;
  promotedAt?: string | null; // Faz 4.7 C2b-pre promote audit damgası (backend dönerse gösterilir; opsiyonel)
  promotedById?: string | null;
  createdAt: string;
}

export interface IntakeSubmissionDetail extends IntakeSubmission {
  fields: IntakeSubmissionField[];
}

// Field-level promote (Faz 4.7 PR-C2b) — YALNIZ field-level; submission-level promote istemcide/UI'da YOK.
export interface PromoteAddressInput {
  debtorId: string;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  country?: string;
}
export interface PromoteSoftResult {
  result: 'PROMOTED';
  clientIntelStatementId: string;
  submissionStatus: IntakeSubmissionStatus;
}
export interface PromoteAddressResult {
  result: 'PROMOTED';
  debtorAddressId: string;
  submissionStatus: IntakeSubmissionStatus;
}

// ============================================
// ValidationGate Types
// ============================================

// PR-D4e-4: haciz öncesi risk seviyesi (read-model; blok değil, karar destek).
export type PreHacizRiskLevel = "YOK" | "DUSUK" | "ORTA" | "YUKSEK";

// PR-D4e-7/C2D-PD-1E-1: haciz gönderim karar-anı audit safe projection.
export interface HacizAuditSafeProjection {
  action: "HACIZ_REQUEST_SUBMITTED";
  targetType: { code: string; label: string };
  overallLevel: { code: PreHacizRiskLevel; label: string };
  createdAt?: string | null;
  actor: { id: string | null; displayName: string | null };
  uyapRequestId: string | null;
  cpeTraceId: string | null;
  cpeWarningsPresent: boolean;
  cpeWarningsCount: number;
  debtors: Array<{
    debtorReference: string | null;
    displayLabel: string;
    level: { code: PreHacizRiskLevel; label: string };
    reasonIds: string[];
    reasons: Array<{ id: string; label: string }>;
  }>;
}

export interface HacizAuditLog {
  id: string;
  action: string;
  entityType: string;
  entityId?: string;
  userId?: string | null;
  userName?: string | null;
  description?: string | null;
  createdAt: string;
  hacizSafeProjection?: HacizAuditSafeProjection | null;
}
export interface ValidationError {
  code: string;
  message: string;
  field?: string;
  severity: 'error' | 'warning' | 'info';
}

export interface ValidationGateResult {
  gateId: string;
  gateName: string;
  passed: boolean;
  errors: ValidationError[];
  warnings: ValidationError[];
  infos: ValidationError[];
  validatedAt: string;
}

export interface ValidationRulesResponse {
  version: number;
  engine: string;
  policies: Record<string, any>;
  case_types: Array<{ code: string; name: string; category: string }>;
  gates: Array<{ id: string; name: string; description: string }>;
}

export interface CheckCompensationInfo {
  defaultOn: boolean;
  rate: number;
  ratePercent: string;
}

export interface AddressSuggestionsResponse {
  createTask: boolean;
  suggestions: string[];
}

// ============================================
// Case Instrument (Cek/Senet) Types
// ============================================

export type InstrumentType = 'CEK' | 'SENET' | 'BONO' | 'POLICE';

export interface CaseInstrument {
  id: string;
  caseId: string;
  instrumentType: InstrumentType;
  serialNo: string;
  issueDate: string;
  maturityDate: string;
  amount: number;
  currency: string;
  bankName?: string;
  bankBranch?: string;
  accountNo?: string;
  drawerName?: string;
  drawerIdentity?: string;
  payeeName?: string;
  payeeIdentity?: string;
  protestDate?: string;
  protestNo?: string;
  notes?: string;
  /** A1 Faz 0/1a/2b: kambiyo zinciri (ciranta düğümleri) — { nodes, endorsements } JSON. */
  endorsers?: { nodes?: unknown[]; endorsements?: unknown[] } | null;
  /** A1 Faz 0/2b: aval kenarları — AvalEdge[] JSON. */
  avals?: unknown[] | null;
  createdAt: string;
}

// ============================================
// Case Lease (Kira) Types
// ============================================

export type PropertyType = 'KONUT' | 'ISYERI' | 'ARSA' | 'DIGER';
export type EvictionReason = 'KIRA_BORCU' | 'TAHLIYE_TAAHHUTNAMESI' | 'IHTIYAC' | 'YENIDEN_INSAAT' | 'DIGER';

export interface CaseLease {
  id: string;
  caseId: string;
  propertyType: PropertyType;
  propertyAddress: string;
  propertyCity?: string;
  propertyDistrict?: string;
  leaseStartDate: string;
  leaseEndDate?: string;
  monthlyRent: number;
  rentCurrency: string;
  depositAmount?: number;
  evictionReason?: EvictionReason;
  evictionNoticeDate?: string;
  evictionDeadline?: string;
  unpaidMonths?: number;
  unpaidRentTotal?: number;
  lastPaymentDate?: string;
  landlordName?: string;
  landlordIdentityNo?: string;
  tenantName?: string;
  tenantIdentityNo?: string;
  notes?: string;
  createdAt: string;
}

// ============================================
// Case Judgment (Ilam) Types
// ============================================

export type NafakaType = 'YOKSULLUK' | 'ISTIRAK' | 'TEDBIR' | 'DIGER';

export interface CaseJudgment {
  id: string;
  caseId: string;
  courtName: string;
  courtCity?: string;
  courtType?: string;
  caseNo?: string;
  decisionNo?: string;
  decisionDate: string;
  finalizationDate?: string;
  finalizationNote?: string;
  judgmentAmount?: number;
  judgmentSummary?: string;
  currency: string;
  interestRate?: number;
  interestStartDate?: string;
  requiresFinalization?: boolean;
  isFinalized?: boolean;
  nafakaType?: NafakaType;
  monthlyNafaka?: number;
  nafakaStartDate?: string;
  notes?: string;
  createdAt: string;
  /** Mahkeme ilamı dışındaki dayanak belgenin türü ve kendi alanları; sunucu `metadata.belge` içinde saklar. */
  metadata?: { belge?: { tur?: string; yevmiyeNo?: string; taraflar?: string; serh?: string } } | null;
}

// ============================================
// Case Collateral (Rehin/Ipotek) Types
// ============================================

export type CollateralType = 'IPOTEK' | 'TASIT_REHNI' | 'TICARI_REHIN' | 'ALACAK_REHNI' | 'MENKUL_REHIN' | 'DIGER';
/** İpotek akit tablosunun niteliği; ödeme emri mi icra emri mi gönderileceğini belirler (İİK m. 149, 149/b, 150/ı). */
export type MortgageDeedNature = 'KAYITSIZ_SARTSIZ_IKRAR' | 'KREDI_HESAP_OZETI' | 'DIGER';
export type PledgeOwnerStatus = 'BORCLU' | 'UCUNCU_KISI_REHIN_VERDI' | 'MULKIYET_UCUNCU_KISIYE_GECTI';

export interface CaseCollateral {
  id: string;
  caseId: string;
  collateralType: CollateralType;
  description: string;
  tapuInfo?: string;
  parcelNo?: string;
  blockNo?: string;
  propertyAddress?: string;
  propertyCity?: string;
  propertyDistrict?: string;
  vehiclePlate?: string;
  vehicleInfo?: string;
  serialNumber?: string;
  estimatedValue?: number;
  mortgageAmount?: number;
  mortgageRank?: number;
  currency: string;
  registrationDate?: string;
  registrationNo?: string;
  registrationOffice?: string | null;
  mortgageDeedNature?: MortgageDeedNature | null;
  accountStatementServedAt?: string | null;
  ownerStatus?: PledgeOwnerStatus | null;
  ownerName?: string | null;
  ownerAddress?: string | null;
  subsequentCreditor?: string | null;
  subsequentAddress?: string | null;
  notaryName?: string;
  notaryCity?: string;
  notes?: string;
  createdAt: string;
}

// ============================================
// Tebligat Types
// ============================================

export type TebligatType = 'ODEME_EMRI' | 'ICRA_EMRI' | 'TAHLIYE_EMRI' | 'HACIZ_IHBARNAMESI_89_1' | 'HACIZ_IHBARNAMESI_89_2' | 'HACIZ_IHBARNAMESI_89_3' | 'SATIS_ILANI' | 'KIYMET_TAKDIRI' | 'DIGER';
export type TebligatAddressType = 'BILINEN' | 'MERNIS' | 'TICARET_SICIL' | 'KEP' | 'VERGI_DAIRESI';
export type TebligatChannel = 'PTT' | 'KEP' | 'UETS' | 'ILANEN' | 'ELDEN';
export type TebligatStatus = 'HAZIRLANDI' | 'GONDERILDI' | 'TESLIM_EDILDI' | 'IADE_GELDI' | 'MUHTARLIGA_BIRAKILDI' | 'TEBLIG_EDILMIS_SAYILDI' | 'IPTAL';
export type TebligatPttResult = 'TESLIM_EDILDI' | 'AYNI_KONUTTA_TESLIM' | 'ISYERINDE_TESLIM' | 'ADRESTE_BULUNAMADI' | 'TASINMIS' | 'ADRES_YETERSIZ' | 'BINA_YIKILMIS' | 'ADRES_KAPALI' | 'IMTINA' | 'MUHTARLIGA_BIRAKILDI' | 'VEFAT' | 'TANIMIYOR' | 'DIGER';
export type TebligatNextAction = 'MERNIS_TEBLIGAT' | 'ILANEN_TEBLIGAT' | 'TEBLIG_TAMAMLANDI' | 'YENI_ADRES_ARA' | 'BEKLE';

/** Avukat incelemesi bekleyen posta sonucunun açıklaması; tahmini gün taşımaz */
export interface Tk212ReviewDTO {
  text: string;
}

/**
 * Evrakın tebliğ günü ve sürenin günleri (YYYY-MM-DD); sunucu belirler. OK: üç gün de belli. DAY_ONLY: bu evrakın süresini program hesaplamaz.
 * REVIEW: belirlenemedi, avukat incelemesi ister.
 */
export interface ServiceTermDTO {
  status: 'OK' | 'DAY_ONLY' | 'REVIEW';
  serviceDay: string | null;
  firstDay: string | null;
  /** Kanuni son gün */
  lastDay: string | null;
  /** Büro içi güvenli işlem günü; kanuni son günün yerine geçmez. Belirlenemediyse null. */
  safeDay?: string | null;
  /** Kullanılan tatil takvimi henüz onaylanmadıysa bunu söyler. */
  calendarNote?: string | null;
  /** Son gün itiraz süresinin mi; ilamlı takipte itiraz değildir. */
  objection?: boolean;
  holidayNote: string | null;
  tebligatId: string | null;
  text: string;
}

export interface ServiceDateCorrectionDTO {
  at: string;
  reason: string;
  from: Record<string, string | null>;
  to: Record<string, string | null>;
}

export type Tk20CompletionMode = 'NOTICE_POSTED' | 'DELIVERED_TO_AUTHORIZED_PERSON';
export type SubstituteRecipientBasis = 'ARTICLE_13' | 'ARTICLE_14' | 'ARTICLE_16' | 'ARTICLE_17' | 'ARTICLE_18';

/** Yalnız değişen günler gönderilir; tebliğ edilmiş evrakta gerekçe zorunludur. */
export interface CorrectServiceDateInput {
  reason?: string;
  evidence?: string;
  notDeliveredDate?: string;
  sentDate?: string;
  deliveredDate?: string;
  muhtarlikDate?: string;
  ilanDate?: string;
  /** İlanen tebligatta merciin belirlediği süre (7–15 gün, TK 31); uzun sürede evidence karardır */
  publicationDays?: number;
  noticeSameDay?: boolean;
  pttResultDate?: string;
  tk20CompletionMode?: Tk20CompletionMode;
  tk20CompletionDate?: string;
  substituteRecipientBasis?: SubstituteRecipientBasis;
  irregular?: boolean;
  declaredDate?: string;
}

/** Görevli avukatın yazdığı elektronik tebligat sonucu (owner kararı 27.12.2026, soru 26/A). */
export interface ElectronicResultDTO {
  at: string;
  outcome: "DELIVERED" | "NOT_DELIVERED";
  day: string;
  evidence: string;
  reason: string;
}

/** Borçlu kartındaki tebliğ günü tebligat kaydındakinden farklı: metni sunucu yazar, ekran karşılaştırma yapmaz. */
export interface ServiceDateConflictDTO {
  cardDay: string;
  tebligatDay: string;
  tebligatId: string;
  text: string;
}

export interface Tebligat {
  id: string;
  caseId: string;
  caseDebtorId?: string;
  tebligatType: TebligatType;
  addressType: TebligatAddressType;
  addressId?: string;
  addressText: string;
  city?: string;
  district?: string;
  recipientName: string;
  recipientTcVkn?: string;
  channel: TebligatChannel;
  status: TebligatStatus;
  barcodeNo?: string;
  sentAt?: string;
  deliveredAt?: string;
  returnedAt?: string;
  pttResult?: TebligatPttResult;
  pttResultDate?: string;
  pttResultNote?: string;
  tk21Type?: 'TK_21_1' | 'TK_21_2' | 'TK_20';
  muhtarlikDate?: string;
  ilanDate?: string;
  tebligSayilmaDate?: string;
  serviceTerm?: ServiceTermDTO;
  serviceDateCorrections?: ServiceDateCorrectionDTO[];
  metadata?: { service?: { tk20?: { mode: Tk20CompletionMode; day: string; basis?: string | null }; irregular?: { declaredDay: string | null }; publication?: { days: number; evidence: string }; electronicResults?: ElectronicResultDTO[] } } | null;
  nextAction?: TebligatNextAction;
  /** Posta sonucu kayıtlı "TK 21/2 uygulanamaz" kararıyla çelişiyor: sonuç incelenip yeniden girilir */
  tk21_2ReviewRequired?: boolean;
  tk21_2Review?: Tk212ReviewDTO;
  serviceDateConflict?: ServiceDateConflictDTO;
  notes?: string;
  createdAt: string;
}

export interface TebligatSummary {
  total: number;
  hazirlanan: number;
  gonderilen: number;
  teslimEdilen: number;
  iadeGelen: number;
  tebligEdilmisSayilan: number;
  bekleyenIslem: number;
}

export interface PttTrackingResult {
  barcodeNo: string;
  status: string;
  statusCode: string;
  lastUpdated: string;
  deliveryDate?: string;
  recipientName?: string;
  deliveryLocation?: string;
  events: Array<{
    date: string;
    location: string;
    status: string;
    description: string;
  }>;
  mappedResult?: TebligatPttResult;
}

export interface UetsRecipient {
  tcVkn: string;
  name: string;
  kepAddress?: string;
  uetsAddress?: string;
  isRegistered: boolean;
}

// ============================================
// UYAP Types
// ============================================

export type UyapDocumentType = 'TAKIP_TALEBI' | 'DILEKCE' | 'BEYAN' | 'ITIRAZ' | 'HACIZ_TALEBI' | 'DIGER';
export type UyapRequestStatus = 'PENDING' | 'SUCCESS' | 'FAILED' | 'RETRY';
export type HacizTargetType = 'BANK' | 'VEHICLE' | 'PROPERTY' | 'SALARY';

export interface UyapResponse<T = any> {
  success: boolean;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
  evkNo?: string;
  requestId: string;
}

export interface UyapStatus {
  connected: boolean;
  mode: 'STUB' | 'LIVE';
  message: string;
  stats: {
    total: number;
    pending: number;
    success: number;
    failed: number;
  };
}

export interface UyapPoaValidation {
  scopeStatus?: 'NOT_EVALUATED';
  scopeMessage?: string;
  isValid: boolean;
  message: string;
  daysRemaining?: number;
  poaId?: string;
  canProceedToUyap: boolean;
}

export interface UyapCasePoaValidation {
  scopeStatus?: 'NOT_EVALUATED';
  scopeMessage?: string;
  isValid: boolean;
  errors: string[];
  canProceedToUyap: boolean;
  errorCount: number;
}

export interface UyapRequestLog {
  id: string;
  requestType: string;
  status: UyapRequestStatus;
  evkNo?: string;
  createdAt: string;
  responseAt?: string;
  errorMessage?: string;
}

export interface UyapCaseStatus {
  caseId: string;
  localStatus: string;
  uyapDosyaId?: string;
  uyapStatus: string;
  lastSync: string;
  message: string;
}

export interface UyapDebtorAssets {
  debtorIdentityNo: string;
  queryDate: string;
  assets: {
    bankAccounts: any[];
    vehicles: any[];
    properties: any[];
    companies: any[];
  };
  message: string;
}

// ============================================
// Report Types
// ============================================

export interface DashboardStats {
  totalCases: number;
  activeCases: number;
  closedCases: number;
  /** Yalnız Türk Lirası; öteki para birimleri otherCollections içindedir. */
  totalCollection: number;
  otherCollections?: Array<{ currency: string; amount: number }>;
  byTakipTuru: Array<{ takipTuru: string; count: number }>;
}

export interface ClientReport {
  total: number;
  byAsama: Array<{ asama: string; count: number; totalAmount: number }>;
  byDurumEtiketi: Array<{ durumEtiketi: string; color?: string; count: number }>;
  byRisk: Array<{ risk: string; color?: string; count: number; totalAmount: number }>;
}

export type PersonelReport = import("./work-distribution-api").PersonelReportResponse["data"][number];

export interface RiskReport {
  summary: Array<{ risk: string; color?: string; count: number; totalAmount: number }>;
  cases: Array<{
    id: string;
    fileNumber: string;
    principalAmount: number;
    /** Borç hesaplanamadıysa boştur; ekranda "Hesaplanamadı" yazılır (S30). */
    riskScore?: number | null;
    risk?: string;
    riskColor?: string;
    asama?: string;
    durumEtiketi?: string;
    caseStatus: string;
  }>;
}

export interface RiskSummary {
  totalActive: number;
  distribution: Array<{
    id: string | null;
    code: string;
    name: string;
    color: string;
    count: number;
    totalAmount: number;
    percentage: number;
  }>;
  summary: {
    high: number;
    medium: number;
    low: number;
    unassigned: number;
  };
}

export interface GroupReport {
  group: { id: string; name: string; color?: string };
  totalCases: number;
  /** Grupta farklı para birimleri varsa ya da mali izin yoksa boştur. */
  totalAmount: number | null;
  totalCollection: number | null;
  collectionRate: number | null;
  byAsama: Array<{ asama: string; count: number }>;
}

export interface CaseDebtReport {
  caseInfo: {
    id: string;
    fileNumber: string;
    executionFileNumber?: string;
    clientName: string;
    status: string;
    openDate: string;
  };
  debtors: Array<{
    id: string;
    name: string;
    tcNo?: string;
    role: string;
  }>;
  claimDetails: {
    principalAmount: number;
    currency: string;
    interestAmount: number;
    interestRate?: number;
    interestType?: string;
    interestStartDate?: string;
    interestEndDate: string;
    expenseAmount: number;
    feeAmount: number;
    attorneyFeeAmount: number;
    otherAmount: number;
    totalClaim: number | null;
  };
  collectionDetails: {
    totalCollected: number;
    collectionCount: number;
    byType: Record<string, number>;
    lastCollectionDate?: string;
  };
  /** null: hesaplanamadı (0 değildir) */
  balance: {
    remainingDebt: number | null;
    remainingPrincipal: number | null;
    remainingInterest: number | null;
    remainingExpense: number | null;
    remainingFee: number | null;
    remainingAttorneyFee: number | null;
  };
  calculationDate: string;
  generatedAt: string;
}

export interface InterestReport {
  caseInfo: {
    id: string;
    fileNumber: string;
    principalAmount: number;
    currency: string;
  };
  interestDetails: {
    type: string;
    rate: number;
    startDate: string;
    endDate: string;
    days: number;
    calculatedAmount: number;
  };
  dailyBreakdown: Array<{
    date: string;
    principal: number;
    rate: number;
    dailyInterest: number;
    cumulativeInterest: number;
  }>;
  summary: {
    totalDays: number;
    averageRate: number;
    totalInterest: number;
  };
  generatedAt: string;
}

export interface CollectionHistoryReport {
  currency: string | null;
  summary: {
    totalCollected: number;
    totalPending: number;
    totalCancelled: number;
    collectionCount: number;
    averageAmount: number;
  };
  byChannel: Array<{ channel: string; count: number; total: number; percentage: number }>;
  bySource: Array<{ source: string; count: number; total: number; percentage: number }>;
  byMonth: Array<{ month: string; count: number; total: number }>;
  collections: Array<{
    id: string;
    date: string;
    amount: number;
    currency: string;
    channel: string;
    source?: string;
    status: string;
    caseFileNumber?: string;
    description?: string;
  }>;
  generatedAt: string;
}

export interface CollectionSummary {
  currency: string | null;
  period: string;
  periodTotal: number;
  periodCount: number;
  allTimeTotal: number;
  pendingTotal: number;
  pendingCount: number;
}

// ============================================
// E-Sign Types
// ============================================

export type ESignProvider = 'E_GUVEN' | 'TURKCELL' | 'E_TUGRA';
export type ESignStatus = 'PENDING' | 'SIGNED' | 'REJECTED' | 'EXPIRED' | 'ERROR';

export interface ESignRequest {
  documentId: string;
  documentName: string;
  documentContent: string;
  signerId: string;
  signerName: string;
  signerTcNo: string;
  provider?: ESignProvider;
  callbackUrl?: string;
}

export interface ESignResponse {
  success: boolean;
  requestId?: string;
  signUrl?: string;
  errorMessage?: string;
  provider: ESignProvider;
}

export interface ESignStatusResponse {
  requestId: string;
  status: ESignStatus;
  signedAt?: string;
  signedDocument?: string;
  errorMessage?: string;
}

export interface ESignLog {
  id: string;
  caseId?: string;
  documentId: string;
  documentName: string;
  signerId: string;
  signerName: string;
  provider: ESignProvider;
  status: ESignStatus;
  requestId?: string;
  signedAt?: string;
  errorMessage?: string;
  createdAt: string;
}

// ============================================
// Bank Types
// ============================================

export type BankProvider = 'GARANTI' | 'AKBANK' | 'ISBANK' | 'YAPI_KREDI' | 'ZIRAAT' | 'VAKIF' | 'HALK' | 'DIGER';
export type BankTransactionType = 'INCOMING' | 'OUTGOING';
export type BankTransactionStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

// Summary Engine Types
export interface SummaryResult {
  caseId: string;
  asOfDate: string;
  currency: string;
  sections: SectionResult[];
  totals: {
    takipTutari: number | null;
    icraMasraflari: number;
    vekaletUcreti: number;
    takipSonrasiFaiz: number | null;
    toplamBorc: number | null;
    toplamTahsilat: number;
    sonBorc: number | null;
  };
  /** Hesap durduysa boş tutarların nedeni. */
  unavailableReason?: string;
  alternativeScenarios: Array<{
    rate: number;
    label: string;
    amount: number | null;
  }>;
  items: ClaimItemSummary[];
}

export interface SectionResult {
  key: string;
  label: string;
  color?: string;
  isSubtotal?: boolean;
  isTotal?: boolean;
  lines: LineResult[];
  sectionTotal: number | null;
}

export interface LineResult {
  key: string;
  label: string;
  amount: number | null;
  originalAmount?: number;
  collectedAmount?: number;
  remainingAmount?: number;
  bold?: boolean;
  highlight?: boolean;
  note?: string;
  color?: string;
  size?: string;
  italic?: boolean;
  hidden?: boolean;
}

export interface ClaimItemSummary {
  id: string;
  itemType: string;
  label: string;
  originalAmount: number;
  demandedAmount: number;
  collectedAmount: number;
  remainingAmount: number;
  bucket: string;
  status: string;
}

export interface BankAccount {
  id: string;
  tenantId: string;
  bankProvider: BankProvider;
  accountName: string;
  iban: string;
  currency: string;
  balance?: number;
  lastSyncAt?: string;
  isActive: boolean;
  createdAt: string;
}

export interface BankTransaction {
  id: string;
  bankAccountId: string;
  transactionType: BankTransactionType;
  amount: number;
  currency: string;
  description?: string;
  senderName?: string;
  senderIban?: string;
  receiverName?: string;
  receiverIban?: string;
  referenceNo?: string;
  transactionDate: string;
  valueDate?: string;
  status: BankTransactionStatus;
  matchedCaseId?: string;
  matchedCollectionId?: string;
  isAutoMatched: boolean;
  createdAt: string;
}
export interface BankSyncResult {
  success?: boolean;
  count?: number;
  newTransactions?: number;
  matchedTransactions?: number;
  transactions?: BankTransaction[];
  errors?: string[];
  errorMessage?: string;
}

export interface BankStats {
  totalAccounts: number;
  integratedAccounts: number;
  totalTransactions: number;
  unmatchedTransactions: number;
  totalIncoming: number;
  totalOutgoing: number;
}
export interface BankBalanceResponse {
  iban: string;
  balance: number;
  currency: string;
  availableBalance: number;
  lastUpdated: string;
}

export interface BankTransferRequest {
  fromIban: string;
  toIban: string;
  amount: number;
  currency: string;
  description?: string;
  receiverName: string;
}

export interface BankTransferResponse {
  success: boolean;
  referenceNo?: string;
  errorMessage?: string;
  status: BankTransactionStatus;
}

// ============================================
// Template Engine Types
// ============================================

export interface TemplateData {
  fileNumber: string;
  filingDate: string;
  executionNumber?: string;
  executionOffice: { name: string; city: string; uyapCode?: string };
  creditors: Array<{ type: 'INDIVIDUAL' | 'COMPANY'; name: string; identityNo?: string; taxNo?: string; address?: string }>;
  lawyers: Array<{ name: string; barNumber: string; barCity: string; address?: string }>;
  debtors: Array<{ type: 'INDIVIDUAL' | 'COMPANY'; name: string; identityNo?: string; taxNo?: string; address?: string; role?: string }>;
  claimItems: Array<{ type: string; description: string; amount: number; currency: string; dueDate?: string }>;
  totals: { principal: number; interest: number; fees: number; total: number; currency: string };
  /** Faiz türü; oran yalnız kullanıcının yazdığı sabit oranda gönderilir, değişen oranı ve metni sunucu yazar. */
  interestInfo: { type: string | null; rate?: number | null };
  caseType: string;
  subCategory: string;
  executionPath: string;
  sourceDocument?: { type: string; number?: string; date?: string; bank?: string; branch?: string };
}

export interface GeneratedDocument {
  title: string;
  content: string;
  format: 'text' | 'html';
  templateCode: string;
}

export interface UdfDocument {
  version: string;
  documentType: string;
  documentCode: string;
  createdAt: string;
  metadata: {
    fileNumber: string;
    executionOfficeCode?: string;
    caseType: string;
    subCategory: string;
  };
  content: {
    sections: Array<{
      type: string;
      title?: string;
      data: Record<string, any>;
    }>;
  };
  signature?: {
    lawyerBarNumber: string;
    lawyerName: string;
    timestamp: string;
  };
}

// ============================================
// Payment Instruction Types
// ============================================

export interface PaymentInstructionResult {
  bankName: string;
  iban: string;
  ibanFormatted: string;
  description: string;
  executionOfficeName: string;
  executionFileNumber: string;
  amount: number;
  purpose: string;
  purposeLabel: string;
  warnings?: string[];
}

// Singleton export
export const api = new ApiClient();

// ============================================
// Address Task Types
// ============================================

export type AddressTaskType =
  | 'DOC_EXTRACT_DEBTOR_ADDRESSES'
  | 'CLIENT_CONTACT_VALIDATE'
  | 'CLIENT_REQUEST_DEBTOR_ADDRESSES'
  | 'CLIENT_REMIND_DEBTOR_ADDRESSES'
  | 'CLIENT_ANNUAL_ADDRESS_REFRESH'
  | 'ASSIGN_MANUAL_CALL_CLIENT'
  | 'MANUAL_CLIENT_FOLLOWUP'
  | 'UYAP_PULL_MERNIS'
  | 'UYAP_PULL_SGK';

export type AddressTaskStatus =
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'WAITING_EXTERNAL'
  | 'OVERDUE'
  | 'RESOLVED'
  | 'DONE'
  | 'FAILED'
  | 'CANCELLED';

export interface AddressTaskDTO {
  id: string;
  tenantId: string;
  caseId: string;
  debtorId: string;
  taskType: AddressTaskType;
  status: AddressTaskStatus;
  title?: string;
  description?: string;
  dueAt?: string;
  attemptCount: number;
  maxAttempts: number;
  resultType?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface AddressNoteDTO {
  id: string;
  content: string;
  createdAt: string;
  createdBy: { name: string };
  type: 'SISTEM' | 'AVUKAT' | 'MUVEKKIL';
  action?: string;
  details?: Record<string, any>;
}

export interface CompleteAddressTaskDTO {
  resultType: 'POSITIVE' | 'NEGATIVE' | 'PARTIAL' | 'TIMEOUT' | 'MANUAL_OVERRIDE';
  resultData?: Record<string, any>;
  resolution?: string;
  resolutionNotes?: string;
}

// ============================================
// Expense Request Types
// ============================================

export type ExpenseRequestStatus = 'PENDING' | 'SENT' | 'REMINDED' | 'RECEIVED' | 'OVERDUE' | 'CANCELLED';

// ============================================
// Address Discovery Types
// ============================================

export type ClientInfoRequestStatus = 'SENT' | 'RESPONDED' | 'NO_RESPONSE';
export type UyapQueryStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'NO_RESULT';
export type UyapQueryType = 'NUFUS_ADRES' | 'SGK' | 'TICARET_ODASI' | 'VERGI_DAIRESI' | 'GSM' | 'GUMRUK' | 'ORTAKLAR' | 'AILE' | 'ORTAK_DETAY';
export type InstitutionType = 'SGK' | 'VERGI_DAIRESI' | 'TICARET_SICILI' | 'BELEDIYE' | 'TAPU' | 'NUFUS';
export type InstitutionLetterStatus = 'DRAFT' | 'SENT' | 'RESPONDED' | 'NO_RESPONSE';
export type AddressResearchStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'EXHAUSTED';

export interface CreateClientInfoRequestDTO {
  caseId: string;
  clientId: string;
  debtorId?: string;
  emailTo?: string;
  emailSubject?: string;
  emailBody?: string;
}

export interface ClientInfoRequestDTO {
  id: string;
  caseId: string;
  clientId: string;
  debtorId?: string;
  emailTo: string;
  emailSubject: string;
  emailBody: string | null; // F08 EK-1: dosyada görevli olmayana null döner
  status: ClientInfoRequestStatus;
  sentAt: string;
  respondedAt?: string;
  responseNotes?: string;
  reminderCount: number;
  reminderSentAt?: string;
  emailSent?: boolean;
  actions?: { canSendReminder: boolean; canMarkResponded: boolean; canMarkNoResponse: boolean };
  client?: { id: string; displayName: string };
  debtor?: { id: string; name: string };
}

export interface CreateUyapQueryDTO {
  caseDebtorId: string;
  queryType: UyapQueryType;
  /** Bilinçli yenileme: bu türün sonuçlanmış son sorgusu */
  renewsQueryId?: string;
  notes?: string;
}

/** Kurum yanıtındaki adresin neden doğrulanmadığı */
export interface AddressNoticeDTO {
  address: string;
  code: string;
  message: string;
}

/** Nüfus adres yanıtında kaynak sistem + sorgu tarihi yolunun durumu; öteki yanıtlarda yok (soru 24-B) */
export interface RegistryEvidenceNoticeDTO {
  open: boolean;
  text: string;
}

/** Bu yoldan elverişlilik / TK 21/2 kararı yazıldı mı, yazılmadıysa nedeni */
export interface RegistryDecisionDTO {
  applied: boolean;
  message: string;
}

/** Yanıtta yazan kaynak sistem ve sorgu tarihi (YYYY-AA-GG) */
export interface RegistryEvidenceDTO {
  registrySource?: string;
  registryQueriedAt?: string;
}

export interface UyapQueryDTO {
  id: string;
  caseDebtorId: string;
  queryType: UyapQueryType;
  queryCode: string;
  status: UyapQueryStatus;
  requestedAt: string;
  respondedAt?: string;
  response?: any;
  errorMessage?: string;
  /** Sorgu borçlunun kendi adresini bildirmiyorsa yanıt penceresinde gösterilen uyarı */
  addressNotice?: string;
  registryEvidence?: RegistryEvidenceNoticeDTO;
  addressesFound: number;
  /** Yenilediği önceki sorgu */
  renewsQueryId?: string | null;
  /** Türün son sorgusu sonuçlandı: açık istekle yenilenebilir */
  canRenew?: boolean;
  requestedByUser?: { name: string; surname: string };
  caseDebtor?: {
    debtor: { id: string; name: string };
    case: { id: string; fileNumber: string };
  };
}

export interface UpdateUyapQueryResponseDTO extends RegistryEvidenceDTO {
  status: 'COMPLETED' | 'FAILED' | 'NO_RESULT';
  response?: any;
  errorMessage?: string;
  addresses?: AddressFromQueryDTO[];
}

export interface AddressFromQueryDTO {
  fullAddress: string;
  city?: string;
  district?: string;
  neighborhood?: string;
  street?: string;
  buildingNo?: string;
  apartmentNo?: string;
  postalCode?: string;
  addressType?: string;
}

export interface UyapQuerySuggestion {
  queryType: UyapQueryType;
  queryCode: string;
  name: string;
  priority: number;
}

export interface UyapQueryTypeInfo {
  type: UyapQueryType;
  code: string;
  name: string;
  forIndividual: boolean;
  forCompany: boolean;
}

export interface CreateInstitutionLetterDTO {
  caseDebtorId: string;
  institution: InstitutionType;
  letterType: string;
  subject?: string;
  body?: string;
  recipientName?: string;
  recipientAddress?: string;
}

export interface InstitutionLetterDTO {
  id: string;
  caseDebtorId: string;
  institution: InstitutionType;
  letterType: string;
  subject: string;
  body: string;
  documentUrl?: string;
  status: InstitutionLetterStatus;
  sentAt?: string;
  sentMethod?: string;
  respondedAt?: string;
  responseNotes?: string;
  /** Yazı borçlunun kendi adresini bildirmiyorsa yanıt penceresinde gösterilen uyarı */
  addressNotice?: string;
  registryEvidence?: RegistryEvidenceNoticeDTO;
  addressesFound: number;
  createdAt: string;
  caseDebtor?: {
    debtor: { id: string; name: string };
    case: { id: string; fileNumber: string };
  };
}

export interface MarkLetterAsSentDTO {
  sentMethod: string;
  trackingNumber?: string;
  notes?: string;
}

export interface MarkLetterAsRespondedDTO extends RegistryEvidenceDTO {
  responseNotes?: string;
  addressesFound?: number;
  addresses?: AddressFromQueryDTO[];
}

export interface InstitutionTemplateInfo {
  institution: InstitutionType;
  name: string;
  letterTypes: string[];
  defaultSubject: string;
}

export interface CrossFileMatch {
  caseId: string;
  fileNumber: string;
  debtorId: string;
  debtorName: string;
  addressCount: number;
}

/** Sunucudaki `CrossFileAddressDto` ile aynı alanlar (R03D-07). */
export interface CrossFileAddressDTO {
  addressId: string;
  street: string;
  city: string;
  district?: string;
  fullText?: string;
  source: string;
  verified: boolean;
  verificationBasis?: AddressVerificationBasis;
  /** Doğrulanmamış adres borçlunun kendi adresini bildirmeyen bir kurum yanıtından geldiyse o adresin tanımı */
  responseOrigin?: string;
  confidenceScore?: number;
  fromCaseId: string;
  fromCaseFileNumber: string;
  lastUsedAt?: string;
  notificationSuccess?: boolean;
}

export interface ConfidenceScoreBreakdown {
  totalScore: number;
  factors: {
    sourceReliability: { score: number; weight: number; source: string };
    verification: { score: number; weight: number; verified: boolean };
    recency: { score: number; weight: number; daysSinceUpdate: number };
    notificationSuccess: { score: number; weight: number; successRate: number };
  };
}

export interface AddressResearchDTO {
  id: string;
  caseDebtorId: string;
  status: AddressResearchStatus;
  clientInfoRequested: boolean;
  uyapQueriesCompleted: boolean;
  crossFileChecked: boolean;
  institutionLettersSent: boolean;
  totalAddressesFound: number;
  failedNotifications: number;
  startedAt?: string;
  completedAt?: string;
}

export interface ResearchSuggestion {
  action: string;
  priority: number;
  reason: string;
  actionLabel?: string;
}

export interface ResearchTimelineItem {
  id: string;
  type: 'CLIENT_INFO' | 'UYAP_QUERY' | 'INSTITUTION_LETTER' | 'CROSS_FILE' | 'ADDRESS_ADDED';
  title: string;
  description: string;
  status: string;
  date: string;
  metadata?: any;
}

export interface ExpenseItem {
  type: string;
  description: string;
  amount: number;
}

export interface ExpenseRequest {
  id: string;
  tenantId: string;
  caseId: string;
  clientId: string;
  items: ExpenseItem[];
  totalAmount: number;
  currency: string;
  dueDate?: string;
  status: ExpenseRequestStatus;
  sentAt?: string;
  sentVia?: string;
  reminderCount: number;
  lastReminderAt?: string;
  paidAt?: string;
  paidAmount?: number;
  receiptDocId?: string;
  notes?: string;
  createdAt: string;
  case?: { id: string; fileNumber: string; executionFileNumber?: string };
  client?: { id: string; name: string; displayName?: string; phone?: string; email?: string };
}

// ============================================
// Message Template Types
// ============================================

export type MessageTemplateCategory = 'CLIENT_INFO' | 'EXPENSE_REQUEST' | 'EXPENSE_REMINDER' | 'COLLECTION_INFO' | 'DEBTOR_NOTICE' | 'GREETING' | 'OTHER';
export type MessageTemplateChannel = 'EMAIL' | 'SMS' | 'WHATSAPP';

export interface MessageTemplate {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description?: string;
  category: MessageTemplateCategory;
  channel: MessageTemplateChannel;
  subject?: string;
  body: string;
  availableTokens?: string[];
  isActive: boolean;
  isSystem: boolean;
  sortOrder: number;
  createdAt: string;
}

// ============================================
// Case Debtor Types (FAZ 1 - Borçlu Modülü)
// ============================================

export type ServiceStatus = 
  | "NOT_STARTED" 
  | "READY" 
  | "SENT" 
  | "DELIVERED" 
  | "RETURNED" 
  | "MUHTAR" 
  | "ANNOUNCEMENT" 
  | "FAILED" 
  | "UNKNOWN"
  | "FINALIZED"; // Kesinleşti - tebliğ + yasal süre dolmuş

export type ServiceReturnReason = 
  | "ADDRESS_NOT_FOUND" 
  | "MOVED" 
  | "REFUSED" 
  | "DECEASED" 
  | "COMPANY_CLOSED" 
  | "UNCLAIMED" 
  | "OTHER";

export type AssetQueryStatus = "UNKNOWN" | "YES" | "NO" | "PENDING" | "ERROR";

// Asset Query Types (FAZ 4)
export type AssetQueryType = 
  | "VEHICLE" 
  | "REAL_ESTATE" 
  | "BANK" 
  | "SGK_WAGE" 
  | "SGK_EMPLOYER" 
  | "TAX" 
  | "TRADE_REGISTRY" 
  | "GSM";

export type AssetQueryJobStatus = "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface RunAssetQueriesDTO {
  types: AssetQueryType[];
  reason?: string;
  idempotencyKey?: string;
}

export interface UpdateAssetQueryResultDTO {
  result: AssetQueryStatus;
  resultData?: Record<string, any>;
  errorMessage?: string;
}

export interface AssetQueryDTO {
  id: string;
  queryType: AssetQueryType;
  status: AssetQueryJobStatus;
  result: AssetQueryStatus | null;
  resultData: Record<string, any> | null;
  errorMessage: string | null;
  reason: string | null;
  requestedAt: string;
  requestedBy: string;
  requestedByName: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface AssetSummaryDTO {
  vehicle: AssetQueryStatus;
  realEstate: AssetQueryStatus;
  bank: AssetQueryStatus;
  sgkWage: AssetQueryStatus;
  lastQueryAt: string | null;
  pendingQueries: number;
}

export const AssetQueryTypeLabels: Record<AssetQueryType, string> = {
  VEHICLE: 'Araç Sorgusu',
  REAL_ESTATE: 'Tapu Sorgusu',
  BANK: 'Banka Hesabı',
  SGK_WAGE: 'SGK Maaş',
  SGK_EMPLOYER: 'SGK İşveren',
  TAX: 'Vergi Dairesi',
  TRADE_REGISTRY: 'Ticaret Sicil',
  GSM: 'GSM Operatör',
};

export const AssetQueryJobStatusLabels: Record<AssetQueryJobStatus, string> = {
  QUEUED: 'Kuyruğa Alındı',
  PROCESSING: 'İşleniyor',
  COMPLETED: 'Tamamlandı',
  FAILED: 'Başarısız',
  CANCELLED: 'İptal Edildi',
};

export const AssetQueryStatusLabels: Record<AssetQueryStatus, string> = {
  UNKNOWN: 'Bilinmiyor',
  YES: 'Var',
  NO: 'Yok',
  PENDING: 'Sorgulanıyor',
  ERROR: 'Hata',
};

export type DebtorRole = 
  | "ASIL_BORCLU" 
  | "MUSTEREK_BORCLU" 
  | "KEFIL" 
  | "AVALIST" 
  | "MIRASCI" 
  | "TEMSILCI" 
  | "DIGER";

export type AlertLevel = "NONE" | "INFO" | "WARN" | "DANGER";

export type DebtorIssueCode =
  | "MISSING_ADDRESS"
  | "MISSING_TCKN"
  | "MISSING_VKN"
  | "NO_CONTACT"
  | "SERVICE_NOT_STARTED"
  | "SERVICE_STUCK"
  | "TK21_2_REVIEW"
  | "RETURN_REASON_MISSING"
  | "DELIVERED_DATE_MISSING"
  | "SERVICE_FAILED"
  | "RISK_CONCORDAT"
  | "RISK_BANKRUPTCY"
  | "RISK_VERY_HIGH"
  | "RISK_ADDRESS_SUSPECT"
  | "STALE_30D"
  | "NO_ASSET_QUERY";

export interface DebtorIssue {
  code: DebtorIssueCode;
  level: AlertLevel;
  label: string;
}

export interface DebtorsSummaryDTO {
  total: number;
  delivered: number;
  pending: number;
  returned: number;
  danger: number;
}

export interface DebtorListItemDTO {
  id: string;
  caseDebtorId: string;
  displayName: string;
  personType: "REAL" | "LEGAL";
  role: DebtorRole;
  lifecycleStatus: "ACTIVE" | "PASSIVE";
  identityMasked?: string;
  phoneMasked?: string;
  addressShort?: string;
  serviceStatus: ServiceStatus;
  /** Pre-computed label with date, e.g. "Tebliğ Edildi — 12.01.2026" */
  serviceLabel: string;
  /** Tebliğ tarihi - hukuki süreler için kritik */
  deliveredAt?: string;
  /** Muhtara bırakıldı, avukat incelemesi bekliyor: nedeni */
  tk21_2Review?: Tk212ReviewDTO;
  serviceDateConflict?: ServiceDateConflictDTO;
  /** Evraktan gelen tebliğ günü ve süre; belirlenemiyorsa inceleme uyarısı */
  serviceTerm?: ServiceTermDTO;
  /**
   * Takip türünün bekleme süresinin bittiği gün; yalnız CANONICAL iken doludur. Kesinleşme olgusu değildir, ekran "Kesinleşti" yazmaz.
   * LEGACY: henüz tebliğ yok; UNRESOLVED: belirlenemedi.
   */
  finalizationRequestEligibleDate?: string;
  finalizationEligibilitySource: "LEGACY" | "CANONICAL" | "UNRESOLVED";
  assets: AssetsDTO;
  alertCount: number;
  alertLevel: AlertLevel;
  issues: DebtorIssue[];
  /** Cross-file: Bu borçlunun başka dosyalarda farklı adresi var mı? */
  hasDifferentAddressInOtherCase?: boolean;
  /** Address research status */
  researchStatus?: AddressResearchStatus;
}

export interface ServiceDTO {
  status: ServiceStatus;
  channel?: string;
  trackingNo?: string;
  sentAt?: string;
  deliveredAt?: string;
  returnedAt?: string;
  returnReason?: ServiceReturnReason;
}

export interface AssetsDTO {
  vehicle: AssetQueryStatus;
  realEstate: AssetQueryStatus;
  bank: AssetQueryStatus;
  sgkWage: AssetQueryStatus;
  lastQueryAt?: string;
}

// ==================== ADDRESS TYPES (Tebligat Kanunu) ====================

export type AddressType = 
  | "MERNIS"          // MERNİS Yerleşim Yeri (TK m.10/m.21)
  | "BUSINESS_HQ"     // İşyeri Merkez (TK m.12/m.13)
  | "BUSINESS_BRANCH" // İşyeri Şube
  | "LEGAL_CENTER"    // Tüzel Kişi Merkez (Ticaret Sicili)
  | "DECLARED"        // Bildirilen/Sözleşme Adresi (TK m.10/2)
  | "KEP";            // Kayıtlı Elektronik Posta Adresi

export type AddressSubType = "HQ" | "BRANCH";

export type AddressSource = 
  | "MERNIS"          // MERNİS sorgusu
  | "MERSIS"          // MERSİS sorgusu
  | "TICARET_SICILI"  // Ticaret Sicil Gazetesi
  | "CONTRACT"        // Sözleşme
  | "USER_INPUT"      // Manuel giriş
  | "UYAP"            // UYAP sorgusu
  | "UYAP_AA"         // UYAP: nüfus / adres
  | "UYAP_AB"         // UYAP: SGK
  | "UYAP_AF"         // UYAP: ticaret odası
  | "UYAP_AJ"         // UYAP: vergi dairesi
  | "UYAP_AR"         // UYAP: GSM
  | "SGK_LETTER"            // SGK yazı yanıtı
  | "VERGI_LETTER"          // Vergi dairesi yazı yanıtı
  | "TICARET_SICILI_LETTER" // Ticaret sicili yazı yanıtı
  | "BELEDIYE_LETTER"       // Belediye yazı yanıtı
  | "CLIENT"          // Müvekkil beyanı
  | "CROSS_FILE";     // Başka dosyadan

export type AddressRiskFlag = 
  | "ADDRESS_SUSPECT" // Adres şüpheli
  | "MOVED"           // Taşınmış
  | "CLOSED"          // Kapalı
  | "NOT_FOUND"       // Bulunamadı
  | "REFUSED";        // Tebellüğden imtina

export type LegalPriority = "HIGH" | "MEDIUM" | "LOW";

/** Adres doğrulamasının dayanağı (sunucu kodu): kurum yanıtı / saha / elle / belirsiz. Doğrulanmamış adreste gelmez. */
export type AddressVerificationBasis = "REGISTRY_RESPONSE" | "FIELD" | "MANUAL" | "UNKNOWN";

export type VerificationStatus = "NOT_VERIFIED" | "PENDING" | "VERIFIED" | "FAILED" | "OUTDATED";

/** Sunucudaki AddressLegalStatus (FINAL R04 ADR-3): birbirinden ayrı üç bilgi. Karar yoksa UNDETERMINED, profil kararı okuyamıyorsa UNAVAILABLE gelir. */
export interface AddressLegalStatusDTO {
  /** Borçlunun kendi adresi mi */
  ownAddress?: "CONFIRMED" | "NOT_CONFIRMED" | "OTHER_OR_UNCLEAR";
  /** Hukuken tebligata elverişlilik kararı */
  serviceEligibility?: "ELIGIBLE" | "NOT_ELIGIBLE" | "UNDETERMINED" | "UNAVAILABLE";
  /** TK 21/2 uygulanabilirliği kararı */
  tk21_2Eligibility?: "APPLICABLE" | "NOT_APPLICABLE" | "UNDETERMINED" | "UNAVAILABLE";
  /** Türü TK 21/2 değerlendirmesine aday; uygulanabilir demek değildir */
  tk21_2Candidate?: boolean;
  /** Eski "uygulanabilir" kararı kayıtlı ama artık geçerli sayılmıyor; karar "belirlenmedi" gelir (soru 25/B) */
  tk21_2Superseded?: boolean;
}

export interface AddressEligibilityDTO extends Pick<AddressLegalStatusDTO, "serviceEligibility" | "tk21_2Eligibility"> {
  basis: string;
  /** Kararı verenin gördüğü adres kaydının zamanı */
  expectedUpdatedAt: string;
}

/** Borçluya ait sayılmayan adres kullanılırken yazılan gerekçe ve dayanak */
export interface AddressJustification {
  addressReason?: string;
  addressBasis?: string;
}

export interface AddressEligibilityContextDTO {
  /** Kullanıcı borçlunun dosyasında görevli avukat mı; değilse karar yazamaz */
  canDecide: boolean;
  /** Adresin geçerli kararı yokken aynı metnin önceki kararı; yalnız gösterilir, yeni karar gerekir */
  previousDecision?: {
    serviceEligibility: "ELIGIBLE" | "NOT_ELIGIBLE" | null;
    tk21_2Eligibility: "APPLICABLE" | "NOT_APPLICABLE" | null;
    basis: string | null;
    decidedAt: string | null;
  };
}

/** Adresin değişiklikten önceki hâli */
export interface AddressChangeDTO {
  id: string;
  addressId?: string;
  event: "TEXT_CHANGED" | "VERIFIED" | "VERIFICATION_REMOVED" | "ELIGIBILITY_DECIDED" | "ELIGIBILITY_CLEARED" | "DELETED";
  street: string;
  district?: string | null;
  city: string;
  verified: boolean;
  serviceEligibility?: "ELIGIBLE" | "NOT_ELIGIBLE" | null;
  tk21_2Eligibility?: "APPLICABLE" | "NOT_APPLICABLE" | null;
  eligibilityBasis?: string | null;
  /** Adresin kime ait yanıttan geldiği; bilinmiyorsa boş */
  recordedOrigin?: string | null;
  /** Boş: kurum yanıtının kaydı */
  actorUserId?: string | null;
  actorName?: string | null;
  createdAt: string;
}

export interface AddressDTO extends AddressLegalStatusDTO {
  id: string;
  type: AddressType;
  subType?: AddressSubType;
  source: AddressSource;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  fullText: string;
  legalPriority: LegalPriority;
  /** Yalnız TK 21/2 için kayıtlı uygulanabilir kararı varsa true */
  canApply21_2: boolean;
  eligibilityBasis?: string;
  eligibilityDecidedAt?: string;
  updatedAt?: string;
  verified: boolean;
  verifiedAt?: string;
  verificationBasis?: AddressVerificationBasis;
  /** Doğrulanmamış adres borçlunun kendi adresini bildirmeyen bir kurum yanıtından geldiyse o adresin tanımı */
  responseOrigin?: string;
  /** Aynı bilgi, adres sonradan doğrulansa da */
  recordedOrigin?: string;
  riskFlags: AddressRiskFlag[];
  isPrimary: boolean;
  tk21_2Applied: boolean;
  lastNotificationResult?: {
    date: string;
    status: string;
  };
  // Verification status
  verificationStatus?: VerificationStatus;
  verificationMessage?: string;
  daysSinceVerification?: number;
  // Confidence score (0-100)
  confidenceScore?: number;
}

export interface VerificationResultDTO {
  success: boolean;
  verified: boolean;
  source: AddressSource;
  message: string;
  newAddress?: {
    street: string;
    city: string;
    district?: string;
    postalCode?: string;
  };
  verifiedAt: string;
}

export interface BulkVerificationResultDTO {
  total: number;
  verified: number;
  failed: number;
  results: Array<{
    addressId: string;
    type: AddressType;
    result: VerificationResultDTO;
  }>;
}

// Phase 2: Next Address Suggestion
export interface NextAddressSuggestionDTO {
  nextAddress: AddressDTO | null;
  suggestion: string;
  /** Önerilen adres borçlunun kendi adresi sayılmıyorsa nedeni; öneri metninde de yazar */
  warning?: string;
  canApplyTK21_2: boolean;
  shouldAnnounce: boolean;
}

// Phase 3: Address Success Stats
export interface AddressStatsDTO {
  totalAttempts: number;
  successCount: number;
  failureCount: number;
  successRate: number;
  lastAttemptDate?: string;
  lastResult?: string;
}

export interface AddressWithStatsDTO extends AddressDTO {
  stats: {
    totalAttempts: number;
    successRate: number;
    lastResult?: string;
  };
}

// Phase 4: Notification Chain
export interface NotificationChainDTO {
  addresses: Array<{
    address: AddressDTO;
    attemptCount: number;
    lastAttempt?: {
      date: string;
      status: string;
      returnReason?: string;
    };
    isExhausted: boolean;
    nextInChain: boolean;
  }>;
  currentAddressId?: string;
  totalAttempts: number;
  exhaustedCount: number;
  /** Tebligata elverişsiz kararı olan, kalan sayılmayan adresler */
  notEligibleCount?: number;
  remainingCount: number;
  chainStatus: 'ACTIVE' | 'EXHAUSTED' | 'DELIVERED';
  recommendation: string;
}

export interface CreateAddressDTO {
  type: AddressType;
  subType?: AddressSubType;
  source: AddressSource;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  country?: string;
  notes?: string;
}

export interface UpdateAddressDTO {
  type?: AddressType;
  subType?: AddressSubType;
  source?: AddressSource;
  street?: string;
  city?: string;
  district?: string;
  postalCode?: string;
  country?: string;
  notes?: string;
  verified?: boolean;
  riskFlags?: AddressRiskFlag[];
  // DBND-D6A-1: bu güncellemenin hangi dosyadan tetiklendiği (cross-file alert'te kendi
  // dosyanı hariç tutmak için) — yalnız audit metadata'ya gider, adres kolonuna yazılmaz.
  sourceCaseId?: string;
}

export interface TK21_2RecordDTO {
  muhtarDeliveryDate: string;
  doorPostingDate: string;
  noticeDate: string;
  notes?: string;
}

export const AddressTypeLabels: Record<AddressType, string> = {
  MERNIS: "MERNİS Yerleşim Yeri",
  BUSINESS_HQ: "İşyeri Merkez",
  BUSINESS_BRANCH: "İşyeri Şube",
  LEGAL_CENTER: "Şirket Merkez (Ticaret Sicili)",
  DECLARED: "Bildirilen Adres",
  KEP: "KEP Adresi",
};

export const AddressTypeIcons: Record<AddressType, string> = {
  MERNIS: "🏠",
  BUSINESS_HQ: "🏢",
  BUSINESS_BRANCH: "🏬",
  LEGAL_CENTER: "🏛️",
  DECLARED: "✍️",
  KEP: "📧",
};

export const AddressSourceLabels: Record<AddressSource, string> = {
  MERNIS: "MERNİS Sorgusu",
  MERSIS: "MERSİS Sorgusu",
  TICARET_SICILI: "Ticaret Sicil Gazetesi",
  CONTRACT: "Sözleşme",
  USER_INPUT: "Manuel Giriş",
  UYAP: "UYAP Sorgusu",
  UYAP_AA: "UYAP MERNİS Adres Sorgusu",
  UYAP_AB: "UYAP SGK Sorgusu",
  UYAP_AF: "UYAP Ticaret Odası Sorgusu",
  UYAP_AJ: "UYAP Vergi Dairesi Sorgusu",
  UYAP_AR: "UYAP GSM Sorgusu",
  SGK_LETTER: "SGK Yazı Yanıtı",
  VERGI_LETTER: "Vergi Dairesi Yazı Yanıtı",
  TICARET_SICILI_LETTER: "Ticaret Sicili Yazı Yanıtı",
  BELEDIYE_LETTER: "Belediye Yazı Yanıtı",
  CLIENT: "Müvekkil Beyanı",
  CROSS_FILE: "Başka Dosyadan",
};

export const AddressRiskFlagLabels: Record<AddressRiskFlag, string> = {
  ADDRESS_SUSPECT: "Adres Şüpheli",
  MOVED: "Taşınmış",
  CLOSED: "Kapalı",
  NOT_FOUND: "Bulunamadı",
  REFUSED: "Tebellüğden İmtina",
};

export const LegalPriorityLabels: Record<LegalPriority, string> = {
  HIGH: "Yüksek Öncelik",
  MEDIUM: "Orta Öncelik",
  LOW: "Düşük Öncelik",
};

export interface DebtorFinancialSummaryDTO {
  totalConfirmedCollected: number;
  /** K3-L: onaylı ama mahsubu bekletilen tahsilat — totalConfirmedCollected içinde DEĞİL */
  totalAllocationHeldAmount?: number;
  totalPendingAmount: number;
  totalCancelledAmount: number;
  totalRefundedAmount: number;
  collectionCount: number;
  lastCollectionDate?: string;
  currencyBreakdown: Array<{
    currency: string;
    confirmedCollected: number;
    allocationHeldAmount?: number;
    pendingAmount: number;
    cancelledAmount: number;
    refundedAmount: number;
    collectionCount: number;
    lastCollectionDate?: string;
  }>;
}

// DBND-D6A-1: paylaşılan Debtor.id başka aktif dosyada yakın zamanda güncellendiyse pull/MVP uyarısı.
export interface CrossFileDebtorAlertDTO {
  hasAlert: boolean;
  lastChangedAt: string | null;
  categories: string[]; // "address" | "identity" | "contact" | "name"
  sourceCaseId: string | null;
  otherActiveCases: { caseId: string; fileNumber: string | null; responsibleName: string | null }[];
}

export interface DebtorDetailDTO extends DebtorListItemDTO {
  /** Borçlunun türü; tebligat yolu buna göre ayrılır (personType tereke ve kamu kurumunu ayırmaz) */
  debtorType?: "INDIVIDUAL" | "COMPANY" | "PUBLIC_INSTITUTION" | "ESTATE";
  emailMasked?: string;
  // Full contact info (unmasked) for detail view
  phone?: string;
  email?: string;
  identityNo?: string;
  address?: string;
  addresses?: AddressDTO[];  // Tebligat Kanunu'na uygun adres listesi
  selectedAddressId?: string; // Aktif tebligat adresi
  /** Adresi kim seçti; UNKNOWN: kayıtlı değil */
  selectedAddressSource?: "SYSTEM" | "USER" | "UNKNOWN";
  /** Seçili adres elverişsizse ya da borçlununki sayılmıyorsa ne kullanıldığı ve nedeni */
  selectedAddressWarning?: string;
  /** Borçluya ait sayılmayan adres seçilirken yazılan gerekçe ve dayanak */
  selectedAddressJustification?: AddressJustification & { selectedAt: string };
  service: ServiceDTO;
  assets: AssetsDTO;
  riskFlags: string[];
  financialSummary?: DebtorFinancialSummaryDTO | null;
  /** Soru 61: tahsilat özeti görüntüleyene kapalı (financialSummary null gelir). */
  recoveryHidden?: boolean;
  staleDays?: number;
  quickNote?: string;
  issues: DebtorIssue[];
}

export interface CaseDebtorsResponse {
  summary: DebtorsSummaryDTO;
  items: DebtorListItemDTO[];
}

// Label maps for UI
export const ServiceStatusLabels: Record<ServiceStatus, string> = {
  NOT_STARTED: "Başlatılmadı",
  READY: "Hazır",
  SENT: "Gönderildi",
  DELIVERED: "Tebliğ Edildi",
  RETURNED: "İade",
  MUHTAR: "Muhtara Teslim",
  ANNOUNCEMENT: "İlan Yoluyla",
  FAILED: "Başarısız",
  UNKNOWN: "Bilinmiyor",
  FINALIZED: "Kesinleşti",
};

export const ServiceReturnReasonLabels: Record<ServiceReturnReason, string> = {
  ADDRESS_NOT_FOUND: "Adres Bulunamadı",
  MOVED: "Taşınmış",
  REFUSED: "Reddetti",
  DECEASED: "Vefat",
  COMPANY_CLOSED: "Şirket Kapandı",
  UNCLAIMED: "Alınmadı",
  OTHER: "Diğer",
};

export const DebtorRoleLabels: Record<DebtorRole, string> = {
  ASIL_BORCLU: "Asıl Borçlu",
  MUSTEREK_BORCLU: "Müşterek Borçlu",
  KEFIL: "Kefil",
  AVALIST: "Avalist",
  MIRASCI: "Mirasçı",
  TEMSILCI: "Temsilci",
  DIGER: "Diğer",
};

// FAZ 2 - Tebligat Yönetimi Types
export type ServiceChannel = "PHYSICAL" | "UETS" | "KEP" | "UNKNOWN";

export const ServiceChannelLabels: Record<ServiceChannel, string> = {
  PHYSICAL: "PTT / Fiziksel",
  UETS: "UETS",
  KEP: "KEP",
  UNKNOWN: "Bilinmiyor",
};

export interface UpdateServiceStatusDTO {
  status: ServiceStatus;
  channel?: ServiceChannel;
  trackingNo?: string;
  sentAt?: string;
  deliveredAt?: string;
  returnedAt?: string;
  returnReason?: ServiceReturnReason;
  note?: string;
  directEntry?: boolean; // İade doğrudan girilir; tebliğ durumu ve günü evraktan gelir, karttan yazılmaz
  // Address tracking
  addressId?: string;
}

export interface ServiceHistoryItem {
  id: string;
  fromStatus: ServiceStatus;
  toStatus: ServiceStatus;
  channel?: string;
  trackingNo?: string;
  actionDate?: string;
  returnReason?: string;
  note?: string;
  createdAt: string;
  createdBy?: string;
  // Address info (TK compliance)
  addressId?: string;
  addressType?: AddressType;
  addressText?: string;
}

// Valid status transitions for UI validation
export const ServiceStatusTransitions: Record<ServiceStatus, ServiceStatus[]> = {
  NOT_STARTED: ["READY", "FAILED"],
  READY: ["SENT", "FAILED"],
  SENT: ["DELIVERED", "RETURNED", "MUHTAR", "FAILED"],
  DELIVERED: [], // Son durum; gün evrakta düzeltilir, dosya kendiliğinden kesinleşmez
  RETURNED: ["READY", "FAILED"],
  MUHTAR: ["DELIVERED", "FAILED"],
  ANNOUNCEMENT: ["DELIVERED", "FAILED"],
  FAILED: ["READY"],
  UNKNOWN: ["NOT_STARTED", "READY", "SENT", "DELIVERED", "RETURNED", "MUHTAR", "ANNOUNCEMENT", "FAILED"],
  FINALIZED: [], // Terminal - kesinleşmiş dosya
};

// TypeScript icin ApiClient'a method tanimlari ekleme
declare module './api' {
  interface ApiClient {
    // E-Sign methods
    signDocument(data: ESignRequest): Promise<ESignResponse>;
    getSignStatus(requestId: string): Promise<ESignStatusResponse>;
    getSignLogs(caseId?: string): Promise<ESignLog[]>;
    getAvailableSignProviders(): Promise<{ providers: ESignProvider[]; default: ESignProvider }>;
    cancelSignRequest(requestId: string): Promise<{ success: boolean; message: string }>;
    
    // Bank methods
    getBankAccounts(filters?: {
      ownerType?: string;
      ownerId?: string;
      isActive?: boolean;
      isIntegrated?: boolean;
    }): Promise<BankAccount[]>;
    createBankAccount(data: Omit<BankAccount, 'id' | 'tenantId' | 'createdAt' | 'lastSyncAt'>): Promise<BankAccount>;
    getBankBalance(accountId: string): Promise<BankBalanceResponse>;
    getBankTransactions(accountId: string, filters?: {
      startDate?: string;
      endDate?: string;
      transactionType?: BankTransactionType;
      isMatched?: boolean;
      limit?: number;
    }): Promise<BankTransaction[]>;
    syncBankTransactions(accountId: string, startDate?: string, endDate?: string): Promise<BankSyncResult>;
    matchTransactionToCase(transactionId: string, caseId: string): Promise<{ success: boolean; collectionId?: string }>;
    getUnmatchedBankTransactions(limit?: number): Promise<BankTransaction[]>;
    sendBankTransfer(data: BankTransferRequest): Promise<BankTransferResponse>;
    getBankStats(): Promise<BankStats>;
    // Expense Request methods
    getExpenseRequest(id: string): Promise<ExpenseRequest>;
    getExpenseRequestsByCase(caseId: string): Promise<ExpenseRequest[]>;
    getPendingDistributionDecisions(page?: number): Promise<import('./expense-distribution-decision').PendingDistributionPage>;
    createExpenseRequest(data: { caseId: string; clientId?: string; items: ExpenseItem[]; dueDate?: string; notes?: string; paidByLawyer?: boolean; closedCaseReason?: string; idempotencyKey: string }): Promise<ExpenseRequest>;
    cancelExpenseRequest(id: string, reason: string): Promise<ExpenseRequest>;
    
    // Message Template methods
    getMessageTemplates(params?: { category?: MessageTemplateCategory; channel?: MessageTemplateChannel; isActive?: boolean }): Promise<MessageTemplate[]>;
    getMessageTemplate(id: string): Promise<MessageTemplate>;
    getMessageTemplateByCode(code: string): Promise<MessageTemplate>;
    createMessageTemplate(data: Omit<MessageTemplate, 'id' | 'tenantId' | 'createdAt' | 'isSystem' | 'sortOrder'>): Promise<MessageTemplate>;
    updateMessageTemplate(id: string, data: Partial<MessageTemplate>): Promise<MessageTemplate>;
    deleteMessageTemplate(id: string): Promise<{ success: boolean }>;
    renderMessageTemplate(id: string, tokens: Record<string, string>): Promise<{ subject?: string; body: string }>;
    seedMessageTemplates(): Promise<{ success: boolean; message: string; added: Array<{ code: string; name: string }>; keptCount: number }>;
  }
}

// ============================================
// UYAP Export Types
// ============================================

export interface UyapExportResult {
  success: boolean;
  fileName: string;
  fileSize: number;
  caseCount: number;
  xml?: string;
  downloadUrl?: string;
  errors?: string[];
  warnings?: string[];
}

export interface UyapValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
}

export interface UyapExportableCasesResult {
  cases: Array<{
    id: string;
    fileNumber: string;
    clientName: string;
    debtorCount: number;
    hasWarnings: boolean;
  }>;
  total: number;
}

// ============================================
// Due (Alacak Kalemi) Types
// ============================================

export type DueType = 'PRINCIPAL' | 'INTEREST' | 'PAST_DUE_INTEREST' | 'ATTORNEY_FEE' | 'COURT_FEE' | 'EXECUTION_FEE' | 'OTHER';

/** Due isteği UYGULANMADI: mevcut iki kişi onayına talep açıldı (kayıt değişmedi). */
export interface DueChangePendingDTO {
  applied: false;
  approvalRequired: true;
  approvalRequestId: string;
  status: string;
  fields?: string[];
  /** Aynı içerikli talep zaten bekliyordu; bu istek yeni talep açmadı. */
  alreadyPending?: boolean;
  message: string;
}

export interface DueDTO {
  id: string;
  caseId: string;
  type: DueType;
  description?: string;
  amount: number;
  dueDate: string;
  currency: string;
  interestType?: string;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestStartDate?: string;
  interestEndDate?: string;
  interestDays?: number;
  sourceDocumentId?: string;
  sourceDocumentNo?: string;
  hasKdv: boolean;
  kdvRate?: number;
  hasBsmv: boolean;
  hasKkdf: boolean;
  requiresFinalization: boolean;
  isFinalized: boolean;
  finalizationDate?: string;
  finalizationNote?: string;
  sortOrder: number;
  isPrimary: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDueDTO {
  type: DueType;
  description?: string;
  amount: number;
  dueDate: string;
  currency?: string;
  interestType?: string;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestAccrualStatus?: 'NO_INTEREST' | 'UNKNOWN';
  noInterestReason?: string;
  /** Yalnız vekâlet ücreti; boş = bilinmiyor. */
  attorneyFeeBasis?: 'JUDGMENT_AWARDED' | 'ENFORCEMENT_TARIFF';
  /** Yalnız komisyon; boş = bilinmiyor. */
  commissionBasis?: 'KAMBIYO_SENEDI' | 'DIGER';
  /** Aylık nafaka anahtarı (tür:etiket:YYYY-MM). */
  nafakaPeriodKey?: string;
  interestStartDate?: string;
  interestEndDate?: string;
  sourceDocumentNo?: string;
  hasKdv?: boolean;
  kdvRate?: number;
  isPrimary?: boolean;
}

export interface UpdateDueDTO {
  type?: DueType;
  description?: string;
  amount?: number;
  dueDate?: string;
  currency?: string;
  interestType?: string;
  interestTypeCode?: string | null;
  interestRate?: number | null;
  interestAccrualStatus?: 'NO_INTEREST' | 'UNKNOWN';
  noInterestReason?: string;
  interestStartDate?: string;
  interestEndDate?: string;
  sourceDocumentNo?: string;
  hasKdv?: boolean;
  kdvRate?: number;
  isFinalized?: boolean;
  finalizationDate?: string;
  finalizationNote?: string;
  sortOrder?: number;
  isPrimary?: boolean;
}

export const DueTypeLabels: Record<DueType, string> = {
  PRINCIPAL: 'Asıl Alacak',
  INTEREST: 'İşlemiş Faiz',
  PAST_DUE_INTEREST: 'Geçmiş Gün Faizi',
  ATTORNEY_FEE: 'Vekalet Ücreti',
  COURT_FEE: 'Yargılama Gideri',
  EXECUTION_FEE: 'İcra Masrafı',
  OTHER: 'Diğer',
};

// ============================================
// Collection (Tahsilat) Types
// ============================================

export type CollectionType = 'PRINCIPAL' | 'INTEREST' | 'EXPENSE' | 'FEE' | 'PARTIAL' | 'FULL' | 'OTHER';
export type CollectionChannel = 'NAKIT' | 'BANKA' | 'CEK' | 'SENET' | 'KREDI_KARTI' | 'ICRA_DAIRESI' | 'HACIZ' | 'DIGER';
export type CollectionStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED';
export type CollectionDispositionStatus = 'HELD_PENDING_DISTRIBUTION' | 'POSTED' | 'CANCELLED' | 'REVERSED';

export interface CollectionDTO {
  id: string;
  tenantId: string;
  caseId: string;
  caseDebtorId?: string;
  amount: number;
  currency: string;
  type: CollectionType;
  channel: CollectionChannel;
  date: string;
  valueDate?: string;
  description?: string;
  receiptNo?: string;
  bankName?: string;
  accountNo?: string;
  notes?: string;
  status: CollectionStatus;
  cancelledAt?: string;
  cancelReason?: string;
  /** S32-A: iptal edilmiş tahsilatın yeniden kaydı */
  replacedBy?: { id: string } | null;
  accountingDispositionStatus?: CollectionDispositionStatus;
  accountingPostedAt?: string;
  manualReversalRequiredAt?: string;
  manualReversalReason?: string;
  createdAt: string;
  updatedAt: string;
  debtor?: { id: string; name: string };
}

export interface CollectionCancelApprovalDTO {
  requested: true;
  approvalRequestId: string;
  status: string;
  collectionId: string;
}

export type CollectionDispositionLineType =
  | 'CLIENT_PAYABLE'
  | 'CONTRACTUAL_FEE_WITHHELD'
  | 'FIRM_EXPENSE_REIMBURSEMENT'
  | 'CLIENT_EXPENSE_REIMBURSEMENT'
  | 'OFFSET_CLIENT_ADVANCE'
  | 'HELD_PENDING_DISTRIBUTION'
  | 'OTHER';

export interface CollectionDispositionLineDTO {
  id: string;
  dispositionId: string;
  type: CollectionDispositionLineType | string;
  amount: string | number;
  caseClientId?: string | null;
  note?: string | null;
  createdAt: string;
}

export interface CollectionDispositionDTO {
  id: string;
  tenantId: string;
  caseId: string;
  collectionId: string;
  beneficiaryScope: string;
  caseClientId?: string | null;
  status: CollectionDispositionStatus;
  totalAmount: string | number;
  currency: string;
  sourcePaymentEventId?: string | null;
  createdById?: string | null;
  postedAt?: string | null;
  postedById?: string | null;
  manualReversalRequiredAt?: string | null;
  manualReversalReason?: string | null;
  createdAt: string;
  updatedAt: string;
  lines?: CollectionDispositionLineDTO[];
}

export interface PostCollectionDispositionLineDTO {
  type: Exclude<CollectionDispositionLineType, "HELD_PENDING_DISTRIBUTION">;
  amount: string | number;
  caseClientId?: string | null;
  note?: string;
  expenseRequestId?: string;
}

export interface PostCollectionDispositionDTO {
  lines: PostCollectionDispositionLineDTO[];
}

export interface PostCollectionDispositionResultDTO {
  posted: boolean;
  dispositionId: string;
  lineCount: number;
}

// ── S8-B FAZ-1a — Distribution Recommendation (advisory-only preview) ──
export interface AttorneyFeeInputDTO {
  mode: "AMOUNT"; // FAZ-1a yalnız AMOUNT; oran modeli FAZ-2
  amount: string; // faithful decimal-string
  note?: string;
}
export interface GenerateDistributionRecommendationDTO {
  attorneyFee?: AttorneyFeeInputDTO;
}
export interface SuggestedDistributionLineDTO {
  type: CollectionDispositionLineType;
  amount: string;
  caseClientId: string | null;
  // FAZ-2: 'FEE_AGREEMENT' — CaseFeeAgreement'tan hesaplanan ücret (flag-gated; manuel override yoksa).
  origin: "FEE_MANUAL" | "FEE_AGREEMENT" | "CLIENT_PAYABLE_RESIDUAL";
  editable: true;
  note?: string;
  /** FAZ-2 provenance: origin='FEE_AGREEMENT' ise kaynak CaseFeeAgreement id'si. */
  feeAgreementId?: string;
}
export interface DistributionExpenseCandidateDTO {
  expenseRequestId: string;
  caseId: string;
  status: string;
  remaining: string;
  applied: false;
  note: string;
}
export interface DistributionRecommendationDTO {
  dispositionId: string;
  status: "HELD_PENDING_DISTRIBUTION";
  currency: string;
  gross: string;
  beneficiaryScope: string;
  recommendOnly: true;
  financialEffect: false;
  suggestedLines: SuggestedDistributionLineDTO[];
  sumCheck: { sum: string; equalsGross: boolean };
  expenseModule: {
    autoApplyEnabled: false;
    disabledReason: "EXPENSE_APPROVAL_FIELD_MISSING";
    candidates: DistributionExpenseCandidateDTO[];
  };
  warnings: string[];
}

// ── S8-B FAZ-2 — CaseFeeAgreement (akdi ücret sözleşmesi) ──
export interface CaseFeeAgreementDTO {
  id: string;
  caseClientId: string;
  feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION";
  flatAmount: string | null;
  percentageBps: number | null;
  feeBase: "GROSS" | "NET_OF_EXPENSE";
  status: "DRAFT" | "ACTIVE" | "SUPERSEDED" | "TERMINATED";
  effectiveFrom: string;
  note?: string | null;
}
export interface CreateCaseFeeAgreementDTO {
  caseClientId: string;
  feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION";
  /** FLAT_AMOUNT'ta ZORUNLU — faithful decimal-string (>0, ≤2 ondalık). */
  flatAmount?: string;
  /** PERCENTAGE_OF_COLLECTION'da ZORUNLU — basis-points int (1..10000). */
  percentageBps?: number;
  note?: string;
}
export interface UpdateCaseFeeAgreementDTO {
  feeType: "FLAT_AMOUNT" | "PERCENTAGE_OF_COLLECTION";
  flatAmount?: string;
  percentageBps?: number;
  note?: string;
}

export type ClaimLiabilityKindDTO = "BELIRLENMEDI" | "KAYITTAN_KISITLI" | "MUTESELSIL" | "PAYLI" | "TUTARLA_SINIRLI";

/** Seçimlik borçlu sorumluluğu — borçlunun bir kalemdeki görünümü (sunucu hesabı; istemci hesap yapmaz). */
export interface DebtorLedgerLineLiabilityDTO {
  tur: ClaimLiabilityKindDTO;
  secimSurumu: number | null;
  pay: number | null;
  tavan: number | null;
  sinirsiz: boolean;
  tavanKapsami: "ITEM_AMOUNT" | null;
  borcluHesabinaMahsup: number;
  /** Belirlenmedi ya da uzlaşmayan kalemde null: kesin rakam üretilmez. */
  kalanSorumluluk: number | null;
  ortakKalan: number;
  uzlasiyor: boolean;
}

export interface DebtorLedgerItemLineDTO {
  claimItemId: string;
  kalemTuru: string;
  aciklama: string | null;
  paraBirimi: string;
  tutar: number;
  /** `mahsupDogrulanamadi` yanıtında tahsil edilen ve kalan null gelir. */
  tahsilEdilen: number | null;
  kalan: number | null;
  ortak: boolean;
  sorumluluk?: DebtorLedgerLineLiabilityDTO;
}

export interface CurrencyRemainingDTO {
  paraBirimi: string;
  kalan: number;
}

export interface DebtorLedgerBalanceResultDTO {
  kaynak: "KALICI_DEFTER";
  isleyenFaizDahil: false;
  not: string;
  /** Tahsilatların anapara / faiz ayrımı doğrulanamadı: kalan, toplam ve fazla ödeme tutarı gelmez; nedeni `mahsupNotu`. */
  mahsupDogrulanamadi?: true;
  mahsupNotu?: string;
  borclular: Array<{
    caseDebtorId: string;
    debtorId: string;
    ad: string;
    rol: string;
    kalemler: DebtorLedgerItemLineDTO[];
    toplamlar: Array<{ paraBirimi: string; tutar: number; tahsilEdilen: number; kalan: number }>;
    /** BELIRLENEMEDI iken `toplamlar` boştur (tavanlı ya da uzlaşmayan kalem). */
    toplamDurumu?: "HESAPLANDI" | "BELIRLENEMEDI";
    sorumlulukOzeti?: {
      kesinSorumluluk: {
        durum: "HESAPLANDI" | "BELIRLENEMEDI";
        neden: "TAVANLI_KALEM" | "UZLASMAYAN_KALEM" | null;
        toplamlar: CurrencyRemainingDTO[];
      };
      belirlenmemisOrtakKalan: CurrencyRemainingDTO[];
    };
    /**
     * Bu borçlu ADINA emanette tutulan fazla ödeme (sorumluluğu aşan, mahsup edilemeyen tutar). Yalnız varsa gelir;
     * borçtan düşülmez ve `toplamlar` / kalan alanlarına girmez.
     */
    borcluAdinaFazlaOdeme?: Array<{ paraBirimi: string; tutar: number; tahsilatSayisi: number }>;
  }>;
  sorumlusuBulunamayanKalemler: DebtorLedgerItemLineDTO[];
  mahsubuBekleyenTahsilatlar?: Array<{ collectionId: string; tutar: number; paraBirimi: string; sebep: string }>;
  /** Dosya kalanı: kalemlerin ortak kalanından; borçlu rakamlarından TOPLANMAZ. */
  dosyaKalani?: CurrencyRemainingDTO[];
  sorumlulukNotu?: string;
  /** Yalnız en az bir borçlu adına fazla ödeme varsa gelir. */
  fazlaOdemeNotu?: string;
}

/** Seçimlik borçlu sorumluluğu — kalem başına durum (GET /cases/:id/claim-liability). */
export interface ClaimLiabilityStateDTO {
  kalemler: Array<{
    claimItemId: string;
    kalemTuru: string;
    aciklama: string | null;
    paraBirimi: string;
    kalemDurumu: string;
    sorumlulukTuru: ClaimLiabilityKindDTO;
    secimId: string | null;
    secimSurumu: number | null;
    tavanKapsami: "ITEM_AMOUNT" | null;
    tutar: number;
    /** `mahsupDogrulanamadi` yanıtında null gelir (soru 19-A). */
    tahsilEdilen: number | null;
    ortakKalan: number | null;
    atifsizMahsup: number | null;
    uzlasiyor: boolean;
    engeller: Array<{ kod: string; debtorId: string | null; borcluAdi: string | null; tutar: number | null; sinir: number | null }>;
    borcluGerekli: boolean;
    taraflar: Array<{
      caseDebtorId: string;
      debtorId: string;
      ad: string;
      pay: number | null;
      payAgirligi: number | null;
      tavan: number | null;
      sinirsiz: boolean;
      borcluHesabinaMahsup: number | null;
      kalanSorumluluk: number | null;
    }>;
  }>;
  borclular: Array<{ caseDebtorId: string; debtorId: string; ad: string; rol: string; etkin: boolean }>;
  dosyaKalani: CurrencyRemainingDTO[];
  mahsupDogrulanamadi?: true;
  mahsupNotu?: string;
  borcluGerekli: boolean;
  /** Yeni seçim oluşturma açık mı (bayrak). Kapalıyken okuma ve mevcut seçimler aynen çalışır. */
  secimYazmaAcik: boolean;
  aciklamalar: { belirlenmedi: string; tavanKapsami: string; asanOdeme: string; isleyenFaiz: string };
}

export type ClaimLiabilityModeDTO = "JOINT_AND_SEVERAL" | "PROPORTIONAL" | "CAPPED" | "UNDETERMINED";

export interface ClaimLiabilitySelectionInputDTO {
  claimItemId: string;
  mode: ClaimLiabilityModeDTO;
  parties?: Array<{ caseDebtorId: string; shareWeight?: number; sharePercent?: string; limitAmount?: string; unlimited?: boolean }>;
  basis?: string;
  basisNote?: string;
}

export interface ClaimLiabilityPreviewDTO {
  caseId: string;
  uygulamaTuru: "SINGLE" | "BULK";
  /** Girdi hatası ve engel yok VE en az bir kalemde değişiklik var. */
  uygulanabilir: boolean;
  /** Onaya gidecek (değişen) kalem sayısı. Eski sunucu yanıtında bulunmaz. */
  uygulanacakKalemSayisi?: number;
  /** Etkin seçimiyle aynı olduğu için atlanacak kalem sayısı. Eski sunucu yanıtında bulunmaz. */
  atlananKalemSayisi?: number;
  onizlemeOzeti: string;
  kalemler: Array<{
    claimItemId: string;
    kalemTuru: string;
    aciklama: string | null;
    paraBirimi: string;
    tutar: number;
    /** `mahsupDogrulanamadi` yanıtında null gelir (soru 19-A). */
    tahsilEdilen: number | null;
    ortakKalan: number | null;
    oncekiTur: ClaimLiabilityKindDTO;
    oncekiSecimSurumu: number | null;
    sonrakiTur: ClaimLiabilityKindDTO | null;
    girdiHatalari: Array<{ kod: string; caseDebtorId: string | null }>;
    engeller: Array<{ kod: string; debtorId: string | null; borcluAdi: string | null; tutar: number | null; sinir: number | null }>;
    borclular: Array<{
      caseDebtorId: string;
      debtorId: string;
      ad: string;
      borcluHesabinaMahsup: number | null;
      oncekiKalanSorumluluk: number | null;
      sonrakiKalanSorumluluk: number | null;
      sonrakiPay: number | null;
      sonrakiTavan: number | null;
      sonrakiSinirsiz: boolean;
    }>;
    degisiklikYok: boolean;
  }>;
  mahsupDogrulanamadi?: true;
  mahsupNotu?: string;
  aciklamalar: Record<string, string>;
}

export interface ClaimLiabilityHistoryDTO {
  surumler: Array<{
    id: string;
    claimItemId: string;
    surum: number;
    tur: ClaimLiabilityKindDTO;
    durum: "ACTIVE" | "SUPERSEDED";
    tavanKapsami: "ITEM_AMOUNT" | null;
    dayanak: string | null;
    dayanakNotu: string | null;
    kararZamani: string;
    onayTalebiId: string | null;
    uygulamaTuru: string;
    kapanmaZamani: string | null;
    taraflar: Array<{ caseDebtorId: string; ad: string; payAgirligi: number | null; tavan: number | null; sinirsiz: boolean }>;
  }>;
}

/** K3-L — bekletilen mahsup tamamlama yanıtı (replayed=true: aynı borçluyla tekrar; yeni kayıt üretilmedi). */
export interface CollectionAllocationCompletionDTO {
  collectionId: string;
  allocationHoldId: string;
  status: 'RELEASED';
  replayed: boolean;
  onBehalfCaseDebtorId: string | null;
  ledgerEntryId: string | null;
  allocatedAmount: number;
  heldOverpaymentAmount: number;
  ledgerAllocationCount: number;
}

export interface PaymentPreviewRequestDTO {
  amount: number;
  paymentDate?: string;
  currency?: string;
  paymentMethod?: string;
  caseDebtorId?: string;
  /** Seçimlik sorumluluk: haciz / icra dairesi kaynağında sınırı aşan ödeme kayıttan önce engel olarak gösterilir. */
  channel?: string;
  sourceType?: string;
  /** S22-A: ödemenin sayılacağı seçilen alacak */
  designatedClaimItemId?: string;
}

/** Seçimlik sorumluluk — önizlemede borçlu kapasitesi ve aşan tutarın akıbeti (sunucu hesabı). */
export interface PaymentPreviewLiabilityDTO {
  shareOrCapBound: boolean;
  /** Kalan borç gösterilemiyorsa ikisi de null. */
  debtorCapacityAmount: number | null;
  excessAmount: number | null;
  excessHandling: "DEBTOR_OVERPAYMENT_HELD" | "ALLOCATION_HELD_LIMIT_EXCEEDED" | null;
  refundCommandsAvailable: false;
}

export type PaymentPreviewDistributionSource =
  | "SINGLE_CASE_CLIENT"
  | "CASE_CREDITOR_CLUSTER"
  | "UNKNOWN";

export type PaymentPreviewDistributionStatus =
  | "HELD_PENDING_DISTRIBUTION"
  | "MANUAL_REQUIRED"
  | "BLOCKED";

export interface PaymentPreviewResponseDTO {
  nonPersistent: true;
  caseId: string;
  /** K3-L KP-11: kalan borcun hesaplandığı tarih (ödeme tarihi; verilmediyse Türkiye takvimine göre bugün). */
  asOfDate?: string;
  asOfDateSource?: "PAYMENT_DATE" | "TURKEY_TODAY_DEFAULT";
  input: {
    amount: number;
    paymentDate?: string;
    currency?: string;
    paymentMethod?: string;
    caseDebtorId?: string | null;
  };
  acceptance: {
    wouldAccept: boolean;
    blockingReasons: string[];
    /** Kaydın aynı durumda döneceği ret metni; varsa koda ait sabit etiket yerine gösterilir. */
    blockingDetails?: Array<{ code: string; message: string }>;
    warnings: string[];
  };
  balanceImpact: {
    /** null: kalan borç hesaplanamadı (0 değildir); neden `unavailableReason`da. */
    currentOutstandingAmount: number | null;
    paymentAmount: number;
    appliedAmount: number | null;
    overpaymentAmount: number | null;
    projectedOutstandingAmount: number | null;
    unavailableReason?: string;
  };
  distributionPreview: {
    source: PaymentPreviewDistributionSource;
    status: PaymentPreviewDistributionStatus;
    totalAmount: number;
    requiresClientSelection: boolean;
    lines: Array<{
      type: "CLIENT_PAYABLE";
      amount: number;
      caseClientId?: string;
      clientName?: string;
    }>;
  };
  /** Yalnız dosyada etkin sorumluluk seçimi varsa döner. */
  liability?: PaymentPreviewLiabilityDTO;
  /** Yalnız ödeme mevcut kurallarla tamamen mahsup edilemiyor ve aşan tutar kalıcı kayda alınamıyorsa döner. */
  remainder?: PaymentPreviewRemainderDTO;
}

/**
 * Seçim bağı (paylı / tutarla sınırlı) olmayan dosyada borçlu belirtilmiş ya da haciz / icra dairesi kaynaklı ödeme tamamen
 * mahsup edilemiyor ve aşan tutar kalıcı fazla ödeme / bekletme kaydına alınamıyor. REJECTED: elle girilen ödeme kayıttan
 * önce reddedilir (hiçbir mali kayıt oluşmaz); ALLOCATION_HELD: haricî kaynaklı gerçekleşmiş tahsilat kaydedilir, tamamı bekletilir.
 */
export interface PaymentPreviewRemainderDTO {
  /** Dosyanın mahsubu doğrulanamıyorsa ikisi de null. */
  allocatableAmount: number | null;
  excessAmount: number | null;
  handling: "REJECTED" | "ALLOCATION_HELD";
}

export interface DebtDesignationDTO {
  claimItemId: string;
  basis: 'DEBTOR_NOTICE' | 'RECEIPT';
  noticeDate?: string;
  noImmediateObjection?: true;
}

export interface CreateCollectionDTO {
  // P0-1 (S9): ZORUNLU idempotency key. Client, tahsilat işlemi başına STABİL bir
  //   değer üretir (crypto.randomUUID); double-click/retry aynı key'i taşır → tek tahsilat.
  idempotencyKey: string;
  caseDebtorId?: string;
  amount: number;
  currency?: string;
  type: CollectionType;
  channel: CollectionChannel;
  date: string;
  valueDate?: string;
  description?: string;
  receiptNo?: string;
  bankName?: string;
  accountNo?: string;
  notes?: string;
  // K3-L kaynak kimlikleri (borçlu kimliği DEĞİL): parayı gönderen / ödeyen adı; ileten icra dairesi.
  payerName?: string;
  forwardingOfficeName?: string;
  // S22-A (TBK 101): borçlunun bildirimiyle ya da makbuzla seçilen alacak
  debtDesignation?: DebtDesignationDTO;
  // Soru 25-A: açıklamasında teminat geçen paranın teminat olmadığı onaylandı
  confirmedNotSecurityDeposit?: true;
  // PR-1: guarded-edge CONFIRM_REQUIRED retry'ında backend'e geri verilen onay token'ı.
  // İlk denemede undefined; zarf gelirse kullanıcı onayı sonrası TEK retry'da dolu gider.
  confirmationToken?: string;
}

export interface UpdateCollectionDTO {
  confirmedNotSecurityDeposit?: true;
  amount?: number;
  type?: CollectionType;
  channel?: CollectionChannel;
  date?: string;
  valueDate?: string;
  description?: string;
  receiptNo?: string;
  bankName?: string;
  notes?: string;
  status?: CollectionStatus;
}

export const CollectionTypeLabels: Record<CollectionType, string> = {
  PRINCIPAL: 'Anapara',
  INTEREST: 'Faiz',
  EXPENSE: 'Masraf',
  FEE: 'Ücret',
  PARTIAL: 'Kısmi Ödeme',
  FULL: 'Tam Ödeme',
  OTHER: 'Diğer',
};

export const CollectionChannelLabels: Record<CollectionChannel, string> = {
  NAKIT: 'Nakit',
  BANKA: 'Banka Havalesi',
  CEK: 'Çek',
  SENET: 'Senet',
  KREDI_KARTI: 'Kredi Kartı',
  ICRA_DAIRESI: 'İcra Dairesinden',
  HACIZ: 'Haciz Yoluyla',
  DIGER: 'Diğer',
};

export const CollectionStatusLabels: Record<CollectionStatus, string> = {
  PENDING: 'Beklemede',
  CONFIRMED: 'Onaylandı',
  CANCELLED: 'İptal Edildi',
};

// ============================================
// Finance Summary Types
// ============================================

export interface CaseFinanceSummaryDTO {
  caseId: string;
  currency: string;
  /** Toplamlar ve kırılımlar yalnız dosyanın para birimindedir; ötekiler otherCurrencyTotals'tadır. */
  totalDues: number;
  totalCollections: number;
  otherCurrencyTotals: Array<{ currency: string; totalDues: number; totalCollections: number }>;
  /** Bugünkü kalan borç (borç raporuyla aynı hesap). null: hesaplanamadı, 0 değildir; neden unavailableReason'dadır. */
  balance: number | null;
  unavailableReason?: string;
  otherCurrencies: Array<{ currency: string; totalClaim: number | null; remainingDebt: number | null; reason?: string }>;
  duesByType: Array<{ type: DueType; amount: number; count: number }>;
  collectionsByChannel: Array<{ channel: CollectionChannel; amount: number; count: number }>;
}
