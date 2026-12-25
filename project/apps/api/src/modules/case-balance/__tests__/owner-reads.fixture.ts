/**
 * FINAL R04 K2-A: elle avans yazımı, müvekkili belirlemek için dosyanın müvekkil izlerini okur. Bu sahte istemci o okumaları
 * "başka iz yok" diye yanıtlar; dosya satırında müvekkil verilmemişse dosyaya bağlı müvekkil yoktur (sahip kaydı yazılmaz).
 */
export function withOwnerReads(tx: any) {
  const findCase = tx.case.findFirst;
  tx.case = {
    ...tx.case,
    findFirst: jest.fn(async (args: unknown) => {
      const row = await findCase(args);
      return row && { clientId: null, caseClients: [], expenseRequests: [], ...row };
    }),
  };
  tx.balanceLedger.findMany ??= jest.fn().mockResolvedValue([]);
  tx.collectionDispositionLine = { findMany: jest.fn().mockResolvedValue([]) };
  tx.clientPayout = { findMany: jest.fn().mockResolvedValue([]) };
  tx.balanceLedgerOwner = { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() };
}
