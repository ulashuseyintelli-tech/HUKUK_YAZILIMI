/**
 * Dosya yazımı ortak kilitle aynı işlemde koşar (`common/case-task-order.ts`). Sahte istemciye yalnız bu işlem yüzeyini ekler:
 * dizi ve geri çağrı biçimli `$transaction`, kilit deyimi ve silmedeki satır kilidi. Testin kendi tanımladığı alanı değiştirmez;
 * kilidin gerçek davranışı gerçek veritabanında ölçülür.
 */
export function withCaseOrderTransaction<T extends object>(prisma: T, rows: Array<{ id: string }> = [{ id: 'case-1' }]): T {
  const base = {
    $executeRaw: jest.fn(async () => 0),
    $queryRaw: jest.fn(async () => rows),
    $transaction: jest.fn(async (work: unknown): Promise<unknown> => (typeof work === 'function' ? work(prisma) : Promise.all(work as unknown[]))),
  };
  for (const [name, value] of Object.entries(base)) if (!(name in prisma)) Object.assign(prisma, { [name]: value });
  return prisma;
}
