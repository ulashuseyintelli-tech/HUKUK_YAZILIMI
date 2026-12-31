import { apiClient } from './client';

/**
 * ACCT-5B — Muhasebe Defteri (AccountingJournal-kaynaklı Financial Statement) API katmanı.
 *
 * Backend: GET /accounting-journal/financial-statements (ACCT-5A, office-wide read — AdminGuard
 * kaldırıldı). Journal-derived READ-ONLY projeksiyon; posting/writer/legal-ledger/TBK100 davranışı
 * YOK. statementType=CLIENT_CASE_STATEMENT ve dateBasis=postedAt HARD-LOCKED (backend tek değer kabul
 * eder) → bu client sabit gönderir, seçilebilir alan olarak sunulmaz.
 *
 * Tek zarf (controller payload'u doğrudan döner, response.data.data DEĞİL).
 *
 * DİKKAT: bu, mevcut "Müvekkil Ekstresi" (ClientStatement, bkz. lib/api/client-statement.ts) ile
 * AYNI ŞEY DEĞİLDİR. Ekstre = immutable, dönemsel snapshot (create/supersede mutation). Bu ise
 * AccountingJournal'dan CANLI okunan, snapshot ALMAYAN bir defter görünümüdür.
 */

export type FinancialStatementDirection = 'DEBIT' | 'CREDIT';

export interface FinancialStatementMovement {
  lineNo: number;
  statementDate: string; // ISO
  accountCode: string;
  direction: FinancialStatementDirection;
  amount: string; // Decimal string
  currency: string;
  caseId: string;
  clientId: string;
  caseClientId: string | null;
  source: {
    sourceType: string;
    sourceAction: string;
    displayRef: string;
  };
  note: string | null;
}

export interface FinancialStatementReconciliationWarning {
  code: string;
  message: string;
}

export interface FinancialStatementReconciliation {
  status: string;
  trialBalanceEvidenceStatus: string;
  legalLedgerComparisonStatus: string;
  warnings: FinancialStatementReconciliationWarning[];
}

export interface FinancialStatementReadReport {
  tenantId: string;
  statementType: 'CLIENT_CASE_STATEMENT';
  surface: string;
  sourceBasis: string;
  period: { from: string; to: string; dateBasis: string };
  currency: string;
  scope: { caseId: string; clientId: string; caseClientId: string | null };
  opening: { amount: string; currency: string };
  movements: FinancialStatementMovement[];
  closing: { amount: string; currency: string };
  reconciliation: FinancialStatementReconciliation;
}

export interface GetClientCaseStatementParams {
  caseId: string;
  clientId: string;
  caseClientId?: string | null;
  /** date-input (YYYY-MM-DD) veya ISO. */
  from: string;
  to: string;
  currency?: string;
}

export const financialStatementApi = {
  /** Dosya+müvekkil bazlı, journal-kaynaklı defter görünümü (read-only, snapshot almaz). */
  async getClientCaseStatement(params: GetClientCaseStatementParams): Promise<FinancialStatementReadReport> {
    const qs = new URLSearchParams({
      statementType: 'CLIENT_CASE_STATEMENT',
      dateBasis: 'postedAt',
      from: params.from,
      to: params.to,
      currency: params.currency ?? 'TRY',
      caseId: params.caseId,
      clientId: params.clientId,
    });
    if (params.caseClientId) qs.set('caseClientId', params.caseClientId);
    const resp = await apiClient.get<FinancialStatementReadReport>(
      `/accounting-journal/financial-statements?${qs.toString()}`,
    );
    return resp.data;
  },
};

/** Domain hesap kodu → hukuk bürosu dili (ham accountCode UI'ya sızmaz). */
export const FINANCIAL_STATEMENT_ACCOUNT_LABELS: Record<string, string> = {
  CLIENT_PAYABLE: 'Müvekkile Borç',
};

export function financialStatementAccountLabel(accountCode: string): string {
  return FINANCIAL_STATEMENT_ACCOUNT_LABELS[accountCode] ?? accountCode;
}

const SOURCE_TYPE_LABELS: Record<string, string> = {
  COLLECTION: 'Tahsilat',
  COLLECTION_DISPOSITION_LINE: 'Tahsilat dağıtımı',
  COLLECTION_DISPOSITION_EXPENSE_APPLICATION: 'Tahsilattan masraf mahsubu',
  CLIENT_PAYOUT: 'Müvekkile ödeme',
  CLIENT_OFFSET: 'Mahsup',
  BALANCE_LEDGER: 'Avans hareketi',
  EXPENSE_REQUEST: 'Masraf talebi',
  EXPENSE_PAYMENT: 'Masraf ödemesi',
  ACCOUNTING_JOURNAL_ENTRY: 'Muhasebe kaydı',
};

const SOURCE_ACTION_LABELS: Record<string, string> = {
  cancel: 'iptal',
  reversal: 'ters kayıt',
  refund: 'iade',
  refunded: 'iade',
  'manual-adjustment': 'elle düzeltme',
};

const WARNING_LABELS: Record<string, string> = {
  TRIAL_BALANCE_REQUIRED: 'Dönemde hareket olmadığı için defter dengesi doğrulanamadı.',
  DIMENSION_SCOPED_EVIDENCE: 'Denge kontrolü yalnız bu dosya ve müvekkilin kayıtlarını kapsar.',
  NO_FX_CONVERSION: 'Tutarlar kendi para biriminde gösterilir; kur çevrimi yapılmaz.',
  LEGAL_LEDGER_COMPARISON_NOT_AUTHORITATIVE: 'Hukuki alacak hesabıyla karşılaştırma yalnız bilgi amaçlıdır; dosya hesabının yerine geçmez.',
};

const labelOf = (table: Record<string, string>, key: string): string | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

/** Hareketin kaynağının Türkçe adı; ham kod gösterilmez. <remarks>Çağrıldığı yerler: FinancialStatementPanel hareket satırı</remarks> */
export function financialStatementSourceLabel(source: { sourceType: string; sourceAction: string }): string {
  const type = labelOf(SOURCE_TYPE_LABELS, source.sourceType) ?? 'Diğer kayıt';
  const action = labelOf(SOURCE_ACTION_LABELS, source.sourceAction);
  return action ? `${type} (${action})` : type;
}

/** Sunucunun İngilizce uyarısının Türkçesi. <remarks>Çağrıldığı yerler: FinancialStatementPanel uyarı listesi</remarks> */
export const financialStatementWarningLabel = (code: string): string =>
  labelOf(WARNING_LABELS, code) ?? 'Bu görünüm için ek bir denetim uyarısı var; yöneticinize başvurun.';

/** Sunucunun her satıra yazdığı sabit İngilizce açıklama not sayılmaz. <remarks>Çağrıldığı yerler: FinancialStatementPanel hareket satırı</remarks> */
export const financialStatementNoteLabel = (note: string | null): string =>
  !note || note === 'Journal-derived client payable movement' ? '—' : note;
