/**
 * Müvekkil Bilgi Talebi E-posta Şablonu
 * 
 * Dosya açıldığında müvekkile otomatik gönderilen e-posta.
 * Borçlu adres/telefon/e-posta bilgilerini talep eder.
 */

export interface ClientInfoEmailData {
  clientName: string;
  debtorName: string;
  debtorIdentityNo?: string;
  caseNumber: string;
  lawyerName: string;
  firmName: string;
  firmPhone?: string;
  firmEmail?: string;
  /**
   * D-3b ("Yol1", owner GO 2026-09-06): mevcut intake altyapisiyla uretilen tek-kullanimlik
   * guvenli form baglantisi. YALNIZ talep sirasinda link uretildiyse doldurulur; yoksa e-posta
   * onceki haliyle (serbest metin yaniti) gonderilir. Ham token e-posta DISINDA hicbir yere
   * (DB, log, audit, yanit govdesi) yazilmaz — link sozlesmesi ClientIntakeLinkService'indir.
   */
  intakeUrl?: string;
  /** Baglantinin son gecerlilik tarihi (varsa) — kullaniciya bilgi olarak gosterilir. */
  intakeExpiresAt?: Date | string | null;
}

/**
 * F08 R03 PR-2: HTML gövdeye giren her değer kaçışlanır (müvekkil / borçlu adı, dosya no, büro
 * bilgisi, kullanıcının düzenlediği metin). Saf işlevdir.
 */
export function escapeClientInfoEmailHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const esc = escapeClientInfoEmailHtml;

/** Baglanti bloğu icin tarih metni (yoksa bos). */
function formatIntakeDeadline(value?: Date | string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric' });
}

/**
 * E-posta konusu oluştur
 */
export function generateClientInfoEmailSubject(data: ClientInfoEmailData): string {
  return `Borçlu Bilgi Talebi - ${data.debtorName} - Dosya No: ${data.caseNumber}`;
}

/**
 * Güvenli form bağlantısı metin bloğu (D-3b "Yol1").
 *
 * TEK KAYNAK: hem varsayılan şablon hem de kullanıcının KENDİ yazdığı mesaja ekleme yapan
 * yol bu bloğu kullanır. Kullanıcı gövde yazdığında blok eklenmezse "Güvenli form bağlantısı
 * ekle" seçeneği sessizce işlevsiz kalırdı (bağlantı üretilir, e-postaya girmezdi).
 */
export function generateIntakeLinkTextBlock(
  intakeUrl: string,
  intakeExpiresAt?: Date | string | null,
): string {
  const deadline = formatIntakeDeadline(intakeExpiresAt ?? null);
  return `Bilgileri güvenli formumuz üzerinden iletebilirsiniz:
${intakeUrl}${deadline ? `
(Bağlantı ${deadline} tarihine kadar geçerlidir.)` : ''}`;
}

/**
 * E-posta içeriği oluştur (düz metin)
 */
export function generateClientInfoEmailText(data: ClientInfoEmailData): string {
  return `Sayın ${data.clientName},

Tarafınız adına başlatılan icra dosyasında yer alan borçluya ilişkin elinizde bulunan adres, telefon, e-posta ve diğer iletişim bilgilerini tarafımıza iletmenizi rica ederiz.

Borçlu: ${data.debtorName}${data.debtorIdentityNo ? ` (${data.debtorIdentityNo})` : ''}
Dosya No: ${data.caseNumber}

Bu bilgiler, tebligat işlemlerinin sağlıklı yürütülmesi için gereklidir.
${data.intakeUrl
  ? `${generateIntakeLinkTextBlock(data.intakeUrl, data.intakeExpiresAt)}

Dilerseniz bu e-postaya yanıt olarak da iletebilirsiniz.`
  : `Bilgilerinizi bu e-postaya yanıt olarak iletebilirsiniz.`}

Saygılarımızla,
${data.lawyerName}
${data.firmName}${data.firmPhone ? `\nTel: ${data.firmPhone}` : ''}${data.firmEmail ? `\nE-posta: ${data.firmEmail}` : ''}`;
}

/**
 * E-posta içeriği oluştur (HTML)
 */
export function generateClientInfoEmailHtml(data: ClientInfoEmailData): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { border-bottom: 2px solid #2563eb; padding-bottom: 10px; margin-bottom: 20px; }
    .info-box { background: #f8fafc; border-left: 4px solid #2563eb; padding: 15px; margin: 20px 0; }
    .footer { margin-top: 30px; padding-top: 20px; border-top: 1px solid #e2e8f0; font-size: 14px; color: #64748b; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2 style="margin: 0; color: #1e40af;">Borçlu Bilgi Talebi</h2>
    </div>
    
    <p>Sayın <strong>${esc(data.clientName)}</strong>,</p>
    
    <p>Tarafınız adına başlatılan icra dosyasında yer alan borçluya ilişkin <strong>elinizde bulunan adres, telefon, e-posta ve diğer iletişim bilgilerini</strong> tarafımıza iletmenizi rica ederiz.</p>
    
    <div class="info-box">
      <p style="margin: 0;"><strong>Borçlu:</strong> ${esc(data.debtorName)}${data.debtorIdentityNo ? ` (${esc(data.debtorIdentityNo)})` : ''}</p>
      <p style="margin: 5px 0 0 0;"><strong>Dosya No:</strong> ${esc(data.caseNumber)}</p>
    </div>
    
    <p>Bu bilgiler, tebligat işlemlerinin sağlıklı yürütülmesi için gereklidir.</p>
    
    <p><em>${data.intakeUrl
      ? `Bilgileri güvenli formumuz üzerinden iletebilirsiniz:</p>
    <p style="margin:16px 0"><a href="${esc(data.intakeUrl)}" style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">Bilgi Formunu Aç</a></p>
    ${formatIntakeDeadline(data.intakeExpiresAt) ? `<p style="font-size:13px;color:#64748b">Bağlantı ${formatIntakeDeadline(data.intakeExpiresAt)} tarihine kadar geçerlidir.</p>` : ''}
    <p>Dilerseniz bu e-postaya yanıt olarak da iletebilirsiniz.`
      : `Bilgilerinizi bu e-postaya yanıt olarak iletebilirsiniz.`}</em></p>
    
    <div class="footer">
      <p style="margin: 0;">Saygılarımızla,</p>
      <p style="margin: 5px 0;"><strong>${esc(data.lawyerName)}</strong></p>
      <p style="margin: 0;">${esc(data.firmName)}</p>
      ${data.firmPhone ? `<p style="margin: 0;">Tel: ${esc(data.firmPhone)}</p>` : ''}
      ${data.firmEmail ? `<p style="margin: 0;">E-posta: ${esc(data.firmEmail)}</p>` : ''}
    </div>
  </div>
</body>
</html>`;
}

/**
 * F08 R03 PR-2 (§3.3) — kullanıcının DÜZENLEDİĞİ metinden HTML gövde.
 *
 * Kullanıcı gövdeyi düzenlediyse HTML de aynı metinden üretilir: önizlenen, kayda yazılan ve
 * gönderilen içerik tek metindir; varsayılan şablon ayrıca gönderilmez. Metin kaçışlanır, satır
 * sonları korunur. Form bağlantısı (varsa) düz metin gövdedeki bloğun karşılığı olarak SONA eklenir;
 * `text` bağlantı bloğunu TAŞIMAYAN kullanıcı metnidir.
 *
 * @remarks Çağrıldığı yer: ClientInfoRequestService.createRequestUnchecked().
 */
export function generateClientInfoEmailHtmlFromText(
  text: string,
  intakeUrl?: string,
  intakeExpiresAt?: Date | string | null,
): string {
  const body = esc(text).replace(/\r\n|\r|\n/g, '<br>\n');
  const deadline = formatIntakeDeadline(intakeExpiresAt ?? null);
  const linkBlock = intakeUrl
    ? `
    <p>Bilgileri güvenli formumuz üzerinden iletebilirsiniz:</p>
    <p style="margin:16px 0"><a href="${esc(intakeUrl)}" style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">Bilgi Formunu Aç</a></p>${deadline ? `
    <p style="font-size:13px;color:#64748b">Bağlantı ${deadline} tarihine kadar geçerlidir.</p>` : ''}`
    : '';
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
  </style>
</head>
<body>
  <div class="container">
    <p>${body}</p>${linkBlock}
  </div>
</body>
</html>`;
}

/**
 * Hatırlatma e-postası konusu
 */
export function generateReminderEmailSubject(data: ClientInfoEmailData, reminderCount: number): string {
  return `[Hatırlatma ${reminderCount}] Borçlu Bilgi Talebi - ${data.debtorName}`;
}

/**
 * Hatırlatma e-postası içeriği (düz metin)
 */
export function generateReminderEmailText(data: ClientInfoEmailData): string {
  return `Sayın ${data.clientName},

Daha önce tarafınıza gönderdiğimiz borçlu bilgi talebine henüz yanıt alamadık.

Borçlu: ${data.debtorName}${data.debtorIdentityNo ? ` (${data.debtorIdentityNo})` : ''}
Dosya No: ${data.caseNumber}

Tebligat işlemlerinin aksamadan yürütülebilmesi için borçluya ait adres, telefon ve e-posta bilgilerini en kısa sürede iletmenizi rica ederiz.

Saygılarımızla,
${data.lawyerName}
${data.firmName}`;
}
