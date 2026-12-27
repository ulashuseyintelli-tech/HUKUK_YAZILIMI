/**
 * Bağımsız referansla motorun bilinen farkları. Her satırda motorun BUGÜNKÜ sonucu sabittir: motor değişirse test düşer,
 * satır elle yeniden değerlendirilir. Beklenen (referans) değer burada değil, faiz-referans-senaryolari.json içindedir.
 *
 * <remarks>Çağrıldığı yerler: faiz-referans.spec.ts, faiz-referans.http.db-gated.integration.spec.ts.</remarks>
 */
export interface BilinenFark {
  motor: string;
  neden: string;
  /** MOTOR: ürün kusuru ya da eksik denetim. KURAL: hukuk kuralı yok, yuvarlama / tasarım seçimi. */
  taraf: 'MOTOR' | 'KURAL';
}

const TAKIP_GUNU = 'Yuvarlama: motor dönemi takip gününde de keser ve her parçayı ayrı yuvarlar; referans mahsup aralığında bir kez yuvarlar.';
const yuv = (motor: string, neden = TAKIP_GUNU): BilinenFark => ({ motor, neden, taraf: 'KURAL' });
const kusur = (motor: string, neden: string): BilinenFark => ({ motor, neden, taraf: 'MOTOR' });

export const UYUSMAYAN: Record<string, BilinenFark> = {
  // Yalnız takip günü ve oran dönemi yuvarlaması: kesirli sayıyla parça parça yeniden hesap motorla kuruşu kuruşuna aynıdır
  'KANUNI-12': yuv('TRY 18750.40+0.00+2083.60=20834.00'),
  'TTK_1530-08': yuv('TRY 40000.00+0.00+7936.45=47936.45'),
  'DOVIZ-10': yuv('USD 12000.00+0.00+281.43=12281.43'),
  'KAMBIYO-01': yuv('TRY 85000.00+0.00+10089.96=95089.96'),
  'KAMBIYO-03': yuv('TRY 85000.00+895.00+10089.96=95984.96'),
  'KAMBIYO-11': yuv('TRY 90000.00+0.00+25598.23=115598.23'),
  'KAMBIYO-12': yuv('TRY 45000.00+0.00+3533.43=48533.43'),
  'ILAM_FERI-11': yuv('TRY 141821.01+0.00+8485.95=150306.96'),
  'ILAM_FERI-12': yuv('TRY 15000.00+0.00+1469.61=16469.61'),
  'KARMA-03': yuv('TRY 120000.00+0.00+30690.68=150690.68'),
  'KARMA-04': yuv('TRY 95000.00+0.00+18772.20=113772.20'),
  'COKLU_ANAPARA-01': yuv('TRY 125584.94+0.00+2848.89=128433.83'),
  'COKLU_ANAPARA-02': yuv('TRY 88000.00+0.00+9605.27=97605.27'),
  'COKLU_ANAPARA-04': yuv('TRY 74442.73+0.00+16729.73=91172.46'),
  'COKLU_ANAPARA-06': yuv('TRY 42367.13+0.00+2447.46=44814.59'),
  'GECMIS_TAKIP-02': yuv('TRY 18000.00+0.00+15295.18=33295.18', 'Yuvarlama: motor her oran dönemini ayrı yuvarlar; ödemeli dosyada referansın dönem toplamı alanı yoktur.'),

  'KURUS-01': kusur('TRY 36.50+0.00+0.04=36.54', 'Tam yarım kuruş aşağı yuvarlanıyor: 36,50 × %9 × 5 / 365 = 0,045 TL; kayan noktalı çarpım 0,04499… verdiği için 0,04 çıkıyor. Yarım yukarı kuralında 0,05 olmalı.'),
  'KURUS-06': kusur('TRY 1234.57+0.00+73.06=1307.63', 'Kuruştan küçük basamaklı tutar reddedilmiyor; sütun 1.234,57 TL olarak yuvarlıyor ve hesap yürüyor.'),

  'AKDI-06': { motor: 'TRY 100000.00+0.00+26219.18=126219.18', taraf: 'KURAL', neden: 'Akdi ve temerrüt dönemleri çakışınca motor durmuyor, temerrüt satırını üstün tutuyor; aynı gün iki kez sayılmıyor ama çakışma söylenmiyor.' },
  'FAIZE_FAIZ-02': kusur('TRY 80000.00+0.00+12870.14=92870.14', 'İşlemiş faiz kaydındaki faiz istemi yok sayılıyor. Faize faiz yürütülmüyor (doğru) ama istemin uygulanmadığı söylenmiyor, dosya durmuyor.'),
  'FAIZE_FAIZ-03': kusur('TRY 80000.00+0.00+11470.14=91470.14', 'İşlemiş akdi faize faiz istemi yok sayılıyor; onay eksikliği nedeniyle durma ya da uyarı yok.'),
  'FAIZSIZ-04': kusur('DUR INTEREST_UNRESOLVED,CASE_INTEREST_TYPE_UNCONFIRMED,MISSING_START_DATE', 'Motor da duruyor ama tür belirsizliğinden değil, başlangıç günü yokluğundan; tür yazılmamışken dosya türü (yasal) bağlanıyor ve yalnız tanı yazılıyor.'),
  'DOVIZ-05': kusur('USD 36500.00+0.00+1782.00=38282.00', 'Döviz talep biçimi seçilmeden hesap yürüyor; bakiye hesabı talep biçimini okumuyor.'),
  'DOVIZ-06': kusur('USD 10000.00+0.00+131.51=10131.51', 'Takip tarihindeki kur seçili olduğu hâlde alacak TL’ye çevrilmiyor; takipten sonra da döviz faizi işliyor.'),
  'DOVIZ-07': kusur('USD 10000.00+0.00+131.51=10131.51', 'Takip tarihindeki kur seçili, kur yazılmamış; hesap durmuyor, döviz üzerinden yürüyor.'),
  'DOVIZ-09': kusur('DUR INTEREST_UNRESOLVED,RATE_CURRENCY_UNSUPPORTED', 'Vade günündeki kur seçili ve yazılı olduğu hâlde alacak TL’ye çevrilmiyor; TL faizi dövize uygulanamadığı için dosya duruyor.'),
  'KAMBIYO-02': kusur('TRY 85000.00+0.00+10552.81=95552.81', 'Faiz bononun vadesinden önce başlatılmış; bakiye hesabı vade gününü denetlemiyor.'),
  'KAMBIYO-04': kusur('TRY 85000.00+425.00+10089.96=95514.96', 'Kambiyo komisyonunun binde üç sınırı denetlenmiyor.'),
  'KAMBIYO-06': kusur('TRY 200000.00+0.00+14375.34=214375.34', 'Çekte faiz ibraz gününden önce başlatılmış; bakiye hesabı ibraz gününü okumuyor.'),
  'KAMBIYO-08': kusur('TRY 60000.00+10000.00+10585.48=80585.48', 'Çek tazminatının ödenmeyen kısma göre yüzde on sınırı bakiye hesabında denetlenmiyor.'),
  'KAMBIYO-09': kusur('TRY 200000.00+0.00+13286.30=213286.30', 'Çekte ibraz günü yazılmamış; bakiye hesabı bunu görmüyor, yazılı başlangıçtan hesaplıyor.'),
  'ILAM_FERI-05': kusur('DUR NO_PRINCIPAL_BASIS', 'Yalnız fer’i alacağı olan dosyada nihai bakiye üretilmiyor; kalemin faizi (911,34 TL) ayrıca ve referansla aynı veriliyor.'),
  'ILAM_FERI-07': kusur('DUR NO_PRINCIPAL_BASIS', 'Yalnız fer’i alacağı olan dosyada nihai bakiye üretilmiyor; kalem faizleri toplamı 2.841,77 TL (referans 2.841,76; fark takip günü yuvarlaması).'),
  'ODEME-13': { motor: 'TRY 36500.00+0.00+3624.00=40124.00', taraf: 'KURAL', neden: 'Sıfır tutarlı ödeme kaydında motor durmuyor, kaydı tanıyla yok sayıyor; tahsilat ekranı 0,01 TL altını zaten kabul etmiyor. Bakiye doğru.' },
  'TAKIP_ONCESI-02': kusur('TRY 100000.00+0.00+7010.96=107010.96', 'Kayıtlı faiz döneminin içinde kalan başlangıç sessizce takip gününe alınıyor. Çifte sayım yok ama yazılı başlangıcın uygulanmadığı söylenmiyor.'),
  'TAKIP_ONCESI-09': { motor: 'TRY 100000.00+0.00+9928.77=109928.77', taraf: 'KURAL', neden: 'Takipten önceki başlangıcın dayanağı yazılmamış; motor durmuyor, PRE_FILING_START_UNCONFIRMED uyarısıyla hesaplıyor (ürün kararı).' },
  'GECMIS_TAKIP-05': { motor: 'TRY 1000.00+0.00+78.90=1078.90', taraf: 'KURAL', neden: 'Hesap günü takipten önce; motor o güne kadarki faizi hesaplıyor (1.000 × %24 × 120 / 365 = 78,90), referans girdiyi geçersiz sayıyor.' },
};

/** Senaryonun belirleyici bilgisi için ürün kaydında alan yok; motorun o bilgi olmadan verdiği sonuç sabit tutulur. */
export const BAGLANAMAYAN: Record<string, Pick<BilinenFark, 'motor' | 'neden'>> = {
  'AKDI-05': { motor: 'TRY 100000.00+0.00+19139.72=119139.72', neden: 'Vadeye kadar akdi, sonra kanuni temerrüt faizi tek kalemde yazılamıyor. Tür yasal, akdi oran çizelgede yazılınca vadeden önceki günlere de yasal oran uygulanıyor.' },
  'AKDI-08': { motor: 'TRY 100000.00+0.00+22438.35=122438.35', neden: 'Bileşik faiz istemi için alan yok; motor yalnız basit faiz hesaplar.' },
  'FAIZE_FAIZ-04': { motor: 'TRY 80000.00+0.00+11470.14=91470.14', neden: 'TBK 121 onayı ve dayanağı için alan yok; işlemiş akdi faize onaylı faiz (404,38 TL) hesaplanamıyor.' },
  'TTK_1530-04': { motor: 'TRY 48000.00+0.00+8823.45=56823.45', neden: 'TTK 1530 ödeme süresi / fatura alınma günü alanı yok; başlangıcın erken olduğu görülemiyor (nitelik uyarısı var).' },
  'TTK_1530-05': { motor: 'TRY 48000.00+0.00+6442.52=54442.52', neden: 'TTK 1530 koşullarının onayı için alan yok (nitelik uyarısı var).' },
  'DOVIZ-15': { motor: 'DUR INTEREST_UNRESOLVED,UNSUPPORTED_INTEREST_TYPE', neden: 'Sterlin için devlet bankası mevduat faizi türü yok (yalnız USD ve EUR).' },
  'ILAM_FERI-02': { motor: 'TRY 365000.00+73000.00+32277.00=470277.00', neden: 'İlamda yazılı faiz türü kaleme bağlı bir alan değil (ilam kaydında dosya düzeyinde duruyor ve motor okumuyor); vekâlet ücretine avans istemi denetlenemiyor.' },
  'ODEME-14': { motor: 'TRY 0.00+0.00+0.00=0.00 (fazla 7756.00)', neden: 'Ödeme kaydında teminat niteliği yok; teminat ödeme diye yazılırsa borçtan düşer.' },
};

export const SAYILAR = { KURUSU_KURUSUNA: 101, YALNIZ_YUVARLAMA: 10, DURMA_ESLESEN: 35, UYUSMAYAN: 37, BAGLANAMAYAN: 8 } as const;
