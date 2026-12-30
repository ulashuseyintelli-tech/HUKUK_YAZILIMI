import { ClaimItemType } from '@prisma/client';
import { UYAP_FAIZ_KODLARI, UYAP_KALEM_KODLARI, UYAP_PARA_KODLARI, UYAP_RESMI_MAHIYET_LISTESI } from '../../../config/uyap-resmi-kod-listesi';
import { resolveProceedingSelection } from '../../template-engine/template-case-classification';
import { UYAP_FILE_NOT_AVAILABLE_MESSAGE } from '../uyap-file-gate';
import { buildInternalCheckXml, type UyapCheckData } from '../uyap-internal-check-xml';
import { UYAP_ALACAKLI_ROLU, uyapBorcluRolu, uyapKalemKodu, uyapParaKodu, uyapTakipKodlari } from '../uyap-kod-eslemesi';
import { DTD_OGELERI, DTD_OZNITELIKLERI, dtdAykiriliklari } from './resmi-dtd';

/** UYAP'ın 11.12.2026 tarihli paketindeki yapı ve kod listeleri. Bütün değerler sentetiktir. */
const borclu = uyapBorcluRolu('ASIL_BORCLU');
const adres = { il: 'Ankara', ilce: 'Çankaya', postaKodu: '06000', adres: 'Örnek Cad. No: 1' };
const veri = (over: Partial<UyapCheckData> = {}): UyapCheckData => ({
  takip: { takipTuru: '1', takipYolu: '3', takipSekli: '0' },
  taraflar: [
    { rol: UYAP_ALACAKLI_ROLU, kisiKurumTipi: '2', kurum: { unvan: 'Örnek A.Ş.', vergiNo: '1111111111', mersisNo: '0111111111100011' }, adres, iban: 'TR000000000000000000000000' },
    { rol: borclu.ok ? borclu.kod : null, kisiKurumTipi: '1', kisi: { ad: 'Örnek', soyad: 'Borçlu', tcKimlikNo: '10000000146', dogumTarihi: '1980-05-01' }, adres },
  ],
  vekiller: [{ ad: 'Örnek', soyad: 'Vekil', baroNo: '1', adres, telefon: '0', eposta: 'v@example.test' }],
  belgeler: [
    { belgeId: 'c1', tur: 'cek', seriNo: 'A1', tutar: 100, paraKodu: 'PRBRMTL', duzenlemeTarihi: '2026-01-01', ibrazTarihi: '2026-01-05', bankaAdi: 'Örnek Banka', subeAdi: 'Merkez' },
    { belgeId: 's1', tur: 'senet', tutar: 50, paraKodu: 'PRBRMTL', duzenlemeTarihi: '2026-01-01', vadeTarihi: '2026-02-01' },
    { belgeId: 'p1', tur: 'police', tutar: 25, paraKodu: 'PRBRMTL', duzenlemeTarihi: '2026-01-01', vadeTarihi: '2026-02-01' },
  ],
  alacakKalemleri: [
    { aciklama: 'Çek bedeli', tutar: 100, kalemKodu: '7168', paraKodu: 'PRBRMTL', belgeId: 'c1', faiz: { faizTipKod: 'FAIZT00007', baslangicTarihi: '2026-01-05', bitisTarihi: '2026-06-30' } },
    { aciklama: 'Senet bedeli', tutar: 50, kalemKodu: '7168', paraKodu: 'PRBRMTL', belgeId: 's1', faiz: { faizTipKod: 'FAIZT00002', baslangicTarihi: '2026-02-01' } },
    { aciklama: 'İşlemiş faiz', tutar: 3.5, kalemKodu: null, paraKodu: 'PRBRMTL' },
  ],
  eksikler: [],
  ...over,
});

describe('resmî kod listeleri', () => {
  it('39 faiz, 26 mahiyet, 65 alacak kalemi', () => {
    expect([UYAP_FAIZ_KODLARI, UYAP_RESMI_MAHIYET_LISTESI, UYAP_KALEM_KODLARI].map((list) => Object.keys(list).length)).toEqual([39, 26, 65]);
  });

  it('mahiyet listesi, resmî yapının izin verdiği kodlarla aynıdır', () => {
    expect(DTD_OZNITELIKLERI.dosya.mahiyetKodu.slice(1, -1).split('|').sort()).toEqual(Object.keys(UYAP_RESMI_MAHIYET_LISTESI).sort());
  });
});

describe('kod eşlemesi', () => {
  it.each([
    ['PRINCIPAL', '7168', '7172'], ['FEE', '8733', '8732'], ['EXPENSE', '9728', null], ['CHECK_PENALTY', '7176', null],
    ['TAX_BSMV', '7177', '7178'], ['TAX_KDV', '7180', '7181'], ['TAX_KKDF', '7179', null],
  ] as const)('%s: ilamsız %s, ilamlı %s', (type, ilamsiz, ilamli) => {
    expect(uyapKalemKodu(type, false)).toEqual({ ok: true, kod: ilamsiz });
    expect(uyapKalemKodu(type, true)).toEqual(ilamli ? { ok: true, kod: ilamli } : { ok: false, neden: expect.any(String) });
  });

  it.each(['INTEREST', 'PRE_INTEREST', 'POST_INTEREST', 'ATTORNEY_FEE', 'YARGILAMA_GIDERI', 'PENALTY', 'CONTRACTUAL_PENALTY', 'OTHER'] as const)(
    '%s: kod yazılmaz, neden söylenir',
    (type) => {
      for (const ilamli of [true, false]) expect(uyapKalemKodu(type, ilamli)).toEqual({ ok: false, neden: expect.stringMatching(/\S/) });
    },
  );

  it.each([['PRINCIPAL', 'KIRA'], ['PRINCIPAL', 'AIDAT'], ['PRINCIPAL', 'PRIM'], ['EXPENSE', 'KOMISYON']] as const)('%s kaleminin kaynağı %s ise genel kod yazılmaz, neden söylenir', (type, kaynak) => {
    for (const ilamli of [true, false]) expect(uyapKalemKodu(type, ilamli, kaynak)).toEqual({ ok: false, neden: expect.stringMatching(/\S/) });
    expect(uyapKalemKodu(type, false, 'PRINCIPAL')).toEqual(uyapKalemKodu(type, false));
  });

  it('verilen her kalem kodu resmî listededir ve takibin türüne uyar', () => {
    for (const type of Object.values(ClaimItemType)) {
      for (const ilamli of [true, false]) {
        const sonuc = uyapKalemKodu(type, ilamli);
        if (sonuc.ok) expect(UYAP_KALEM_KODLARI[sonuc.kod]).toBeDefined();
      }
    }
  });

  it('para: TRY, USD, EUR, CHF; GBP ve bilinmeyen Türk lirası sayılmaz', () => {
    expect(Object.keys(UYAP_PARA_KODLARI).map((c) => uyapParaKodu(c))).toEqual(['PRBRMTL', 'PRBRMUSD', 'PRBRMEUR', 'PRBRMCHF'].map((k) => ({ ok: true, kod: k })));
    for (const c of ['GBP', 'XXX', '', null, undefined]) expect(uyapParaKodu(c).ok).toBe(false);
  });

  it('takip yolu seçilmemiş ya da kodu doğrulanmamışsa genel haciz varsayılmaz', () => {
    expect(uyapTakipKodlari(resolveProceedingSelection({ proceedingType: 'GENERAL_EXECUTION' } as never, []))).toEqual({ ok: true, kod: { takipTuru: '1', takipYolu: '0', takipSekli: '0' } });
    for (const source of [{}, { proceedingType: 'BANKRUPTCY' }, { proceedingType: 'EVICTION' }]) {
      expect(uyapTakipKodlari(resolveProceedingSelection(source as never, []))).toEqual({ ok: false, neden: expect.any(String) });
    }
  });
});

describe('iç doğrulama verisi resmî yapıya uyar', () => {
  it.each([
    ['çek, senet, poliçe ve belgesiz kalem', veri()],
    ['ilam', veri({ takip: null, belgeler: [], ilam: { mahkemeAdi: 'Örnek Mahkemesi', esasNo: '2025/12', kararNo: '2026/3', kararTarihi: '2026-01-01' } })],
    ['adresi, vekili ve faizi olmayan dosya', veri({ vekiller: [], belgeler: [], taraflar: veri().taraflar.map((t) => ({ ...t, adres: undefined, iban: undefined })), alacakKalemleri: [{ aciklama: 'Alacak', tutar: 1, kalemKodu: '7168', paraKodu: 'PRBRMTL' }] })],
    ['rolü bilinmeyen borçlu', veri({ taraflar: veri().taraflar.map((t, i) => (i === 1 ? { ...t, rol: null } : t)) })],
  ])('%s', (_ad, data) => {
    expect(dtdAykiriliklari(buildInternalCheckXml(data).xml)).toEqual([]);
  });

  it('kalem kendi belgesinin altındadır; süresi sınırlı faiz süresiz yazılmaz', () => {
    const { xml } = buildInternalCheckXml(veri());
    expect(xml).toMatch(/<cek [^>]*>\s*<alacakKalemi id="kalem-1"/);
    expect(xml).toContain('baslangicTarihi="05/01/2026" bitisTarihi="30/06/2026" faizTipKod="FAIZT00007"');
    expect(xml).toMatch(/<digerAlacak [^>]*>\s*<alacakKalemi id="kalem-3"/);
    expect(xml).not.toContain('faizOran=');
  });

  it('bilinmeyen değer uydurulmaz: yazılmayan her bilgi eksik listesindedir', () => {
    const { xml, eksikler } = buildInternalCheckXml(veri({ ilam: { mahkemeAdi: 'Örnek', esasNo: '2025-12', kararNo: 'yok' } }));
    expect(xml).toContain('dosyaTipi="BILINMIYOR"');
    expect(xml).not.toMatch(/mahiyetKodu|faizSureTip|dovizKurCevrimi|akdiFaiz|cinsiyeti|ilamDosyaNoYil|ilamKararNoYil/);
    expect(eksikler.join('\n')).toMatch(/dosya tipi[\s\S]*esas numarası[\s\S]*karar numarası/);
    expect(eksikler.join('\n')).toContain('faiz süresinin birimi');
  });
});

describe('denetleyici gerçekten ayırt eder', () => {
  const ornek = buildInternalCheckXml(veri()).xml;
  it.each<[string, string, RegExp]>([
    ['rolü yazılmamış taraf', ornek.replace(/<rolTur [^>]*\/>/, ''), /taraf: çocuk sırası/],
    ['listede olmayan mahiyet', ornek.replace('dosyaTipi=', 'mahiyetKodu="1507" dosyaTipi='), /mahiyetKodu="1507"/],
    ['listede olmayan takip şekli', ornek.replace('takipSekli="0"', 'takipSekli="7"'), /takipSekli="7"/],
    ['yanlış adlı BSMV alanı', ornek.replace('dosyaTipi=', 'BSMVUygulansin="E" dosyaTipi='), /BSMVUygulansin: tanımsız/],
    ['rakamla başlayan kimlik', ornek.replace('id="dosya-1"', 'id="1"'), /geçersiz kimlik/],
    ['olmayan tarafa bağ', ornek.replace(/<ref to="BILINMIYOR" id="taraf-2"/, '<ref to="BILINMIYOR" id="taraf-9"'), /taraf-9/],
    ['dosya altında doğrudan kalem', ornek.replace(/<digerAlacak [^>]*>/, '').replace('</digerAlacak>', ''), /dosya: çocuk sırası/],
    ['ilam altında bağ', ornek.replace('</dosya>', '<ilam><ref to="x" id="taraf-1"/></ilam></dosya>'), /ilam: çocuk sırası/],
    ['teminattan sonra tek kalem', ornek.replace('</dosya>', '<ilam><teminat/><alacakKalemi/></ilam></dosya>'), /ilam: çocuk sırası/],
    ['zorunlu dosya tipi yok', ornek.replace(/ dosyaTipi="[^"]*"/, ''), /dosyaTipi: zorunlu/],
    ['eski yerel biçim', '<IcraTakip><Dosya/></IcraTakip>', /IcraTakip: tanımsız/],
  ])('%s', (_ad, xml, beklenen) => {
    expect(dtdAykiriliklari(xml).join('\n')).toMatch(beklenen);
  });

  it('yapı aktarımı eksiksizdir: modelde geçen her öğe tanımlıdır', () => {
    for (const model of Object.values(DTD_OGELERI)) {
      for (const name of model.replace(/#PCDATA|EMPTY/g, '').match(/[A-Za-z]\w*/g) ?? []) expect(DTD_OGELERI[name]).toBeDefined();
    }
  });
});

it('kapı iletisi düz Türkçedir ve ne yapılacağını söyler', () => {
  expect(UYAP_FILE_NOT_AVAILABLE_MESSAGE).toContain("UYAP'a elle girebilirsiniz");
  expect(UYAP_FILE_NOT_AVAILABLE_MESSAGE).not.toMatch(/DTD|XML|dosyaTipi|faizSureTip|null|FAIZT/);
});
