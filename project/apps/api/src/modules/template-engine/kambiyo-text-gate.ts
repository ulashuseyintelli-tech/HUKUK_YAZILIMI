import { BadRequestException } from '@nestjs/common';
import { EXPECTED_LEGACY_MIRROR } from '../uyap/numeric-interest-projection.adapter';
import { CLIENT_PENALTY_TYPES } from './template-case-classification';

/** Çek / senet takip talebinin METİN biçimi şablondaki sabit cümleyi basar; cümle kayıtlı alacakla çelişiyorsa metin üretilmez. SAF. */

export const CHECK_PENALTY_MISSING_CODE = 'CEK_TAZMINATI_KALEMI_YOK';
export const CHECK_PENALTY_MISSING_MESSAGE =
  'Dosyada çek tazminatı kalemi yok; metin biçimi ise tutarını yazmadan çek tazminatı istiyor. Belge üretilmedi. Tazminat istenecekse alacak kalemi olarak ekleyin; istenmeyecekse takip talebini PDF ya da Word olarak alın (o biçimler yalnız kayıtlı kalemleri ister).';
/** Tazminat genel "Tazminat" türüyle kayıtlıysa yeni kalem açmak onu ikinci kez istetir. */
const OTHER_PENALTY_NOTE = ' Dosyada "Tazminat" türünde bir kalem var; bu çek tazminatıysa ikinci bir kalem eklemeyin, takip talebini PDF ya da Word olarak alın.';

/** Tazminat kalemi tutarıyla toplamın içindedir: sabit cümle onu ikinci kez istemez. Taslak kalemi eski tür adıyla gelebilir. */
export const hasCheckPenaltyItem = (items: ReadonlyArray<{ readonly type: string }>): boolean => items.some((item) => CLIENT_PENALTY_TYPES.has(String(item.type).toUpperCase()));
export const withoutFixedCheckPenalty = (text: string): string => text.replace(/icra gideri, vek\.ücr\., %10 çek tazminatı ve/g, 'icra gideri, vek.ücr. ve');

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (dosyadan üretilen çek takip talebinin metin biçimi), withDraftInterest() (dosyasız taslağın metni)
/// </remarks>
export function assertCheckPenaltyRecorded(items: ReadonlyArray<{ readonly type: string }>): void {
  if (!hasCheckPenaltyItem(items)) throw new BadRequestException({ code: CHECK_PENALTY_MISSING_CODE, message: CHECK_PENALTY_MISSING_MESSAGE + (items.some((item) => item.type === 'PENALTY') ? OTHER_PENALTY_NOTE : '') });
}

export const KAMBIYO_INTEREST_CONFLICT_CODE = 'KAMBIYO_FAIZ_METNI_CELISIYOR';
export const KAMBIYO_INTEREST_CONFLICT_MESSAGE =
  'Çek / senet takip talebinin metin biçimi faizi sabit sözle "ticari faiz" olarak ve senette vade, çekte takip tarihinden ister. Dosyada kayıtlı faiz türü ya da başlangıç günü bundan farklı; belge yanlış faiz isteyeceği için üretilmedi. Alacak kalemindeki faiz türünü ve başlangıcını kontrol edin ya da kayıtlı faizi yazan PDF / Word biçimini alın.';

/** Metindeki sabit faiz sözü, kayıtlı faiz türü ve başlangıç gününe uyuyor mu. Başlangıcı yazılmamış kalemde takip tarihi esastır (PDF ile aynı). */
export function kambiyoInterestTextConflicts(input: {
  readonly kind: 'KAMBIYO_CEK' | 'KAMBIYO_SENET';
  readonly type: string;
  readonly filingDay: string | null;
  readonly maturityDays: ReadonlyArray<string | null | undefined>;
  /** Faiz isteyen kalemler. */
  readonly items: ReadonlyArray<{ readonly interestType?: string | null; readonly interestTypeCode?: string | null; readonly startDay: string | null }>;
}): boolean {
  // Tür yalnız ayrıntılı kodla yazılmış olabilir; UYAP karşılaştırması da aynı eşlemeyi okur
  const types = input.items.map((item) => item.interestType || EXPECTED_LEGACY_MIRROR[item.interestTypeCode as keyof typeof EXPECTED_LEGACY_MIRROR] || item.interestTypeCode);
  const written = input.kind === 'KAMBIYO_CEK' ? [input.filingDay] : input.maturityDays;
  const recorded = input.items.length > 0 ? input.items.map((item) => item.startDay ?? input.filingDay) : [input.filingDay];
  return (
    input.type !== 'TICARI' || types.some((type) => Boolean(type) && type !== 'TICARI') ||
    written.length === 0 || written.some((day) => !day || recorded.some((other) => other !== day))
  );
}

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (dosyadan üretilen çek / senet takip talebinin metin biçimi, faiz isteniyorsa)
/// </remarks>
export function assertKambiyoInterestText(input: Parameters<typeof kambiyoInterestTextConflicts>[0]): void {
  if (kambiyoInterestTextConflicts(input)) throw kambiyoInterestConflictError();
}

export function kambiyoInterestConflictError(): BadRequestException {
  return new BadRequestException({ code: KAMBIYO_INTEREST_CONFLICT_CODE, message: KAMBIYO_INTEREST_CONFLICT_MESSAGE });
}
