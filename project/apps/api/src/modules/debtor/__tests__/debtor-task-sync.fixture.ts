// Görev davranışı debtor-completeness ve gerçek PostgreSQL testlerinde sınanır.
// Diğer borçlu birim testlerinde ana kayıt işleminden bağımsız, kilitli ikinci okumayı temsil eder.
export function debtorTaskSyncTx(row: object = {}) {
  return {
    $queryRaw: jest.fn(async (_sql: TemplateStringsArray, _tenantId: string, id: string) => [{ id }]),
    task: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
    debtor: {
      findFirstOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => ({
        type: "INDIVIDUAL", debtorAddresses: [], estateHeirs: [], ...row, id: where.id,
      })),
    },
  };
}

export function debtorTaskSyncTransaction() {
  return jest.fn(async (run: (tx: ReturnType<typeof debtorTaskSyncTx>) => Promise<void>) => run(debtorTaskSyncTx()));
}
