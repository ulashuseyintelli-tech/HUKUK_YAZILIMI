/**
 * Elle girilen çek / senet kaydı kapalıyken (`FEATURE_FLAGS.MANUAL_CASE_INSTRUMENTS`) kalem dosyaya yalnız alacak olarak yazılır: evrakın
 * kimlik bilgileri gönderilen istekte yer almaz (`buildClaimDocumentFields` çek ve senette boş döner). Hangi dolu alanların
 * kaydedilmeyeceği burada söylenir; hiçbir alan kaydedilmez, gönderilen istek değişmez.
 */
const CEK_FIELDS: [string, string][] = [
  ['cekSeriNo', 'çek seri no'], ['bankaVeSube', 'banka ve şube'], ['hesapNo', 'hesap no'], ['duzenlemeYeri', 'düzenleme yeri'],
  ['ibrazTarihi', 'ibraz günü'], ['ibrazDayanagi', 'ibraz gününün dayanağı'], ['karsiliksiz', 'karşılıksız işareti'],
  ['karsiliksizTarihi', 'karşılıksız tarihi'], ['cekiImzalayanlar', 'çeki imzalayanlar'],
];
const SENET_FIELDS: [string, string][] = [['senetNo', 'senet no'], ['duzenlemeYeri', 'düzenleme yeri'], ['duzenlemeTarihi', 'düzenleme tarihi']];

interface InstrumentItem { kalemTuru?: string; cekBilgileri?: object | null; senetBilgileri?: object | null }

const filled = (source: object | null | undefined, fields: [string, string][]): string[] =>
  fields.filter(([key]) => String((source as Record<string, unknown> | null | undefined)?.[key] || '').trim() !== '').map(([, label]) => label);

/**
 * Kaydedilmeyecek dolu alanların uyarısı; böyle bir alan yoksa null.
 * <remarks>Çağrıldığı yerler: dosya açma sihirbazının son adımı ("Takibi Oluştur" düğmesinin üstü)</remarks>
 */
export function unsavedInstrumentNotice(items: readonly (InstrumentItem | null | undefined)[], manualInstrumentsEnabled: boolean): string | null {
  if (manualInstrumentsEnabled) return null;
  const of = (kind: string) => items.filter((item) => item?.kalemTuru === kind);
  const cek = [...new Set(of('CEK').flatMap((item) => filled(item?.cekBilgileri, CEK_FIELDS)))];
  const senet = [...new Set(of('SENET').flatMap((item) => filled(item?.senetBilgileri, SENET_FIELDS)))];
  if (!cek.length && !senet.length) return null;
  const parts = [cek.length ? `çekte ${cek.join(', ')}` : '', senet.length ? `senette ${senet.join(', ')}` : ''].filter(Boolean);
  return `Girdiğiniz şu bilgiler dosyaya KAYDEDİLMEYECEK: ${parts.join('; ')}. Kalem yalnız tutarı, vadesi ve faiz bilgisiyle yazılır. `
    + (cek.includes('ibraz günü') ? 'İbraz günü, faiz işletilen kalemde yalnız faiz başlangıcı olarak kullanılır. ' : '')
    + 'Bu bilgileri ayrıca not edin.';
}
