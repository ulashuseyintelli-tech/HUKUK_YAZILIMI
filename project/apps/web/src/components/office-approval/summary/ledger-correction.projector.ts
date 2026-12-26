import type { ApprovalSummaryProjector } from './types';
import { formatAmountWithCurrency } from './format';
import { isNonEmptyString, isRecord } from './guards';

/** R06b A1 — hatalı masraf ödemesinin belgeli düzeltmesi. Tutarlar talep anında sunucunun yazdığı değerlerdir. */
export const projectExpensePaymentCorrection: ApprovalSummaryProjector = (intent) => {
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
