import { Injectable, Logger, BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isISO8601 } from 'class-validator';
import { PrismaService } from '../../prisma/prisma.service';
import { fetchWithTimeout } from '../../common/fetch-with-timeout.util';

/**
 * E-İmza Servisi
 * 
 * Desteklenen e-imza sağlayıcıları:
 * - E-Güven (Türkiye)
 * - Turkcell E-İmza
 * - E-Tugra
 * - mock: taklit imza; yalnız NODE_ENV=test altında ve açıkça istenirse
 * Sağlayıcı seçilmemişse, adı tanınmıyorsa ya da adresi / anahtarı eksikse bağlantı kurulu sayılmaz: imza, durum ve doğrulama reddedilir.
 * 
 * .env yapılandırması:
 * ESIGN_PROVIDER=eguven|turkcell|etugra|mock
 * ESIGN_API_URL=https://api.eguven.com
 * ESIGN_API_KEY=xxx
 * ESIGN_API_SECRET=xxx
 * ESIGN_CERTIFICATE_PATH=/path/to/cert.p12
 */

export type ESignProvider = 'eguven' | 'turkcell' | 'etugra' | 'mock';
const REAL_PROVIDERS: readonly string[] = ['eguven', 'turkcell', 'etugra'];

export const ESIGN_UNAVAILABLE = 'ESIGN_UNAVAILABLE';
/** 409: bağlantının kurulu olmaması beklenen durumdur; 5xx olsaydı her istek hata günlüğüne sunucu hatası yazardı. */
const esignUnavailable = () => new ConflictException({
  code: ESIGN_UNAVAILABLE,
  message: 'E-imza bağlantısı kurulu değil: belge imzalanmadı, imza durumu ve geçerliliği sorgulanmadı. Belgeyi kendi e-imza uygulamanızla imzalayın.',
});

/** Ham ağ / ayrıştırma hatası (adres, kapı) yanıta ve e-imza kaydına yazılmaz; yalnız günlükte kalır. */
const NO_ANSWER = 'E-imza sağlayıcısından yanıt alınamadı';

/**
 * Sağlayıcının bildirdiği an: yalnız saat dilimi yazılı ISO 8601. Başka biçim ("05.01.2026 10:00") `new Date` ile ya geçersiz olur ya da
 * gün ile ay yer değiştirir; belirsiz değer yazılmaz.
 *
 * <remarks>Çağrıldığı yerler: ESignService imza, durum ve doğrulama yanıtları.</remarks>
 */
const providerInstant = (value: unknown): Date | undefined =>
  typeof value === 'string' && /T\d{2}:\d{2}.*(Z|[+-]\d{2}:\d{2})$/.test(value) && isISO8601(value, { strict: true }) ? new Date(value) : undefined;

export interface ESignRequest {
  documentId: string;
  documentName: string;
  documentContent: string; // Base64 encoded PDF
  signerId: string;
  signerName: string;
  signerTcNo: string;
  signerEmail?: string;
  signerPhone?: string;
  signatureType: 'QUALIFIED' | 'ADVANCED' | 'SIMPLE';
  signatureReason?: string;
  signatureLocation?: string;
  callbackUrl?: string;
}

export interface ESignResult {
  /** Sağlayıcı isteği kabul etti. Belgenin imzalandığını yalnız `status: 'SIGNED'` söyler. */
  success: boolean;
  /** SIGNED yalnız imzalı belge geldiyse; istek alındı ama belge gelmediyse PENDING. */
  status?: 'SIGNED' | 'PENDING' | 'FAILED';
  transactionId?: string;
  signedDocument?: string; // Base64 encoded signed PDF
  signatureInfo?: {
    signedAt?: Date;
    signerName: string;
    signerTcNo: string;
    certificateSerial?: string;
    certificateIssuer?: string;
    signatureType: string;
  };
  errorCode?: string;
  errorMessage?: string;
  /** Sağlayıcı yanıt verdi ama sonuç e-imza kaydına yazılamadı; `status` yine sağlayıcının sonucudur. */
  recordWarning?: string;
  provider: string;
}

export interface ESignVerifyResult {
  isValid: boolean;
  signerInfo?: {
    name: string;
    tcNo?: string;
    signedAt?: Date;
    certificateSerial?: string;
    certificateIssuer?: string;
    certificateValidUntil?: Date;
  };
  errorMessage?: string;
}

export interface ESignStatus {
  transactionId: string;
  status: 'PENDING' | 'SIGNED' | 'REJECTED' | 'EXPIRED' | 'ERROR';
  signedDocument?: string;
  signedAt?: Date;
  errorMessage?: string;
}

@Injectable()
export class ESignService {
  private readonly logger = new Logger(ESignService.name);
  /** null: kullanılabilir sağlayıcı yok; hiçbir uç sonuç üretmez. */
  private readonly provider: ESignProvider | null;
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;

  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
  ) {
    this.apiUrl = this.configService.get('ESIGN_API_URL') || '';
    this.apiKey = this.configService.get('ESIGN_API_KEY') || '';
    this.apiSecret = this.configService.get('ESIGN_API_SECRET') || '';
    const requested = String(this.configService.get('ESIGN_PROVIDER') ?? '').trim().toLowerCase();
    const usable = requested === 'mock' ? process.env.NODE_ENV === 'test' : REAL_PROVIDERS.includes(requested) && !!this.apiUrl && !!this.apiKey;
    this.provider = usable ? (requested as ESignProvider) : null;
  }

  /**
   * Belge imzalama isteği başlat
   */
  async requestSignature(request: ESignRequest, tenantId: string): Promise<ESignResult> {
    // CLIENT-SEC-H2C-P02: fail-closed — tenantId authenticated context'ten gelmeli.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }

    const provider = this.requireProvider();

    this.logger.log(`E-imza isteği: ${request.documentName} (${provider})`);

    // İsteği logla
    const logEntry = await this.logRequest(request, tenantId, provider);

    let result: ESignResult;
    try {
      switch (provider) {
        case 'eguven':
          result = await this.signViaEGuven(request);
          break;
        case 'turkcell':
          result = await this.signViaTurkcell(request);
          break;
        case 'etugra':
          result = await this.signViaETugra(request);
          break;
        default:
          result = await this.signViaMock(request);
      }
      result = this.withEvidence(result);
    } catch (error: any) {
      this.logger.error('E-imza isteği tamamlanamadı:', error);
      result = {
        success: false,
        status: 'FAILED',
        errorCode: 'ESIGN_ERROR',
        errorMessage: 'E-imza isteği tamamlanamadı; belge imzalanmış sayılmadı.',
        provider,
      };
    }

    // Kayıt hatası sağlayıcının sonucunu değiştirmez: imzalanmış belge "başarısız" denip yeniden imzalatılmaz.
    try {
      await this.updateLogEntry(logEntry.id, result);
    } catch (error: any) {
      this.logger.error(`E-imza sonucu kayda yazılamadı: ${logEntry.id}`, error);
      const number = result.transactionId;
      const queryable = !!number && (await this.keepTransactionId(logEntry.id, number));
      const trackNumber = number ? ` İşlem numarası: ${number}${queryable ? '' : '. Bu numara buradan sorgulanamaz; imzayı sağlayıcının kendi ekranından izleyin.'}` : '';
      const track = result.success ? ` Belgeyi yeniden imzalatmayın.${trackNumber}` : '';
      return { ...result, recordWarning: `E-imza sonucu kayda yazılamadı.${track}` };
    }
    return result;
  }

  /**
   * Sonuç yazılamadıysa yalnız işlem numarası yazılır: kayıt bekliyor kalır, durum sorgusu onu bulur ve sonuçlandırır.
   *
   * <remarks>Çağrıldığı yerler: ESignService.requestSignature().</remarks>
   */
  private async keepTransactionId(logId: string, transactionId: string): Promise<boolean> {
    try {
      await this.prisma.esignLog.update({ where: { id: logId }, data: { transactionId } });
      return true;
    } catch (error: any) {
      this.logger.error(`E-imza işlem numarası kayda yazılamadı: ${logId}`, error);
      return false;
    }
  }

  private requireProvider(): ESignProvider {
    if (!this.provider) throw esignUnavailable();
    return this.provider;
  }

  /** Sağlayıcının "başarılı" sözü tek başına imza değildir: imzalı belge yoksa bekliyor, izlenecek işlem numarası da yoksa başarısızdır. */
  private withEvidence(result: ESignResult): ESignResult {
    if (!result.success) return { ...result, status: 'FAILED' };
    if (result.signedDocument) return { ...result, status: 'SIGNED' };
    if (result.transactionId) return { ...result, status: 'PENDING' };
    return {
      success: false,
      status: 'FAILED',
      errorCode: 'ESIGN_NO_RECEIPT',
      errorMessage: 'E-imza sağlayıcısı ne imzalı belge ne işlem numarası verdi; belge imzalanmış sayılmadı.',
      provider: result.provider,
    };
  }

  /**
   * İmza durumunu sorgula. Sağlayıcıya yalnız isteyenin bürosunun aynı sağlayıcıdaki işlemi sorulur; gerisi bulunamayan işlemle aynı 404'tür.
   */
  async checkStatus(transactionId: string, tenantId: string): Promise<ESignStatus> {
    const provider = this.requireProvider();
    if (!tenantId) throw new ForbiddenException('Tenant context required');
    const own = transactionId && (await this.prisma.esignLog.findFirst({ where: { tenantId, provider, transactionId }, select: { id: true } }));
    if (!own) throw new NotFoundException('E-imza işlemi bulunamadı');
    this.logger.log(`E-imza durumu sorgulanıyor: ${transactionId}`);
    const result = await this.queryStatus(provider, transactionId);
    await this.settlePendingEntry(provider, transactionId, tenantId, result);
    return result;
  }

  /**
   * Sağlayıcı imzayı sonuçlandırdıysa bekleyen kayıt da sonuçlanır (bildirim ucu yoktur; sonuç yalnız bu sorguyla öğrenilir).
   * Yalnız isteyenin bürosunun, aynı sağlayıcıdaki, hâlâ bekleyen kaydı değişir. Kayıt hatası durum yanıtını bozmaz.
   *
   * <remarks>Çağrıldığı yerler: ESignService.checkStatus().</remarks>
   */
  private async settlePendingEntry(provider: ESignProvider, transactionId: string, tenantId: string, result: ESignStatus): Promise<void> {
    const outcome =
      result.status === 'SIGNED' ? { status: 'SUCCESS', signedAt: result.signedAt }
      : result.status === 'REJECTED' ? { status: 'FAILED', errorCode: 'ESIGN_REJECTED', errorMessage: result.errorMessage || 'İmzacı imza isteğini reddetti.' }
      : result.status === 'EXPIRED' ? { status: 'FAILED', errorCode: 'ESIGN_EXPIRED', errorMessage: result.errorMessage || 'İmza isteğinin süresi doldu.' }
      : null;
    if (!outcome) return;
    try {
      await this.prisma.esignLog.updateMany({
        where: { tenantId, provider, transactionId, status: 'PENDING' },
        data: { ...outcome, completedAt: new Date() },
      });
    } catch (error: any) {
      this.logger.error('E-imza durumu kayda yazılamadı:', error);
    }
  }

  private queryStatus(provider: ESignProvider, transactionId: string): Promise<ESignStatus> {
    switch (provider) {
      case 'eguven':
        return this.checkStatusEGuven(transactionId);
      case 'turkcell':
        return this.checkStatusTurkcell(transactionId);
      case 'etugra':
        return this.checkStatusETugra(transactionId);
      default:
        return this.checkStatusMock(transactionId);
    }
  }

  /**
   * İmzalı belgeyi doğrula
   */
  async verifySignature(signedDocument: string): Promise<ESignVerifyResult> {
    const provider = this.requireProvider();
    this.logger.log(`E-imza doğrulanıyor (${provider})`);

    switch (provider) {
      case 'eguven':
        return this.verifyViaEGuven(signedDocument);
      case 'turkcell':
        return this.verifyViaTurkcell(signedDocument);
      case 'etugra':
        return this.verifyViaETugra(signedDocument);
      default:
        return this.verifyViaMock(signedDocument);
    }
  }

  /**
   * Toplu imza isteği
   */
  async requestBulkSignature(requests: ESignRequest[], tenantId: string): Promise<ESignResult[]> {
    // Boş liste de "imzalandı" sayılmaz
    this.requireProvider();
    const results: ESignResult[] = [];

    for (const request of requests) {
      const result = await this.requestSignature(request, tenantId);
      results.push(result);
      
      // Rate limiting
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    
    return results;
  }

  // ==================== E-GÜVEN ====================

  private async signViaEGuven(request: ESignRequest): Promise<ESignResult> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/sign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey,
          'X-API-Secret': this.apiSecret,
        },
        body: JSON.stringify({
          document: request.documentContent,
          documentName: request.documentName,
          signerTcNo: request.signerTcNo,
          signerName: request.signerName,
          signerEmail: request.signerEmail,
          signerPhone: request.signerPhone,
          signatureType: request.signatureType,
          signatureReason: request.signatureReason || 'İcra Takibi',
          signatureLocation: request.signatureLocation || 'Türkiye',
          callbackUrl: request.callbackUrl,
        }),
      }, 30_000);

      const data = await response.json();

      if (data.success) {
        return {
          success: true,
          transactionId: data.transactionId,
          signedDocument: data.signedDocument,
          signatureInfo: data.signatureInfo ? { ...data.signatureInfo, signedAt: providerInstant(data.signatureInfo.signedAt) } : undefined,
          provider: 'eguven',
        };
      }

      return {
        success: false,
        errorCode: data.errorCode,
        errorMessage: data.errorMessage,
        provider: 'eguven',
      };
    } catch (error: any) {
      this.logger.error('E-Güven hatası:', error);
      return {
        success: false,
        errorCode: 'NETWORK_ERROR',
        errorMessage: `${NO_ANSWER}; belge imzalanmış sayılmadı.`,
        provider: 'eguven',
      };
    }
  }

  /**
   * İşlem numarası istekten gelir; sağlayıcı adresinde tek bir yol parçası olarak kalır
   * (gizli başlıklar sağlayıcının başka bir ucuna gönderilemez).
   */
  private transactionPathSegment(transactionId: string): string {
    if (transactionId === '.' || transactionId === '..') {
      throw new BadRequestException('Geçersiz işlem numarası');
    }
    return encodeURIComponent(transactionId);
  }

  private async checkStatusEGuven(transactionId: string): Promise<ESignStatus> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/status/${this.transactionPathSegment(transactionId)}`, {
        headers: {
          'X-API-Key': this.apiKey,
          'X-API-Secret': this.apiSecret,
        },
      }, 10_000);

      const data = await response.json();
      return {
        transactionId,
        status: (['PENDING', 'SIGNED', 'REJECTED', 'EXPIRED'] as const).find((status) => status === data.status) ?? 'ERROR',
        signedDocument: data.signedDocument,
        signedAt: providerInstant(data.signedAt),
        errorMessage: data.errorMessage,
      };
    } catch (error: any) {
      this.logger.error('E-imza durumu sorgulanamadı:', error);
      return {
        transactionId,
        status: 'ERROR',
        errorMessage: `${NO_ANSWER}; imza durumu öğrenilemedi.`,
      };
    }
  }

  private async verifyViaEGuven(signedDocument: string): Promise<ESignVerifyResult> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey,
          'X-API-Secret': this.apiSecret,
        },
        body: JSON.stringify({ document: signedDocument }),
      }, 15_000);

      const data = await response.json();
      return {
        isValid: data.isValid === true,
        signerInfo: data.signerInfo,
        errorMessage: data.errorMessage,
      };
    } catch (error: any) {
      this.logger.error('E-imza doğrulanamadı:', error);
      return {
        isValid: false,
        errorMessage: `${NO_ANSWER}; imza doğrulanamadı.`,
      };
    }
  }

  // ==================== TURKCELL ====================

  private async signViaTurkcell(request: ESignRequest): Promise<ESignResult> {
    try {
      // Turkcell Mobil İmza API
      const response = await fetchWithTimeout(`${this.apiUrl}/mobilimza/sign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          msisdn: request.signerPhone,
          document: request.documentContent,
          documentName: request.documentName,
          signText: request.signatureReason || 'İmzalamak istediğinize emin misiniz?',
        }),
      }, 30_000);

      const data = await response.json();

      if (data.resultCode === '0') {
        return {
          success: true,
          transactionId: data.transactionId,
          provider: 'turkcell',
        };
      }

      return {
        success: false,
        errorCode: data.resultCode,
        errorMessage: data.resultMessage,
        provider: 'turkcell',
      };
    } catch (error: any) {
      this.logger.error('Turkcell hatası:', error);
      return {
        success: false,
        errorCode: 'NETWORK_ERROR',
        errorMessage: `${NO_ANSWER}; belge imzalanmış sayılmadı.`,
        provider: 'turkcell',
      };
    }
  }

  private async checkStatusTurkcell(transactionId: string): Promise<ESignStatus> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/mobilimza/status/${this.transactionPathSegment(transactionId)}`, {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
        },
      }, 10_000);

      const data = await response.json();
      
      const statusMap: Record<string, ESignStatus['status']> = {
        '0': 'SIGNED',
        '1': 'PENDING',
        '2': 'REJECTED',
        '3': 'EXPIRED',
      };

      return {
        transactionId,
        status: statusMap[data.status] || 'ERROR',
        signedDocument: data.signedDocument,
        signedAt: providerInstant(data.signedAt),
        errorMessage: data.errorMessage,
      };
    } catch (error: any) {
      this.logger.error('E-imza durumu sorgulanamadı:', error);
      return {
        transactionId,
        status: 'ERROR',
        errorMessage: `${NO_ANSWER}; imza durumu öğrenilemedi.`,
      };
    }
  }

  private async verifyViaTurkcell(signedDocument: string): Promise<ESignVerifyResult> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/mobilimza/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ document: signedDocument }),
      }, 15_000);

      const data = await response.json();
      return {
        isValid: data.resultCode === '0',
        signerInfo: data.signerInfo,
        errorMessage: data.resultMessage,
      };
    } catch (error: any) {
      this.logger.error('E-imza doğrulanamadı:', error);
      return {
        isValid: false,
        errorMessage: `${NO_ANSWER}; imza doğrulanamadı.`,
      };
    }
  }

  // ==================== E-TUGRA ====================

  private async signViaETugra(request: ESignRequest): Promise<ESignResult> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/api/sign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Token': this.apiKey,
        },
        body: JSON.stringify({
          pdfContent: request.documentContent,
          fileName: request.documentName,
          tcKimlikNo: request.signerTcNo,
          adSoyad: request.signerName,
          email: request.signerEmail,
          telefon: request.signerPhone,
          imzaNedeni: request.signatureReason,
          imzaYeri: request.signatureLocation,
        }),
      }, 30_000);

      const data = await response.json();

      if (data.basarili) {
        const signedAt = providerInstant(data.imzaTarihi);
        return {
          success: true,
          transactionId: data.islemId,
          signedDocument: data.imzaliPdf,
          // İmza zamanı yalnız sağlayıcının bildirdiğidir; bildirmediyse ya da biçimi belirsizse yazılmaz.
          signatureInfo: signedAt ? {
            signedAt,
            signerName: request.signerName,
            signerTcNo: request.signerTcNo,
            signatureType: request.signatureType,
          } : undefined,
          provider: 'etugra',
        };
      }

      return {
        success: false,
        errorCode: data.hataKodu,
        errorMessage: data.hataMesaji,
        provider: 'etugra',
      };
    } catch (error: any) {
      this.logger.error('E-Tugra hatası:', error);
      return {
        success: false,
        errorCode: 'NETWORK_ERROR',
        errorMessage: `${NO_ANSWER}; belge imzalanmış sayılmadı.`,
        provider: 'etugra',
      };
    }
  }

  private async checkStatusETugra(transactionId: string): Promise<ESignStatus> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/api/durum/${this.transactionPathSegment(transactionId)}`, {
        headers: {
          'X-Auth-Token': this.apiKey,
        },
      }, 10_000);

      const data = await response.json();
      
      const statusMap: Record<string, ESignStatus['status']> = {
        'BEKLIYOR': 'PENDING',
        'IMZALANDI': 'SIGNED',
        'REDDEDILDI': 'REJECTED',
        'SURESI_DOLDU': 'EXPIRED',
      };

      return {
        transactionId,
        status: statusMap[data.durum] || 'ERROR',
        signedDocument: data.imzaliPdf,
        signedAt: providerInstant(data.imzaTarihi),
        errorMessage: data.hataMesaji,
      };
    } catch (error: any) {
      this.logger.error('E-imza durumu sorgulanamadı:', error);
      return {
        transactionId,
        status: 'ERROR',
        errorMessage: `${NO_ANSWER}; imza durumu öğrenilemedi.`,
      };
    }
  }

  private async verifyViaETugra(signedDocument: string): Promise<ESignVerifyResult> {
    try {
      const response = await fetchWithTimeout(`${this.apiUrl}/api/dogrula`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Token': this.apiKey,
        },
        body: JSON.stringify({ imzaliPdf: signedDocument }),
      }, 15_000);

      const data = await response.json();
      return {
        isValid: data.gecerli === true,
        signerInfo: data.imzaciBilgisi ? {
          name: data.imzaciBilgisi.adSoyad,
          tcNo: data.imzaciBilgisi.tcKimlikNo,
          signedAt: providerInstant(data.imzaciBilgisi.imzaTarihi),
          certificateSerial: data.imzaciBilgisi.sertifikaSeriNo,
          certificateIssuer: data.imzaciBilgisi.sertifikaVeren,
          certificateValidUntil: providerInstant(data.imzaciBilgisi.sertifikaGecerlilik),
        } : undefined,
        errorMessage: data.hataMesaji,
      };
    } catch (error: any) {
      this.logger.error('E-imza doğrulanamadı:', error);
      return {
        isValid: false,
        errorMessage: `${NO_ANSWER}; imza doğrulanamadı.`,
      };
    }
  }

  // ==================== MOCK ====================

  private async signViaMock(request: ESignRequest): Promise<ESignResult> {
    this.logger.log(`[MOCK E-SIGN] Document: ${request.documentName}`);

    // Simüle edilmiş gecikme
    await new Promise(resolve => setTimeout(resolve, 500));
    
    const transactionId = `MOCK-${Date.now()}`;
    
    // Mock imzalı belge (gerçekte PDF'e imza eklenir)
    const signedDocument = request.documentContent; // Aynı içerik döner
    
    return {
      success: true,
      transactionId,
      signedDocument,
      signatureInfo: {
        signedAt: new Date(),
        signerName: request.signerName,
        signerTcNo: request.signerTcNo,
        certificateSerial: 'MOCK-CERT-001',
        certificateIssuer: 'Mock CA',
        signatureType: request.signatureType,
      },
      provider: 'mock',
    };
  }

  private async checkStatusMock(transactionId: string): Promise<ESignStatus> {
    // Mock: Her zaman imzalanmış döner
    return {
      transactionId,
      status: 'SIGNED',
      signedAt: new Date(),
    };
  }

  private async verifyViaMock(signedDocument: string): Promise<ESignVerifyResult> {
    // Mock: Her zaman geçerli döner
    return {
      isValid: true,
      signerInfo: {
        name: 'Mock Signer',
        tcNo: '12345678901',
        signedAt: new Date(),
        certificateSerial: 'MOCK-CERT-001',
        certificateIssuer: 'Mock CA',
        certificateValidUntil: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      },
    };
  }

  // ==================== LOGGING ====================

  // CLIENT-SEC-H2C-P02: tenantId authenticated context'ten zorunlu geçirilir (controller
  // @CurrentUser); request body'den ASLA alınmaz. Mevcut satırlar/update yolu etkilenmez.
  private async logRequest(request: ESignRequest, tenantId: string, provider: ESignProvider) {
    return this.prisma.esignLog.create({
      data: {
        tenantId,
        documentId: request.documentId,
        documentName: request.documentName,
        signerId: request.signerId,
        signerName: request.signerName,
        signerTcNo: request.signerTcNo,
        signatureType: request.signatureType,
        provider,
        status: 'PENDING',
      },
    });
  }

  private async updateLogEntry(logId: string, result: ESignResult) {
    return this.prisma.esignLog.update({
      where: { id: logId },
      data: {
        transactionId: result.transactionId,
        status: result.status === 'SIGNED' ? 'SUCCESS' : result.status === 'PENDING' ? 'PENDING' : 'FAILED',
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        signedAt: result.signatureInfo?.signedAt,
        ...(result.status === 'PENDING' ? {} : { completedAt: new Date() }),
      },
    });
  }

  // ==================== HELPERS ====================

  /**
   * Provider durumunu kontrol et
   */
  async checkProviderStatus(): Promise<{ provider: string; configured: boolean; testResult?: ESignResult }> {
    return {
      provider: this.provider ?? 'none',
      configured: this.provider !== null && this.provider !== 'mock',
    };
  }

  /**
   * İmza geçmişini getir
   */
  async getSignatureHistory(filters?: {
    documentId?: string;
    signerId?: string;
    status?: string;
    limit?: number;
  }) {
    return this.prisma.esignLog.findMany({
      where: {
        documentId: filters?.documentId,
        signerId: filters?.signerId,
        status: filters?.status,
      },
      orderBy: { createdAt: 'desc' },
      take: filters?.limit || 50,
    });
  }

  /**
   * İsteyenin bürosunun sayaçları. Bürosu yazılmamış eski kayıt hiçbir büroda sayılmaz.
   */
  async getStats(tenantId: string) {
    // Prisma tanımsız süzgeci düşürür: bürosuz çağrı bütün büroları sayardı.
    if (!tenantId) throw new ForbiddenException('Tenant context required');
    const [total, pending, success, failed] = await Promise.all([
      // Taklit sağlayıcının eski kayıtları gerçek imza değildir; hiçbir sayıya girmez.
      this.prisma.esignLog.count({ where: { tenantId, provider: { not: 'mock' } } }),
      this.prisma.esignLog.count({ where: { tenantId, provider: { not: 'mock' }, status: 'PENDING' } }),
      this.prisma.esignLog.count({ where: { tenantId, provider: { not: 'mock' }, status: 'SUCCESS' } }),
      this.prisma.esignLog.count({ where: { tenantId, provider: { not: 'mock' }, status: 'FAILED' } }),
    ]);

    return { total, pending, success, failed };
  }
}
