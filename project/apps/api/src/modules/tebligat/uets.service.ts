import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { TebligatChannel } from './dto/tebligat.dto';

export interface UetsRecipient {
  tcVkn: string;
  name: string;
  kepAddress?: string;
  uetsAddress?: string;
  isRegistered: boolean;
}

export interface UetsSendRequest {
  tebligatId: string;
  recipientTcVkn: string;
  recipientName: string;
  subject: string;
  content: string;
  attachments?: UetsAttachment[];
}

export interface UetsAttachment {
  fileName: string;
  fileType: string;
  fileContent: string; // Base64
}

export interface UetsSendResult {
  success: boolean;
  uetsNo?: string;
  kepNo?: string;
  sentAt?: Date;
  errorMessage?: string;
}

export interface UetsDeliveryStatus {
  uetsNo: string;
  /** BILINMIYOR: durum sorgulanamadı; gönderildi ya da teslim edildi anlamına gelmez. */
  status: 'GONDERILDI' | 'TESLIM_EDILDI' | 'OKUNAMADI' | 'HATA' | 'BILINMIYOR';
  deliveredAt?: Date;
  readAt?: Date;
  errorMessage?: string;
}

export const UETS_REGISTRATION_UNKNOWN = 'UETS_REGISTRATION_UNKNOWN';
export const UETS_STATUS_UNAVAILABLE = 'UETS_STATUS_UNAVAILABLE';
const REGISTRATION_UNKNOWN_TEXT = 'Alıcının UETS/KEP kaydı bilinmiyor: UETS/KEP bağlantısı henüz kurulu değil, sorgu yapılmadı. Kaydı UETS ya da KEP sayfasından kontrol edin.';
const STATUS_UNAVAILABLE_TEXT = 'Elektronik tebligatın durumu sorgulanamadı: UETS/KEP bağlantısı henüz kurulu değil. Tebligat kaydı değiştirilmedi; sonucu UETS ya da KEP sayfasından kontrol edin.';

/** 409 (ikisi de): bağlantının kurulu olmaması beklenen durumdur; 5xx olsaydı her sorgu hata günlüğüne sunucu hatası yazardı. */
const registrationUnknown = () => new ConflictException({ code: UETS_REGISTRATION_UNKNOWN, message: REGISTRATION_UNKNOWN_TEXT });
export const uetsStatusUnavailable = (message: string) => new ConflictException({ code: UETS_STATUS_UNAVAILABLE, message });

/**
 * UETS/KEP bağlantısı yoktur: alıcı kaydı, adres, kanal, gönderim ya da teslim uydurulmaz. Bağlantı kurulduğunda gerçek çağrılar bu
 * yöntemlerin içine yazılır; gönderim yalnız sağlayıcının verdiği numarayla başarılı sayılır.
 */
@Injectable()
export class UetsService {
  private readonly logger = new Logger(UetsService.name);

  /** Alıcının UETS/KEP kaydı. Sorgulanamadığı için "kayıtlı" da "kayıtsız" da denmez. */
  /// <remarks>
  /// Çağrıldığı yerler: TebligatController.checkUetsRegistration() → GET /tebligat/uets-check/:tcVkn
  /// </remarks>
  async checkRecipientRegistration(_tcVkn: string): Promise<UetsRecipient> {
    throw registrationUnknown();
  }

  async sendViaUets(request: UetsSendRequest): Promise<UetsSendResult> {
    return this.notSent('UETS', request.tebligatId);
  }

  async sendViaKep(request: UetsSendRequest): Promise<UetsSendResult> {
    return this.notSent('KEP', request.tebligatId);
  }

  private notSent(channel: 'UETS' | 'KEP', tebligatId: string): UetsSendResult {
    this.logger.warn(`${channel} bağlantısı yok, tebligat ${tebligatId} GÖNDERİLMEDİ`);
    return { success: false, errorMessage: `Tebligat ${channel} ile gönderilmedi: ${channel} bağlantısı henüz kurulu değil.` };
  }

  /**
   * UETS/KEP teslim durumu. Sorgulanamayan durum BILINMIYOR döner: recordElectronicResult bunu terminal sonuç saymaz, tebligat ve borçlu
   * kaydına yazmaz ('HATA' dönseydi tebligat iptal edilirdi).
   */
  /// <remarks>
  /// Çağrıldığı yerler: TebligatService.recordElectronicResult(); TebligatController.checkUetsDeliveryStatus() → GET /tebligat/uets-status/:uetsNo
  /// </remarks>
  async checkDeliveryStatus(uetsOrKepNo: string): Promise<UetsDeliveryStatus> {
    return { uetsNo: uetsOrKepNo, status: 'BILINMIYOR', errorMessage: STATUS_UNAVAILABLE_TEXT };
  }

  /** Elektronik tebligat kanalı alıcının kaydına göre seçilir; kayıt bilinmiyorken kanal da önerilmez. */
  /// <remarks>
  /// Çağrıldığı yerler: TebligatController.determineElectronicChannel() → GET /tebligat/electronic-channel/:tcVkn
  /// </remarks>
  async determineElectronicChannel(tcVkn: string): Promise<TebligatChannel | null> {
    const recipient = await this.checkRecipientRegistration(tcVkn);
    if (!recipient.isRegistered) return null;
    // Tüzel kişiler için KEP tercih edilir
    return recipient.kepAddress ? TebligatChannel.KEP : recipient.uetsAddress ? TebligatChannel.UETS : null;
  }

  /** Toplu gönderim: kanalı bilinmeyen alıcıya gönderilmez, satır nedeniyle birlikte döner. */
  async sendBulkElectronic(requests: UetsSendRequest[]): Promise<Map<string, UetsSendResult>> {
    const results = new Map<string, UetsSendResult>();
    for (const request of requests) {
      const channel = await this.determineElectronicChannel(request.recipientTcVkn).catch((error) => {
        if (error instanceof ConflictException) return undefined;
        throw error;
      });
      results.set(request.tebligatId, channel === TebligatChannel.KEP ? await this.sendViaKep(request)
        : channel === TebligatChannel.UETS ? await this.sendViaUets(request)
        : { success: false, errorMessage: channel === null ? 'Alıcı elektronik tebligat sistemine kayıtlı değil' : REGISTRATION_UNKNOWN_TEXT });
    }
    return results;
  }
}
