import { create } from 'xmlbuilder2';
import { UYAP_FAIZ_KODLARI, UYAP_KALEM_KODLARI, type UyapFaizKodu, type UyapKalemKoduNo } from '../../config/uyap-resmi-kod-listesi';
import type { UyapParaKodu, UyapRol, UyapTakipKodlari } from './uyap-kod-eslemesi';

/**
 * Yalnız İÇ DOĞRULAMA verisi: dosya kaydımızın UYAP'ın yayımladığı yapıya (exchange.dtd, 11.12.2026) sığıp sığmadığını
 * testler ölçer. Hiçbir uçtan verilmez ve UYAP'a yüklenemez: anlamı açıklanmayan iki zorunlu değer (`dosyaTipi`, `ref/@to`)
 * `BILINMIYOR` yazılır, bilinmeyen her değer yazılmaz ve `eksikler` listesinde söylenir.
 */
const BILINMIYOR = 'BILINMIYOR';

export interface UyapCheckAdres {
  il?: string;
  ilce?: string;
  postaKodu?: string;
  adres: string;
}

export interface UyapCheckTaraf {
  rol: UyapRol | null;
  /** 1 gerçek kişi, 2 kurum */
  kisiKurumTipi: '1' | '2';
  kisi?: { tcKimlikNo?: string; ad: string; soyad: string; babaAdi?: string; anaAdi?: string; dogumTarihi?: string; dogumYeri?: string };
  kurum?: { vergiNo?: string; mersisNo?: string; unvan: string; ticariSicilNo?: string };
  adres?: UyapCheckAdres;
  iban?: string;
  telefon?: string;
  eposta?: string;
}

export interface UyapCheckVekil {
  ad: string;
  soyad: string;
  tcKimlikNo?: string;
  baroNo?: string;
  adres?: UyapCheckAdres;
  telefon?: string;
  faks?: string;
  eposta?: string;
}

export interface UyapCheckFaiz {
  faizTipKod: UyapFaizKodu;
  /** Gün: YYYY-AA-GG */
  baslangicTarihi: string;
  bitisTarihi?: string;
}

export interface UyapCheckKalem {
  aciklama: string;
  tutar: number;
  kalemKodu: UyapKalemKoduNo | null;
  paraKodu: UyapParaKodu | null;
  belgeId?: string;
  faiz?: UyapCheckFaiz;
}

export interface UyapCheckBelge {
  belgeId: string;
  tur: 'cek' | 'senet' | 'police';
  seriNo?: string;
  tutar: number;
  paraKodu: UyapParaKodu | null;
  duzenlemeTarihi?: string;
  vadeTarihi?: string;
  ibrazTarihi?: string;
  bankaAdi?: string;
  subeAdi?: string;
}

export interface UyapCheckIlam {
  mahkemeAdi: string;
  esasNo: string;
  kararNo: string;
  kararTarihi?: string;
  kesinlesmeTarihi?: string;
  ozet?: string;
}

export interface UyapCheckData {
  takip: UyapTakipKodlari | null;
  taraflar: UyapCheckTaraf[];
  vekiller: UyapCheckVekil[];
  belgeler: UyapCheckBelge[];
  alacakKalemleri: UyapCheckKalem[];
  ilam?: UyapCheckIlam;
  /** Yazılamayan bilgiler; avukatın anlayacağı düz metin. */
  eksikler: string[];
}

/** Boş değer öznitelik olarak yazılmaz. */
const dolu = (values: Record<string, string | undefined | null>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1])));

/** YYYY-AA-GG → GG/AA/YYYY (UYAP örneklerindeki yazım; paket tarih biçimini ayrıca açıklamaz). */
const gun = (day?: string): string | undefined => day?.split('-').reverse().join('/');

/** "2025/12" biçimindeki esas / karar numarası; başka biçim parçalanmaz. */
const yilSira = (value: string): [string, string] | null => {
  const match = /^(\d{4})\/(\d+)$/.exec(value.trim());
  return match ? [match[1], match[2]] : null;
};

const adresAttrs = (adres: UyapCheckAdres | undefined, contact: { telefon?: string; faks?: string; eposta?: string }) => {
  const attrs = dolu({
    il: adres?.il, ilce: adres?.ilce, postaKodu: adres?.postaKodu, adres: adres?.adres,
    telefon: contact.telefon, fax: contact.faks, elektronikPostaAdresi: contact.eposta,
  });
  return Object.keys(attrs).length > 0 ? attrs : null;
};

type Dugum = { ele(name: string, attrs?: Record<string, string>): Dugum };

/// <remarks>
/// Çağrıldığı yerler:
///  - UyapXmlService.buildInternalCheckXml() (yalnız testler)
/// </remarks>
export function buildInternalCheckXml(data: UyapCheckData): { xml: string; eksikler: string[] } {
  const eksikler = [...data.eksikler, 'dosya tipi: UYAP açıklamıyor', 'kalem ile taraf bağının türü: UYAP açıklamıyor'];
  const root = create({ version: '1.0', encoding: 'UTF-8' }).ele('exchangeData');
  root.ele('exchangeHeader', { versiyon: '1.2' });
  const dosya = root.ele('dosyalar').ele('dosya', { id: 'dosya-1', dosyaTipi: BILINMIYOR, ...data.takip }) as unknown as Dugum;

  const tarafIds: string[] = [];
  data.taraflar.forEach((taraf, index) => {
    // Rolü bilinmeyen taraf başka rolle yazılmaz; resmî yapı da rolsüz tarafı kabul etmez.
    if (!taraf.rol) return;
    const id = `taraf-${index + 1}`;
    tarafIds.push(id);
    const el = dosya.ele('taraf', { id });
    const bilgi = el.ele('kisiKurumBilgileri');
    const { kisi, kurum } = taraf;
    if (kisi) {
      bilgi.ele('kisiTumBilgileri', dolu({
        adi: kisi.ad, soyadi: kisi.soyad, tcKimlikNo: kisi.tcKimlikNo, babaAdi: kisi.babaAdi, anaAdi: kisi.anaAdi,
        dogumTarihi: gun(kisi.dogumTarihi), dogumYeri: kisi.dogumYeri,
      }));
    } else {
      bilgi.ele('kurum', dolu({ kurumAdi: kurum?.unvan, vergiNo: kurum?.vergiNo, mersisNo: kurum?.mersisNo, ticaretSicilNo: kurum?.ticariSicilNo }));
    }
    const adres = adresAttrs(taraf.adres, taraf);
    if (adres) bilgi.ele('adres', adres);
    el.ele('rolTur', { rolID: taraf.rol.no, Rol: taraf.rol.ad });
    if (taraf.iban) el.ele('iban', { no: taraf.iban });
  });

  data.vekiller.forEach((vekil, index) => {
    const el = dosya.ele('VekilKisi', { id: `vekil-${index + 1}` });
    el.ele('vekil', dolu({ adi: vekil.ad, soyadi: vekil.soyad, tcKimlikNo: vekil.tcKimlikNo, baroNo: vekil.baroNo }));
    el.ele('kisiTumBilgileri', dolu({ adi: vekil.ad, soyadi: vekil.soyad, tcKimlikNo: vekil.tcKimlikNo }));
    const adres = adresAttrs(vekil.adres, vekil);
    if (adres) el.ele('adres', adres);
  });
  if (data.vekiller.length > 0) eksikler.push('vekilin hangi tarafın vekili olduğu: UYAP yapısında yeri açıklanmamış');

  const belgeEls = new Map<string, Dugum>();
  data.belgeler.forEach((belge, index) => {
    const ortak = { tutarTur: belge.paraKodu, vadeTarihi: undefined as string | undefined };
    const attrs =
      belge.tur === 'cek'
        ? dolu({
            seriNo: belge.seriNo, tutar: belge.tutar.toFixed(2), tutarTur: ortak.tutarTur, kesideTarihi: gun(belge.duzenlemeTarihi),
            ibrazTarihi: gun(belge.ibrazTarihi), bankaAdi: belge.bankaAdi, bankaSubeAdi: belge.subeAdi,
          })
        : dolu({
            belgeninTutari: belge.tutar.toFixed(2), tutarTur: ortak.tutarTur, vadeTarihi: gun(belge.vadeTarihi),
            [belge.tur === 'senet' ? 'tanzimTarihi' : 'kesideTarihi']: gun(belge.duzenlemeTarihi),
          });
    belgeEls.set(belge.belgeId, dosya.ele(belge.tur, { id: `belge-${index + 1}`, ...attrs }));
  });

  let ilamEl: Dugum | null = null;
  if (data.ilam) {
    const [esas, karar] = [yilSira(data.ilam.esasNo), yilSira(data.ilam.kararNo)];
    if (!esas) eksikler.push('ilamın esas numarası "yıl/sıra" biçiminde değil');
    if (!karar) eksikler.push('ilamın karar numarası "yıl/sıra" biçiminde değil');
    ilamEl = dosya.ele('ilam', {
      id: 'ilam-1',
      ...dolu({
        ilamTarihi: gun(data.ilam.kararTarihi), kesinlesmeTarih: gun(data.ilam.kesinlesmeTarihi), ilamiVerenMahkeme: data.ilam.mahkemeAdi,
        ilamAciklama: data.ilam.ozet, ilamDosyaNoYil: esas?.[0], ilamDosyaSira: esas?.[1], ilamKararNoYil: karar?.[0], ilamKararSira: karar?.[1],
      }),
    });
  }

  let diger: Dugum | null = null;
  data.alacakKalemleri.forEach((kalem, index) => {
    const ust = (kalem.belgeId ? belgeEls.get(kalem.belgeId) : undefined) ?? ilamEl ?? (diger ??= dosya.ele('digerAlacak', { id: 'diger-1' }));
    const tanim = kalem.kalemKodu ? UYAP_KALEM_KODLARI[kalem.kalemKodu] : null;
    const el = ust.ele('alacakKalemi', {
      id: `kalem-${index + 1}`,
      ...dolu({
        alacakKalemKod: kalem.kalemKodu, alacakKalemAdi: tanim?.ad, alacakKalemKodTuru: tanim?.tur, alacakKalemTip: tanim?.tip,
        alacakKalemTutar: kalem.tutar.toFixed(2), tutarTur: kalem.paraKodu, aciklama: kalem.aciklama,
      }),
    });
    for (const id of tarafIds) el.ele('ref', { to: BILINMIYOR, id });
    if (kalem.faiz) {
      const { faizTipKod, baslangicTarihi, bitisTarihi } = kalem.faiz;
      eksikler.push(`"${kalem.aciklama}": faiz süresinin birimi: UYAP açıklamıyor`);
      el.ele('faiz', dolu({ baslangicTarihi: gun(baslangicTarihi), bitisTarihi: gun(bitisTarihi), faizTipKod, faizTipKodAciklama: UYAP_FAIZ_KODLARI[faizTipKod] }));
    }
  });
  if (diger) eksikler.push('belgeye bağlı olmayan kalemlerin UYAP yapısındaki yeri: UYAP açıklamıyor');

  return { xml: root.end({ prettyPrint: true }), eksikler: [...new Set(eksikler)] };
}
