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
        subject: '{{caseFileNumber}} - Gerçekleşen Masraf Bildirimi',
        body: `Sayın {{clientName}},

{{caseFileNumber}} numaralı dosyanızda aşağıdaki masraf gerçekleşmiş ve masraf avansı bakiyenizden karşılanmıştır:

Masraf Tarihi: {{expenseDate}}
Açıklama: {{description}}
Tutar: {{amount}} {{currency}}

Bu bildirim bilgilendirme amaçlıdır; ayrıca bir ödeme talep edilmemektedir.

Saygılarımızla,
{{officeName}}
{{officePhone}}`,
      },
      {
        code: 'EXPENSE_REQUEST',
        name: 'Masraf Talebi',
        category: 'EXPENSE_REQUEST' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        // W4-ACT02A/B içerik sözleşmesi (owner): açık amaç cümlesi + kalem türü/açıklaması/tutarı
        // (request kayıtlarından render edilir; hardcoded kategori listesi YOK) + hesap sahibi +
        // ödeme açıklaması referansı + gerçekleşen-masraf bilgilendirme cümlesi. Raw iç-ID YOK.
        subject: '{{caseFileNumber}} - Masraf Talebi',
        body: `Sayın {{clientName}},

{{caseFileNumber}} sayılı dosyanız kapsamındaki işlemlerin yürütülebilmesi için aşağıda dökümü verilen {{totalAmount}} TL masraf avansının {{dueDate}} tarihine kadar belirtilen hesaba ödenmesini rica ederiz.

Masraf Kalemleri:
{{items}}

Genel Toplam: {{totalAmount}} TL
Son Ödeme Tarihi: {{dueDate}}

Ödeme Bilgileri:
Hesap Sahibi: {{accountHolder}}
IBAN: {{officeIban}}
Ödeme Açıklaması: {{paymentReference}}

Ödemeniz alındıktan sonra bu avans kullanılarak karşılanan masrafların her biri ayrıca tarafınıza bildirilecektir.

Dekontunuzu bu e-postaya yanıt olarak iletebilirsiniz.

Saygılarımızla,
{{officeName}}
{{officePhone}}`,
      },
      {
        code: 'EXPENSE_REMINDER',
        name: 'Masraf Hatırlatma',
        category: 'EXPENSE_REMINDER' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Masraf Hatırlatma',
        body: `Sayın {{clientName}},

{{caseFileNumber}} sayılı dosyanız için daha önce talep edilen masrafların henüz karşılanmadığını hatırlatmak isteriz.

Kalan Tutar: {{remainingAmount}} {{currency}}
Son Ödeme Tarihi: {{dueDate}}

Ödeme Bilgileri:
Hesap Sahibi: {{accountHolder}}
IBAN: {{officeIban}}
Ödeme Açıklaması: {{paymentReference}}

Saygılarımızla,
{{officeName}}`,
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
        subject: '{{caseFileNumber}} - Tahsilat Bildirimi',
        body: `Sayın {{clientName}},

{{executionFileNumber}} sayılı icra dosyasında tahsilat gerçekleşmiştir.

Tahsil Edilen: {{collectionAmount}} TL
Kalan Borç: {{remainingAmount}} TL

Saygılarımızla,
{{officeName}}`,
      },
      {
        code: 'EXPENSE_REQUEST_SMS',
        name: 'Masraf Talebi (SMS)',
        category: 'EXPENSE_REQUEST' as MessageTemplateCategory,
        channel: 'SMS' as MessageTemplateChannel,
        subject: null,
        body: `{{caseFileNumber}} dosyası için {{totalAmount}} TL masraf talebi. Son tarih: {{dueDate}}. {{officeName}}`,
      },
      // ===== Faz 3 (mail merkezi) — yeni sistem şablonları =====
      {
        code: 'PARTIAL_PAYMENT_BALANCE',
        name: 'Kısmi Ödeme Sonrası Bakiye',
        category: 'PAYMENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Kısmi Ödeme Alındı',
        body: `Sayın {{clientName}},

{{executionFileNumber}} sayılı dosyada kısmi ödemeniz alınmıştır.

Ödenen Tutar: {{paidAmount}} TL
Kalan Tutar: {{remainingAmount}} TL{{settlementClause}}

Saygılarımızla,
{{officeName}}`,
      },
      {
        code: 'PAYMENT_RECEIVED',
        name: 'Ödeme Alındı Teyidi',
        category: 'PAYMENT_INFO' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Ödeme Alındı',
        body: `Sayın {{clientName}},

{{executionFileNumber}} sayılı dosyada {{totalAmount}} TL tutarındaki ödemeniz tam olarak alınmıştır. Teşekkür ederiz.

Saygılarımızla,
{{officeName}}`,
      },
      {
        code: 'APPROVAL_REQUEST',
        name: 'Müvekkil İşlem Onayı Talebi',
        category: 'CLIENT_APPROVAL' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Onayınız Gerekiyor',
        body: `Sayın {{clientName}},

{{executionFileNumber}} sayılı dosyada aşağıdaki işlem için onayınızı rica ederiz:

{{subjectLabel}}

Onayınızı bürumuza iletebilirsiniz.

Saygılarımızla,
{{officeName}}`,
      },
      {
        code: 'APPROVAL_RESULT',
        name: 'Onay Sonucu Teyidi',
        category: 'CLIENT_APPROVAL' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        subject: '{{caseFileNumber}} - Onay Sonucu',
        body: `Sayın {{clientName}},

{{executionFileNumber}} sayılı dosyadaki şu işlem için kararınız kaydedilmiştir:

İşlem: {{subjectLabel}}
Karar: {{decision}}

Saygılarımızla,
{{officeName}}`,
      },
      {
        code: 'STATEMENT_READY',
        name: 'Müvekkil Ekstresi Hazır',
        category: 'STATEMENT_READY' as MessageTemplateCategory,
        channel: 'EMAIL' as MessageTemplateChannel,
        // caseFileSuffix: client-level "" (temiz), case-level " — {insan-okur no}". Ham {{}} kalmaz.
        subject: 'Hesap Ekstreniz Hazır{{caseFileSuffix}}',
        // fileReferenceClause: client-level "" (dosya cümlesi YOK), case-level "{no} sayılı dosyanız için ".
        // closingBalanceLine: nötr etiketli, mutlak tutar (owner kararı). Tarih Europe/Istanbul, para tr-TR.
        body: `Sayın {{clientName}},

{{fileReferenceClause}}{{periodStart}} - {{periodEnd}} dönemine ait hesap ekstreniz hazırlanmıştır.

{{closingBalanceLine}}

Ayrıntılı bilgi için büromuzla iletişime geçebilirsiniz.

Saygılarımızla,
{{officeName}}`,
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
