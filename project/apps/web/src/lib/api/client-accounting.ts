import { apiClient } from './client';

/**
 * TM3 Faz 7 — Müvekkil Muhasebesi (read-only) API katmanı.
 *
 * Backend addendum (PR #554) ile uçtan uca gerçek contract:
 *  - GET /clients/:clientId/accounting/cases
 *  - GET /collection-dispositions/case/:caseId/outstanding?caseClientId=&currency=
 *  - GET /client-payouts?caseId=&caseClientId=&currency=&from=&to=&page=&limit=
 *
 * KRİTİK: finansal scope `caseClientId`'dir, `clientId` DEĞİL. clientId yalnız sayfa bağlamı
 * (müvekkilin dosyalarını listelemek için). Outstanding backend'de hesaplanır — UI HESAPLAMAZ.
 *
 * Tutarlar backend'de Decimal(15,2) → string olarak gelir. `Number(...)` yalnız GÖSTERİM içindir;
 * UI hiçbir bakiye/borç hesabı yapmaz (otorite backend, drift yok).
 *
 * Not: controller'lar `{ data: <payload> }` döner; apiClient.get tekrar `{ data }` sarar →
 * gerçek payload `response.data.data`'dadır (çift zarf).
 */

export type CaseClientRole = 'ALACAKLI' | 'ORTAK_ALACAKLI';

export interface ClientAccountingCase {
  caseId: string;
  caseClientId: string;
  role: CaseClientRole | string;
  caseNumber: string;
  executionFileNumber: string | null;
  currency: string;
  /** Takip başlangıç tarihi (ISO) — ekstre default period fallback'i için (Faz7-E). */
  caseOpenedAt: string | null;
}

export interface OutstandingResult {
  caseId: string;
  caseClientId: string;
  currency: string;
  /** Decimal string. Σ POSTED CLIENT_PAYABLE (Collection CONFIRMED) − Σ RECORDED ClientPayout. */
  outstanding: string;
  /** Ödeme talebi açamayan kişide sunucunun yazdığı neden (soru 51-B); alan yoksa talep açılabilir. */
  payoutRequestDenied?: string;
}

export interface ClientPayoutListItem {
  id: string;
  caseId: string;
  caseClientId: string;
  /** Decimal string. */
  amount: string;
  currency: string;
  status: string; // RECORDED
  paidAt: string; // ISO
  paidById: string;
  note: string | null;
}

export interface PaginatedPayouts {
  items: ClientPayoutListItem[];
  page: number;
  limit: number;
  total: number;
}

export interface ListPayoutsParams {
  caseId: string;
  caseClientId: string;
  currency?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

/** PAYOUT-APPROVAL-2 — request() ve finalize() AYNI şekli kullanır (finalize payload-drift guard bunu karşılaştırır). */
export interface CreatePayoutInput {
  caseId: string;
  caseClientId: string;
  /** Pozitif; backend Decimal(15,2). amount<=outstanding ön-kontrol UI'da, OTORİTE backend. */
  amount: number | string;
  currency?: string;
  note?: string;
  /** Tenant-scoped duplicate guard; client-side üretilir (her gönderim oturumu için tek). */
  idempotencyKey: string;
  /** Explicit renewal of an expired approval; the original financial key is retained. */
  renewApprovalRequestId?: string;
}

/** finalize() sonucu — payout gerçekten RECORDED olduğunda döner. */
export interface CreatePayoutResult {
  created: boolean;
  payoutId: string;
  idempotentReplay?: boolean;
}

/** request() sonucu — HENÜZ payout YOK, yalnız onay talebi. */
export interface RequestPayoutResult {
  requested: true;
  approvalRequestId: string;
  status: string;
}

/** ExpenseRequest özeti: legacy tutarlar number; eklemeli kalan Decimal string. UI hesaplamaz. */
export interface ExpenseCaseSummary {
  totalRequested: number;
  totalPaid: number;
  totalPending: number;
  requestCount: number;
  paidCount: number;
  pendingCount: number;
  blockingUnpaid: number;
  /** Optional additive remaining projection; legacy totalPending keeps its original meaning. */
  expenseUnpaid?: string;
  expenseUnpaidCurrency?: string;
}

/**
 * Masraf-avansı (CaseBalance) bakiyesi. balance Decimal-string.
 * Dosya için avans kaydı YOKSA `exists:false`: tutar ve para birimi taşımaz (sıfır bakiye ya da varsayılan / dosya para birimi
 * UYDURULMAZ — owner GO 2026-10-05, karar 5).
 */
export type CaseBalanceInfo =
  | { exists: true; balance: string; currency: string; advanceShared?: undefined }
  /** S41 — ortak dosya: dosya toplamı gelmez, seçilen müvekkilin kendi avansı gelir. */
  | { exists: true; balance: null; currency: string; advanceShared: SharedCaseAdvance }
  | { exists: false };

/**
 * G1 — dosya satırının istenen para birimi görünümündeki kapsamı (SUNUCU beyanı; UI hesaplamaz).
 * TAM: değerler geçerli (sıfır gerçek sıfırdır) · KISMI: değerler yalnız bu para biriminin kayıtlarıdır ·
 * DISI: dosya başka para biriminde — dosya para birimine bağlı değerler bu görünümde YOKTUR (sıfır diye gösterilmez).
 */
export interface ClientCaseCurrencyScope {
  kapsam: 'TAM' | 'KISMI' | 'DISI';
  dosyaParaBirimi: string;
  kapsamDisiParaBirimleri: string[];
  belirsizParaBirimiKayitSayisi: number;
  mesaj: string | null;
}

/** G1 — özetin yalnız istenen para biriminin kayıtlarını kapsadığının ve müvekkilin başka para biriminde kaydı olup olmadığının sunucu beyanı. */
export interface ClientAccountingCurrencyStatus {
  istenenParaBirimi: string;
  kapsamDisiKayitVar: boolean;
  kapsamDisiParaBirimleri: string[];
  kapsamDisiDosyaSayisi: number;
  kismiKapsamDosyaSayisi: number;
  belirsizParaBirimiKayitSayisi: number;
  yalnizIstenenParaBirimi: true;
  mesaj: string | null;
}

/** Faz A — Genel Cari dosya kırılımı satırı (Decimal string). A=müvekkile özgü, B=dosya geneli. */
export interface ClientCaseBreakdownItem {
  caseId: string;
  caseNumber: string;
  executionFileNumber: string | null;
  role: string;
  // A — müvekkile özgü
  payableNet: string;
  paidToClient: string;
  expenseRequested: string;
  expensePaid: string;
  /** Absent on older servers; the UI must not derive a replacement. */
  expenseUnpaid?: string;
  // B — dosya geneli / paylaşılan bağlam (müvekkile atfedilmez)
  debtorCollection: string;
  pendingDistribution: string;
  /** K3-L — mahsubu bekletilen tahsilat (dağıtıma kapalı; pendingDistribution içinde). */
  allocationHeld?: string;
  pendingDistributionExcludingHeld?: string;
  advanceBalance: string;
  /** B02-EK-4 — bu para biriminde avans hesabı var mı; eski sunucuda yoktur, yokluğu "hesap yok" anlamına GELMEZ. */
  advanceAccountExists?: boolean;
  /** Yalnız ortak dosyada gelir; o dosyada `advanceBalance` yerine bu gösterilir. */
  advanceShared?: SharedCaseAdvance;
  needsReview: boolean;
  /** G1 — eski sunucuda yoktur (eklemeli alan); yokluğu "kapsam dışı yok" anlamına GELMEZ, yalnız bilgi verilemez. */
  paraBirimiKapsami?: ClientCaseCurrencyScope;
}

/** S41 — ortak dosyada müvekkilin avansı; `null` tutarın nedeni `reason` içindedir. Öteki müvekkilin ya da dosyanın tutarı gelmez. */
export interface SharedCaseAdvance { registered: string | null; available: string | null; reason: string | null }

/** Faz A — Müvekkil Genel Cari (client-level read-only projection). Tutarlar Decimal-string. */
export interface ClientAccountingSummary {
  clientId: string;
  currency: string;
  clientScoped: {
    payableNet: string;
    paidToClient: string;
    expenseRequested: string;
    expensePaid: string;
    expenseUnpaid: string;
    offsettableNetPosition: string; // BİLGİ; defter kaydı değil
  };
  caseScopedContext: {
    debtorCollection: string;
    pendingDistribution: string;
    /** K3-L — mahsubu bekletilen tahsilat (dağıtıma kapalı; pendingDistribution içinde). */
    allocationHeld?: string;
    pendingDistributionExcludingHeld?: string;
    advanceBalance: string;
    /** B02-EK-4 — dosyalardan en az birinde avans hesabı var mı; eski sunucuda yoktur. */
    advanceAccountExists?: boolean;
    /** S41 — toplamda ortak dosya varsa ne toplandığı. */
    advanceNote?: string;
  };
  needsReview: boolean;
  caseBreakdown: ClientCaseBreakdownItem[];
  /** G1 — eski sunucuda yoktur (eklemeli alan). */
  paraBirimiDurumu?: ClientAccountingCurrencyStatus;
}

/** Faz A-MOV — birleşik hareket kaynak tipleri (backend ile aynı). */
export type MovementSourceType =
  | 'COLLECTION'
  | 'COLLECTION_DISPOSITION'
  | 'CLIENT_PAYOUT'
  | 'EXPENSE_REQUEST'
  | 'EXPENSE_PAYMENT'
  | 'EXPENSE_PAYMENT_REVERSAL' // Y-55: ödeme geri alma; kendi tarihinde ayrı satır
  | 'CASE_BALANCE';

export type MovementScopeGroup = 'CLIENT_SPECIFIC' | 'CASE_CONTEXT';

export type MovementClientEffect =
  | 'INCREASE_CLIENT_PAYABLE'
  | 'DECREASE_CLIENT_PAYABLE'
  | 'INCREASE_CLIENT_EXPENSE_DEBT'
  | 'DECREASE_CLIENT_EXPENSE_DEBT'
  | 'NO_DIRECT_CLIENT_EFFECT';

/**
 * Faz A-MOV — tek birleşik hareket satırı (read-only). `amount` her zaman pozitif Decimal-string;
 * yön `clientEffect` ile gelir (running balance YOK). CASE_CONTEXT satırları NO_DIRECT_CLIENT_EFFECT
 * (dosya geneli, müvekkile atfedilmez). UI bu değerleri HESAPLAMAZ, yalnız gösterir.
 */
export interface ClientAccountingMovement {
  id: string;
  sourceType: MovementSourceType;
  sourceId: string;
  scopeGroup: MovementScopeGroup;
  occurredAt: string; // ISO
  caseId: string;
  caseNo: string;
  caseClientId: string | null;
  label: string;
  description: string | null;
  amount: string; // Decimal string (pozitif)
  currency: string;
  clientEffect: MovementClientEffect;
  status: string;
  needsReview?: boolean;
}

export interface ClientMovementsResult {
  items: ClientAccountingMovement[];
  page: number;
  pageSize: number;
  total: number;
  /** Y-55: bu kurulumda ödeme geri alma kayıtları okunamıyor; satır yokluğu "geri alma yok" demek değildir. */
  expensePaymentReversalsUnavailable?: true;
}

export interface MovementsParams {
  scope?: 'client' | 'case';
  caseId?: string;
  group?: MovementScopeGroup;
  currency?: string;
  page?: number;
  pageSize?: number;
  from?: string;
  to?: string;
}

export interface ClientAccountingNativeGroup {
  clientId: string;
  currency: string;
  clientScoped: ClientAccountingSummary['clientScoped'] & { offsetApplied: string };
  // `advanceAccountExists` opsiyonel kalır: eski sunucunun yanıtı da geçerlidir (B02-EK-4).
  caseScopedContext: Required<Omit<ClientAccountingSummary['caseScopedContext'], 'advanceAccountExists' | 'advanceNote'>> & Pick<ClientAccountingSummary['caseScopedContext'], 'advanceAccountExists' | 'advanceNote'>;
  needsReview: boolean;
  caseBreakdown: Array<Required<Omit<ClientCaseBreakdownItem, 'paraBirimiKapsami' | 'advanceAccountExists' | 'advanceShared'>> & Pick<ClientCaseBreakdownItem, 'advanceAccountExists' | 'advanceShared'> & {
    currency: string; offsetPayableApplied: string; offsetExpenseApplied: string;
  }>;
}
export interface ClientAccountingNativeSummary {
  clientId: string; asOf: string; source: 'LEGACY_PROJECTION'; primarySwitchUnchanged: true;
  groups: ClientAccountingNativeGroup[];
}

function validateNativeSummary(value: ClientAccountingNativeSummary, clientId: string): void {
  const fail = () => { throw new Error('CLIENT_ACCOUNTING_NATIVE_SUMMARY_UNAVAILABLE'); };
  if (!value || value.clientId !== clientId || value.source !== 'LEGACY_PROJECTION' || value.primarySwitchUnchanged !== true ||
    typeof value.asOf !== 'string' || !Number.isFinite(Date.parse(value.asOf)) || !Array.isArray(value.groups)) fail();
  const currencies = new Set<string>();
  const money = (v: unknown) => { if (typeof v !== 'string' || !v.trim() || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(Number(v))) fail(); };
  for (const group of value.groups) {
    if (!group || group.clientId !== clientId || !/^[A-Z]{3}$/.test(group.currency) || currencies.has(group.currency) ||
      typeof group.needsReview !== 'boolean' || !Array.isArray(group.caseBreakdown)) fail();
    currencies.add(group.currency);
    for (const key of ['payableNet', 'paidToClient', 'expenseRequested', 'expensePaid', 'expenseUnpaid', 'offsetApplied', 'offsettableNetPosition'] as const) money(group.clientScoped?.[key]);
    for (const key of ['debtorCollection', 'pendingDistribution', 'allocationHeld', 'pendingDistributionExcludingHeld', 'advanceBalance'] as const) money(group.caseScopedContext?.[key]);
    const cases = new Set<string>();
    for (const row of group.caseBreakdown) {
      if (!row || row.currency !== group.currency || !row.caseId || cases.has(row.caseId) || typeof row.caseNumber !== 'string' || typeof row.role !== 'string') fail();
      cases.add(row.caseId);
      for (const key of ['payableNet', 'paidToClient', 'expenseRequested', 'expensePaid', 'expenseUnpaid', 'offsetPayableApplied',
        'offsetExpenseApplied', 'debtorCollection', 'pendingDistribution', 'allocationHeld', 'pendingDistributionExcludingHeld', 'advanceBalance'] as const) money(row[key]);
    }
  }
}

export const clientAccountingApi = {
  /** Müvekkilin (eligible) dosyaları + caseClientId resolve. */
  async getCases(clientId: string): Promise<ClientAccountingCase[]> {
    const resp = await apiClient.get<{ data: { items: ClientAccountingCase[] } }>(
      `/clients/${clientId}/accounting/cases`,
    );
    return resp.data.data.items;
  },

  /** Seçili dosya + alacaklı için müvekkile-borç (backend otorite). */
  async getOutstanding(caseId: string, caseClientId: string, currency = 'TRY'): Promise<OutstandingResult> {
    const qs = new URLSearchParams({ caseClientId, currency });
    const resp = await apiClient.get<{ data: OutstandingResult }>(
      `/collection-dispositions/case/${caseId}/outstanding?${qs.toString()}`,
    );
    return resp.data.data;
  },

  /** Müvekkile yapılan ödemeler (paginated). */
  async listPayouts(params: ListPayoutsParams): Promise<PaginatedPayouts> {
    const qs = new URLSearchParams();
    qs.set('caseId', params.caseId);
    qs.set('caseClientId', params.caseClientId);
    if (params.currency) qs.set('currency', params.currency);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    const resp = await apiClient.get<{ data: PaginatedPayouts }>(`/client-payouts?${qs.toString()}`);
    return resp.data.data;
  },

  /**
   * PAYOUT-APPROVAL-2 PR-2b — müvekkile ödeme ONAY TALEBİ oluşturur (POST /client-payouts/request).
   * ClientPayout HENÜZ YOK; onaylandıktan sonra finalizePayout() ile kesinleşir. D1: ClientPayout +
   * CLIENT_PAYOUT_SENT (finalize anında); masraf-avansı defterine YAZILMAZ. idempotency-conflict/scope
   * hatalarını backend döner (UI yalnız iletir, hesap yapmaz).
   */
  async requestPayout(input: CreatePayoutInput): Promise<RequestPayoutResult> {
    const resp = await apiClient.post<{ data: RequestPayoutResult }>('/client-payouts/request', input);
    return resp.data.data;
  },

  /**
   * PAYOUT-APPROVAL-2 PR-2b — onaylanmış payout talebini kesinleştirir (POST /client-payouts/:id/finalize).
   * `input` onay anındaki savedIntent ile BİREBİR aynı olmalı (backend payload-drift guard'ı reddeder).
   * Over-payout / idempotency-conflict / durum hatalarını backend döner.
   */
  async finalizePayout(approvalRequestId: string, input: CreatePayoutInput): Promise<CreatePayoutResult> {
    const resp = await apiClient.post<{ data: CreatePayoutResult }>(
      `/client-payouts/${encodeURIComponent(approvalRequestId)}/finalize`,
      input,
    );
    return resp.data.data;
  },

  /**
   * Faz A — Müvekkil Genel Cari (client-level read-only projection). scope=client.
   * A grubu müvekkile özgü, B grubu dosya geneli + dosya kırılımı. Çift zarf (response.data.data).
   */
  async getClientSummaryByCurrency(clientId: string): Promise<ClientAccountingNativeSummary> {
    const resp = await apiClient.get<{ data: ClientAccountingNativeSummary }>(
      `/clients/${clientId}/accounting/summary/by-currency`,
    );
    const data = resp.data.data;
    validateNativeSummary(data, clientId);
    return data;
  },

  async getClientSummary(clientId: string, currency = 'TRY'): Promise<ClientAccountingSummary> {
    const qs = new URLSearchParams({ currency });
    const resp = await apiClient.get<{ data: ClientAccountingSummary }>(
      `/clients/${clientId}/accounting/summary?${qs.toString()}`,
    );
    return resp.data.data;
  },

  /**
   * Faz A-MOV — Müvekkil Genel Cari birleşik hareket listesi (read-only). Çift zarf (response.data.data).
   * scope=client (tüm eligible dosyalar) | case (tek dosya). group A/B izole eder. Tutarlar backend'den
   * (UI HESAPLAMAZ). Mahsup/ekstre/export YOK; bu yalnız hareket görüntüsüdür.
   */
  async getMovements(clientId: string, params: MovementsParams = {}): Promise<ClientMovementsResult> {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.caseId) qs.set('caseId', params.caseId);
    if (params.group) qs.set('group', params.group);
    qs.set('currency', params.currency ?? 'TRY');
    if (params.page) qs.set('page', String(params.page));
    if (params.pageSize) qs.set('pageSize', String(params.pageSize));
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    const resp = await apiClient.get<{ data: ClientMovementsResult }>(
      `/clients/${clientId}/accounting/movements?${qs.toString()}`,
    );
    return resp.data.data;
  },

  /**
   * Faz7-V — SEÇİLİ müvekkilin bu dosyadaki masraf özeti (ExpenseRequest, clientId filtreli).
   * "Müvekkilden Talep Edilen / Tahsil Edilen Masraf" kartlarını besler. Backend toplar; UI
   * liste çekip kendi toplamını HESAPLAMAZ. NOT: expense-request controller payload'u DOĞRUDAN
   * döner → tek zarf (response.data), client-settlement'taki çift zarf DEĞİL.
   */
  async getExpenseSummary(caseId: string, clientId: string, remainingCurrency?: string): Promise<ExpenseCaseSummary> {
    const qs = new URLSearchParams({ clientId });
    if (remainingCurrency !== undefined) qs.set('remainingCurrency', remainingCurrency);
    const resp = await apiClient.get<ExpenseCaseSummary>(
      `/expense-requests/case/${caseId}/summary?${qs.toString()}`,
    );
    return resp.data;
  },

  /**
   * Faz7-V — masraf/avans bakiyesi (CaseBalance). Tek zarf (response.data). Payout defteri DEĞİL.
   * Sunucu satır yokken `exists:false` döner (okuma satır oluşturmaz). Satır varsa tutar ve para birimi sunucudan gelmelidir;
   * eksikse sıfır / TRY uydurulmaz, hata verilir (kart "Yüklenemedi." yazar).
   */
  async getCaseBalance(caseId: string, clientId?: string): Promise<CaseBalanceInfo> {
    const resp = await apiClient.get<{ exists?: boolean; balance?: string | number | null; currency?: string | null; advanceShared?: SharedCaseAdvance }>(
      `/cases/${caseId}/balance${clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''}`,
    );
    const data = resp.data;
    if (data?.exists === false) return { exists: false };
    if (data?.advanceShared && data.currency) return { exists: true, balance: null, currency: data.currency, advanceShared: data.advanceShared };
    if (data?.balance === undefined || data.balance === null || !data.currency) {
      throw new Error('Avans bakiyesi yanıtı eksik: tutar veya para birimi yok');
    }
    return { exists: true, balance: String(data.balance), currency: data.currency };
  },

  /** Faz7-V — borçludan dosyaya gelen toplam tahsilat (calculation-summary.toplamTahsilat). Tek zarf. */
  async getDebtorCollectionTotal(caseId: string): Promise<number> {
    const resp = await apiClient.get<{ toplamTahsilat?: number }>(
      `/cases/${caseId}/calculation-summary`,
    );
    // Alan yoksa sıfır tahsilat değil, okunamamış tutardır
    if (typeof resp.data?.toplamTahsilat !== 'number') throw new Error('Borçlu tahsilatı okunamadı.');
    return resp.data.toplamTahsilat;
  },
};

/**
 * Decimal-string tutarı TRY gösterimine çevirir. Number() yalnız GÖSTERİM içindir
 * (UI hesap yapmaz; backend otorite). Geçersizse ham string + currency döner.
 */
export function formatMoneyString(amount: string, currency = 'TRY'): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return `${amount} ${currency}`;
  return new Intl.NumberFormat('tr-TR', { style: 'currency', currency }).format(n);
}

/** Rol etiketleri (UI gösterimi). */
export const ROLE_LABELS: Record<string, string> = {
  ALACAKLI: 'Alacaklı',
  ORTAK_ALACAKLI: 'Ortak Alacaklı',
};
