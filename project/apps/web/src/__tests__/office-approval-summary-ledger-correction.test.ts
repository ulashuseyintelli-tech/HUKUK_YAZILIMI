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
  it('soru 80: avansı yeten düzeltmede açık yoktur, tutarlar uyarı rengi almaz; hesaplanamayan tutar uyarı kalır', () => {
    const tones = (change: object) => getApprovalSummary('EXPENSE_PAYMENT_CORRECTION', { ...payment, fileNegative: false, ...change }).fields
      .filter((field) => ['Avans (sonra)', 'Açık tutar'].includes(field.label)).map((field) => field.tone);
    expect(tones({ advanceBefore: '1000.00', advanceAfter: '0.00', openAmount: '0.00' })).toEqual([undefined, undefined]);
    expect(tones({})).toEqual(['danger', 'danger']);
    expect(tones({ advanceBefore: null, advanceAfter: null, openAmount: null })).toEqual(['danger', 'danger']);
  });
  it('eksik ya da tanınmayan niyet özetlenmez', () => {
    for (const change of [{ version: 'V9' }, { display: {} }, { amount: undefined }]) expect(getApprovalSummary('EXPENSE_PAYMENT_CORRECTION', { ...payment, ...change }).kind).toBe('unsafe');
  });
});

const owner = {
  version: 'BALANCE_LEDGER_OWNER_V1', caseId: 'd', amount: '300.00', currency: 'TRY', movementDate: '2026-10-10T10:00:00.000Z', clientId: 'b', previousClientId: 'a', unattributedOffset: false, detached: false,
  impact: [{ clientId: 'a', advanceBefore: '100.00', advanceAfter: '-200.00', openAmount: '200.00' }, { clientId: 'b', advanceBefore: '0.00', advanceAfter: '300.00', openAmount: '0.00' }],
  reason: 'Sentetik gerekçe', documentId: 'e', display: { clientName: 'Yeni Müvekkil', previousClientName: 'Eski Müvekkil', documentTitle: 'Sentetik dekont' },
};

describe('avans hareketinin müvekkili (S13)', () => {
  const values = (change = {}) => Object.fromEntries(getApprovalSummary('BALANCE_LEDGER_OWNER_ASSIGNMENT', { ...owner, ...change }).fields.map((field) => [field.label, field.value]));
  it('eski ve yeni müvekkili, hareketi ve belgeyi gösterir; eski mahsup ayrıca belirtilir', () => {
    expect(values()).toMatchObject({ 'Bugünkü müvekkil': 'Eski Müvekkil', 'Yeni müvekkil': 'Yeni Müvekkil', 'Dayanak evrak': 'Sentetik dekont' });
    expect(values()).not.toHaveProperty('Eski mahsup');
    expect(values({ previousClientId: null, unattributedOffset: true, display: { ...owner.display, previousClientName: null } })).toMatchObject({ 'Bugünkü müvekkil': 'Belirsiz', 'Eski mahsup': expect.any(String) });
    expect(actionLabel('BALANCE_LEDGER_OWNER_ASSIGNMENT')).toBe('Avans hareketinin müvekkilini belirleme');
  });
  it('R06b S9: ayrılmış müvekkil açıkça yazılır', () => {
    expect(values({ detached: true })['Yeni müvekkil']).toBe('Yeni Müvekkil (dosyadan ayrılmış)');
  });
  it('R06b A2: iki müvekkilin önce / sonra avansını ve açığı gösterir', () => {
    expect(values()).toMatchObject({ 'Eski Müvekkil avansı': '100,00 TRY → -200,00 TRY', 'Eski Müvekkil açık tutarı': '200,00 TRY', 'Yeni Müvekkil avansı': '0,00 TRY → 300,00 TRY' });
    expect(values()).not.toHaveProperty('Yeni Müvekkil açık tutarı');
  });
  it('eksik niyet özetlenmez', () => {
    for (const change of [{ version: 'V9' }, { display: {} }, { unattributedOffset: undefined }, { impact: undefined }]) expect(getApprovalSummary('BALANCE_LEDGER_OWNER_ASSIGNMENT', { ...owner, ...change }).kind).toBe('unsafe');
  });
});

describe('tutarları gizlenen düzeltme (Y-76)', () => {
  it('iki işlemde de sunucunun nedeni özet olarak yazar; ham veriye düşmez', () => {
    const hidden = { version: 'V1', caseId: 'd', amountsHidden: true, notice: 'Sentetik neden.' };
    for (const code of ['EXPENSE_PAYMENT_CORRECTION', 'BALANCE_LEDGER_OWNER_ASSIGNMENT']) {
      expect(getApprovalSummary(code, hidden)).toMatchObject({ kind: 'summary', fields: [{ label: 'Tutarlar', value: 'Sentetik neden.' }] });
    }
  });
});
