import { BadRequestException } from '@nestjs/common';
import { MessageTemplateCategory, MessageTemplateChannel, type Prisma } from '@prisma/client';

type TemplateText = { subject: string; body: string };
/**
 * R06 / S29 (talimat tercihi) — müvekkile giden iki genel bildirimin metni. `previous`: önceki kurulumun metni; büroda hiç
 * değiştirilmemişse kayıt yazılmadan yerine `current` gönderilir.
 */
const FIELD_FREE_TEXTS: Record<'GENEL_BILGILENDIRME' | 'DOSYA_DURUMU', { current: TemplateText; previous: TemplateText }> = {
  GENEL_BILGILENDIRME: {
    current: {
      subject: 'Bilgilendirme',
      body: 'Sayın müvekkilimiz, büromuzda yürütülen işlemler hakkında bilgi almak için bizimle iletişime geçebilirsiniz. Saygılarımızla, Telli Hukuk.',
    },
    previous: {
      subject: 'Bilgilendirme',
      body: `Sayın {{clientName}},

Büromuzda yürütülen işlemleriniz hakkında bilgi almak ve sorularınızı iletmek için bizimle iletişime geçebilirsiniz.

Saygılarımızla`,
    },
  },
  DOSYA_DURUMU: {
    current: {
      subject: 'Dosya Bilgisi',
      body: 'Sayın müvekkilimiz, dosyanızla ilgili bir bilgilendirme bulunmaktadır. Ayrıntılar için büromuzla iletişime geçebilirsiniz. Saygılarımızla, Telli Hukuk.',
    },
    previous: {
      subject: '{{caseFileNumber}} - Dosya Bilgisi',
      body: `Sayın {{clientName}},

Dosyanızın büromuzdaki kayıt bilgileri aşağıdadır:

Dosya No: {{caseFileNumber}}
İcra Dosya No: {{executionFileNumber}}
İcra Dairesi: {{executionOfficeName}}

Dosyanızın güncel durumu için bizimle iletişime geçebilirsiniz.

Saygılarımızla`,
    },
  },
};

export const TEMPLATE_FIELDS_NOT_ALLOWED = 'TEMPLATE_FIELDS_NOT_ALLOWED';
export const TEMPLATE_FIELDS_NOT_ALLOWED_MESSAGE =
  'Bu bildirimin konusunda ve metninde kişi ya da dosya alanı kullanılamaz. Alanlar şablondan kaldırılınca bildirim gönderilebilir.';

export const isFieldFreeTemplate = (code: string): code is keyof typeof FIELD_FREE_TEXTS =>
  Object.prototype.hasOwnProperty.call(FIELD_FREE_TEXTS, code);

/**
 * R06 / S29 — iki genel bildirimde (`GENEL_BILGILENDIRME`, `DOSYA_DURUMU`) kişi / dosya alanı kullanılamaz: konu ya da
 * gövdesinde `{{` olan metin reddedilir (400). Öteki şablonlar aynen döner. Kural yazım anında ve gönderimde uygulanır;
 * kuraldan önce kaydedilmiş büro şablonu da alanla gönderilemez.
 *
 * @remarks Çağrıldığı yerler: MessageTemplateService.create; ClientNotificationService.createEmailTemplate / getEmailTemplates /
 * sendEmailForActor / sendSmsForActor; assertFieldFreeUpdate; MessageTemplateController.renderTemplate (önizleme);
 * NotificationDispatcherService.dispatch / dispatchQueuedIntent
 */
export function fieldFreeTemplate<T extends { subject?: string | null; body: string }>(code: string, template: T): T {
  if (!isFieldFreeTemplate(code)) return template;
  const { current, previous } = FIELD_FREE_TEXTS[code];
  if (template.subject === previous.subject && template.body === previous.body) return { ...template, ...current };
  if (`${template.subject ?? ''}\n${template.body}`.includes('{{')) {
    throw new BadRequestException({ code: TEMPLATE_FIELDS_NOT_ALLOWED, message: TEMPLATE_FIELDS_NOT_ALLOWED_MESSAGE });
  }
  return template;
}

/** S29 — şablon güncellemesi: kayıtlı metinle birleşen sonuç denetlenir. Metne dokunmayan değişiklik (ör. pasifleştirme) engellenmez. */
export function assertFieldFreeUpdate(
  existing: { code: string; subject: string | null; body: string },
  change: { subject?: string | null; body?: string },
): void {
  if (change.subject === undefined && change.body === undefined) return;
  fieldFreeTemplate(existing.code, {
    subject: change.subject === undefined ? existing.subject : change.subject, // null = konuyu kaldır
    body: change.body ?? existing.body,
  });
}

const HELLO = 'Sayın müvekkilimiz, ';
const SIGNATURE = ' Saygılarımızla, {{officeName}}';
const DETAILS = 'Tutar ve ayrıntılar için büromuzla iletişime geçebilirsiniz.';
/**
 * Owner kararı 27.12.2026, soru 15 (A) — müvekkile giden mali iletinin konusunda ve metninde dosya numarası ve tutar yazmaz; müvekkil
 * ayrıntı için büroyu arar. İmza büronun kayıtlı adıdır. Son ödeme günü ile büronun kendi ödeme hesabı müvekkil bilgisi değildir, kalır.
 */
const PAY_TO = 'Son ödeme tarihi: {{dueDate}}. Hesap sahibi: {{accountHolder}}. IBAN: {{officeIban}}.';
const FINANCE_TEXTS = {
  EXPENSE_REQUEST: { subject: 'Masraf Avansı Talebi', body: `${HELLO}büromuzda yürütülen işlemler için masraf avansı gerekmektedir. ${DETAILS} ${PAY_TO}${SIGNATURE}` },
  EXPENSE_REMINDER: { subject: 'Masraf Avansı Hatırlatması', body: `${HELLO}daha önce talep edilen masraf avansının henüz karşılanmadığını hatırlatmak isteriz. ${DETAILS} ${PAY_TO}${SIGNATURE}` },
  EXPENSE_ACTUAL: { subject: 'Masraf Bilgilendirmesi', body: `${HELLO}masraf avansınızdan karşılanan bir masraf kaydedilmiştir. Bu bildirim bilgilendirme amaçlıdır; ayrıca bir ödeme talep edilmemektedir. ${DETAILS}${SIGNATURE}` },
  COLLECTION_INFO: { subject: 'Tahsilat Bilgilendirmesi', body: `${HELLO}adınıza yürütülen işlemlerde bir tahsilat kaydedilmiştir. ${DETAILS}${SIGNATURE}` },
  PAYMENT_INFO: { subject: 'Ödeme Bilgilendirmesi', body: `${HELLO}ödemeniz alınmıştır. ${DETAILS}${SIGNATURE}` },
  STATEMENT_READY: { subject: 'Hesap Ekstreniz Hazır', body: `${HELLO}{{periodStart}} - {{periodEnd}} dönemine ait hesap ekstreniz hazırlanmıştır. ${DETAILS}${SIGNATURE}` },
  CLIENT_APPROVAL: { subject: 'Onayınız Gerekiyor', body: `${HELLO}büromuzda yürütülen bir işlem için onayınız gerekmektedir. Ayrıntılar için büromuzla iletişime geçebilir, onayınızı büromuza iletebilirsiniz.${SIGNATURE}` },
} satisfies Partial<Record<MessageTemplateCategory, TemplateText>>;

/** Müvekkil onayının sonucu: kategorisi taleple aynıdır, metni kodundan seçilir. İşlemin adı ve karar yazmaz. */
const APPROVAL_RESULT_TEXT: TemplateText & { subject: string } = {
  subject: 'Onay Kararınız Kaydedildi', body: `${HELLO}büromuzda yürütülen bir işlem için bildirdiğiniz karar kaydedilmiştir. Ayrıntılar için büromuzla iletişime geçebilirsiniz.${SIGNATURE}`,
};

/** Mali şablon kategorileri (S34-A: elle gönderimde avukat ister). Çağrıldığı yer: ClientNotificationService */
export const FINANCE_TEMPLATE_CATEGORIES = Object.keys(FINANCE_TEXTS) as MessageTemplateCategory[];

/**
 * Soru 15 (A) / S34 (A) — avukat onayı bekleyen masraf ve ödeme bildirimi ile müvekkil onayı iletisinin sabit metni; değişen tek yer büronun kayıtlı adıdır.
 *
 * @remarks Çağrıldığı yer: HeldClientMessageService
 */
export const heldFinanceNotice = (type: string, officeName: string, templateCode?: string): TemplateText => {
  const text = type === 'CLIENT_APPROVAL' ? (templateCode === 'APPROVAL_RESULT' ? APPROVAL_RESULT_TEXT : FINANCE_TEXTS.CLIENT_APPROVAL)
    : type === 'PAYMENT_INFO' ? FINANCE_TEXTS.PAYMENT_INFO : FINANCE_TEXTS.EXPENSE_ACTUAL;
  return { subject: text.subject, body: text.body.replace('{{officeName}}', () => officeName) };
};

/** Kategorisi değiştirilmiş mali şablon kodundan tanınır. */
const FINANCE_CODES: Record<string, string> = { EXPENSE_ACTUAL_POSTED: 'EXPENSE_ACTUAL', PARTIAL_PAYMENT_BALANCE: 'PAYMENT_INFO', PAYMENT_RECEIVED: 'PAYMENT_INFO', APPROVAL_REQUEST: 'CLIENT_APPROVAL' };

/** Değeri dosya numarası ya da tutar olan (ya da onları taşıyabilen) alanlar. */
const FILE_OR_AMOUNT_FIELD = /\{\{\s*(?:caseFileNumber|executionFileNumber|caseFileSuffix|fileReferenceClause|paymentReference|subjectLabel|items|description|amount|totalAmount|paidAmount|remainingAmount|collectionAmount|settlementClause|openingBalance|closingBalance|closingBalanceLine)\s*\}\}/;

/**
 * Soru 15 (A) — mali şablonda dosya numarası ya da tutar alanı varsa gönderilen (ve önizlenen) metin programın yukarıdaki metnidir;
 * bürodaki kayıt değişmez. Alan taşımayan büro metni aynen gider.
 *
 * @remarks Çağrıldığı yerler: NotificationDispatcherService.dispatch / dispatchQueuedIntent;
 * ClientNotificationService.getEmailTemplates; MessageTemplateController.renderTemplate
 */
export function financeSafeTemplate<T extends { subject?: string | null; body: string }>(code: string, category: string | null | undefined, template: T): T {
  const key = [category, FINANCE_CODES[code], code].find((name): name is keyof typeof FINANCE_TEXTS => !!name && Object.prototype.hasOwnProperty.call(FINANCE_TEXTS, name));
  const safe = code === 'APPROVAL_RESULT' ? APPROVAL_RESULT_TEXT : key && FINANCE_TEXTS[key];
  return safe && FILE_OR_AMOUNT_FIELD.test(`${template.subject ?? ''}\n${template.body}`) ? { ...template, ...safe } : template;
}

/** Shared by normal bureau creation and the existing explicit default-template seed. */
export function defaultMessageTemplateTokens(category: MessageTemplateCategory): string[] {
    const commonTokens = ['clientName', 'caseFileNumber', 'executionFileNumber', 'executionOfficeName', 'lawyerName', 'officeName', 'officePhone'];
    
    switch (category) {
      case 'EXPENSE_REQUEST':
        // W4-ACT02A/B içerik sözleşmesi: hesap sahibi/unvan + ödeme açıklaması referansı da taşınır.
        return [...commonTokens, 'totalAmount', 'dueDate', 'items', 'officeIban', 'accountHolder', 'paymentReference'];
      case 'EXPENSE_REMINDER':
        // F07 K10: hatırlatma bu şablondan gönderilir. Tutar alanları talebin KALANIDIR, para birimi talebinkidir.
        return [...commonTokens, 'totalAmount', 'remainingAmount', 'currency', 'dueDate', 'items', 'officeIban', 'accountHolder', 'paymentReference'];
      case 'COLLECTION_INFO':
        return [...commonTokens, 'totalAmount', 'collectionAmount', 'remainingAmount'];
      case 'CLIENT_INFO':
        return [...commonTokens, 'debtorName', 'status'];
      case 'DEBTOR_NOTICE':
        return ['debtorName', 'caseFileNumber', 'executionFileNumber', 'totalAmount', 'dueDate'];
      case 'PAYMENT_INFO':
        // settlementClause: kalanı mahsup / masraf iadesi ile biten talepte kapanış cümlesi; kalan varken boş metin (K-EK-05).
        return [...commonTokens, 'totalAmount', 'paidAmount', 'remainingAmount', 'settlementClause'];
      case 'CLIENT_APPROVAL':
        return [...commonTokens, 'subjectLabel', 'decision'];
      case 'STATEMENT_READY':
        return [...commonTokens, 'periodStart', 'periodEnd', 'closingBalance'];
      case 'EXPENSE_ACTUAL':
        // C1-B05-B: gerçekleşen masraf — insan-okur dosya referansı + tarih + açıklama + tr-TR tutar.
        return [...commonTokens, 'expenseDate', 'description', 'amount', 'currency'];
      default:
        return commonTokens;
    }
  }

/** The one default catalog: new bureau creation and the explicit load from office settings insert these rows. */
export function defaultMessageTemplateRows(tenantId: string): Prisma.MessageTemplateCreateManyInput[] {
    const templates = [
      {
        // C1-B05-B: gerçekleşen masraf bildirimi (ayrı template/event — owner kararı).
        // Raw iç ID YOK; yalnız insan-okur dosya referansı; fail-closed render tüm token'ları ister.
        code: 'EXPENSE_ACTUAL_POSTED',
        name: 'Gerçekleşen Masraf Bildirimi',
        category: 'EXPENSE_ACTUAL' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.EXPENSE_ACTUAL,
      },
      {
        code: 'EXPENSE_REQUEST',
        name: 'Masraf Talebi',
        category: 'EXPENSE_REQUEST' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.EXPENSE_REQUEST,
      },
      {
        code: 'EXPENSE_REMINDER',
        name: 'Masraf Hatırlatma',
        category: 'EXPENSE_REMINDER' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.EXPENSE_REMINDER,
      },
      {
        code: 'CASE_OPENED',
        name: 'Dosya Açıldı Bildirimi',
        category: 'CLIENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Dosya Açıldı',
        body: `Sayın {{clientName}},

{{debtorName}} aleyhine açılan icra takibi dosyası oluşturulmuştur.

Dosya No: {{caseFileNumber}}
İcra Dosya No: {{executionFileNumber}}
İcra Dairesi: {{executionOfficeName}}

Dosyanızla ilgili gelişmeleri size bildireceğiz.

Saygılarımızla,
{{officeName}}
{{officePhone}}`,
      },
      {
        code: 'COLLECTION_INFO',
        name: 'Tahsilat Bildirimi',
        category: 'COLLECTION_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.COLLECTION_INFO,
      },
      {
        code: 'EXPENSE_REQUEST_SMS',
        name: 'Masraf Talebi (SMS)',
        category: 'EXPENSE_REQUEST' as MessageTemplateCategory,
        channel: 'SMS' as MessageTemplateChannel,
        subject: null,
        body: 'Masraf avansı talebimiz var; ayrıntı için büromuzu arayabilirsiniz. Son tarih: {{dueDate}}. {{officeName}}',
      },
      // ===== Faz 3 (mail merkezi) — yeni sistem şablonları =====
      {
        code: 'PARTIAL_PAYMENT_BALANCE',
        name: 'Kısmi Ödeme Sonrası Bakiye',
        category: 'PAYMENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.PAYMENT_INFO,
      },
      {
        code: 'PAYMENT_RECEIVED',
        name: 'Ödeme Alındı Teyidi',
        category: 'PAYMENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.PAYMENT_INFO,
      },
      {
        code: 'APPROVAL_REQUEST',
        name: 'Müvekkil İşlem Onayı Talebi',
        category: 'CLIENT_APPROVAL' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.CLIENT_APPROVAL,
      },
      {
        code: 'APPROVAL_RESULT',
        name: 'Onay Sonucu Teyidi',
        category: 'CLIENT_APPROVAL' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...APPROVAL_RESULT_TEXT,
      },
      {
        code: 'STATEMENT_READY',
        name: 'Müvekkil Ekstresi Hazır',
        category: 'STATEMENT_READY' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FINANCE_TEXTS.STATEMENT_READY,
      },
      // ===== Faz 4.3 (intake link) =====
      {
        code: 'INTAKE_LINK',
        name: 'Müvekkil Bilgi Formu Linki',
        category: 'CLIENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Bilgi Formu',
        body: `Sayın {{clientName}},

{{executionFileNumber}} sayılı dosyanız için bazı bilgilere ihtiyacımız var. Aşağıdaki güvenli bağlantıdan formu doldurabilirsiniz:

{{intakeUrl}}

Son geçerlilik: {{expiresAt}}

Saygılarımızla,
{{officeName}}`,
      },
      // ===== Müvekkil ekranındaki şablon bildirimi (Y-63; metin R06 / S29): alan taşımaz, bkz. `fieldFreeTemplate`. =====
      {
        code: 'GENEL_BILGILENDIRME',
        name: 'Genel Bilgilendirme',
        category: 'CLIENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FIELD_FREE_TEXTS.GENEL_BILGILENDIRME.current,
      },
      {
        code: 'DOSYA_DURUMU',
        name: 'Dosya Bilgisi',
        category: 'CLIENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        ...FIELD_FREE_TEXTS.DOSYA_DURUMU.current,
      },
    ];

    return templates.map(template => ({
      tenantId, ...template, isActive: true, isSystem: true,
      availableTokens: isFieldFreeTemplate(template.code) ? [] : defaultMessageTemplateTokens(template.category),
    }));
}

/** Caller: AuthService.register, inside the transaction that creates the bureau. */
export async function seedDefaultMessageTemplates(
  db: Pick<Prisma.TransactionClient, 'messageTemplate'>,
  tenantId: string,
): Promise<void> {
    // Existing tenant/code rows, including disabled custom copies, are never updated.
    await db.messageTemplate.createMany({ data: defaultMessageTemplateRows(tenantId), skipDuplicates: true });
}
