/**
 * useCaseCalculation Hook
 * 
 * Backend'den hesap özeti verilerini çeker.
 * UI'da hesaplama YAPMAZ - sadece backend'den gelen computed değerleri kullanır.
 * 
 * TEK KAYNAK PRENSİBİ:
 * - Faiz hesabı: interest-engine
 * - Masraf/harç: fee-engine
 * - Vekalet ücreti: fee-engine/attorney-fee
 * 
 * @see ARCHITECTURE.md - Source of Truth Matrix
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { apiClient } from '@/lib/api/client';
import { turkeyToday } from "@/lib/turkey-calendar";
import type { MotorHesabi } from "@/components/finance/MotorHesabiPanel";

// ============================================
// TYPES
// ============================================

export interface FaizSegment {
  baslangic: string;
  bitis: string;
  gun: number;
  oran: number;
  faiz: number;
  matrah?: number;
}

export interface MahsupDetay {
  tarih: string;
  tahsilatTutar: number;
  mahsupMasraf: number;
  mahsupVekalet: number;
  mahsupTakipOncesiFaiz: number;
  mahsupFaiz: number;
  mahsupAnapara: number;
  kalanAnapara: number;
}

export interface CheckPenaltySummary {
  tutar: number;
  durum: 'KALEM_VAR' | 'ONAY_BEKLIYOR' | 'OLUSTURULMAMIS' | 'UYGULANMAZ';
  mesaj: string | null;
  kalemler: Array<{
    claimItemId: string;
    tutar: number;
    /** Tahsilatın mahsubu doğrulanamıyorsa ikisi de null; nedeni `mesaj` yazar. */
    tahsilEdilen: number | null;
    kalan: number | null;
    paraBirimi: string;
    sorumluBorclular: Array<{ debtorId: string; ad: string }>;
    sorumlulukBelirsiz: boolean;
  }>;
  tahmin: { durum: 'HESAPLANDI' | 'VERI_EKSIK'; tutar: number | null; aciklama: string } | null;
}

export interface CaseCalculationResult {
  /** Faiz motorunun hesabı; faiz ve borç toplamı buradan gösterilir. Eski sunucu yanıtında bulunmaz. */
  motorHesabi?: MotorHesabi;
  /** Bütün faiz dönemleri doğrulanmış oran satırına dayanıyor. Bilgi gelmediyse doğrulanmamış sayılır. */
  faizOranlariDogrulandi?: boolean;
  // Temel bilgiler
  caseId: string;
  hesapTarihi: string;
  takipTarihi: string;
  kalemTuru: string;
  /** K3-L KP-2: dosya faiz türü ve kaynağı; kaynağı doğrulanamayan YASAL için uyarı (sunucu metni) */
  dosyaFaizTuru?: {
    tur: string | null;
    kaynak: "ACIK_SECIM" | "SISTEM_VARSAYILANI" | "DOGRULANAMADI";
    uyari: string | null;
  };
  /** Tutarların para birimi ve geçerliliği (sunucu kararı; istemci hesabı YOK). Eski sunucu yanıtında bulunmaz. */
  paraBirimiDurumu?: ParaBirimiDurumu;
  
  // Tutarlar
  asilAlacak: number;
  /** K3-L: KESİN çek tazminatı = yalnız kesin CHECK_PENALTY kalemleri (kalem yoksa 0). */
  tazminat: number;
  /** K3-L: kalem bazlı sorumlular + durum + ayrı (bakiyeye dahil olmayan) bilgi tahmini. */
  tazminatDurumu?: CheckPenaltySummary;
  komisyon: number;
  /** null: hesap motoru durdu ya da tek para biriminde gösterilemez (0 değildir); neden `hesaplanamamaNedeni`nde. */
  takipOncesiFaiz: number | null;
  takipTutari: number | null;
  
  // Harç, masraf ve takip vekâlet ücreti (tarifeden). null: hesaplanamadı; neden `tarifeDurumu.nedenler`de.
  basvurmaHarci: number | null;
  vekaletHarci: number | null;
  pesinHarc: number | null;
  dosyaGideri: number | null;
  tebligatGideri: number | null;
  vekaletPulu: number | null;
  icraMasraflari: number | null;
  pesinHarcDahilTahsilHarci: number | null;
  pesinHarcHaricTahsilHarci: number | null;
  vekaletUcreti: number | null;
  /** Eski sunucu yanıtında bulunmaz. */
  tarifeDurumu?: {
    nedenler: string[];
    vekaletUcreti: { aciklama: string; kaynak: string; odemeSuresindeTutar: number } | null;
  };

  takipSonrasiFaiz: number | null;
  
  // Toplamlar
  toplamBorc: number | null;
  sonBorc: number | null;
  hesaplanamamaNedeni?: string | null;
  toplamTahsilat: number;
  /** K3-L KP-7: toplamTahsilat (tarih süzgeçsiz) içindeki hesap tarihinden SONRA tarihli kısım — sunucu hesabı, bilgi */
  hesapTarihindenSonrakiTahsilat?: number;
  hesapTarihindenSonrakiTahsilatAdedi?: number;
  /** K3-L: mahsubu bekletilen tahsilat — toplamTahsilat / kalanBorc içinde DEĞİL (sunucu hesabı) */
  mahsubuBekleyenTahsilat?: number;
  /** K3-L KP-3 / TK-7: talep edilmiş işlemiş faiz — hesaba DAHİL DEĞİL (kayıt yoksa null) */
  talepEdilenIslemisFaiz?: TalepEdilenIslemisFaiz | null;
  /**
   * Anaparasız dosya (yalnız masraf / fer'i; örn. ilam vekâlet ücreti + yargılama gideri) — sunucu kararı, AÇIKLAYICI
   * döküm (kanonik gölge; nihai borç DEĞİL). Varken eski toplamlar (takip tutarı, toplam / son / kalan borç, tahsil
   * oranları) nihai borç gibi gösterilmez. Yoksa gösterim değişmez.
   */
  anaparasizKalemDokumu?: AnaparasizKalemDokumu;
  /**
   * F02 kabul K-1 (owner 22.11.2026): anaparalı dosyada eski hesap yolunun AÇIKLAYICI kalem dökümü — eski yol faizi
   * hesaplamaz ve asıl alacak dışı kalemleri toplamaz; varken faiz ve bağlı nihai toplamlar "hesaplanamadı" yazılır,
   * kalemler kayıtlı tutarlarıyla dökülür (nihai borç DEĞİL). Yoksa gösterim değişmez.
   */
  anaparaliKalemDokumu?: AnaparaliKalemDokumu;
  /**
   * K3-L KP-7: yalnız kanonik pilot (guarded primary) doldurur — Toplam tahsilat / Borca uygulanan / Dağıtım bekleyen,
   * hesap tarihi kapsamlı. Legacy yanıtta YOK (legacy panel "Tahsilat Düşümü" satırını gösterir).
   */
  tahsilatGosterimi?: TahsilatGosterimi;
  /** false: tahsilatın anapara / faiz ayrımı doğrulanamadı; kalan borç ve kalan anapara null gelir (soru 19-A). */
  tahsilatAyrimiDogrulandi?: boolean;
  kalanBorc: number | null;
  kalanAnapara: number | null;
  
  // Detaylar
  mahsupDetaylari: MahsupDetay[];
  faizSegmentleri: {
    takipOncesi: FaizSegment[];
    takipSonrasi: FaizSegment[];
  };
  
  // Tahsil oranları
  tahsilOranlari: Array<{
    oran: number;
    label: string;
    tutar: number | null;
  }>;
}

/** Hesap özetindeki bir alanın para birimi ve geçerliliği (sunucu kararı). */
export interface ParaBirimiAlani {
  /** Alan geçerli tek para birimli bir tutar değilse null */
  paraBirimi: string | null;
  durum: 'GECERLI' | 'HESAPLANAMADI' | 'GOSTERILEMEZ';
}

/**
 * Hesap özeti tutarlarının para birimi bağlamı (sunucu: buildCalculationSummaryCurrencyStatus). Alacak dövizli ya da
 * karma ise harç / vekalet ücreti gibi TL tarifesi oranlı kalemler HESAPLANAMADI, tek toplamlar GOSTERILEMEZ gelir;
 * sayısal alanların kendisi değişmez. İstemci çevirme ya da hesap YAPMAZ, yalnız bu karara göre gösterir.
 */
export interface ParaBirimiDurumu {
  dosyaParaBirimi: string;
  tarifeParaBirimi: string;
  durum: 'TEK_PARA_BIRIMI_TL' | 'TEK_PARA_BIRIMI_DOVIZ' | 'KARMA_PARA_BIRIMI';
  toplamGosterilebilir: boolean;
  gerekce: string | null;
  mesaj: string | null;
  alacakParaBirimi: string | null;
  asilAlacakParaBirimiBazinda: Array<{ paraBirimi: string; tutar: number }>;
  tahsilatParaBirimiBazinda: Array<{ paraBirimi: string; tutar: number }>;
  alanlar: Record<string, ParaBirimiAlani>;
}

/** K3-L KP-3 / TK-7 — talep edilmiş işlemiş faiz (sunucu: claimedInterestAmount kuralı; hesaba dahil DEĞİL). */
export interface TalepEdilenIslemisFaiz {
  hesabaDahil: false;
  gerekce: 'TALEP_EDILEN_ISLEMIS_FAIZ_HESAPLAMAYA_DAHIL_DEGIL';
  toplamParaBirimiBazinda: Record<string, number>;
  kalemler: Array<{ claimItemId: string; kalemTuru: string; paraBirimi: string; tutar: number }>;
}

/**
 * Anaparasız dosya açıklayıcı dökümü (sunucu: case-calculation-summary.principal-free.ts; istemci hesabı ve çevirme YOK).
 * Tutar kayıtlı kalem tutarıdır; toplam sunucunun para birimi bazlı projeksiyon toplamıdır; nihai borç her zaman null.
 */
export type AnaparasizKalemFaizDurumu = 'BELIRLENEMEDI' | 'HESAPLANMADI' | 'ISLEMEZ_KAYITLI' | 'HESAPLANDI';
/** D1: yalnız HESAPLANDI kalemde; motorun kalem bazında değerleri (takip tarihi yoksa öncesi / sonrası null). */
export interface AnaparasizKalemFaizi {
  takipOncesi: number | null;
  takipSonrasi: number | null;
  toplam: number;
  baslangic: string | null;
  baslangicDayanagi: string | null;
  faizTuru: string | null;
}
export interface AnaparasizKalemDokumu {
  durum: 'NIHAI_TOPLAM_HESAPLANAMADI';
  otorite: 'ACIKLAYICI_DOKUM';
  kanonikOtorite: string;
  gerekce: 'NO_PRINCIPAL_BASIS';
  paraBirimleri: Array<{
    paraBirimi: string;
    kalemler: Array<{
      claimItemId: string;
      kod: string;
      kalemTuru: string;
      etiket: string;
      tutar: number | null;
      faizDurumu: AnaparasizKalemFaizDurumu;
      /** Yalnız vekâlet ücreti kaleminde: kayıtlı hukuki kaynak (owner K1); etiket sunucuda bundan kurulur. */
      vekaletUcretiKaynagi?: 'ILAM' | 'TAKIP' | 'BILINMIYOR';
      /** D1: yalnız HESAPLANDI kalemde. */
      faiz?: AnaparasizKalemFaizi;
      /** D1: hesaplanmadı / belirlenemedi nedeni (sunucu kodu). */
      faizNedeni?: string;
    }>;
    kalemTutarlariToplami: number | null;
    /** D1: yalnız her kalemin faiz durumu belliyken dolu; aksi halde null (sıfır DEĞİL). Eski sunucu göndermezse undefined. */
    faizToplami?: number | null;
    takipOncesiFaizToplami?: number | null;
    takipSonrasiFaizToplami?: number | null;
    /** D1: kalem tutarları + faiz — AÇIKLAYICI; nihai borç DEĞİL (harç / masraf / takip vekâlet ücreti / ödeme yok). */
    kalemVeFaizToplami?: number | null;
  }>;
  faizDurumu: 'BELIRLENEMEDI' | 'HESAPLANMADI' | 'HESAPLANDI';
  nihaiBorcToplami: null;
  mesaj: string;
}

/** F02 kabul K-1: anaparalı dosya (eski hesap yolu) dökümü — biçim anaparasız dökümle aynı; gerekçe ayrı. */
export interface AnaparaliKalemDokumu extends Omit<AnaparasizKalemDokumu, 'gerekce' | 'kanonikOtorite'> {
  kanonikOtorite: 'ESKI_HESAP_YOLU';
  gerekceler: Array<'ESKI_YOL_FAIZ_HESAPLAMAZ' | 'ESKI_YOL_KALEM_KAPSAMI_DISI'>;
}

/** K3-L KP-7 — kanonik tahsilat gösterimi (sunucu değerleri; istemci hesabı YOK). */
export interface TahsilatGosterimi {
  hesapTarihi: string;
  paraBirimi: string;
  toplamTahsilat: number;
  borcaUygulanan: number;
  dagitimBekleyen: number;
  /** K3-L D1: mahsubu bekletilen (borçtan düşülmedi) — dağıtım bekleyenin parçası */
  mahsubuBekleyen: number;
  /** Hesap tarihinden sonra tarihli; bu toplamlara girmedi */
  hesapTarihindenSonra: number;
  /** Masraf/fer'i kanonik mahsupta yokken borca uygulanmayan ödeme var (bir kısmı masraf/fer'iye ait olabilir) */
  masrafFeriUyarisi: boolean;
}

export interface UseCaseCalculationOptions {
  caseId: string;
  calculationDate?: string;
  autoFetch?: boolean;
}

export interface UseCaseCalculationReturn {
  data: CaseCalculationResult | null;
  loading: boolean;
  error: string | null;
  refetch: (date?: string) => Promise<void>;
}

// ============================================
// HOOK
// ============================================

export function useCaseCalculation({
  caseId,
  calculationDate,
  autoFetch = true,
}: UseCaseCalculationOptions): UseCaseCalculationReturn {
  const [data, setData] = useState<CaseCalculationResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // WSMR-A4-AB-3: bu hook eskiden hicbir iptal/bayatlik korumasi TASIMIYORDU —
  // `await` sonrasi (basari VEYA hata dalinda) dogrudan setState cagriliyordu.
  // Component GERCEKTEN unmount olmussa (rota degisimi, StrictMode'un simule
  // ettigi mount->cleanup->remount gecisi DEGIL — o SENKRON, asagida ayrica
  // aciklaniyor) veya `caseId`/`calculationDate` degisip YENI bir istek zaten
  // baslatilmissa (hizli caseId degisimi), ESKI (bayat) istegin GEC gelen
  // yaniti/reddi hala state'e YAZILIYORDU. Test ortaminda bu, cevre (jsdom/
  // React) test dosyalari arasi teardown SIRASINDA gerceklesirse `window is
  // not defined` unhandled rejection'ina yol aciyordu (React'in state-guncelleme
  // zamanlamasi `window` global'ine erisir). Bu SESSIZCE yutulan bir hata
  // DEGIL, GERCEK bir kusurdu — component/istek artik GECERSIZKEN state
  // yazilmasi PRODUCTION'da da yanlis: kullanici baska bir dosyaya gecmisse
  // eski dosyanin hesap ozeti YANLISLIKLA yeni ekrana yazilabilirdi.
  //
  // isMountedRef: GERCEK unmount korumasi (component omru boyunca gecerli).
  // fetchTokenRef: jenerasyon sayaci — her fetchCalculation cagrisi kendi
  // token'ini alir; yalniz EN SON baslatilan istegin sonucu state'e yazilir.
  // StrictMode'un mount->cleanup->remount dongusu TAMAMEN SENKRONDUR (aralarinda
  // await/microtask YOK) — bu yuzden isMountedRef bu gecis sirasinda YANLIS
  // false TAKILI KALMAZ (bkz. a4-ab-2-preflight-strictmode-ismounted.spec.tsx'te
  // AYNI desen icin zaten kanitlanan analiz).
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const fetchTokenRef = useRef(0);

  const fetchCalculation = useCallback(async (date?: string) => {
    if (!caseId) {
      setError('Case ID gerekli');
      return;
    }

    const token = ++fetchTokenRef.current;
    setLoading(true);
    setError(null);

    try {
      // K3-L KP-11: tarih verilmezse Türkiye takvimine göre bugün (UTC günü değil)
      const targetDate = date || calculationDate || turkeyToday();

      // Backend'den hesap özeti al
      const response = await apiClient.get<CaseCalculationResult>(
        `/cases/${caseId}/calculation-summary?date=${targetDate}`
      );

      if (!isMountedRef.current || token !== fetchTokenRef.current) return; // unmount/bayat istek
      setData(response.data);
    } catch (err: any) {
      if (!isMountedRef.current || token !== fetchTokenRef.current) return; // unmount/bayat istek
      console.error('[useCaseCalculation] Error:', err);
      setError(err.message || 'Hesap özeti alınamadı');
      setData(null);
    } finally {
      if (isMountedRef.current && token === fetchTokenRef.current) setLoading(false);
    }
  }, [caseId, calculationDate]);

  // Auto fetch on mount and when dependencies change
  useEffect(() => {
    if (autoFetch && caseId) {
      fetchCalculation();
    }
  }, [autoFetch, caseId, calculationDate, fetchCalculation]);

  return {
    data,
    loading,
    error,
    refetch: fetchCalculation,
  };
}

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Para formatla (TL)
 */
export function formatTL(amount: number): string {
  return amount.toLocaleString('tr-TR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }) + ' ₺';
}

/**
 * Tarih formatla
 */
export function formatDate(date: string): string {
  return new Date(date).toLocaleDateString('tr-TR');
}

/**
 * Kalem türü label'ı
 */
export function getKalemLabel(kalemTuru: string): string {
  const labels: Record<string, string> = {
    CEK: 'Çek',
    SENET: 'Senet',
    FATURA: 'Fatura',
    ASIL_ALACAK: 'Asıl Alacak',
    PRINCIPAL: 'Asıl Alacak',
  };
  return labels[kalemTuru] || 'Asıl Alacak';
}

export default useCaseCalculation;
