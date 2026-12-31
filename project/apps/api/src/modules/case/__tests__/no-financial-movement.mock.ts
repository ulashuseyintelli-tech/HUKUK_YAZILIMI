const MODELS = ['collection', 'ledgerEntry', 'balanceLedger', 'caseBalance', 'expensePayment', 'expenseRequest', 'clientOffset', 'clientPayout', 'clientPayoutManualReversal',
  'collectionDisposition', 'accountingJournalEntry', 'bankTransaction', 'clientStatementLine', 'precautionaryCost', 'precautionaryOrder', 'caseSecurityDeposit',
  'clientStatement', 'externalCase', 'unownedExpense', 'officeLoss'];

/** Soru 68: kalıcı silmeden önceki hareket denetimi (`caseHasFinancialMovement`) için sayaçlar; `one` verilirse yalnız o kayıt vardır. */
export const financialMovementCounts = (one?: string): Record<string, { count: () => Promise<number> }> =>
  Object.fromEntries(MODELS.map((model) => [model, { count: async () => (model === one ? 1 : 0) }]));
