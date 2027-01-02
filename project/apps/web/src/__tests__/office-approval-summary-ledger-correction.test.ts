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

describe('açıklanamayan bakiye farkı (soru 64-A)', () => {
  const difference = {
    version: 'ADVANCE_BALANCE_DIFFERENCE_V1', caseId: 'd', clientId: 'a', detached: false, amount: '300.00', currency: 'TRY', differenceBefore: '-500.00', differenceAfter: '-200.00',
    impact: [{ clientId: 'a', advanceBefore: '1700.00', advanceAfter: '1700.00', openAmount: '0.00' }], reason: 'Sentetik neden', documentId: 'e', display: { clientName: 'Sentetik Müvekkil', documentTitle: 'Sentetik dekont' },
  };
  it('tutarı, kalan farkı, müvekkili ve nedeni düz metinle gösterir; eksik niyet özetlenmez', () => {
    const result = getApprovalSummary('ADVANCE_BALANCE_DIFFERENCE', difference);
    expect(Object.fromEntries(result.fields.map((field) => [field.label, field.value]))).toMatchObject({
      Müvekkil: 'Sentetik Müvekkil', 'Müvekkile yazılacak eksik': '300,00 TRY', 'Dosyadaki fark': '-500,00 TRY → -200,00 TRY', 'Farkın nedeni': 'Sentetik neden', 'Dayanak evrak': 'Sentetik dekont',
    });
    expect(result.impactNotes?.join(' ')).toContain('eski hareketler ve dosyanın avans bakiyesi değişmez');
    expect([actionLabel('ADVANCE_BALANCE_DIFFERENCE'), targetTypeLabel('CASE_BALANCE')]).toEqual(['Avans bakiyesi farkının düzeltilmesi', 'Dosyanın masraf avansı hesabı']);
    for (const change of [{ version: 'V9' }, { display: {} }, { amount: undefined }, { impact: null }]) expect(getApprovalSummary('ADVANCE_BALANCE_DIFFERENCE', { ...difference, ...change }).kind).toBe('unsafe');
  });
});

describe('avans mahsubunun ayrılması (soru 12-A)', () => {
  const split = {
    version: 'ADVANCE_OFFSET_SPLIT_V1', caseId: 'd', clientId: 'a', detached: false, amount: '500.00', closedAmount: '300.00', freeAmount: '200.00', currency: 'TRY', movementDate: '2026-10-10T10:00:00.000Z',
    impact: [{ clientId: 'a', advanceBefore: '300.00', advanceAfter: '500.00', openAmount: '0.00' }], reason: 'Sentetik gerekçe', documentId: 'e', clientNamedInDocument: false,
    display: { clientName: 'Sentetik Müvekkil', documentTitle: 'Sentetik dekont', supportingDocumentTitle: 'Sentetik yazışma' },
  };
  const values = (change = {}) => Object.fromEntries(getApprovalSummary('ADVANCE_OFFSET_SPLIT', { ...split, ...change }).fields.map((field) => [field.label, field.value]));
  it('iki kısmı, etkiyi, ad beyanını ve ikinci evrakı gösterir', () => {
    expect(values()).toMatchObject({
      'Borç kapattı': '300,00 TRY', 'Serbest avans': '200,00 TRY', 'Sentetik Müvekkil avansı': '300,00 TRY → 500,00 TRY',
      'Evrakta müvekkilin adı': 'Yazmıyor (talep edenin beyanı)', 'İkinci evrak': 'Sentetik yazışma',
    });
    expect(actionLabel('ADVANCE_OFFSET_SPLIT')).toBe('Avans mahsubunun ayrılması');
  });
  it('eksik niyet ya da ad yokken ikinci evrakı olmayan niyet özetlenmez', () => {
    for (const change of [{ version: 'V9' }, { freeAmount: undefined }, { clientNamedInDocument: undefined }, { display: { ...split.display, supportingDocumentTitle: null } }]) {
      expect(getApprovalSummary('ADVANCE_OFFSET_SPLIT', { ...split, ...change }).kind).toBe('unsafe');
    }
  });
});

describe('sahibi bekleyen gider (soru 14-A)', () => {
  it('gideri, tarihi, belgeyi ve nedeni gösterir; borç yazılmadığını söyler; eksik niyet özetlenmez', () => {
    const expense = { version: 'UNOWNED_EXPENSE_V1', caseId: 'd', amount: '400.00', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentId: 'e', display: { documentTitle: 'Sentetik makbuz' } };
    const result = getApprovalSummary('UNOWNED_EXPENSE_RECORD', expense);
    expect(Object.fromEntries(result.fields.map((field) => [field.label, field.value]))).toMatchObject({ Gider: 'Posta makbuzu', Tutar: '400,00 TRY', 'Belgedeki tarih': '20.02.2026', 'Dayanak evrak': 'Sentetik makbuz' });
    expect(result.impactNotes?.join(' ')).toContain('hiçbir müvekkile borç');
    expect([actionLabel('UNOWNED_EXPENSE_RECORD'), targetTypeLabel('UNOWNED_EXPENSE_CASE')]).toEqual(['Sahibi bekleyen gider kaydı', 'Müvekkili kalmamış dosya']);
    for (const change of [{ version: 'V9' }, { display: {} }, { expenseDate: undefined }]) expect(getApprovalSummary('UNOWNED_EXPENSE_RECORD', { ...expense, ...change }).kind).toBe('unsafe');
  });
});

describe('büro zararı ve gider aktarımı (S33-A)', () => {
  const values = (code: string, intent: object) => Object.fromEntries(getApprovalSummary(code, intent).fields.map((field) => [field.label, field.value]));
  it('büro zararı: tutar, kalan fark, belge ve gerekçe görünür; müvekkile yazılmadığı söylenir', () => {
    const loss = { version: 'OFFICE_LOSS_V1', caseId: 'd', amount: '277.43', currency: 'TRY', differenceBefore: '-300.00', differenceAfter: '-22.57', reason: 'Sentetik neden', documentId: 'e', display: { documentTitle: 'Sentetik tutanak' } };
    expect(values('OFFICE_LOSS_RECORD', loss)).toMatchObject({ 'Büronun üstleneceği tutar': '277,43 TRY', 'Dosyadaki fark': '-300,00 TRY → -22,57 TRY', 'Dayanak evrak': 'Sentetik tutanak', 'Gerekçe': 'Sentetik neden' });
    expect(getApprovalSummary('OFFICE_LOSS_RECORD', loss).impactNotes?.join(' ')).toContain('hiçbir müvekkile hareket');
    expect(actionLabel('OFFICE_LOSS_RECORD')).toBe('Büro zararı kaydı');
    for (const change of [{ version: 'V9' }, { display: {} }, { differenceAfter: undefined }]) expect(getApprovalSummary('OFFICE_LOSS_RECORD', { ...loss, ...change }).kind).toBe('unsafe');
  });
  it('gider aktarımı: kime aktarıldığı açıkça yazılır; hedefi eksik niyet özetlenmez', () => {
    const transfer = { version: 'UNOWNED_EXPENSE_TRANSFER_V1', caseId: 'd', unownedExpenseId: 'g', target: 'CLIENT', clientId: 'm', amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sahibi belli oldu', documentId: 'e', display: { documentTitle: 'Sentetik yazı', clientName: 'Sentetik Müvekkil' } };
    expect(values('UNOWNED_EXPENSE_TRANSFER', transfer)).toMatchObject({ Kime: 'Sentetik Müvekkil', Gider: 'Posta makbuzu', Tutar: '777,43 TRY', 'Belgedeki tarih': '20.02.2026' });
    expect(values('UNOWNED_EXPENSE_TRANSFER', { ...transfer, target: 'OFFICE', clientId: null, display: { documentTitle: 'Sentetik yazı', clientName: null } })).toMatchObject({ Kime: 'Büro' });
    expect([actionLabel('UNOWNED_EXPENSE_TRANSFER'), targetTypeLabel('UNOWNED_EXPENSE')]).toEqual(['Sahibi bekleyen giderin aktarımı', 'Sahibi bekleyen gider']);
    for (const change of [{ version: 'V9' }, { target: 'X' }, { display: { documentTitle: 'x', clientName: null } }]) expect(getApprovalSummary('UNOWNED_EXPENSE_TRANSFER', { ...transfer, ...change }).kind).toBe('unsafe');
  });
});

describe('elle muhasebe fişi ve ters kaydı (S16-A)', () => {
  const lines = [
    { accountCode: 'CASH_CLEARING', direction: 'DEBIT', amount: '777.43', caseId: 'd', clientId: 'm', caseClientId: null },
    { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '777.43', caseId: null, clientId: null, caseClientId: null },
  ];
  const entry = { version: 'MANUAL_JOURNAL_ENTRY_V1', caseId: 'd', amount: '777.43', currency: 'TRY', reason: 'Sentetik gerekçe', documentId: 'e', lines, display: { documentTitle: 'Sentetik dekont', line1: 'Dosya 2026/1 · Sentetik Müvekkil', line2: null } };

  it('onaycı bütün satırları, hesapların adını, belgeyi ve gerekçeyi görür', () => {
    for (const [code, version, operation] of [['MANUAL_JOURNAL_ENTRY', 'MANUAL_JOURNAL_ENTRY_V1', 'Yeni muhasebe fişi'], ['JOURNAL_ENTRY_REVERSAL', 'JOURNAL_ENTRY_REVERSAL_V1', 'Elle yazılmış fişin tam ters kaydı']]) {
      const result = getApprovalSummary(code, { ...entry, version });
      expect(Object.fromEntries(result.fields.map((field) => [field.label, field.value]))).toEqual({
        'İşlem': operation, Tutar: '777,43 TRY', '1. satır (borç)': 'Kasa / banka · 777,43 TRY · Dosya 2026/1 · Sentetik Müvekkil',
        '2. satır (alacak)': 'Müvekkile borç · 777,43 TRY · dosya ya da müvekkil yazılmamış', 'Dayanak evrak': 'Sentetik dekont', 'Gerekçe': 'Sentetik gerekçe',
      });
      expect(result.impactNotes?.length).toBeGreaterThan(0);
    }
    expect([actionLabel('MANUAL_JOURNAL_ENTRY'), actionLabel('JOURNAL_ENTRY_REVERSAL'), targetTypeLabel('ACCOUNTING_JOURNAL_ENTRY')]).toEqual(['Elle muhasebe fişi', 'Elle muhasebe fişinin ters kaydı', 'Muhasebe fişi']);
  });

  it('eksik belge, tek satır ya da tanınmayan hesap özetlenmez', () => {
    for (const change of [{ version: 'V9' }, { display: {} }, { lines: [lines[0]] }, { lines: [lines[0], { ...lines[1], accountCode: 'YENI' }] }]) expect(getApprovalSummary('MANUAL_JOURNAL_ENTRY', { ...entry, ...change }).kind).toBe('unsafe');
  });
});

describe('tutarları gizlenen düzeltme (Y-76)', () => {
  it('iki işlemde de sunucunun nedeni özet olarak yazar; ham veriye düşmez', () => {
    const hidden = { version: 'V1', caseId: 'd', amountsHidden: true, notice: 'Sentetik neden.' };
    for (const code of ['EXPENSE_PAYMENT_CORRECTION', 'BALANCE_LEDGER_OWNER_ASSIGNMENT', 'ADVANCE_BALANCE_DIFFERENCE', 'ADVANCE_OFFSET_SPLIT', 'UNOWNED_EXPENSE_RECORD', 'OFFICE_LOSS_RECORD', 'UNOWNED_EXPENSE_TRANSFER', 'MANUAL_JOURNAL_ENTRY', 'JOURNAL_ENTRY_REVERSAL']) {
      expect(getApprovalSummary(code, hidden)).toMatchObject({ kind: 'summary', fields: [{ label: 'Tutarlar', value: 'Sentetik neden.' }] });
    }
  });
});
