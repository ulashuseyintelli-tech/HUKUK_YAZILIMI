import { LedgerOwnershipRow, parseLedgerSourceRef, resolveCaseStatementLedgerIds, statementOwnershipUndetermined } from '../client-statement-case-ownership';

/** Y-77 / 18-A — defter satırının kayıt bağı ve ret metni (saf). Gerçek yazıcı + veritabanı kanıtı HTTP spec'indedir. */
const row = (over: Partial<LedgerOwnershipRow>): LedgerOwnershipRow => ({ id: 'l1', type: 'CREDIT', source: null, sourceId: null, postingKey: null, ...over });

describe('parseLedgerSourceRef', () => {
  it.each([
    ['ödeme kredisi', { source: 'expense_payment:p1', sourceId: 'p1' }, { kind: 'EXPENSE_PAYMENT', id: 'p1' }],
    ['ödeme ters kaydı', { type: 'DEBIT', source: 'expense_payment:p1:reversal', sourceId: 'p1' }, { kind: 'EXPENSE_PAYMENT', id: 'p1' }],
    ['avukatın karşıladığı talep', { source: 'expense_request:r1', sourceId: 'r1' }, { kind: 'EXPENSE_REQUEST', id: 'r1' }],
    ['sourceId taşımayan eski satır', { source: 'expense_request:r1' }, { kind: 'EXPENSE_REQUEST', id: 'r1' }],
    ['dağıtımın avans mahsubu', { source: 'disposition_line:d1', sourceId: 'd1' }, { kind: 'DISPOSITION_LINE', id: 'd1' }],
  ])('%s kayda bağlanır', (_name, over, expected) => {
    expect(parseLedgerSourceRef(row(over))).toEqual(expected);
  });

  it.each([
    ['kaynaksız', {}],
    ['elle yazım', { source: 'manual' }],
    ['elle yazımda beyan edilen kaynak', { source: 'expense_payment:p1', sourceId: 'p1', postingKey: 'advance-credit|x' }],
    ['elle borçta beyan edilen kaynak', { type: 'DEBIT', source: 'expense_payment:p1:reversal', sourceId: 'p1', postingKey: 'advance-debit|x' }],
    ['gerçekleşen masraf', { type: 'DEBIT', source: 'expense_actual:k', sourceId: 'k', postingKey: 'k' }],
    ['elle düzeltme', { type: 'ADJUST', source: 'manual_adjust' }],
    ['yönü uymayan ödeme', { type: 'DEBIT', source: 'expense_payment:p1', sourceId: 'p1' }],
    ['yönü uymayan ters kayıt', { source: 'expense_payment:p1:reversal', sourceId: 'p1' }],
    ['talep ters kaydı biçimi yok', { type: 'DEBIT', source: 'expense_request:r1:reversal', sourceId: 'r1' }],
    ['çelişen iki bağ', { source: 'expense_payment:p1', sourceId: 'p2' }],
    ['fazladan ek', { source: 'expense_payment:p1:x', sourceId: 'p1' }],
  ])('%s kayda bağlanmaz', (_name, over) => {
    expect(parseLedgerSourceRef(row(over))).toBeNull();
  });
});

describe('resolveCaseStatementLedgerIds', () => {
  const scope = { tenantId: 't', caseId: 'k', clientId: 'a', caseBalanceId: 'cb', periodEnd: new Date('2026-10-31T00:00:00Z') };
  const dbWith = (file: unknown, lines: unknown[] = [], payouts: unknown[] = []) => {
    const ledger = jest.fn().mockResolvedValue([row({ source: 'manual' })]);
    const none = jest.fn().mockResolvedValue([]);
    const db = {
      case: { findFirst: jest.fn().mockResolvedValue(file) }, collectionDispositionLine: { findMany: jest.fn().mockResolvedValue(lines) }, clientPayout: { findMany: jest.fn().mockResolvedValue(payouts) },
      balanceLedger: { findMany: ledger }, expensePayment: { findMany: none }, expenseRequest: { findMany: none },
    };
    return { db: db as never, ledger };
  };

  it('dosyada başka müvekkil izi yoksa süzgeç uygulanmaz ve defter okunmaz (müvekkil alanı boş dosya dahil)', async () => {
    for (const clientId of ['a', null]) {
      const { db, ledger } = dbWith({ clientId, caseClients: [{ id: 'cc-a', clientId: 'a' }], expenseRequests: [] });
      await expect(resolveCaseStatementLedgerIds(db, scope)).resolves.toBeNull();
      expect(ledger).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['dosyanın müvekkili başka', { clientId: 'b', caseClients: [{ id: 'cc-a', clientId: 'a' }], expenseRequests: [] }],
    ['başka dosya bağı', { clientId: 'a', caseClients: [{ id: 'cc-a', clientId: 'a' }, { id: 'cc-b', clientId: 'b' }], expenseRequests: [] }],
    ['yalnız başka müvekkilin masraf talebi', { clientId: 'a', caseClients: [{ id: 'cc-a', clientId: 'a' }], expenseRequests: [{ id: 'r' }] }],
  ])('%s → sahibi belirsiz hareket durdurur', async (_name, file) => {
    await expect(resolveCaseStatementLedgerIds(dbWith(file).db, scope)).rejects.toMatchObject({ status: 409, response: { code: 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED', sources: ['BalanceLedger'] } });
  });

  // Alacaklı bağı artık dosyada bulunmayan pay / ödeme, dosyadan ayrılmış müvekkilin tek izi olabilir.
  const alone = { clientId: 'a', caseClients: [{ id: 'cc-a', clientId: 'a' }], expenseRequests: [] };
  const single = (caseClientId: string | null, parent = 'cc-a') => ({ caseClientId, disposition: { beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId: parent } });
  it.each([
    ['ayrılmış alacaklının dağıtım payı', [single('cc-yok', 'cc-yok')], [], ['BalanceLedger', 'CollectionDisposition']],
    ['ayrılmış alacaklıya ödeme', [], [{ caseClientId: 'cc-yok' }], ['BalanceLedger', 'ClientPayout']],
  ])('%s ikinci müvekkil izidir', async (_name, lines, payouts, sources) => {
    await expect(resolveCaseStatementLedgerIds(dbWith(alone, lines, payouts).db, scope)).rejects.toMatchObject({ response: { sources } });
  });

  it('kendi payı ve ödemesi ikinci müvekkil izi değildir', async () => {
    await expect(resolveCaseStatementLedgerIds(dbWith(alone, [single('cc-a')], [{ caseClientId: 'cc-a' }]).db, scope)).resolves.toBeNull();
  });
});

it('ret metni kaynağı Türkçe adlandırır; tutar, ad ve kayıt sayısı taşımaz', () => {
  const body = statementOwnershipUndetermined(['BalanceLedger', 'ClientPayout']).getResponse() as { message: string };
  expect(body.message).toContain('masraf/avans defteri, müvekkile ödeme');
  expect(body.message).not.toMatch(/\d/);
});
