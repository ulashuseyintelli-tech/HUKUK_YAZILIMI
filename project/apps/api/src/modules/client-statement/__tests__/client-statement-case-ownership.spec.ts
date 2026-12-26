import { LedgerOwnershipRow, loadCaseOwnership, parseLedgerSourceRef, resolveCaseStatementLedgerIds, statementOwnershipUndetermined } from '../client-statement-case-ownership';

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
  const dbWith = (file: unknown, lines: unknown[] = [], payouts: unknown[] = [], ledgerRows: LedgerOwnershipRow[] = [], offset: unknown = null) => {
    const ledger = jest.fn().mockResolvedValue([row({ source: 'manual' }), ...ledgerRows]);
    const none = jest.fn().mockResolvedValue([]);
    const db = {
      case: { findFirst: jest.fn().mockResolvedValue(file) }, collectionDispositionLine: { findMany: jest.fn().mockResolvedValue(lines) }, clientPayout: { findMany: jest.fn().mockResolvedValue(payouts) },
      balanceLedger: { findMany: ledger }, expensePayment: { findMany: none }, expenseRequest: { findMany: none },
      clientOffset: { findFirst: jest.fn().mockResolvedValue(offset) },
    };
    return { db: db as never, ledger };
  };

  it('müvekkil dosyaya bağlı ve başka müvekkil izi yoksa süzgeç uygulanmaz (yalnız Case.clientId ya da yalnız CaseClient dahil)', async () => {
    const link = { id: 'cc-a', clientId: 'a' };
    for (const [clientId, caseClients] of [['a', [link]], [null, [link]], ['a', []]]) {
      await expect(resolveCaseStatementLedgerIds(dbWith({ clientId, caseClients, expenseRequests: [] }).db, scope)).resolves.toBeNull();
    }
  });

  it('dosyayla bağı olmayan müvekkilde sahipsiz defter satırı durdurur; hareketi de yoksa ayrı nedenle durur (S11)', async () => {
    const file = { clientId: null, caseClients: [], expenseRequests: [] };
    await expect(resolveCaseStatementLedgerIds(dbWith(file).db, scope)).rejects.toMatchObject({ status: 409, response: { sources: ['BalanceLedger'] } });
    const { db, ledger } = dbWith(file);
    const refused = await resolveCaseStatementLedgerIds(db, { ...scope, caseBalanceId: null }).catch((error) => error);
    expect([refused.getStatus?.(), refused.getResponse?.().code]).toEqual([409, 'CLIENT_STATEMENT_NO_CASE_RELATION']);
    expect(refused.getResponse().message).not.toMatch(/\d|_/);
    expect(ledger).not.toHaveBeenCalled();
    // Dosyadan ayrılmış müvekkilin dönem dışındaki tek hareketi mahsupsa ekstre alır.
    const offset = dbWith(file, [], [], [], { id: 'mahsup' }).db;
    await expect(resolveCaseStatementLedgerIds(offset, { ...scope, caseBalanceId: null })).resolves.toEqual([]);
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
    ['alacaklısı yalnız dağıtımda yazılı ayrılmış pay', [single(null, 'cc-yok')], [], ['BalanceLedger', 'CollectionDisposition']],
    ['ayrılmış alacaklıya ödeme', [], [{ caseClientId: 'cc-yok' }], ['BalanceLedger', 'ClientPayout']],
    ['kaydı bulunamayan ödeme kredisi', [], [], ['BalanceLedger'], [row({ source: 'expense_payment:yok', sourceId: 'yok' })]],
    ['kaydı bulunamayan avans mahsubu', [], [], ['BalanceLedger'], [row({ source: 'disposition_line:yok', sourceId: 'yok' })]],
    ['kaydı bulunamayan talep kredisi', [], [], ['BalanceLedger'], [row({ source: 'expense_request:yok', sourceId: 'yok' })]],
  ])('%s ikinci müvekkil izidir', async (_name, lines, payouts, sources, ledgerRows: LedgerOwnershipRow[] = []) => {
    await expect(resolveCaseStatementLedgerIds(dbWith(alone, lines, payouts, ledgerRows).db, scope)).rejects.toMatchObject({ response: { sources } });
  });

  it.each([
    ['iki bağı çelişen', { source: 'expense_payment:p1', sourceId: 'p2' }],
    ['tanınmayan biçimde kaydı bulunamayan', { type: 'DEBIT', source: 'expense_request:yok:reversal', sourceId: 'yok' }],
  ])('K7: %s satır tek müvekkilli dosyada durdurur ama ikinci müvekkil izi sayılmaz', async (_name, over) => {
    const { db } = dbWith(alone, [], [], [row({ id: 'l2', ...over })]);
    await expect(resolveCaseStatementLedgerIds(db, scope)).rejects.toMatchObject({ status: 409, response: { sources: ['BalanceLedger'] } });
    const ownership = await loadCaseOwnership(db, scope);
    expect([ownership?.hasOtherClient('a'), ownership?.ledger.find((entry) => entry.id === 'l2')]).toEqual([false, { id: 'l2', state: 'SOURCE_UNVERIFIED', clientId: null }]);
  });

  it.each([null, '', 'expense_payment', 'expense_payment:'])('S10 (d): hiçbir kayda işaret etmeyen sistem öneki (sourceId=%p) durdurur; ikinci müvekkil izi sayılmaz', async (sourceId) => {
    const { db } = dbWith(alone, [], [], [row({ source: 'expense_payment', sourceId })]);
    await expect(resolveCaseStatementLedgerIds(db, scope)).rejects.toMatchObject({ status: 409, response: { code: 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED', sources: ['BalanceLedger'] } });
    const ownership = await loadCaseOwnership(db, scope);
    expect([ownership?.hasOtherClient('a'), ownership?.hasBrokenSource, ownership?.unverifiedSources('a')]).toEqual([false, false, ['NO_RECORD_ID']]);
  });

  it('S10: kayıt iddiası olmayan satırlar (elle avans, gerçekleşen masraf, düzeltme, serbest açıklama) doğrulama istemez', async () => {
    const rows = [
      { source: 'manual' }, { source: ' Manual ' }, { source: null }, { source: 'banka havalesi' }, { source: 'elden', sourceId: ' ' }, { type: 'ADJUST', source: 'manual_adjust' },
      { type: 'DEBIT', source: 'expense_actual:k', sourceId: 'k', postingKey: 'k' }, { type: 'DEBIT', source: 'operation:haciz', sourceId: 'islem' }, { source: 'expense_payments_note' },
    ].map((over, i) => row({ id: `m${i}`, ...over }));
    const { db } = dbWith(alone, [], [], rows);
    expect((await loadCaseOwnership(db, scope))?.unverifiedSources('a')).toEqual([]);
    await expect(resolveCaseStatementLedgerIds(db, scope)).resolves.toBeNull();
  });

  it.each([
    ['banka havalesi', { source: 'banka havalesi', sourceId: 'dekont' }], ['elden', { source: 'elden', sourceId: 'yok' }], ['tahsilat', { source: 'tahsilat', sourceId: 'yok' }],
    ['düzeltme', { type: 'ADJUST', source: 'manual_adjust', sourceId: 'yok' }],
    ['başka anahtarlı gerçekleşen masraf', { type: 'DEBIT', source: 'expense_actual:k', sourceId: 'baska', postingKey: 'k' }],
    ['alacak yazılmış gerçekleşen masraf', { source: 'expense_actual:k', sourceId: 'k', postingKey: 'k' }],
    ['alacak yazılmış işlem', { source: 'operation:haciz', sourceId: 'islem' }],
  ])('S10 (b): kayıt numarası yazılmış satır, kaynağın adı ne olursa olsun kaydı bulunamazsa durdurur (%s)', async (_name, over) => {
    const { db } = dbWith(alone, [], [], [row({ id: 'm', ...over })]);
    const ownership = await loadCaseOwnership(db, scope);
    expect([ownership?.unverifiedSources('a'), ownership?.hasOtherClient('a')]).toEqual([['UNVERIFIABLE_TEXT'], false]);
    await expect(resolveCaseStatementLedgerIds(db, scope)).rejects.toMatchObject({ status: 409, response: { sources: ['BalanceLedger'] } });
  });

  it('kendi payı ve ödemesi ikinci müvekkil izi değildir', async () => {
    await expect(resolveCaseStatementLedgerIds(dbWith(alone, [single('cc-a')], [{ caseClientId: 'cc-a' }]).db, scope)).resolves.toBeNull();
  });
});

it('ret metni kaynağı Türkçe adlandırır; tutar, ad ve kayıt sayısı taşımaz', () => {
  const body = statementOwnershipUndetermined(['BalanceLedger', 'ClientPayout']).getResponse() as { message: string };
  expect(body.message).toContain('masraf/avans defteri, müvekkile ödeme');
  expect(body.message).not.toMatch(/\d/);
  expect(body.message).not.toMatch(/düzeltilmesi gereken/);
  const detailed = statementOwnershipUndetermined(['BalanceLedger'], ['MISSING_RECORD', 'UNVERIFIABLE_TEXT', 'NO_RECORD_ID', 'RECORD_MISMATCH', 'OWNER_MISMATCH']).getResponse() as { message: string };
  expect(detailed.message).toMatch(/bulunmayan hareket; .*doğrulanamayan hareket; .*yazılmamış hareket; .*uyuşmayan hareket; .*uyuşmayan hareket\.$/);
  expect(detailed.message).not.toMatch(/\d|_|expense|manual/i);
});
