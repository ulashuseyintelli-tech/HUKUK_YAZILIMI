// Görev davranışı debtor-completeness ve gerçek PostgreSQL testlerinde sınanır.
// Diğer borçlu birim testlerinde ana kayıt işleminden bağımsız, kilitli ikinci okumayı temsil eder.
export function debtorTaskSyncTx(row: object = {}) {
  return {
    $executeRaw: jest.fn(async () => 0), // kimlik kilidi (debtor-identity.ts); eşzamanlılık gerçek PostgreSQL testinde sınanır
    $queryRaw: jest.fn(async (_sql: TemplateStringsArray, _tenantId: string, id: string) => [{ id }]),
    task: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
    debtor: {
      findFirstOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => ({
        type: "INDIVIDUAL", debtorAddresses: [], estateHeirs: [], ...row, id: where.id,
      })),
    },
  };
}

/** Kimlikli kayıt da işlem içinde yazılır: işlem istemcisi, üstündeki sahte `prisma.debtor` işlevlerini kullanır (çağrı sayaçları ortaktır). */
export function debtorTaskSyncTransaction() {
  return jest.fn(async function (this: { debtor?: object }, run: (tx: ReturnType<typeof debtorTaskSyncTx>) => Promise<unknown>) {
    const tx = debtorTaskSyncTx();
    return run({ ...tx, debtor: { ...this?.debtor, ...tx.debtor } });
  });
}
