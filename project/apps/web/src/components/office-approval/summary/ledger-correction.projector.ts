import type { ApprovalSummaryProjector } from './types';
import { formatAmountWithCurrency } from './format';
import { isNonEmptyString, isRecord } from './guards';

/** Dosyanın bütün masraflarını göremeyen kişiye sunucu tutar yerine nedeni yazar; ekran ham veriye düşmez. */
const hiddenEffect = (intent: unknown): ReturnType<ApprovalSummaryProjector> | null =>
  isRecord(intent) && intent.amountsHidden === true && isNonEmptyString(intent.notice)
    ? { kind: 'summary', fields: [{ label: 'Tutarlar', value: intent.notice, tone: 'warning' }] } : null;

/** R06b A1 — hatalı masraf ödemesinin belgeli düzeltmesi. Tutarlar talep anında sunucunun yazdığı değerlerdir. */
export const projectExpensePaymentCorrection: ApprovalSummaryProjector = (intent) => {
  const hidden = hiddenEffect(intent);
  if (hidden) return hidden;
  if (!isRecord(intent) || intent.version !== 'EXPENSE_PAYMENT_CORRECTION_V1' || !isRecord(intent.display)
    || !isNonEmptyString(intent.amount) || !isNonEmptyString(intent.currency) || !isNonEmptyString(intent.reason)
    || !isNonEmptyString(intent.display.clientName) || !isNonEmptyString(intent.display.documentTitle)
    || typeof intent.fileNegative !== 'boolean') return { kind: 'unsafe', fields: [] };
  const currency = intent.currency;
  const money = (value: unknown) => (isNonEmptyString(value) ? formatAmountWithCurrency(value, currency) : 'Hesaplanamadı');
  return { kind: 'summary', fields: [
    { label: 'İşlem', value: 'Hatalı masraf ödemesinin tam ters kaydı' },
    { label: 'Müvekkil', value: intent.display.clientName },
    { label: 'Ödeme tutarı', value: money(intent.amount) },
    { label: 'Avans (önce)', value: money(intent.advanceBefore) },
    { label: 'Avans (sonra)', value: money(intent.advanceAfter), tone: 'danger' },
    { label: 'Açık tutar', value: money(intent.openAmount), tone: 'danger' },
    ...(intent.fileNegative ? [{ label: 'Dosya bakiyesi', value: 'Dosyanın avans bakiyesi de eksiye düşer', tone: 'danger' as const }] : []),
    { label: 'Dayanak evrak', value: intent.display.documentTitle },
    { label: 'Gerekçe', value: intent.reason },
  ] };
};

/** R06b S13 — avans hareketinin müvekkilini belgeyle belirleme / düzeltme. */
export const projectBalanceLedgerOwner: ApprovalSummaryProjector = (intent) => {
  const hidden = hiddenEffect(intent);
  if (hidden) return hidden;
  if (!isRecord(intent) || intent.version !== 'BALANCE_LEDGER_OWNER_V1' || !isRecord(intent.display)
    || !isNonEmptyString(intent.amount) || !isNonEmptyString(intent.currency) || !isNonEmptyString(intent.reason) || !isNonEmptyString(intent.movementDate)
    || !isNonEmptyString(intent.display.clientName) || !isNonEmptyString(intent.display.documentTitle)
    || (intent.previousClientId !== null && !isNonEmptyString(intent.display.previousClientName))
    || typeof intent.unattributedOffset !== 'boolean' || typeof intent.detached !== 'boolean' || !Array.isArray(intent.impact) || !intent.impact.every(isRecord)) return { kind: 'unsafe', fields: [] };
  const { currency, display, clientId } = intent;
  const money = (value: unknown) => (isNonEmptyString(value) && isNonEmptyString(currency) ? formatAmountWithCurrency(value, currency) : 'Hesaplanamadı');
  return { kind: 'summary', fields: [
    { label: 'İşlem', value: intent.previousClientId === null ? 'Hareketin müvekkilini belirleme' : 'Hareketin müvekkilini düzeltme' },
    { label: 'Hareket', value: `${formatAmountWithCurrency(intent.amount, intent.currency)} · ${new Date(intent.movementDate).toLocaleDateString('tr-TR')}` },
    { label: 'Bugünkü müvekkil', value: isNonEmptyString(intent.display.previousClientName) ? intent.display.previousClientName : 'Belirsiz' },
    { label: 'Yeni müvekkil', value: intent.detached ? `${intent.display.clientName} (dosyadan ayrılmış)` : intent.display.clientName },
    ...intent.impact.flatMap((row) => {
      const name = String(row.clientId === clientId ? display.clientName : display.previousClientName);
      const open = isNonEmptyString(row.openAmount) && Number(row.openAmount) > 0;
      return [
        { label: `${name} avansı`, value: `${money(row.advanceBefore)} → ${money(row.advanceAfter)}`, ...(open ? { tone: 'danger' as const } : {}) },
        ...(open ? [{ label: `${name} açık tutarı`, value: money(row.openAmount), tone: 'danger' as const }] : []),
      ];
    }),
    ...(intent.unattributedOffset ? [{ label: 'Eski mahsup', value: 'Dağıtım kaydında müvekkil yazmıyor; ayrıca incelendiği belirtildi', tone: 'danger' as const }] : []),
    { label: 'Dayanak evrak', value: intent.display.documentTitle },
    { label: 'Gerekçe', value: intent.reason },
  ] };
};

/** Müvekkilin önce / sonra avansı ve varsa açığı. */
const advanceEffect = (name: string, row: Record<string, unknown>, currency: string) => {
  const money = (value: unknown) => (isNonEmptyString(value) ? formatAmountWithCurrency(value, currency) : 'Hesaplanamadı');
  const open = isNonEmptyString(row.openAmount) && Number(row.openAmount) > 0;
  return [
    { label: `${name} avansı`, value: `${money(row.advanceBefore)} → ${money(row.advanceAfter)}`, ...(open ? { tone: 'danger' as const } : {}) },
    ...(open ? [{ label: `${name} açık tutarı`, value: money(row.openAmount), tone: 'danger' as const }] : []),
  ];
};

/** Soru 64 (A) — hareketlerle açıklanamayan avans bakiyesi farkının belgeli düzeltmesi. */
export const projectAdvanceDifference: ApprovalSummaryProjector = (intent) => {
  const hidden = hiddenEffect(intent);
  if (hidden) return hidden;
  if (!isRecord(intent) || intent.version !== 'ADVANCE_BALANCE_DIFFERENCE_V1' || !isRecord(intent.display)
    || !isNonEmptyString(intent.amount) || !isNonEmptyString(intent.currency) || !isNonEmptyString(intent.reason)
    || !isNonEmptyString(intent.differenceBefore) || !isNonEmptyString(intent.differenceAfter) || typeof intent.detached !== 'boolean'
    || !isNonEmptyString(intent.display.clientName) || !isNonEmptyString(intent.display.documentTitle)
    || !Array.isArray(intent.impact) || !intent.impact.every(isRecord)) return { kind: 'unsafe', fields: [] };
  const { currency } = intent;
  const name = intent.display.clientName;
  return { kind: 'summary', fields: [
    { label: 'İşlem', value: 'Açıklanamayan avans bakiyesi farkının düzeltilmesi' },
    { label: 'Müvekkil', value: intent.detached ? `${name} (dosyadan ayrılmış)` : name },
    { label: 'Müvekkile yazılacak eksik', value: formatAmountWithCurrency(intent.amount, currency), tone: 'warning' },
    { label: 'Dosyadaki fark', value: `${formatAmountWithCurrency(intent.differenceBefore, currency)} → ${formatAmountWithCurrency(intent.differenceAfter, currency)}` },
    ...intent.impact.flatMap((row) => advanceEffect(name, row, currency)),
    { label: 'Dayanak evrak', value: intent.display.documentTitle },
    { label: 'Farkın nedeni', value: intent.reason },
  ] };
};
