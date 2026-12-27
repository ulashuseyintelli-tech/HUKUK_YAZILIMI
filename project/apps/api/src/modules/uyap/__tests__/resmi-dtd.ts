/**
 * Yalnız test: UYAP'ın yayımladığı `exchange.dtd` (paket 11.12.2026; SHA-256 `UYAP_KOD_LISTESI_KAYNAGI.dtdSha256`) yapısının
 * birebir aktarımı ve küçük bir denetleyici. Resmî DTD belirsiz içerik modeli taşıdığı için libxml2 bazı öğelerin içini
 * denetlemeden "geçerli" der; burada çocuk sırası düzenli ifadeyle denetlenir.
 */
import { create } from 'xmlbuilder2';

/** Öğe → içerik modeli. */
export const DTD_OGELERI: Record<string, string> = {
  exchangeData: '((dosyalar,exchangeHeader?)|(exchangeHeader?,dosyalar))',
  exchangeHeader: 'EMPTY',
  dosyalar: '(dosya*)',
  dosya: '(cek|senet|taraf|VekilKisi|police|kontratKefil|digerAlacak|evrak|ref|ilam)*',
  evrak: '(#PCDATA|evrak)*',
  ref: 'EMPTY',
  alacakKalemi: '(taraf|ref|faiz)*',
  faiz: 'EMPTY',
  cek: '(alacakKalemi|taraf|ref)*',
  senet: '(alacakKalemi|taraf|ref)*',
  police: '(alacakKalemi|taraf|ref)*',
  kontrat: '(alacakKalemi|taraf|ref)*',
  kontratKefil: '(((kontrat|ref),(adres|ref)?)|((adres|ref)?,(kontrat|ref)))',
  digerAlacak: '(alacakKalemi|taraf|ref)*',
  adres: 'EMPTY',
  kisiTumBilgileri: 'EMPTY',
  kurum: 'EMPTY',
  kisiKurumBilgileri: '(((kurum|kisiTumBilgileri|ref),(adres|ref)?)|((adres|ref)?,(kurum|kisiTumBilgileri|ref)))',
  rolTur: 'EMPTY',
  iban: 'EMPTY',
  taraf: '(((kisiKurumBilgileri|ref),rolTur,iban?,ref*)|((kisiKurumBilgileri|ref),ref*,rolTur,iban?)|(ref*,(kisiKurumBilgileri|ref),rolTur,iban?)|(rolTur,iban?,(kisiKurumBilgileri|ref),ref*)|(rolTur,iban?,ref*,(kisiKurumBilgileri|ref))|(ref*,rolTur,iban?,(kisiKurumBilgileri|ref)))',
  VekilKisi: '((vekil,kisiTumBilgileri,adres?)|(vekil,adres?,kisiTumBilgileri)|(adres?,vekil,kisiTumBilgileri)|(adres?,kisiTumBilgileri,vekil)|(kisiTumBilgileri,adres?,vekil)|(kisiTumBilgileri,vekil,adres?))',
  vekil: 'EMPTY',
  ilam: '((paraylaOlculemeyenAlacak|alacakKalemi)*,teminat?,(paraylaOlculemeyenAlacak,alacakKalemi)*)',
  teminat: 'EMPTY',
  paraylaOlculemeyenAlacak: 'EMPTY',
};

/** Öğe → öznitelik → tür; sonda `!` zorunlu demektir. */
export const DTD_OZNITELIKLERI: Record<string, Record<string, string>> = {
  exchangeHeader: {
    versiyon: '(1.2)',
  },
  dosya: {
    id: 'ID', dosyaTipi: 'CDATA!', dosyaTuru: '(0)', takipTuru: '(0|1)', takipYolu: '(0|1|2|3|4|5)',
    takipSekli: '(0|1|2|3|4|5|6)',
    mahiyetKodu: '(1007|1036|1045|1107|1207|1307|1407|2007|2036|2045|3007|3036|3045|4007|4036|4045|5007|5036|5045|6007|6045|7007|8008|9009|9010|9011)',
    alacaklininTalepEttigiHak: 'CDATA', BK84MaddeUygulansin: '(E|H)', BSMV5Uygulansin: '(E|H)', BSMV15Uygulansin: '(E|H)',
    OzelIletisimVergisi: '(E|H)', KKDFUygulansin: '(E|H)', aciklama48e9: 'CDATA', dosyaBelirleyicisi: 'CDATA',
    rehinIpotek15Aciklama: 'CDATA',
  },
  evrak: {
    fileName: 'CDATA', mimeType: 'CDATA',
  },
  ref: {
    to: 'CDATA!', id: 'IDREF!',
  },
  alacakKalemi: {
    id: 'ID', alacakKalemKod: 'CDATA', alacakKalemAdi: 'CDATA', alacakKalemTutar: 'CDATA', alacakKalemIlkTutar: 'CDATA',
    alacakKalemTip: 'CDATA', tutarTur: 'CDATA', tutarAdi: 'CDATA', sabitTaksitTarihi: 'CDATA', dovizKurCevrimi: 'CDATA',
    akdiFaiz: 'CDATA', alacakKalemKodAciklama: 'CDATA', aciklama: 'CDATA', alacakKalemKodTuru: 'CDATA',
  },
  faiz: {
    id: 'ID', baslangicTarihi: 'CDATA', bitisTarihi: 'CDATA', faizOran: 'CDATA', faizTipKod: 'CDATA',
    faizTipKodAciklama: 'CDATA', faizTutar: 'CDATA', faizTutarTur: 'CDATA', faizTutarTurAdi: 'CDATA', faizSureTip: 'CDATA',
  },
  cek: {
    id: 'ID', islemlerBasladimi: '(E|H)', kocanNo: 'CDATA', seriNo: 'CDATA', kesideTarihi: 'CDATA', kesideYeri: 'CDATA',
    tutar: 'CDATA', tutarTur: 'CDATA', tutarTurAciklama: 'CDATA', odemeYeri: 'CDATA', ibrazTarihi: 'CDATA', bankaID: 'CDATA',
    bankaSubeKod: 'CDATA', bankaAdi: 'CDATA', bankaSubeAdi: 'CDATA', bankaSubeIl: 'CDATA', bankaSubeIlce: 'CDATA',
    bankaSubeAdres: 'CDATA',
  },
  senet: {
    id: 'ID', islemlerBasladimi: '(E|H)', tanzimTarihi: 'CDATA', belgeninTutari: 'CDATA', tutarTur: 'CDATA',
    tutarAdi: 'CDATA', olmasiGrknPulDegeri: 'CDATA', uzerindekiPulunDegeri: 'CDATA', odemeYeri: 'CDATA', tanzimYeri: 'CDATA',
    vadeTarihi: 'CDATA',
  },
  police: {
    id: 'ID', islemlerBasladimi: '(E|H)', kesideTarihi: 'CDATA', belgeninTutari: 'CDATA', tutarTur: 'CDATA',
    tutarAdi: 'CDATA', vadeTarihi: 'CDATA', odemeYeri: 'CDATA', kesideYeri: 'CDATA', olmasiGrknPulDegeri: 'CDATA',
    uzerindekiPulunDegeri: 'CDATA', lehtarAdSoyad: 'CDATA', kesideciAdSoyad: 'CDATA', odeyecekKisiAdSoyad: 'CDATA',
  },
  kontrat: {
    id: 'ID', sozlesmeSozluBelgeli: '(S|B)', belgeninTutari: 'CDATA', tutarTur: 'CDATA', gecerlilikBaslangicTarihi: 'CDATA',
    gecerlilikSonlanmaTarihi: 'CDATA', gecerliOlduguSure: 'CDATA', uzerindekiPulDegeri: 'CDATA',
    olmasiGerekenPulDegeri: 'CDATA', aciklama: 'CDATA', belgeIslemleriBaslatiliyormu: '(E|H)', hazirlanisTarihi: 'CDATA',
    tutarTurAciklama: 'CDATA', adresAciklama: 'CDATA',
  },
  kontratKefil: {
    id: 'ID',
  },
  digerAlacak: {
    id: 'ID', digerAlacakAciklama: 'CDATA', tarih: 'CDATA', tutar: 'CDATA', alacakNo: 'CDATA', tutarTur: 'CDATA',
    tutarAdi: 'CDATA',
  },
  adres: {
    id: 'ID', adresTuru: 'CDATA', adresTuruAciklama: 'CDATA', ilKodu: 'CDATA', il: 'CDATA', ilce: 'CDATA', ilceKodu: 'CDATA',
    postaKodu: 'CDATA', adres: 'CDATA', telefon: 'CDATA', cepTelefon: 'CDATA', fax: 'CDATA', elektronikPostaAdresi: 'CDATA',
  },
  kisiTumBilgileri: {
    id: 'ID', adi: 'CDATA', soyadi: 'CDATA', oncekiSoyadi: 'CDATA', babaAdi: 'CDATA', anaAdi: 'CDATA', dogumTarihi: 'CDATA',
    tcKimlikNo: 'CDATA', cinsiyeti: '(K|E)', dogumYeri: 'CDATA', nufusaKayitIlKodu: 'CDATA', nufusaKayitIlceKodu: 'CDATA',
    mahKoy: 'CDATA', ciltNo: 'CDATA', aileSiraNo: 'CDATA', siraNo: 'CDATA', cuzdanSeriNo: 'CDATA', cuzdanNo: 'CDATA',
    kayitNo: 'CDATA', verildigiTarih: 'CDATA', verildigiIlKodu: 'CDATA', verildigiIlceKodu: 'CDATA', verilisNedeni: 'CDATA',
    ybnNfsKayitliOldgYer: 'CDATA', verildigiIlAdi: 'CDATA', verildigiIlceAdi: 'CDATA', vergiNo: 'CDATA',
  },
  kurum: {
    id: 'ID', kurumAdi: 'CDATA', vergiNo: 'CDATA', vergiDairesi: 'CDATA', ticaretSicilNo: 'CDATA',
    ticaretSicilNoVerildigiYer: 'CDATA', kamuOzel: '(O|K)', sskIsyeriSicilNo: 'CDATA', harcDurumu: '(0|1)',
    mersisNo: 'CDATA',
  },
  kisiKurumBilgileri: {
    id: 'ID', ad: 'CDATA',
  },
  rolTur: {
    rolID: 'CDATA', Rol: 'CDATA',
  },
  iban: {
    no: 'CDATA',
  },
  taraf: {
    id: 'ID',
  },
  VekilKisi: {
    id: 'ID',
  },
  vekil: {
    id: 'ID', baroNo: 'CDATA', tbbNo: 'CDATA', avukatlikBuroAdi: 'CDATA', tcKimlikNo: 'CDATA', adi: 'CDATA', soyadi: 'CDATA',
    vergiNo: 'CDATA', vekilTipi: '(B|K|S)', bakanlikDosyaNo: 'CDATA', kapanmaNedeni: '(0|1|2)', kurumAvukatiMi: '(E|H)',
    sigortaliMi: '(E|H)', borcluVekiliMi: '(E|H)',
  },
  ilam: {
    id: 'ID', ilamTarihi: 'CDATA', ilamKararNoYil: 'CDATA', ilamKararSira: 'CDATA', tcKimlikNo: 'CDATA',
    ilamDosyaNoYil: 'CDATA', ilamDosyaSira: 'CDATA', ilamAciklama: 'CDATA', ilamiVerenMahkeme: 'CDATA',
    davaAcilisTarih: 'CDATA', kesifTarih: 'CDATA', kesinlesmeTarih: 'CDATA', ilamKurumTip: 'CDATA', ilamKurumAd: 'CDATA',
  },
  teminat: {
    id: 'ID', teminatTutar: 'CDATA', tutarTur: 'CDATA', ilamAciklama: 'CDATA', tahsilatMakbuzNo: 'CDATA',
    tahsilatMakbuzTarihi: 'CDATA', teminatNo: 'CDATA', teminatiVerenKurum: 'CDATA', teminatTipi: 'CDATA',
    teminatNedeni: 'CDATA',
  },
  paraylaOlculemeyenAlacak: {
    id: 'ID', aciklama: 'CDATA',
  },
};

interface Dugum {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly nodeValue: string | null;
  readonly childNodes: Iterable<Dugum>;
  readonly attributes?: Iterable<{ readonly name: string; readonly value: string }>;
}

const modelRegex = (model: string): RegExp =>
  new RegExp(`^${model.replace(/#PCDATA/g, '(?:)').replace(/\b([A-Za-z]\w*)\b/g, '(?:$1;)').replace(/,/g, '')}$`);

/** Resmî yapıya aykırılıklar; boş dizi uygun demektir. */
export function dtdAykiriliklari(xml: string): string[] {
  const hatalar: string[] = [];
  const kimlikler = new Set<string>();
  const baglar: string[] = [];
  const gez = (dugum: Dugum) => {
    const ad = dugum.nodeName;
    const model = DTD_OGELERI[ad];
    if (!model) { hatalar.push(`${ad}: tanımsız öğe`); return; }
    const tanimlar = DTD_OZNITELIKLERI[ad] ?? {};
    const degerler = new Map([...(dugum.attributes ?? [])].map((a) => [a.name, a.value] as const));
    for (const [oznitelik, deger] of degerler) {
      const tur = tanimlar[oznitelik]?.replace('!', '');
      if (!tur) hatalar.push(`${ad}/@${oznitelik}: tanımsız öznitelik`);
      else if (tur.startsWith('(') && !tur.slice(1, -1).split('|').includes(deger)) hatalar.push(`${ad}/@${oznitelik}="${deger}": izinli değer değil`);
      else if (tur === 'ID') {
        if (!/^[A-Za-z_:][\w.:-]*$/.test(deger)) hatalar.push(`${ad}/@${oznitelik}="${deger}": geçersiz kimlik`);
        if (kimlikler.has(deger)) hatalar.push(`${ad}/@${oznitelik}="${deger}": yinelenen kimlik`);
        kimlikler.add(deger);
      } else if (tur === 'IDREF') baglar.push(deger);
    }
    for (const [oznitelik, tur] of Object.entries(tanimlar)) {
      if (tur.endsWith('!') && !degerler.has(oznitelik)) hatalar.push(`${ad}/@${oznitelik}: zorunlu öznitelik yok`);
    }
    const cocuklar = [...dugum.childNodes].filter((c) => c.nodeType === 1);
    if ([...dugum.childNodes].some((c) => c.nodeType === 3 && c.nodeValue?.trim()) && !model.includes('#PCDATA')) hatalar.push(`${ad}: metin içeremez`);
    const sira = cocuklar.map((c) => `${c.nodeName};`).join('');
    if (model === 'EMPTY' ? sira !== '' : model !== 'ANY' && !modelRegex(model).test(sira)) hatalar.push(`${ad}: çocuk sırası uygun değil (${sira || 'boş'})`);
    cocuklar.forEach(gez);
  };
  gez(create(xml).root().node as unknown as Dugum);
  for (const bag of baglar) if (!kimlikler.has(bag)) hatalar.push(`ref/@id="${bag}": böyle bir öğe yok`);
  return hatalar;
}
