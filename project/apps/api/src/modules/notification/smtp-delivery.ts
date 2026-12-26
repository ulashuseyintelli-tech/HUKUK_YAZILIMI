import { PassThrough, type Readable } from 'stream';
import type { SendMailOptions, SentMessageInfo, Transporter } from 'nodemailer';
import type * as SMTPTransport from 'nodemailer/lib/smtp-transport';

/**
 * K-EK-21 — dış gönderimlerin TEK süre sınırı (owner kararı: 4 sn).
 *
 * nodemailer kendi varsayılanlarında bağlantı için 2 dk, karşılama için 30 sn, yuva için 10 dk bekler. Bilgi talebi
 * e-postası dosya satırı kilitliyken gönderildiği için bu bekleme aynı dosyadaki masraf işlemini 5 sn'lik işlem
 * süresinden düşürüyordu. Sınır bu yüzden 5 sn'nin altındadır.
 */
export const OUTBOUND_DELIVERY_TIMEOUT_MS = 4_000;

/** Bir adres alanının (from, to, cc …) en çok karakter sayısı; olağan alıcı listelerinin çok üstündedir. */
const MAX_ADDRESS_FIELD_LENGTH = 8_192;

/**
 * nodemailer 7'nin adres çözümleyicisi uzun ve bozuk adreste sunucuyu saniyelerce meşgul eder (GHSA-v53p-9fqp-m79j).
 * Aşırı uzun adres çözümleyiciye verilmeden reddedilir; hata kodu `classify` için kesin rettir.
 * Çağıran: bütün `sendMail` çağrıları.
 */
export function withBoundedAddresses<T extends SendMailOptions>(mail: T): T {
  for (const field of [mail.from, mail.to, mail.cc, mail.bcc, mail.replyTo, mail.sender]) {
    if (field && (typeof field === 'string' ? field : JSON.stringify(field)).length > MAX_ADDRESS_FIELD_LENGTH) {
      throw Object.assign(new Error('E-posta adresi çok uzun'), { code: 'EENVELOPE' });
    }
  }
  return mail;
}

/**
 * Başarısız SMTP gönderiminin kesinliği:
 *  - `TEMPORARY` : ileti KESİN gönderilmedi, neden geçici → kullanıcı yeniden deneyebilir.
 *  - `REJECTED`  : ileti KESİN gönderilmedi; sunucu ya da ayar reddetti.
 *  - `UNCERTAIN` : ileti sunucuya verilmeye başlandı, sonuç bilinmiyor → iletilmiş OLABİLİR; kendiliğinden yeniden gönderilmez.
 */
export type SmtpFailureKind = 'TEMPORARY' | 'REJECTED' | 'UNCERTAIN';

/** Bağlantının hiç kurulmadığını gösteren kodlar. */
const NEVER_CONNECTED_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EDNS',
]);

/** Sunucunun oturumu, zarfı ya da iletiyi kabul ETMEDİĞİNİ gösteren nodemailer kodları. */
const NOT_ACCEPTED_CODES: ReadonlySet<string> = new Set(['EAUTH', 'EENVELOPE', 'EMESSAGE']);

/**
 * TEK bir SMTP gönderiminin süre sınırı ve aşama izleyicisi. Hata kodu tek başına yetmez: nodemailer yuva hatalarının
 * kodunu `ESOCKET` ile ezer ve zaman aşımının iletiden önce mi sonra mı olduğunu bildirmez. Bu yüzden `DATA` komutunun
 * yazılıp yazılmadığı izlenir; yazılmadıysa ileti kesin gönderilmemiştir. İzleme kaydı tutulmaz, günlüğe düşmez.
 *
 * <remarks>
 * Çağrıldığı yerler (üç e-posta taşıyıcısı):
 * - EmailProviderService.sendViaSmtp()
 * - ClientNotificationService.sendEmail() / sendBulkEmail() / testSmtpConnection()
 * - TenantNotifier.sendEmail()
 * </remarks>
 */
export class SmtpDelivery {
  private observed = false;
  private started = false;
  private abandoned = false;
  private gate?: PassThrough;

  /** `nodemailer.createTransport` seçeneklerine eklenir. Süreler AŞAMA başınadır; toplam sınır için `sendWithin`. */
  readonly transportOptions: SMTPTransport.Options;

  /** İletinin sunucuya verilmeye başlandığı GÖZLENDİ (`DATA` komutu yazıldı). */
  get messageStarted(): boolean {
    return this.started;
  }

  constructor() {
    const note = (entry?: { tnx?: unknown }, message?: unknown): void => {
      this.observed = true;
      if (entry?.tnx === 'client' && message === 'DATA') this.started = true;
    };
    this.transportOptions = {
      connectionTimeout: OUTBOUND_DELIVERY_TIMEOUT_MS,
      greetingTimeout: OUTBOUND_DELIVERY_TIMEOUT_MS,
      socketTimeout: OUTBOUND_DELIVERY_TIMEOUT_MS,
      dnsTimeout: OUTBOUND_DELIVERY_TIMEOUT_MS,
      transactionLog: true,
      logger: { level: () => undefined, trace: note, debug: note, info: note, warn: note, error: note, fatal: note },
    };
  }

  /**
   * İletiyi verir ve TOPLAM süreyi sınırlar. Süre dolduğunda ileti henüz verilmediyse deneme TERK EDİLİR: bağlantı
   * sonradan ilerlese bile ileti verilmez, yani "gönderilmedi" sonucu kesindir. Verilmeye başlandıysa dokunulmaz.
   */
  async sendWithin(transporter: Transporter, mail: SendMailOptions): Promise<SentMessageInfo> {
    const bounded = withBoundedAddresses(mail); // zamanlayıcıdan ÖNCE: ret, bekleyen süre bırakmasın
    transporter.use?.('stream', (compiled, done) => {
      compiled.message.processFunc((source) => this.openGate(source));
      done();
    });
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (!this.started) this.abandon();
        reject(Object.assign(new Error('SMTP delivery timed out'), { code: 'ETIMEDOUT' }));
      }, OUTBOUND_DELIVERY_TIMEOUT_MS);
    });
    const sending = transporter.sendMail(bounded);
    // Süre dolduktan sonra gelen ret artık beklenmiyor; yakalanmamış ret olarak süreci etkilemesin.
    Promise.resolve(sending).catch(() => undefined);
    try {
      return await Promise.race([sending, expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  classify(error: any): SmtpFailureKind {
    const code = String(error?.code ?? error?.cause?.code ?? '').toUpperCase();
    const response = Number(error?.responseCode);
    if (response >= 500 && response < 600) return 'REJECTED';
    if (NOT_ACCEPTED_CODES.has(code)) return response >= 400 ? 'TEMPORARY' : 'REJECTED';
    if (NEVER_CONNECTED_CODES.has(code) || (this.observed && !this.started)) return 'TEMPORARY';
    return 'UNCERTAIN';
  }

  private openGate(source: Readable): PassThrough {
    const gate = new PassThrough();
    source.once('error', (error) => gate.destroy(error));
    source.pipe(gate);
    this.gate = gate;
    if (this.abandoned) this.abandon();
    return gate;
  }

  /** İleti akışını keser: nodemailer hatayı alınca `DATA` komutunu yazmadan bağlantıyı kapatır. */
  private abandon(): void {
    this.abandoned = true;
    this.gate?.destroy(new Error('SMTP delivery abandoned'));
  }
}

/** Geçici hatada FAILED bildirim satırına yazılan güvenli neden kodu; masraf e-postasının sonucu bunu okur. */
export const SMTP_TEMPORARILY_UNAVAILABLE_REASON = 'smtp-temporarily-unavailable';

/** Geçici hatanın kullanıcıya dönen yüzü: gönderilmediği kesindir, yeniden denemek güvenlidir. */
export const EMAIL_TEMPORARILY_UNAVAILABLE = {
  code: 'EMAIL_TEMPORARILY_UNAVAILABLE',
  message: 'E-posta gönderilmedi: e-posta sunucusuna ulaşılamadı ya da sunucu zamanında yanıt vermedi. Lütfen birkaç dakika sonra tekrar deneyin.',
  retryable: true,
} as const;
