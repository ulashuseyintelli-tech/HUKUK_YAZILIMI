import type { ClientStatementStatus } from '@prisma/client';
import type { StatementDeliveryGuard } from './client-statement-delivery-ledger.contract';
import {
  assertStatementRenderable,
  displayCurrency,
  formatClosingBalanceLine,
  formatDateTrIstanbul,
  formatTrAmount,
} from './client-statement-pdf.document';
import type { ClientStatementRenderV1 } from './client-statement-render.contract';

/**
 * CAD C3-B03 — EKSTRE TESLİM SÖZLEŞMESİ (içerikli mail + PDF eki).
 *
 * Bugünkü `STATEMENT_READY` yalnız "ekstreniz hazır" der (4 token, best-effort).
 * Bu sözleşme, gönderilecek İÇERİĞİ ve EK'i POL-4 sınırında sabitler:
 *
 * - Özet YALNIZ render sözleşmesinden türer → iç ID (statementId/caseId/refId/...) İÇERMEZ.
 * - Ek dosya adı da güvenlidir: iç ID taşımaz, yalnız dönem + kapsam bilgisi taşır.
 * - Gönderim ÖNCESİ fail-closed kapı: ekstre ACTIVE değilse VE alıcı doğrulanmamışsa
 *   hiçbir şey gönderilmez (assertStatementDeliverable).
 * - Taşıma (transport) bir PORT'tur; bu blokta gerçek SMTP çağrılmaz — test double ile
 *   doğrulanır. Kalıcı teslim durumu/outbox/idempotency C3-B05'in işidir.
 */

export const CLIENT_STATEMENT_DELIVERY_CONTRACT_VERSION = 'ClientStatementDeliveryV1' as const;

export class ClientStatementRecipientMissingError extends Error {
  constructor() {
    super('Müvekkilin doğrulanmış e-posta adresi yok; ekstre gönderilemez.');
    this.name = 'ClientStatementRecipientMissingError';
  }
}

export interface ClientStatementDeliveryAttachment {
  readonly filename: string;
  readonly content: Buffer;
  readonly contentType: 'application/pdf';
}

export interface ClientStatementDeliveryMessage {
  readonly contractVersion: typeof CLIENT_STATEMENT_DELIVERY_CONTRACT_VERSION;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly attachments: readonly [ClientStatementDeliveryAttachment];
}

/**
 * Taşıma bağlamı — mesajın KENDİSİ değil, kalıcı bildirim zincirinin ihtiyaç
 * duyduğu kimlik/idempotency alanları. Bu alanlar müvekkile giden metne GİRMEZ;
 * mesaj gövdesi yalnız render sözleşmesinden türer (POL-4).
 */
export interface ClientStatementDeliveryContext {
  readonly tenantId: string;
  readonly clientId: string;
  readonly caseId?: string | null;
  readonly statementId: string;
  readonly dedupeKey: string;
  readonly periodKey: string;
  /** Bildirim kaydının `sentById` alanı (sistem koşusu için sabit aktör). */
  readonly actorId: string;
  /** Şablon render token'ları — iç ID İÇERMEZ (bkz. buildStatementDeliveryTokens). */
  readonly tokens: Readonly<Record<string, string>>;
  /** Internal monthly recovery only; never supplied by the generic resend DTO. */
  readonly retryFailed?: boolean;
  readonly retryNotificationId?: string;
  readonly assertStatementDelivery?: StatementDeliveryGuard;
}

export interface ClientStatementDeliveryResult {
  success: boolean;
  messageId?: string;
  errorCode?: string;
  reconciled?: boolean;
}

/** Taşıma portu — üretimde bildirim zinciri adaptörü, testte double. */
export interface ClientStatementDeliveryPort {
  send(
    message: ClientStatementDeliveryMessage,
    context: ClientStatementDeliveryContext,
  ): Promise<ClientStatementDeliveryResult>;
}

/**
 * Şablon token'ları — mevcut STATEMENT_READY token sözleşmesiyle uyumlu, YALNIZ
 * render sözleşmesinden türer. İç ID (statementId/caseId/refId/...) TAŞIMAZ.
 */
export function buildStatementDeliveryTokens(render: ClientStatementRenderV1): Record<string, string> {
  const fileNo = render.fileReference?.value ?? '';
  // Client-level (tek dosya yok) → clause AÇIKÇA "" (sessiz strip YOK, fail-closed manifest'i).
  // Case-level → yalnız insan-okur dosya numarası.
  const fileReferenceClause = fileNo ? `${fileNo} sayılı dosyanız için ` : '';
  const caseFileSuffix = fileNo ? ` — ${fileNo}` : '';
  return {
    clientName: render.clientName,
    officeName: render.officeName,
    periodStart: formatDateTrIstanbul(render.periodStart),
    periodEnd: formatDateTrIstanbul(render.periodEnd),
    openingBalance: formatTrAmount(render.openingBalance),
    closingBalance: formatTrAmount(render.closingBalance),
    // Kapanış bakiyesi kullanıcı satırı — nötr etiketli, mutlak tutar (owner kararı).
    closingBalanceLine: formatClosingBalanceLine(render.closingBalance, render.currency),
    currency: render.currency,
    lineCount: String(render.lines.length),
    // Dosya referansı yalnız X2 primitifinden gelir; yoksa BOŞ kalır (fallback YOK).
    caseFileNumber: fileNo,
    fileReferenceClause,
    caseFileSuffix,
  };
}

// Ek dosya adı da Europe/Istanbul yereline göre (gövde tarihleriyle tutarlı; UTC gün kayması yok).
const yyyymmdd = (d: Date): string => {
  const [dd, mm, yyyy] = formatDateTrIstanbul(d).split('.');
  return `${yyyy}${mm}${dd}`;
};

const dateTr = formatDateTrIstanbul;

/** Ek dosya adı: iç ID YOK; yalnız kapsam + dönem (deterministik). */
export function buildStatementAttachmentFilename(render: ClientStatementRenderV1): string {
  const scope = render.scope === 'CLIENT_LEVEL' ? 'genel' : 'dosya';
  return `ekstre-${scope}-${yyyymmdd(render.periodStart)}-${yyyymmdd(render.periodEnd)}.pdf`;
}

/**
 * Gönderim öncesi FAIL-CLOSED kapı: durum + alıcı. Sıra bilinçlidir — durum kapısı
 * önce çalışır ki geçersiz ekstre için alıcı sorgusu bile anlam taşımasın.
 */
export function assertStatementDeliverable(
  status: ClientStatementStatus,
  recipientEmail: string | null | undefined,
): asserts recipientEmail is string {
  assertStatementRenderable(status); // SUPERSEDED/VOID → ClientStatementNotRenderableError
  const trimmed = typeof recipientEmail === 'string' ? recipientEmail.trim() : '';
  if (trimmed.length === 0 || !trimmed.includes('@')) {
    throw new ClientStatementRecipientMissingError();
  }
}

/** Güvenli özet gövdesi — YALNIZ render sözleşmesinden türer (POL-4). */
export function buildStatementDeliveryMessage(input: {
  render: ClientStatementRenderV1;
  recipientEmail: string;
  pdf: Buffer;
}): ClientStatementDeliveryMessage {
  const { render, recipientEmail, pdf } = input;
  const periodLabel = `${dateTr(render.periodStart)} – ${dateTr(render.periodEnd)}`;
  const scopeLabel = render.scope === 'CLIENT_LEVEL' ? 'genel (tüm dosyalar)' : 'dosya bazlı';
  const refLine = render.fileReference ? `${render.fileReference.label}: ${render.fileReference.value}` : null;

  const summaryRows: string[] = [
    `Dönem: ${periodLabel}`,
    `Kapsam: ${scopeLabel}`,
    ...(refLine ? [refLine] : []),
    `Açılış bakiyesi: ${formatTrAmount(render.openingBalance)} ${displayCurrency(render.currency)}`,
    formatClosingBalanceLine(render.closingBalance, render.currency),
    `Hareket sayısı: ${render.lines.length}`,
  ];

  const text = [
    `Sayın ${render.clientName},`,
    '',
    `${periodLabel} dönemine ait ekstreniz ektedir.`,
    '',
    ...summaryRows,
    '',
    'Ayrıntılı hareket dökümü ekteki PDF dosyasındadır.',
    render.officeName,
  ].join('\n');

  const html = [
    `<p>Sayın ${render.clientName},</p>`,
    `<p>${periodLabel} dönemine ait ekstreniz ektedir.</p>`,
    `<ul>${summaryRows.map((r) => `<li>${r}</li>`).join('')}</ul>`,
    '<p>Ayrıntılı hareket dökümü ekteki PDF dosyasındadır.</p>',
    `<p>${render.officeName}</p>`,
  ].join('');

  return Object.freeze({
    contractVersion: CLIENT_STATEMENT_DELIVERY_CONTRACT_VERSION,
    to: recipientEmail,
    subject: `Müvekkil ekstresi — ${periodLabel}`,
    text,
    html,
    attachments: Object.freeze([
      Object.freeze({
        filename: buildStatementAttachmentFilename(render),
        content: pdf,
        contentType: 'application/pdf' as const,
      }),
    ]) as unknown as readonly [ClientStatementDeliveryAttachment],
  });
}
