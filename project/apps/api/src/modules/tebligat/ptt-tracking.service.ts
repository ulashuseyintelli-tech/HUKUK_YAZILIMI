import { ConflictException, Injectable } from '@nestjs/common';
import { TebligatPttResult } from './dto/tebligat.dto';

export interface PttTrackingResult {
  barcodeNo: string;
  status: string;
  statusCode: string;
  lastUpdate: Date;
  deliveryDate?: Date;
  recipientName?: string;
  deliveryLocation?: string;
  events: PttTrackingEvent[];
  mappedResult?: TebligatPttResult;
}

export interface PttTrackingEvent {
  date: Date;
  location: string;
  status: string;
  description: string;
}

export const PTT_TRACKING_UNAVAILABLE = 'PTT_TRACKING_UNAVAILABLE';
/** 409: bağlantının kurulu olmaması beklenen durumdur; 5xx olsaydı her sorgu hata günlüğüne sunucu hatası yazardı. */
const pttTrackingUnavailable = () => new ConflictException({
  code: PTT_TRACKING_UNAVAILABLE,
  message: 'PTT sorgusu yapılamadı: PTT bağlantısı henüz kurulu değil. Tebligat kaydı değiştirilmedi; sonucu PTT’nin kendi sayfasından kontrol edip elle girin.',
});

// PTT durum kodlari ve karsiliklari
const PTT_STATUS_MAP: Record<string, TebligatPttResult> = {
  'TESLIM_EDILDI': TebligatPttResult.TESLIM_EDILDI,
  'DELIVERED': TebligatPttResult.TESLIM_EDILDI,
  'AYNI_KONUTTA': TebligatPttResult.AYNI_KONUTTA_TESLIM,
  'ISYERINDE': TebligatPttResult.ISYERINDE_TESLIM,
  'ADRESTE_BULUNAMADI': TebligatPttResult.ADRESTE_BULUNAMADI,
  'NOT_FOUND': TebligatPttResult.ADRESTE_BULUNAMADI,
  'TASINMIS': TebligatPttResult.TASINMIS,
  'MOVED': TebligatPttResult.TASINMIS,
  'ADRES_YETERSIZ': TebligatPttResult.ADRES_YETERSIZ,
  'INSUFFICIENT_ADDRESS': TebligatPttResult.ADRES_YETERSIZ,
  'BINA_YIKILMIS': TebligatPttResult.BINA_YIKILMIS,
  'BUILDING_DEMOLISHED': TebligatPttResult.BINA_YIKILMIS,
  'KAPALI': TebligatPttResult.ADRES_KAPALI,
  'CLOSED': TebligatPttResult.ADRES_KAPALI,
  'IMTINA': TebligatPttResult.IMTINA,
  'REFUSED': TebligatPttResult.IMTINA,
  'MUHTARLIK': TebligatPttResult.MUHTARLIGA_BIRAKILDI,
  'LEFT_AT_MUKHTAR': TebligatPttResult.MUHTARLIGA_BIRAKILDI,
  'VEFAT': TebligatPttResult.VEFAT,
  'DECEASED': TebligatPttResult.VEFAT,
  'TANIMIYOR': TebligatPttResult.TANIMIYOR,
  'UNKNOWN_RECIPIENT': TebligatPttResult.TANIMIYOR,
};

@Injectable()
export class PttTrackingService {
  /**
   * PTT barkod sorgusu. PTT bağlantısı yoktur: sonuç, teslim günü ya da alıcı uydurulmaz; sorgu açıkça reddedilir ve kayıt değişmez.
   * Bağlantı kurulduğunda yanıtın durumu `mapPttStatusToResult` ile çevrilir.
   */
  /// <remarks>
  /// Çağrıldığı yerler: TebligatController.trackPttBarcode() → GET /tebligat/ptt-track/:barcodeNo
  /// </remarks>
  async trackBarcode(_barcodeNo: string): Promise<PttTrackingResult> {
    throw pttTrackingUnavailable();
  }

  /** Toplu sorgu: aynı ret. Boş liste de "sorgulandı" sayılmaz. */
  /// <remarks>
  /// Çağrıldığı yerler: TebligatController.trackPttBarcodesBulk() → POST /tebligat/ptt-track-bulk
  /// </remarks>
  async trackMultipleBarcodes(_barcodeNos: string[]): Promise<Map<string, PttTrackingResult>> {
    throw pttTrackingUnavailable();
  }

  /**
   * PTT durum kodunu TebligatPttResult'a cevir
   */
  mapPttStatusToResult(pttStatus: string): TebligatPttResult {
    const normalizedStatus = pttStatus.toUpperCase().replace(/\s+/g, '_');
    
    // Direkt esleme
    if (PTT_STATUS_MAP[normalizedStatus]) {
      return PTT_STATUS_MAP[normalizedStatus];
    }

    // Kismen esleme
    for (const [key, value] of Object.entries(PTT_STATUS_MAP)) {
      if (normalizedStatus.includes(key)) {
        return value;
      }
    }

    return TebligatPttResult.DIGER;
  }
}
