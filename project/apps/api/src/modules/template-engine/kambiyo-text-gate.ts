import { BadRequestException } from '@nestjs/common';
import { CLIENT_PENALTY_TYPES } from './template-case-classification';

/**
 * Çek takip talebinin METİN biçimi şablondaki sabit çek tazminatı sözünü basar; dosyada tazminat kalemi yoksa metin üretilmez. SAF.
 * Faiz sabit değildir: türü ve başlangıcı kayıttan yazılır (template-interest-info.ts).
 */

export const CHECK_PENALTY_MISSING_CODE = 'CEK_TAZMINATI_KALEMI_YOK';
export const CHECK_PENALTY_MISSING_MESSAGE =
  'Dosyada çek tazminatı kalemi yok; metin biçimi ise tutarını yazmadan çek tazminatı istiyor. Belge üretilmedi. Tazminat istenecekse alacak kalemi olarak ekleyin; istenmeyecekse takip talebini PDF ya da Word olarak alın (o biçimler yalnız kayıtlı kalemleri ister).';
/** Tazminat genel "Tazminat" türüyle kayıtlıysa yeni kalem açmak onu ikinci kez istetir. */
const OTHER_PENALTY_NOTE = ' Dosyada "Tazminat" türünde bir kalem var; bu çek tazminatıysa ikinci bir kalem eklemeyin, takip talebini PDF ya da Word olarak alın.';

/** Tazminat kalemi tutarıyla toplamın içindedir: sabit cümle onu ikinci kez istemez. Taslak kalemi eski tür adıyla gelebilir. */
export const hasCheckPenaltyItem = (items: ReadonlyArray<{ readonly type: string }>): boolean => items.some((item) => CLIENT_PENALTY_TYPES.has(String(item.type).toUpperCase()));
export const withoutFixedCheckPenalty = (text: string): string => text.replace(/vek\.ücr\., %10 çek tazminatı/g, 'vek.ücr.');

/// <remarks>
/// Çağrıldığı yerler:
///  - TemplateEngineService.getCaseData() (dosyadan üretilen çek takip talebinin metin biçimi), resolveDraftInterest() (dosyasız taslağın metni)
/// </remarks>
export function assertCheckPenaltyRecorded(items: ReadonlyArray<{ readonly type: string }>, /** Taslakta tazminatın neden yazılmadığı. */ draftNotice?: string): void {
  if (hasCheckPenaltyItem(items)) return;
  const note = items.some((item) => item.type === 'PENALTY') ? OTHER_PENALTY_NOTE : draftNotice ? ` ${draftNotice}` : '';
  throw new BadRequestException({ code: CHECK_PENALTY_MISSING_CODE, message: CHECK_PENALTY_MISSING_MESSAGE + note });
}
