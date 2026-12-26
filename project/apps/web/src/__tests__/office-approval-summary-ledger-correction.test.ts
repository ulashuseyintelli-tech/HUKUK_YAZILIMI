import { describe, expect, it } from 'vitest';
import { actionLabel, targetTypeLabel } from '@/components/office-approval/labels';
import { getApprovalSummary } from '@/components/office-approval/summary/registry';

/** R06b — avans düzeltmelerinin onay kutusu özeti. Değerler sentetiktir. */
const payment = {
  version: 'EXPENSE_PAYMENT_CORRECTION_V1', caseId: 'd', amount: '1000.00', currency: 'TRY', advanceBefore: '400.00', advanceAfter: '-600.00', openAmount: '600.00',
  fileNegative: true, reason: 'Sentetik gerekçe', documentId: 'e', display: { clientName: 'Sentetik Müvekkil', documentTitle: 'Sentetik dekont' },
};

describe('hatalı ödeme düzeltmesi (A1)', () => {
  it('açık tutarı, belgeyi ve ne olacağını düz metinle gösterir', () => {
    const result = getApprovalSummary('EXPENSE_PAYMENT_CORRECTION', payment);
    expect(result.kind).toBe('summary');
    const values = Object.fromEntries(result.fields.map((field) => [field.label, field.value]));
    expect(values).toMatchObject({ Müvekkil: 'Sentetik Müvekkil', 'Avans (sonra)': '-600,00 TRY', 'Açık tutar': '600,00 TRY', 'Dayanak evrak': 'Sentetik dekont' });
    expect(values['Dosya bakiyesi']).toContain('eksiye');
    expect(result.impactNotes?.join(' ')).toContain('özgün ödeme kaydı silinmez');
    expect([actionLabel('EXPENSE_PAYMENT_CORRECTION'), targetTypeLabel('EXPENSE_PAYMENT')]).toEqual(['Hatalı masraf ödemesinin düzeltilmesi', 'Masraf ödemesi']);
  });
  it('eksik ya da tanınmayan niyet özetlenmez', () => {
    for (const change of [{ version: 'V9' }, { display: {} }, { amount: undefined }]) expect(getApprovalSummary('EXPENSE_PAYMENT_CORRECTION', { ...payment, ...change }).kind).toBe('unsafe');
  });
});
