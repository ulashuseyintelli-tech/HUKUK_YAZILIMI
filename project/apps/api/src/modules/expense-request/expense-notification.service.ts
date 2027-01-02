import { lockTaskProducerActor } from '../task/task-producer-actor';
import { withSystemCreation, createdTaskHistory, TASK_HISTORY_AUTHORITY, userTaskHistoryRows, newTaskHistoryCorrelationId } from '../task/task-history';
import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/prisma/prisma.service';
import { EmailProviderService, EmailOptions } from '@/modules/notification/email-provider.service';
import { CLIENT_INACTIVE_REASON, PRE_SEND_CHECK_INCOMPLETE_REASON } from '@/modules/client-notification/inactive-client';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { OUTBOUND_DISABLED_REASON } from '@/modules/notification/outbound-messaging-switch';
import { SMTP_TEMPORARILY_UNAVAILABLE_REASON } from '@/modules/notification/smtp-delivery';
import { findExpenseCatalogEntry } from './expense-item-catalog';
import type { ExpenseEmailDispatchFailureReason } from './opening-expense-email-outcome';
import { lockExpenseRequest } from './expense-request-lock';
// Ayrı satır: dosyanın ilk içe aktarma satırı eşzamanlı çalışmalarla çakışmasın diye değiştirilmedi.
import { ConflictException, Optional } from '@nestjs/common';
import { TaskAssignmentService } from '../task/task-assignment.service';
import { assignExpenseTaskInTx, lockExpenseTaskAssignee } from './expense-task-assignee';
import { ClientSettlementReadService } from '@/modules/client-settlement/client-settlement-read.service';
import { decideOverdueEligibility } from './expense-overdue-eligibility';
import { hasRecordedExpenseSend } from './expense-send-evidence';
import { assertCaseTaskCreateAllowed } from '../work-scope-permission/case-task-create';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import {
  closeExpenseTasksInTx, expenseOverdueTaskKey, expenseOverdueTaskKeyPrefix, expenseSentFollowupTaskKey,
  nextExpenseOverdueTaskSequence, openExpenseOverdueTaskWhere,
} from './expense-task-link';
// F07 R03 PR-3: gönderim / hatırlatma sonucunun adlandırılması (yalnız okuma).
import {
  buildExpenseEmailAcceptedOutcome,
  buildExpenseEmailNotResentOutcome,
  buildExpenseEmailNotSentResult,
  describeOpeningExpenseEmailFailure,
  EXPENSE_EMAIL_UNCERTAIN_REASON_CODES,
  openingExpenseEmailReasonOfAuditDetails,
} from './opening-expense-email-outcome';

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

export interface ExpenseEmailData {
  clientName: string;
  clientEmail: string;
  caseFileNumber: string;
  executionFileNumber?: string;
  executionOfficeName?: string;
  // Taraf bilgileri
  creditorName?: string; // Alacaklı (müvekkil)
  debtorNames?: string[]; // Borçlular
  items: Array<{ label: string; amount: number }>;
  totalAmount: number;
  dueDate?: Date;
  // Banka bilgileri
  accountHolder?: string;
  bankName?: string;
  branchName?: string;
  iban?: string;
  paymentDescription?: string;
  lawyerName?: string;
  officePhone?: string;
  officeEmail?: string;
}

/**
 * Dağıtım `skipped` döndü ve mevcut bildirim satırı SENT değil: audit sonucu + yanıt nedeni (yalnız sabit kodlar).
 * FAILED = önceki deneme kesin başarısız; PENDING = önceki deneme sürüyor ya da sonucu belirsiz; diğer her
 * durum (satır yok / kimlik yok / beklenmeyen durum) doğrulanamadı sayılır.
 */
function unconfirmedExistingNotification(status: string | null): { outcome: string; reason: string } {
  if (status === 'FAILED') return { outcome: 'existing-notification-failed', reason: 'EXISTING_NOTIFICATION_FAILED' };
  if (status === 'PENDING') return { outcome: 'existing-notification-pending', reason: 'EXISTING_NOTIFICATION_PENDING' };
  return { outcome: 'existing-notification-unverified', reason: 'EXISTING_NOTIFICATION_UNVERIFIED' };
}

/**
 * F07 R03 PR-3 (§3.7): gönderim ve hatırlatmanın EZMEDİĞİ durumlar. Gecikme (OVERDUE) ve avukatın karşıladığı talep
 * (LAWYER_PAID) bilgisi e-posta sonucuyla SENT / REMINDED yapılmaz; gönderim izi ve hatırlatma sayacı yine yazılır.
 */
const EXPENSE_SEND_PRESERVED_STATUSES = ['OVERDUE', 'LAWYER_PAID'] as const;

/**
 * F07 R03 PR-3 (7.2b): dağıtıcının "çözülemeyen şablon alanı" bildirimi (F07 R03 PR-7 ile gelen `failureCode` +
 * `unresolvedTokens`). Alanlar isteğe bağlı okunur: bildirmeyen dağıtıcı sonucu için `null` döner. Yalnız alan ADLARI
 * alınır (metin olmayan öğe atılır); değer taşınmaz.
 */
function unresolvedTemplateFieldOf(dispatch: object): { tokens: string[] } | null {
  if (!('failureCode' in dispatch) || dispatch.failureCode !== 'TEMPLATE_FIELD_UNRESOLVED') return null;
  const names = 'unresolvedTokens' in dispatch && Array.isArray(dispatch.unresolvedTokens) ? dispatch.unresolvedTokens : [];
  return { tokens: names.filter((name): name is string => typeof name === 'string') };
}

/** Gönderimin şablonu ve o şablon büroda yoksa bildirilecek neden. */
const REQUEST_TEMPLATE = { code: 'EXPENSE_REQUEST', missingReason: 'TEMPLATE_MISSING' } as const;
const REMINDER_TEMPLATE = { code: 'EXPENSE_REMINDER', missingReason: 'REMINDER_TEMPLATE_MISSING' } as const;

const formatMoney = (n: number) => n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Müvekkil metnindeki para birimi etiketi; ilk gönderim ve hatırlatmanın ORTAK biçimi (TRY → TL, ötekiler ISO kodu). */
const currencyLabelOf = (currency: string) => currency === 'TRY' ? 'TL' : currency;

const formatDueDate = (dueDate?: Date | null) => dueDate
  ? new Date(dueDate).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric' })
  : 'Belirtilmedi';

/**
 * Şablonun `items` alanı; ilk gönderim ve hatırlatmanın ORTAK biçimi.
 * Owner sözleşmesi: kalem TÜRÜ/AÇIKLAMASI kaybolamaz — items request kayıtlarından render edilir
 * (template hardcoded kategori listesi TAŞIMAZ). Açıklama varsa etikete " — açıklama" eklenir.
 * R02: müvekkil yüzeyinde SENTENCE-CASE müvekkil etiketi kullanılır (katalog clientLabel;
 * katalog dışı legacy kodda kayıtlı label'a düşer).
 */
function clientItemLines(items: ReadonlyArray<{ itemCode?: string | null; label: string; description?: string | null; finalAmount: { toNumber(): number } }>, currencyLabel: string): string {
  return items
    .map((item) => {
      const clientLabel = findExpenseCatalogEntry(item.itemCode ?? '')?.clientLabel ?? item.label;
      const base = `- ${clientLabel}: ${formatMoney(item.finalAmount.toNumber())} ${currencyLabel}`;
      const desc = (item.description ?? '').trim();
      return desc && desc !== item.label && desc !== clientLabel ? `${base} — ${desc}` : base;
    })
    .join('\n');
}

@Injectable()
export class ExpenseNotificationService {
  private readonly logger = new Logger(ExpenseNotificationService.name);

  constructor(
    private prisma: PrismaService,
    private emailProvider: EmailProviderService,
    private configService: ConfigService,
    private readonly dispatcher: NotificationDispatcherService,
    // F07 K7: takip görevinin kişi ve kapsam kuralı görev modülündendir.
    @Optional() private readonly assignment: TaskAssignmentService = new TaskAssignmentService(),
    @Optional() private readonly workScope?: WorkScopePermissionService,
  ) {}

  /**
   * Masraf talebi e-postası render et
   */
  renderExpenseEmail(data: ExpenseEmailData): EmailContent {
    const formattedTotal = data.totalAmount.toLocaleString('tr-TR', { minimumFractionDigits: 2 });
    const formattedDueDate = data.dueDate 
      ? new Date(data.dueDate).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: 'long', year: 'numeric' })
      : null;

    // Subject
    const subject = `Masraf Talebi - ${data.caseFileNumber}${data.executionFileNumber ? ` (${data.executionFileNumber})` : ''}`;

    // Plain text
    let text = `Sayın ${data.clientName},\n\n`;
    text += `${data.caseFileNumber} numaralı dosyanız için aşağıdaki masrafların ödenmesi gerekmektedir:\n\n`;
    
    // Taraf bilgileri
    if (data.creditorName || (data.debtorNames && data.debtorNames.length > 0)) {
      text += `DOSYA BİLGİLERİ:\n`;
      text += `${'─'.repeat(40)}\n`;
      if (data.creditorName) {
        text += `Alacaklı: ${data.creditorName}\n`;
      }
      if (data.debtorNames && data.debtorNames.length > 0) {
        text += `Borçlu: ${data.debtorNames.join(', ')}\n`;
      }
      text += `${'─'.repeat(40)}\n\n`;
    }
    
    text += `MASRAF KALEMLERİ:\n`;
    text += `${'─'.repeat(40)}\n`;
    for (const item of data.items) {
      const amount = item.amount.toLocaleString('tr-TR', { minimumFractionDigits: 2 });
      text += `• ${item.label}: ${amount} TL\n`;
    }
    text += `${'─'.repeat(40)}\n`;
    text += `TOPLAM: ${formattedTotal} TL\n\n`;

    if (formattedDueDate) {
      text += `Son Ödeme Tarihi: ${formattedDueDate}\n\n`;
    }

    if (data.iban) {
      text += `ÖDEME BİLGİLERİ:\n`;
      if (data.accountHolder) text += `Hesap Sahibi: ${data.accountHolder}\n`;
      if (data.bankName) text += `Banka: ${data.bankName}\n`;
      if (data.branchName) text += `Şube: ${data.branchName}\n`;
      text += `IBAN: ${data.iban}\n`;
      if (data.paymentDescription) {
        text += `Açıklama: ${data.paymentDescription}\n`;
      }
      text += `\n`;
    }

    text += `Ödemenizi yaptıktan sonra dekontunuzu bu e-postaya yanıt olarak gönderebilirsiniz.\n\n`;
    text += `Saygılarımızla,\n`;
    if (data.lawyerName) text += `${data.lawyerName}\n`;
    if (data.officePhone) text += `Tel: ${data.officePhone}\n`;

    // HTML
    const html = this.renderExpenseEmailHtml(data, formattedTotal, formattedDueDate);

    return { subject, text, html };
  }

  /**
   * HTML e-posta şablonu
   */
  private renderExpenseEmailHtml(
    data: ExpenseEmailData, 
    formattedTotal: string, 
    formattedDueDate: string | null
  ): string {
    const itemsHtml = data.items.map(item => {
      const amount = item.amount.toLocaleString('tr-TR', { minimumFractionDigits: 2 });
      return `
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e5e7eb;">${item.label}</td>
          <td style="padding: 10px; border-bottom: 1px solid #e5e7eb; text-align: right; font-weight: 500;">${amount} TL</td>
        </tr>
      `;
    }).join('');

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; line-height: 1.6; color: #1f2937; margin: 0; padding: 0; background: #f3f4f6; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .card { background: #fff; border-radius: 12px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); overflow: hidden; }
    .header { background: linear-gradient(135deg, #3b82f6, #1d4ed8); color: white; padding: 24px; }
    .header h1 { margin: 0; font-size: 20px; font-weight: 600; }
    .header p { margin: 8px 0 0 0; opacity: 0.9; font-size: 14px; }
    .content { padding: 24px; }
    .greeting { font-size: 16px; margin-bottom: 16px; }
    .table-container { margin: 20px 0; }
    table { width: 100%; border-collapse: collapse; }
    th { background: #f9fafb; padding: 12px; text-align: left; font-weight: 600; color: #374151; }
    .total-row { background: #eff6ff; }
    .total-row td { padding: 14px; font-weight: 700; font-size: 18px; color: #1d4ed8; }
    .info-box { background: #fef3c7; border-left: 4px solid #f59e0b; padding: 16px; margin: 20px 0; border-radius: 0 8px 8px 0; }
    .payment-box { background: #ecfdf5; border-left: 4px solid #10b981; padding: 16px; margin: 20px 0; border-radius: 0 8px 8px 0; }
    .payment-box code { background: #d1fae5; padding: 4px 8px; border-radius: 4px; font-family: monospace; }
    .footer { background: #f9fafb; padding: 20px 24px; font-size: 13px; color: #6b7280; border-top: 1px solid #e5e7eb; }
    .btn { display: inline-block; background: #3b82f6; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 500; }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <div class="header">
        <h1>💼 Masraf Talebi</h1>
        <p>Dosya No: ${data.caseFileNumber}${data.executionFileNumber ? ` | İcra No: ${data.executionFileNumber}` : ''}</p>
      </div>
      
      <div class="content">
        <p class="greeting">Sayın <strong>${data.clientName}</strong>,</p>
        
        <p>Dosyanız için aşağıdaki masrafların ödenmesi gerekmektedir:</p>
        
        ${(data.creditorName || (data.debtorNames && data.debtorNames.length > 0)) ? `
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <p style="margin: 0 0 8px 0; font-weight: 600; color: #475569;">📋 Dosya Bilgileri</p>
          ${data.creditorName ? `<p style="margin: 4px 0;"><strong>Alacaklı:</strong> ${data.creditorName}</p>` : ''}
          ${data.debtorNames && data.debtorNames.length > 0 ? `<p style="margin: 4px 0;"><strong>Borçlu:</strong> ${data.debtorNames.join(', ')}</p>` : ''}
        </div>
        ` : ''}
        
        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th>Masraf Kalemi</th>
                <th style="text-align: right;">Tutar</th>
              </tr>
            </thead>
            <tbody>
              ${itemsHtml}
            </tbody>
            <tfoot>
              <tr class="total-row">
                <td>TOPLAM</td>
                <td style="text-align: right;">${formattedTotal} TL</td>
              </tr>
            </tfoot>
          </table>
        </div>
        
        ${formattedDueDate ? `
        <div class="info-box">
          <strong>⏰ Son Ödeme Tarihi:</strong> ${formattedDueDate}
        </div>
        ` : ''}
        
        ${data.iban ? `
        <div class="payment-box">
          <p style="margin: 0 0 12px 0;"><strong>💳 Ödeme Bilgileri</strong></p>
          ${data.accountHolder ? `<p style="margin: 0 0 6px 0;"><strong>Hesap Sahibi:</strong> ${data.accountHolder}</p>` : ''}
          ${data.bankName ? `<p style="margin: 0 0 6px 0;"><strong>Banka:</strong> ${data.bankName}</p>` : ''}
          ${data.branchName ? `<p style="margin: 0 0 6px 0;"><strong>Şube:</strong> ${data.branchName}</p>` : ''}
          <p style="margin: 0 0 6px 0;"><strong>IBAN:</strong> <code>${data.iban}</code></p>
          ${data.paymentDescription ? `<p style="margin: 8px 0 0 0;"><strong>Açıklama:</strong> ${data.paymentDescription}</p>` : ''}
        </div>
        ` : ''}
        
        <p style="margin-top: 20px;">Ödemenizi yaptıktan sonra dekontunuzu bu e-postaya yanıt olarak gönderebilirsiniz.</p>
      </div>
      
      <div class="footer">
        <p style="margin: 0;">
          ${data.lawyerName ? `<strong>${data.lawyerName}</strong><br>` : ''}
          ${data.officePhone ? `📞 ${data.officePhone}<br>` : ''}
          ${data.officeEmail ? `✉️ ${data.officeEmail}` : ''}
        </p>
      </div>
    </div>
  </div>
</body>
</html>`;
  }

  /**
   * Masraf talebi e-postası gönder
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.sendExpenseEmail() → POST /expense-requests/:id/send-email
   * - ExpenseRequestService.sendExpenseEmail() → CaseService.create() dosya açılışı (arka planda; userId 'system')
   * </remarks>
   */
  async sendExpenseRequest(tenantId: string, requestId: string, userId: string) {
    // Masraf talebini detaylı getir
    const request = await this.prisma.expenseRequest.findFirst({
      where: { id: requestId, tenantId },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        client: {
          select: {
            id: true,
            displayName: true,
            name: true,
            email: true,
            isActive: true,
            contacts: { where: { type: 'EMAIL', isPrimary: true }, take: 1 },
          },
        },
        case: {
          select: {
            fileNumber: true,
            executionFileNumber: true,
            executionOffice: { select: { name: true } },
            debtors: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: {
                debtor: {
                  select: {
                    name: true,
                    firstName: true,
                    lastName: true,
                    companyName: true,
                  }
                }
              }
            }
          },
        },
      },
    });

    if (!request) {
      throw new NotFoundException('Masraf talebi bulunamadı');
    }

    // OWNER düzeltme-2: recipient resolution/gating SERVICE'te YAPILMAZ; dispatcher→sendEmail canonical
    // çözer (primary EMAIL → any EMAIL → client.email → fail-closed). Aşağıdaki yalnız veri alanı.
    const clientEmail = request.client.email || request.client.contacts?.[0]?.value || '';

    // Büro bilgileri + büronun varsayılan ödeme hesabı: hatırlatmayla ORTAK okuma.
    const paymentAccount = await this.readPaymentAccount(tenantId);
    const { office, account, accountHolder } = paymentAccount;

    // Borçlu isimlerini hazırla
    const debtorNames = request.case.debtors?.map((cd: any) => {
      const d = cd.debtor;
      return d.name || d.companyName || `${d.firstName || ''} ${d.lastName || ''}`.trim() || 'Borçlu';
    }).filter(Boolean) || [];

    // Alacaklı (müvekkil) ismi
    const creditorName = request.client.displayName || request.client.name || undefined;

    // Email data hazırla
    const emailData: ExpenseEmailData = {
      clientName: request.client.displayName || request.client.name || 'Müvekkil',
      clientEmail,
      caseFileNumber: request.case.fileNumber,
      executionFileNumber: request.case.executionFileNumber || undefined,
      executionOfficeName: request.case.executionOffice?.name,
      creditorName,
      debtorNames: debtorNames.length > 0 ? debtorNames : undefined,
      items: request.requestItems.map(item => ({
        label: item.label,
        amount: item.finalAmount.toNumber(),
      })),
      totalAmount: request.totalAmount.toNumber(),
      dueDate: request.dueDate || undefined,
      accountHolder: accountHolder || undefined,
      bankName: account?.bankName || undefined,
      branchName: account?.branchName || undefined,
      iban: account?.iban || undefined,
      paymentDescription: `${request.case.fileNumber} - Masraf`,
      lawyerName: office?.name,
      officePhone: office?.phone || undefined,
      officeEmail: office?.email || undefined,
    };

    // C1-B05-A: legacy hardcoded render + EmailProviderService KALDIRILDI. Kanonik zincir:
    // EXPENSE_REQUEST template → NotificationDispatcherService (idempotent, G4 atomik claim, POL-4).
    // W4-ACT02A/B (owner sözleşmesi): ödeme isteyen e-posta IBAN'sız SESSİZCE GÖNDERİLMEZ —
    // fail-closed sonuç + güvenli audit üretilir; müvekkile eksik ödeme talimatı çıkmaz.
    // W4 D3 + iletişim sözleşmesi fail-closed kapıları: eksik/muğlak ödeme talimatı veya
    // geçersiz kalem seti ile müvekkil maili ASLA çıkmaz; güvenli audit üretilir.
    const failClosed = async (outcome: string, reason: string) => {
      await this.prisma.expenseAuditLog.create({
        data: { expenseRequestId: requestId, action: 'EMAIL_FAILED', details: { via: 'dispatcher', outcome }, userId },
      });
      this.logger.warn(`Masraf talebi bildirimi engellendi (${outcome}) requestId=${requestId}`);
      return { success: false as const, reason };
    };
    // Kapılar hatırlatmayla ORTAKTIR (aynı sıra, aynı kodlar): bkz. firstFailedSendGate.
    const failedGate = this.firstFailedSendGate(request.client, paymentAccount, request, emailData.totalAmount);
    if (failedGate) return failClosed(failedGate.outcome, failedGate.reason);

    // POL-4: yalnız insan-okur alanlar; raw iç-ID YOK. Fail-closed: template'in TÜM token'ları sağlanır.
    const currency = currencyLabelOf(request.currency);
    const tokens: Record<string, string> = {
      caseFileNumber: emailData.caseFileNumber ?? '',
      clientName: emailData.clientName,
      executionFileNumber: emailData.executionFileNumber ?? '',
      items: clientItemLines(request.requestItems, currency),
      totalAmount: formatMoney(emailData.totalAmount),
      currency,
      dueDate: formatDueDate(emailData.dueDate),
      officeIban: account!.iban,
      accountHolder,
      // R02: client-safe ödeme açıklaması "…- Masraf avansı" (owner kabul metni).
      paymentReference: `${emailData.caseFileNumber ?? ''} - Masraf avansı`,
      officeName: emailData.lawyerName ?? '',
      // R02: telefon müvekkil yüzeyinde "0212 230 89 10" biçiminde gösterilir.
      officePhone: this.formatDisplayPhone(emailData.officePhone),
    };

    // Stable domain dedupe key (timestamp YOK): ExpenseRequest id.
    let dedupeKey = `EXPENSE_REQUEST:ExpenseRequest:${requestId}:1`;
    const dispatchInput = {
      clientId: request.clientId,
      ...(request.caseId ? { caseId: request.caseId } : {}),
      templateCode: 'EXPENSE_REQUEST',
      type: 'MASRAF_ISTEK',
      tokens,
      // Y-57: kurulu şablondaki sabit "TL" etiketi yerine talebin para birimi (hatırlatmayla aynı yol).
      amountCurrency: request.currency,
      dedupeKey,
      refType: 'ExpenseRequest',
      refId: requestId,
    };
    let dispatch = await this.dispatcher.dispatch(tenantId, userId, dispatchInput);
    if (dispatch.approval) return dispatch.approval;
    dedupeKey = dispatch.dedupeKey;
    let existingNotificationStatus =
      dispatch.status === 'skipped'
        ? await this.readExistingNotificationStatus(tenantId, dedupeKey, dispatch.notificationId)
        : null;

    // Owner kararı (2026-10-03, madde 4): önceki deneme KESİN başarısız (satır FAILED) ise aynı uç yeniden dener —
    // dağıtıcının `force` yolu ile: aynı advisory lock altında FAILED→PENDING atomik reclaim (aynı satır, yeni satır
    // YOK). Eşzamanlı ikinci çağrı reclaim'i kaybeder (satır PENDING görür) → yeniden DENEMEZ. PENDING (sürüyor /
    // sonucu belirsiz) satıra DOKUNULMAZ; SENT satır tekrar gönderilmez. Kapılar (IBAN, hesap, kalemler) yukarıda her
    // çağrıda yeniden işletilir; şablon değerleri servisten gelir.
    let retriedFailedNotification = false;
    if (dispatch.status === 'skipped' && existingNotificationStatus === 'FAILED') {
      retriedFailedNotification = true;
      dispatch = await this.dispatcher.dispatch(tenantId, userId, { ...dispatchInput, force: true });
      if (dispatch.approval) return dispatch.approval;
      existingNotificationStatus =
        dispatch.status === 'skipped'
          ? await this.readExistingNotificationStatus(tenantId, dedupeKey, dispatch.notificationId)
          : null;
    }

    // dispatch → business-state map (owner düzeltme-3): ExpenseRequest SENT YALNIZ teslim KALICI kanıtlıysa.
    //   sent    → bu çağrıda provider kabul + kalıcı SENT damgası.
    //   skipped → dağıtıcı aynı dedupeKey için MEVCUT satır buldu, ikinci gönderim YAPMADI. Mevcut satır SENT
    //             olabileceği gibi PENDING (sürüyor / belirsiz) ya da FAILED de olabilir (G4 Inv-1: üçü de
    //             EXISTING → skipped). Yalnız satır gerçekten SENT ise önceden kalıcı SENT → idempotent reconcile.
    //   failed  → SENT DEĞİL (PENDING/uncertain/definitive-red/no-recipient/unresolved/claim-red).
    // Audit/task YALNIZ ilk SENT geçişinde.
    const delivered = dispatch.status === 'sent' || existingNotificationStatus === 'SENT';
    if (delivered && !dispatch.notificationId) return { success: false as const, reason: 'EXISTING_NOTIFICATION_UNVERIFIED' };
    if (delivered) {
      const now = new Date();
      const formattedTotal = formatMoney(emailData.totalAmount);
      const formattedDate = now.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      await this.prisma.$transaction(async (tx) => {
        // Onay hazırlığıyla aynı sırada önce talep, sonra takip görevinin FK
        // kilitleri (kullanıcı ve dosya), en son görev satırları.
        await lockExpenseRequest(tx, tenantId, requestId);
        const followupAssignee = await lockExpenseTaskAssignee(tx, this.assignment, {
          tenantId, caseId: request.caseId, actorId: userId === 'system' ? null : userId,
        });
        if (userId !== 'system') {
          await tx.$queryRaw`SELECT id FROM "User" WHERE "tenantId" = ${tenantId} AND id = ${userId} FOR KEY SHARE`;
        }
        await tx.$queryRaw`SELECT id FROM "Case" WHERE "tenantId" = ${tenantId} AND id = ${request.caseId} FOR KEY SHARE`;
        // New approved business content gets its own truthful delivery trace; transport replay does not.
        // F07 R03 PR-4 (§3.8): gönderim hatası görevi YALNIZ gerçek gönderim kanıtıyla (kalıcı SENT + bildirim kimliği) kapanır.
        // Yalnız bu talebin, aynı büro ve dosyadaki AÇIK görevi; kullanıcının kapattığı / iptal ettiği görev değişmez (0 satır
        // hata değildir). Kayıtlı teslime denk gelen tekrar çağrı da aynı koşullu yazımı yapar (idempotent).
        await closeExpenseTasksInTx(tx, tenantId, { id: requestId, caseId: request.caseId }, 'EXPENSE_EMAIL_SENT', now);
        const existingDelivery = await tx.expenseAuditLog.findFirst({ where: {
          expenseRequestId: requestId, action: 'EMAIL_SENT', details: { path: ['notificationId'], equals: dispatch.notificationId },
        } });
        if (existingDelivery) return;
        // F07 R03 PR-4: takip görevi talebe üretici anahtarıyla bağlıdır. Anahtar bütün görevlerde tekildir (büro süzgeci
        // tekilliği daraltamaz); bu talebin anahtarını taşıyan görev zaten varsa ikincisi açılmaz.
        const followupTaskKey = expenseSentFollowupTaskKey(requestId);
        const previousDelivery = await tx.expenseAuditLog.findFirst({ where: { expenseRequestId: requestId, action: 'EMAIL_SENT' } })
          ?? await tx.task.findFirst({ where: { dedupeKey: followupTaskKey }, select: { id: true } });
        const sendTrace = {
          sentAt: now,
          sentVia: 'EMAIL',
          notificationId: dispatch.notificationId ?? null,
          renderedSubject: `${emailData.caseFileNumber ?? ''} - Masraf Talebi`,
          renderedBody: `EXPENSE_REQUEST şablonu ile kanonik dispatcher üzerinden gönderildi (bildirim=${dispatch.notificationId ?? 'reconciled'})`,
        };
        let moved = await tx.expenseRequest.updateMany({
          // A provider response must never replace a payment/cancellation that committed meanwhile.
          // F07 R03 PR-3 (§3.7): OVERDUE ve LAWYER_PAID bilgisi de SENT ile ezilmez.
          where: { id: requestId, tenantId, status: { notIn: ['PAID', 'PARTIAL', 'RECEIVED', 'CANCELLED', ...EXPENSE_SEND_PRESERVED_STATUSES] } },
          data: { status: 'SENT', ...sendTrace },
        });
        // Durumu korunan talepte yalnız gönderim izi yazılır; ödeme / iptal koşulu aynen geçerlidir. Talep satırı kilidi bu
        // işlemde tutulduğu için buraya yalnız OVERDUE / LAWYER_PAID (iz yazılır) ya da ödenmiş / iptal edilmiş (yazılmaz)
        // talep ulaşır. `moved` gönderim izinin yazıldığı satır sayısını taşır: takip görevi, durum değişmeden önceki
        // kuralla aynı taleplerde açılır (ilk kalıcı teslim + talep ödenmemiş / iptal edilmemiş; OVERDUE ve LAWYER_PAID dahil).
        if (moved.count === 0) {
          moved = await tx.expenseRequest.updateMany({
            where: { id: requestId, tenantId, status: { notIn: ['PAID', 'PARTIAL', 'RECEIVED', 'CANCELLED'] } },
            data: sendTrace,
          });
        }
        await tx.expenseAuditLog.create({
          data: {
            expenseRequestId: requestId,
            action: 'EMAIL_SENT',
            details: {
              via: 'dispatcher',
              notificationId: dispatch.notificationId ?? null,
              reconciled: dispatch.status === 'skipped',
              ...(retriedFailedNotification ? { retried: true } : {}),
            },
            userId,
          },
        });
        if (previousDelivery || moved.count !== 1) return;
        const followup = await tx.task.create({
          data: withSystemCreation({
            tenantId,
            caseId: request.caseId,
            title: `Masraf Takibi - ${request.case.fileNumber}`,
            description: `${formattedTotal} ${currency} masraf talebi müvekkile gönderildi. Ödeme takibi yapılmalı.\n\nGönderim: ${formattedDate}`,
            dedupeKey: followupTaskKey,
            status: 'PENDING',
            priority: 'MEDIUM',
            createdById: userId === 'system' ? null : userId,
          }, 'EXPENSE_SENT_FOLLOWUP'),
        });
        if (followupAssignee) await assignExpenseTaskInTx(tx, tenantId, followup.id, followupAssignee, 'EXPENSE_SENT_FOLLOWUP');
      });
      this.logger.log(`Masraf talebi bildirimi gönderildi (dispatcher, ${dispatch.status}): requestId=${requestId}`);
      // F07 R03 PR-3 (§3.6): yalnız bu çağrıda sağlayıcının kabul ettiği gönderim YENİ gönderimdir; kayıtlı teslime denk gelen çağrı değildir.
      return { success: true, notificationId: dispatch.notificationId, newlySent: dispatch.status === 'sent' };
    }

    if (dispatch.status === 'skipped') {
      // Mevcut bildirim satırı SENT DEĞİL (FAILED / PENDING / doğrulanamadı): bu çağrıda e-posta GÖNDERİLMEDİ ve
      // önceki teslimin kalıcı kanıtı yok → talep durumu DEĞİŞMEZ, EMAIL_SENT / görev ÜRETİLMEZ. Bu uç FAILED /
      // PENDING satırı yeniden GÖNDERMEZ. Yanıt + audit yalnız sabit kod taşır (satırın hata metni ÇIKMAZ).
      const unconfirmed = unconfirmedExistingNotification(existingNotificationStatus);
      // Dosya sayfası ve açılış sonucu SON `EMAIL_*` kaydını okur (`openingExpenseEmailReasonOfAuditDetails`): bu kayıt
      // onların tanıdığı biçimde (`delivery-not-confirmed` + `reason`) yazılır ve satırın GERÇEK nedenini taşır; yoksa
      // tekrar çağrı, ilk denemenin özel nedenini (ör. müvekkil e-postası yok) genel "doğrulanamadı"ya düşürürdü.
      const failureReason =
        existingNotificationStatus === 'FAILED' || existingNotificationStatus === 'PENDING'
          ? await this.classifyDispatchFailure(tenantId, dedupeKey)
          : null;
      await this.prisma.expenseAuditLog.create({
        data: {
          expenseRequestId: requestId,
          action: 'EMAIL_FAILED',
          details: {
            via: 'dispatcher',
            outcome: 'delivery-not-confirmed',
            ...(failureReason ? { reason: failureReason } : {}),
            existingNotification: unconfirmed.outcome,
            ...(retriedFailedNotification ? { retried: true } : {}),
            notificationId: dispatch.notificationId ?? null,
          },
          userId,
        },
      });
      this.logger.warn(`Masraf talebi bildirimi yeniden gönderilmedi (${unconfirmed.outcome}) requestId=${requestId}`);
      return { success: false as const, reason: unconfirmed.reason };
    }

    // failed → ExpenseRequest SENT OLMAZ. Güvenli audit (raw provider error/secret ÇIKMAZ).
    // Neden, sağlayıcı metninden DEĞİL kalıcı bildirim satırından / şablonun varlığından sınıflandırılır; belirlenemezse
    // alan yazılmaz (kayıt önceki biçimiyle kalır).
    // F07 R03 PR-3 (7.2b): dağıtıcı çözülemeyen şablon alanını ayrı kodla bildirirse (PR-7) neden odur; alan dağıtıcı
    // sonucunda yoksa eski sınıflandırma geçerlidir. Kayda yalnız alan ADLARI yazılır (değer / kişisel veri taşımaz).
    const unresolvedField = unresolvedTemplateFieldOf(dispatch);
    const failureReason = unresolvedField ? 'TEMPLATE_FIELD_UNRESOLVED' as const : await this.classifyDispatchFailure(tenantId, dedupeKey);
    await this.prisma.expenseAuditLog.create({
      data: {
        expenseRequestId: requestId,
        action: 'EMAIL_FAILED',
        details: {
          via: 'dispatcher',
          outcome: 'delivery-not-confirmed',
          ...(failureReason ? { reason: failureReason } : {}),
          ...(unresolvedField ? { unresolvedTokens: unresolvedField.tokens } : {}),
          ...(retriedFailedNotification ? { retried: true } : {}),
        },
        userId,
      },
    });
    this.logger.warn(
      `Masraf talebi bildirimi teslim doğrulanamadı (requestId=${requestId}${failureReason ? `, neden=${failureReason}` : ''})`,
    );
    return { success: false as const, ...(failureReason ? { reason: failureReason } : {}) };
  }

  /**
   * Dağıtıcı `failed` döndüğünde nedeni güvenli bir koda indirger. Ham sağlayıcı / istisna metni OKUNMAZ ve YAZILMAZ:
   * yalnız bu gönderimin kalıcı bildirim satırının durumu (claim sonrası FAILED / PENDING) ve şablonun varlığı okunur.
   * Sınıflandırma en-iyi-çabadır: okunamazsa `null` döner ve başarısızlık kaydı nedensiz yazılır.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.sendExpenseRequest() → dağıtım başarısız dalı
   * - ExpenseNotificationService.sendReminder() → dağıtım başarısız dalı
   * </remarks>
   */
  private async classifyDispatchFailure(
    tenantId: string,
    dedupeKey: string,
    template: { code: string; missingReason: ExpenseEmailDispatchFailureReason } = REQUEST_TEMPLATE,
  ): Promise<ExpenseEmailDispatchFailureReason | null> {
    try {
      const notification = await this.prisma.clientNotification.findFirst({
        where: { tenantId, dedupeKey },
        orderBy: { createdAt: 'desc' },
        select: { status: true, errorMessage: true },
      });
      if (!notification) {
        // Claim satırı hiç oluşmadı: şablon bulunamadı / render edilemedi ya da claim öncesi hata.
        const found = await this.prisma.messageTemplate.findFirst({
          where: { tenantId, code: template.code, isActive: true },
          select: { id: true },
        });
        return found ? null : template.missingReason;
      }
      // PENDING: sağlayıcı çağrısı başladı, sonuç belirsiz (teslim olmuş olabilir; owner güvenlik kuralı).
      if (notification.status === 'PENDING') return 'DELIVERY_UNCERTAIN';
      if (notification.status !== 'FAILED') return null;
      if (notification.errorMessage === 'recipient-missing') return 'RECIPIENT_MISSING';
      if (notification.errorMessage === CLIENT_INACTIVE_REASON) return 'CLIENT_INACTIVE';
      if (notification.errorMessage === 'smtp-not-configured') return 'SMTP_NOT_CONFIGURED';
      if (notification.errorMessage === OUTBOUND_DISABLED_REASON) return 'OUTBOUND_DISABLED';
      if (notification.errorMessage === SMTP_TEMPORARILY_UNAVAILABLE_REASON) return 'DELIVERY_TEMPORARILY_UNAVAILABLE';
      if (notification.errorMessage === PRE_SEND_CHECK_INCOMPLETE_REASON) return 'PRE_SEND_CHECK_INCOMPLETE';
      if (notification.errorMessage === 'client-not-found') return null;
      return 'DELIVERY_REJECTED';
    } catch {
      return null;
    }
  }

  /**
   * R02 — müvekkil yüzeyi telefon biçimi: 11 haneli 0XXXXXXXXXX → "0XXX XXX XX XX".
   * Beklenmeyen biçimler olduğu gibi bırakılır (serbest metin otomatik düzeltilmez).
   */
  private formatDisplayPhone(phone?: string): string {
    const digits = (phone ?? '').replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('0')) {
      return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7, 9)} ${digits.slice(9, 11)}`;
    }
    return phone ?? '';
  }

  /**
   * Dağıtıcı `skipped` döndüğünde bulduğu MEVCUT bildirim satırının durumunu okur. Satır kiracı + dedupeKey ile
   * yeniden doğrulanır; kimlik gelmediyse ya da satır bulunamadıysa null döner (çağıran fail-closed davranır).
   * Yalnız `status` seçilir — satırın hata metni bu servise hiç taşınmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.sendExpenseRequest() (dağıtım `skipped` ise; talep SENT kararı öncesi)
   * </remarks>
   */
  private async readExistingNotificationStatus(
    tenantId: string,
    dedupeKey: string,
    notificationId?: string,
  ): Promise<string | null> {
    if (!notificationId) return null;
    const existing = await this.prisma.clientNotification.findFirst({
      where: { id: notificationId, tenantId, dedupeKey },
      select: { status: true },
    });
    return existing?.status ?? null;
  }

  /**
   * Büronun ödeme hesabı okuması — ilk gönderim ve hatırlatmanın ORTAK kaynağı. Yalnız büronun varsayılan banka hesabı
   * kullanılır (F07 K1): uygulama genelindeki `BANK_*` ayarları okunmaz, hesabı olmayan büroda yerine geçmez. Karar
   * vermez: uygunluğu `firstFailedSendGate` denetler.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.sendExpenseRequest() → POST /expense-requests/:id/send-email, dosya açılışı
   * - ExpenseNotificationService.sendReminder() → POST /expense-requests/:id/send-reminder
   * </remarks>
   */
  private async readPaymentAccount(tenantId: string) {
    const office = await this.prisma.office.findFirst({
      where: { tenantId },
      select: {
        name: true,
        phone: true,
        email: true,
        bankAccounts: {
          where: { isDefault: true },
          take: 2, // W4 D3: 0 veya >1 default fail-closed tespiti için ikinciyi de getir
          select: { iban: true, accountName: true, bankName: true, branchName: true },
        },
      },
    });
    const defaultAccounts = office?.bankAccounts ?? [];
    const account = defaultAccounts.at(0);
    return {
      office,
      account,
      defaultAccountCount: defaultAccounts.length,
      // Hesap sahibi/unvan: varsayılan hesabın sahibi; yazılmamışsa büronun adı.
      accountHolder: account?.accountName || office?.name || '',
    };
  }

  /**
   * Müvekkile ödeme isteyen e-postanın fail-closed kapıları (owner sözleşmesi W4): eksik / muğlak ödeme talimatı ya da
   * geçersiz kalem setiyle e-posta ÇIKMAZ. İlk başarısız kapının denetim sonucu ve neden kodunu döner; hepsi geçerse
   * `null`. Sıra ve kodlar ilk gönderimin mevcut sözleşmesidir; hatırlatma aynı kapıları kullanır (F07 R03 PR-3).
   * Pasif müvekkil (F09 K20) ilk kapıdır: iç onay açılmadan durur; taşıyıcıdan hemen önce `sendEmail` yeniden denetler.
   * Kayıt YAZMAZ: denetim kaydını çağıran yazar (ilk gönderim `EMAIL_FAILED`, hatırlatma `REMINDER_FAILED`).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.sendExpenseRequest() → POST /expense-requests/:id/send-email, dosya açılışı
   * - ExpenseNotificationService.sendReminder() → POST /expense-requests/:id/send-reminder
   * </remarks>
   */
  private firstFailedSendGate(
    client: { isActive?: boolean },
    payment: { account?: { iban: string }; defaultAccountCount: number; accountHolder: string },
    request: { requestItems?: ReadonlyArray<{ finalAmount: { toNumber(): number } }> | null; packageCode?: string | null; stageCode?: string | null },
    totalAmount: number,
  ): { outcome: string; reason: string } | null {
    const items = request.requestItems;
    if (client.isActive === false) return { outcome: CLIENT_INACTIVE_REASON, reason: 'CLIENT_INACTIVE' };
    if (payment.defaultAccountCount !== 1) {
      return { outcome: payment.defaultAccountCount === 0 ? 'default-account-missing' : 'default-account-ambiguous', reason: 'PAYMENT_ACCOUNT_INVALID' };
    }
    if (!payment.account?.iban) return { outcome: 'iban-missing-fail-closed', reason: 'IBAN_MISSING' };
    if (!items || items.length === 0) return { outcome: 'items-missing', reason: 'ITEMS_MISSING' };
    if (items.some((it) => it.finalAmount.toNumber() <= 0) || totalAmount <= 0) return { outcome: 'non-positive-amount', reason: 'AMOUNT_INVALID' };
    // Owner kararı 27.12.2026, soru 4 (satır 31): pencereden hazır paketle açılan talep müvekkile gönderilmez (eskiden kalem satırı
    // olmadığı için duruyordu). Açılış ve aşama setleri paket koduyla birlikte aşama kodu da taşır; onlar etkilenmez.
    if (request.packageCode && !request.stageCode) return { outcome: 'package-request', reason: 'PACKAGE_REQUEST_SEND_DISABLED' };
    if (!payment.accountHolder.trim()) return { outcome: 'account-holder-missing', reason: 'ACCOUNT_HOLDER_MISSING' };
    return null;
  }

  /**
   * Hatırlatma e-postası gönder (F07 R03 PR-3, §3.6 – §3.7).
   *
   * Sıra: (1) gerçek ilk gönderim kanıtı, (2) kanonik kalan, (3) ilk gönderimin kalem / ödeme hesabı kapıları,
   * (4) dağıtıcı (3a iç onayı, alıcı çözümü ve taşıma dağıtıcıdadır), (5) sonuç yazımı.
   * - Gönderim kanıtı olmayan talep: onay kaydı olsun olmasın 409 `EXPENSE_REMINDER_FIRST_SEND_REQUIRED` (F07 EK-8).
   *   Dağıtıcı çağrılmaz, e-posta çıkmaz, yeni onay açılmaz.
   * - Kalan `computeExpenseRemaining` ile hesaplanır (toplam − ödenen − net mahsup − net iade); kalan yoksa 409
   *   `EXPENSE_REMINDER_NOTHING_DUE`.
   * - Metin büronun `EXPENSE_REMINDER` şablonundan üretilir (F07 K10); tutar alanlarında kalan ve talebin para birimi yazar.
   *   Şablon yoksa `REMINDER_TEMPLATE_MISSING`, alanı çözülemezse `REMINDER_TEMPLATE_FIELD_UNRESOLVED`: onay açılmaz.
   * - Her hatırlatma ayrı iç onay ister ve tekrar sınırına tabidir (`expense-reminder-limit.ts`): sınır aşımında dağıtıcı 409 verir.
   * - Sayaç ve `REMINDER_SENT` yalnız bildirim başına bir kez yazılır. Durum yalnız SENT / REMINDED kaynağında REMINDED
   *   olur; PARTIAL, OVERDUE, LAWYER_PAID ve PENDING korunur.
   * - Gönderilemeyen hatırlatma `REMINDER_FAILED` denetim kaydı bırakır (yalnız sabit kodlar; ham sağlayıcı metni yok).
   *   `EMAIL_FAILED` KULLANILMAZ: açılış ve pencere sonucu son `EMAIL_*` kaydını okur.
   * Aktör / görünüm kapsamı çağıranda denetlenir (`ExpenseRequestService.assertSendActorScope`).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseRequestController.sendReminder() → POST /expense-requests/:id/send-reminder
   * </remarks>
   */
  async sendReminder(tenantId: string, requestId: string, userId: string) {
    const request = await this.prisma.expenseRequest.findFirst({
      where: { id: requestId, tenantId },
      include: {
        requestItems: { orderBy: { sortOrder: 'asc' } },
        client: { select: { displayName: true, name: true, isActive: true } },
        case: { select: {
          fileNumber: true, executionFileNumber: true,
          executionOffice: { select: { name: true } }, responsibleLawyer: { select: { name: true, surname: true } },
        } },
      },
    });

    if (!request) {
      throw new NotFoundException('Masraf talebi bulunamadı');
    }

    if (!(await hasRecordedExpenseSend(this.prisma, tenantId, request))) {
      throw new ConflictException({
        code: 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED',
        message: 'Hatırlatma gönderilmedi. Bu masraf talebinin müvekkile gönderildiği kayıtlı değil; önce masraf e-postası gönderilmelidir.',
      });
    }

    const remaining = await new ClientSettlementReadService(this.prisma)
      .computeExpenseRemaining(this.prisma, tenantId, request.id, request.totalAmount, request.paidTotal);
    if (!remaining.gt(0)) {
      throw new ConflictException({
        code: 'EXPENSE_REMINDER_NOTHING_DUE',
        message: 'Hatırlatma gönderilmedi. Bu masraf talebinin kalan tutarı bulunmuyor.',
      });
    }

    const failed = async (details: Prisma.InputJsonObject, reason: string | undefined, notificationId?: string) => {
      await this.prisma.expenseAuditLog.create({
        data: { expenseRequestId: requestId, action: 'REMINDER_FAILED', details: { via: 'dispatcher', ...details }, userId },
      });
      this.logger.warn(`Masraf hatırlatması gönderilmedi (${String(details.reason ?? details.outcome)}) requestId=${requestId}`);
      const notSent = buildExpenseEmailNotSentResult(describeOpeningExpenseEmailFailure(openingExpenseEmailReasonOfAuditDetails(details)));
      return {
        ...(notificationId ? { notificationId } : {}),
        ...(reason ? { reason } : {}),
        ...notSent,
        // Neden sözlüğü ilk gönderimindir ("masraf e-postası…"); kullanıcı ilk gönderimin başarısız olduğunu sanmasın.
        // Belirsiz sonuçta "gönderilmedi" denmez (gönderilmiş olabilir).
        message: `${(EXPENSE_EMAIL_UNCERTAIN_REASON_CODES as readonly string[]).includes(notSent.reasonCode)
          ? 'Hatırlatmanın gönderildiği doğrulanamadı.' : 'Hatırlatma gönderilmedi.'} ${notSent.message}`,
      };
    };

    const payment = await this.readPaymentAccount(tenantId);
    const failedGate = this.firstFailedSendGate(request.client, payment, request, request.totalAmount.toNumber());
    if (failedGate) return failed({ outcome: failedGate.outcome }, failedGate.reason);

    const { fileNumber, executionFileNumber, executionOffice, responsibleLawyer } = request.case;
    const currency = currencyLabelOf(request.currency);
    const remainingAmount = formatMoney(remaining.toNumber());
    const input = {
      clientId: request.clientId, caseId: request.caseId, templateCode: REMINDER_TEMPLATE.code, type: 'HATIRLATMA',
      tokens: {
        clientName: request.client.displayName || request.client.name || 'Müvekkil',
        caseFileNumber: fileNumber,
        // İcra dosya numarası henüz yoksa cümle boş kalmasın diye büro dosya numarası yazar.
        executionFileNumber: executionFileNumber || fileNumber,
        executionOfficeName: executionOffice?.name ?? '',
        lawyerName: responsibleLawyer ? `${responsibleLawyer.name} ${responsibleLawyer.surname}` : '',
        items: clientItemLines(request.requestItems, currency),
        // Kurulu şablonlar yalnız `totalAmount` alanını bilir; hatırlatmada istenen tutar her iki alanda da kalandır.
        totalAmount: remainingAmount,
        remainingAmount,
        currency,
        dueDate: formatDueDate(request.dueDate),
        officeIban: payment.account!.iban,
        accountHolder: payment.accountHolder,
        paymentReference: `${fileNumber} - Masraf avansı`,
        officeName: payment.office?.name ?? '',
        officePhone: this.formatDisplayPhone(payment.office?.phone ?? undefined),
      },
      amountCurrency: request.currency, renderedRemaining: remaining, refType: 'ExpenseRequest', refId: requestId,
    };
    let result = await this.dispatcher.dispatch(tenantId, userId, input);
    if (result.approval) return result.approval;
    let status = result.notificationId ? await this.readExistingNotificationStatus(tenantId, result.dedupeKey, result.notificationId) : null;
    let retried = false;
    if (result.status === 'skipped' && status === 'FAILED') {
      retried = true;
      result = await this.dispatcher.dispatch(tenantId, userId, { ...input, force: true });
      if (result.approval) return result.approval;
      status = result.notificationId ? await this.readExistingNotificationStatus(tenantId, result.dedupeKey, result.notificationId) : null;
    }
    const delivered = (result.status === 'sent' || status === 'SENT') && !!result.notificationId;
    if (delivered) {
      // Yalnız bu çağrıda sağlayıcının kabul ettiği gönderim YENİ gönderimdir (§3.6).
      const newlySent = result.status === 'sent';
      await this.prisma.$transaction(async (tx) => {
        await lockExpenseRequest(tx, tenantId, requestId);
        const recorded = await tx.expenseAuditLog.findFirst({ where: { expenseRequestId: requestId, action: 'REMINDER_SENT', details: { path: ['notificationId'], equals: result.notificationId } } });
        if (recorded) return;
        const counted = { reminderCount: { increment: 1 }, lastReminderAt: new Date() };
        const moved = await tx.expenseRequest.updateMany({
          where: { id: requestId, tenantId, status: { in: ['SENT', 'REMINDED'] } },
          data: { status: 'REMINDED', ...counted },
        });
        // Durumu korunan talep (PARTIAL, OVERDUE, LAWYER_PAID, PENDING): yalnız sayaç ve son hatırlatma anı yazılır.
        if (moved.count === 0) {
          await tx.expenseRequest.updateMany({
            where: { id: requestId, tenantId, status: { notIn: ['SENT', 'REMINDED', 'PAID', 'RECEIVED', 'CANCELLED'] } },
            data: counted,
          });
        }

        await tx.expenseAuditLog.create({
          data: {
            expenseRequestId: requestId,
            action: 'REMINDER_SENT',
            details: {
              notificationId: result.notificationId,
              reconciled: !newlySent,
              remaining: remaining.toString(),
              currency: request.currency,
              ...(retried ? { retried: true } : {}),
            },
            userId,
          },
        });
      });

      this.logger.log(`Masraf hatırlatması (${newlySent ? 'yeni gönderim' : 'yeniden gönderilmedi'}) requestId=${requestId}`);
      return {
        success: true as const,
        notificationId: result.notificationId,
        newlySent,
        ...(newlySent ? buildExpenseEmailAcceptedOutcome() : buildExpenseEmailNotResentOutcome()),
      };
    }

    // Gönderilmedi: FAILED (kesin ret), PENDING (sürüyor / belirsiz — yeniden GÖNDERİLMEZ) ve doğrulanamayan ayrılır.
    const unconfirmed = result.status === 'skipped' ? unconfirmedExistingNotification(status) : null;
    const unresolvedField = unresolvedTemplateFieldOf(result);
    const failureReason = unresolvedField
      ? 'REMINDER_TEMPLATE_FIELD_UNRESOLVED' as const
      : await this.classifyDispatchFailure(tenantId, result.dedupeKey, REMINDER_TEMPLATE);
    return failed(
      {
        outcome: 'delivery-not-confirmed',
        ...(failureReason ? { reason: failureReason } : {}),
        ...(unresolvedField ? { unresolvedTokens: unresolvedField.tokens } : {}),
        ...(unconfirmed ? { existingNotification: unconfirmed.outcome } : {}),
        ...(retried ? { retried: true } : {}),
        notificationId: result.notificationId ?? null,
      },
      unconfirmed?.reason ?? failureReason ?? undefined,
      result.notificationId,
    );
  }

  /**
   * Vadesi yaklaşan masraf taleplerini bul
   */
  async findDueReminders(tenantId: string, daysBeforeDue: number = 2, scope?: Prisma.ExpenseRequestWhereInput | null) {
    const targetDate = new Date();
    targetDate.setDate(targetDate.getDate() + daysBeforeDue);

    // scope (F02 P3 tarama S2): verilirse kuyruk yalnız aktörün masraf kapsamındaki talepleri taşır.
    return this.prisma.expenseRequest.findMany({
      where: {
        tenantId,
        // OVERDUE: vadesi geçmiş diye işaretlenen talep kuyruktan düşmez (F07 R03 PR-2). Vadesiz satır `lte` ile zaten dışarıdadır.
        status: { in: ['SENT', 'REMINDED', 'OVERDUE'] },
        dueDate: { lte: targetDate },
        ...(scope ? { AND: [scope] } : {}),
      },
      include: {
        client: { select: { displayName: true, email: true } },
        case: { select: { fileNumber: true } },
      },
    });
  }

  /**
   * Vadesi geçmiş masraf talepleri için manuel görev oluştur
   */
  async createOverdueTask(tenantId: string, requestId: string, userId: string) {
    // Caller: ExpenseRequestController.createOverdueTask. This is an explicit user command.
    const task = await this.prisma.$transaction(async tx => {
      await lockExpenseRequest(tx, tenantId, requestId);
      // Kişiler aktör kilidinden önce ve birlikte kilitlenir (F07 K7); talebin dosyası yalnız aynı bürodan okunur.
      const target = await tx.expenseRequest.findFirst({ where: { id: requestId, tenantId }, select: { caseId: true } });
      const assignee = target && await lockExpenseTaskAssignee(tx, this.assignment, { tenantId, caseId: target.caseId, actorId: userId });
      const actor = await lockTaskProducerActor(tx, tenantId, userId);
      const request = await tx.expenseRequest.findFirst({
        where: { id: requestId, tenantId },
        include: {
          case: { select: { id: true, fileNumber: true } },
          client: { select: { displayName: true } },
        },
      });
      if (!request) throw new NotFoundException('Masraf talebi bulunamadı');
      // F07 R03 PR-2 (§3.5): yalnız gerçekten gönderilmiş, vadesi geçmiş ve ortak kalanı pozitif talep işaretlenir; talep
      // başına en fazla bir AÇIK gecikme görevi bulunur (satır kilidi altında). Açık görev varsa yeni görev açılmaz.
      const overdue = await this.planOverdueTask(tx, tenantId, request);
      if (overdue.openTask) return this.reuseOpenOverdueTask(tx, request, overdue.openTask, overdue.auditDetails, userId);
      // Owner kararı 27.12.2026, soru 5: yeni dosya görevi izin ister (kişi satırı yukarıda kilitlendi); izinsiz işaretleme de yapılmaz.
      await assertCaseTaskCreateAllowed(this.workScope, tx, tenantId, userId);
      const formattedTotal = request.totalAmount.toNumber().toLocaleString('tr-TR', { minimumFractionDigits: 2 });
      const created = await tx.task.create({
        data: {
          tenantId, caseId: request.caseId,
          // F07 K7: görev aşağıda Dosya Sorumlusuna atanır; uygun sorumlu yoksa havuzda (atanmamış) kalır.
          title: `Masraf takibi - ${request.client?.displayName || 'Müvekkil'}`,
          description: `${request.case.fileNumber} dosyası için ${overdue.remainingText} ${request.currency} kalan masraf talebinin (talep toplamı ${formattedTotal} ${request.currency}) vadesi geçti. Müvekkil ile iletişime geçilmeli.`,
          status: 'PENDING', priority: 'HIGH', createdById: userId, dedupeKey: overdue.dedupeKey,
        },
      });
      await tx.taskHistoryEvent.createMany({
        data: userTaskHistoryRows({
          tenantId, taskId: created.id, actor, authoritySource: TASK_HISTORY_AUTHORITY.CREATOR,
          correlationId: newTaskHistoryCorrelationId(), changes: [createdTaskHistory(created, 'EXPENSE_OVERDUE_FOLLOWUP')],
        }),
      });
      if (assignee) await assignExpenseTaskInTx(tx, tenantId, created.id, assignee, 'EXPENSE_OVERDUE_FOLLOWUP');
      await tx.expenseRequest.update({
        where: { id: requestId },
        // Ödenen toplam ve ödeme satırlarına dokunulmaz (kısmi ödeme geçmişi korunur). Durum değişimi aynı yazımda denetime işlenir.
        data: {
          status: 'OVERDUE', taskId: created.id,
          auditLogs: { create: { action: 'STATUS_CHANGED', userId, details: { ...overdue.auditDetails, taskId: created.id } } },
        },
      });
      // The command grants no right to read the case, client or financial description.
      return { id: created.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    this.logger.log(`Overdue task created for expense request ${requestId}: ${task.id}`);
    return task;
  }

  /**
   * Gecikme görevi ön koşulları ve görev planı (F07 R03 PR-2, §3.5). Çağıran talep satırı kilidini (`lockExpenseRequest`)
   * AYNI işlemde almış olmalıdır: açık görev denetimi ve sıra numarası o kilit altında yarışsızdır. Başka kilit alınmaz
   * (ödeme / iptalin "ödeme anahtarı → ortak kalan kilidi → talep satırı" sırasıyla çelişmez); kalan, ortak hesapla
   * (`computeExpenseRemaining`) anlık okunur — burada mali yazım yapılmaz.
   *
   * Uygun değilse reddeder: iptal edilmiş / ödenmiş / eski alındı kaydı mevcut 400'ü (kod eklenerek), diğerleri 409 alır.
   * Uygunsa açık gecikme görevinin kimliğini (varsa) ya da yeni görevin anahtarını ve metin tutarını, ikisinde de denetim
   * ayrıntısını döner.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
   * </remarks>
   */
  private async planOverdueTask(
    tx: Prisma.TransactionClient,
    tenantId: string,
    request: {
      id: string; caseId: string; status: string; dueDate: Date | null; totalAmount: Prisma.Decimal; paidTotal: Prisma.Decimal;
      currency: string; taskId: string | null;
    },
  ) {
    const remaining = await new ClientSettlementReadService(this.prisma)
      .computeExpenseRemaining(tx, tenantId, request.id, request.totalAmount, request.paidTotal);
    const decision = decideOverdueEligibility({
      status: request.status,
      dueDate: request.dueDate,
      now: new Date(),
      remaining,
      hasSendEvidence: await hasRecordedExpenseSend(tx, tenantId, request),
    });
    if (!decision.ok) {
      const body = { code: decision.code, message: decision.message };
      throw decision.code === 'EXPENSE_OVERDUE_CANCELLED' || decision.code === 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE'
        ? new BadRequestException(body)
        : new ConflictException(body);
    }
    const auditBase = {
      reason: 'OVERDUE_MARKED',
      statusBefore: request.status,
      statusAfter: 'OVERDUE',
      dueDate: request.dueDate?.toISOString() ?? null,
      remaining: remaining.toString(),
      currency: request.currency,
    };
    const openTask = await tx.task.findFirst({
      where: openExpenseOverdueTaskWhere(tenantId, request), orderBy: { createdAt: 'desc' }, select: { id: true, dedupeKey: true },
    });
    if (openTask) return { openTask, auditDetails: { ...auditBase, taskDedupeKey: openTask.dedupeKey, existingTask: true } };
    const previous = await tx.task.findMany({
      where: { dedupeKey: { startsWith: expenseOverdueTaskKeyPrefix(request.id) } }, select: { dedupeKey: true },
    });
    const dedupeKey = expenseOverdueTaskKey(request.id, nextExpenseOverdueTaskSequence(request.id, previous.map((task) => task.dedupeKey)));
    return {
      openTask: null,
      dedupeKey,
      remainingText: remaining.toNumber().toLocaleString('tr-TR', { minimumFractionDigits: 2 }),
      auditDetails: { ...auditBase, taskDedupeKey: dedupeKey },
    };
  }

  /**
   * Açık gecikme görevi bulunan uygun talep (F07 R03 PR-2, §3.5): yeni görev AÇILMAZ, görev satırı değişmez. Talep zaten
   * OVERDUE ise hiçbir yazım yapılmaz (yinelenen çağrı). Değilse — ör. işaretlendikten sonra kısmi ödemeyle PARTIAL olmuş
   * talep — yalnız durum OVERDUE yapılır ve aynı yazımda denetime işlenir; aksi halde çağrı başarılı görünür ama talep
   * "gecikmiş" olmazdı. Ödenen toplam ve ödeme satırlarına dokunulmaz. Çağıran, talep satırı kilidini aynı işlemde tutar.
   * Yanıt yalnız görev kimliğidir: var olan görevin başlık / açıklaması (müvekkil adı, tutar) bu komutla okunmaz.
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - ExpenseNotificationService.createOverdueTask() → POST /expense-requests/:id/create-overdue-task
   * </remarks>
   */
  private async reuseOpenOverdueTask(
    tx: Prisma.TransactionClient,
    request: { id: string; status: string },
    openTask: { id: string },
    auditDetails: Prisma.InputJsonObject,
    userId: string,
  ): Promise<{ id: string }> {
    if (request.status !== 'OVERDUE') {
      await tx.expenseRequest.update({
        where: { id: request.id },
        data: {
          status: 'OVERDUE', taskId: openTask.id,
          auditLogs: { create: { action: 'STATUS_CHANGED', userId, details: { ...auditDetails, taskId: openTask.id } } },
        },
      });
    }
    return { id: openTask.id };
  }
}
