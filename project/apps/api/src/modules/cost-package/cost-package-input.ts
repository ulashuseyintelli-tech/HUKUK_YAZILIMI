import { BadRequestException } from '@nestjs/common';
import { fitsMoneyColumn } from '../../common/money-column';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const missing = (value: unknown): boolean => value === undefined || value === null;
const isText = (value: unknown): value is string => typeof value === 'string';

/**
 * Masraf paketi gövdesi kaydedilebilir mi? Değilse hangi alanın bozuk olduğunu söyleyen 400 verir; hiçbir şey yazılmaz. Tutarın ya da
 * hesap kuralının doğru olup olmadığını denetlemez.
 *
 * <remarks>Çağrıldığı yerler: CostPackageService.create() → POST /cost-packages</remarks>
 */
export function assertCostPackageInput(data: unknown): void {
  const refuse = (reason: string): never => { throw new BadRequestException(`Masraf paketi kaydedilmedi: ${reason}`); };
  if (!isRecord(data) || !isText(data.code) || !isText(data.name)) return refuse('paket kodu ve adı metin olarak yazılmalıdır.');
  if (!missing(data.description) && !isText(data.description)) refuse('paket açıklaması metin olmalıdır.');
  if (!missing(data.caseTypes) && !(Array.isArray(data.caseTypes) && data.caseTypes.every(isText))) refuse('takip türleri metin listesi olmalıdır.');
  if (!Array.isArray(data.items)) return refuse('kalemler liste olarak gönderilmelidir.');
  data.items.forEach((item: unknown, index) => {
    const at = `${index + 1}. kalemin`;
    if (!isRecord(item) || !isText(item.itemCode) || !isText(item.label)) return refuse(`${at} kodu ve adı metin olarak yazılmalıdır.`);
    if (!fitsMoneyColumn(item.defaultAmount)) refuse(`${at} tutarı geçerli bir sayı olmalıdır.`);
    if ([item.isEditable, item.isRequired].some((flag) => !missing(flag) && typeof flag !== 'boolean')) {
      refuse(`${at} değiştirilebilir ve zorunlu işaretleri evet ya da hayır olmalıdır.`);
    }
    if (!missing(item.calcRule) && !isRecord(item.calcRule)) refuse(`${at} hesap kuralı geçerli değil.`);
  });
}
