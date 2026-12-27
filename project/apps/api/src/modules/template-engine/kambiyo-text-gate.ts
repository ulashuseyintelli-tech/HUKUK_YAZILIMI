import { BadRequestException } from '@nestjs/common';

/** Çek / senet takip talebinin METİN biçimi şablondaki sabit cümleyi basar; cümle kayıtlı alacakla çelişiyorsa metin üretilmez. SAF. */

export const CHECK_PENALTY_MISSING_CODE = 'CEK_TAZMINATI_KALEMI_YOK';
export const CHECK_PENALTY_MISSING_MESSAGE =
  'Dosyada çek tazminatı kalemi yok; metin biçimi ise tutarını yazmadan çek tazminatı istiyor. Belge üretilmedi. Tazminat istenecekse alacak kalemi olarak ekleyin; istenmeyecekse takip talebini PDF ya da Word olarak alın (o biçimler yalnız kayıtlı kalemleri ister).';

/** Tazminat kalemi tutarıyla toplamın içindedir: sabit cümle onu ikinci kez istemez. */
export const hasCheckPenaltyItem = (items: ReadonlyArray<{ readonly type: string }>): boolean => items.some((item) => item.type === 'CHECK_PENALTY');
export const withoutFixedCheckPenalty = (text: string): string => text.replace(/icra gideri, vek\.ücr\., %10 çek tazminatı ve/g, 'icra gideri, vek.ücr. ve');

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (dosyadan üretilen çek takip talebinin metin biçimi)
/// </remarks>
export function assertCheckPenaltyRecorded(items: ReadonlyArray<{ readonly type: string }>): void {
  if (!hasCheckPenaltyItem(items)) throw new BadRequestException({ code: CHECK_PENALTY_MISSING_CODE, message: CHECK_PENALTY_MISSING_MESSAGE });
}
