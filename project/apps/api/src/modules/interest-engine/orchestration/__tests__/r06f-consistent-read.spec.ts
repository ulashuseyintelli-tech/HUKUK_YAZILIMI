/** Bakiye tek okuma anından hesaplanır: alacak eski, ödeme yeni halinden okunup karıştırılamaz (MT-9). */
import { Prisma } from '@prisma/client';
import { balanceService, principal } from './r06f-balance.fixture';

const closed = new Proxy({}, { get: (_target, name) => { throw new Error(`işlem dışında okundu: ${String(name)}`); } });

it('okuma işlemi verilmemişse bütün okumalar tek RepeatableRead işlemindedir', async () => {
  const service = balanceService({ items: [principal('a', 10_000, '2025-01-01')] }) as any;
  const tx = service.prisma;
  const $transaction = jest.fn(async (run: (db: unknown) => unknown) => run(tx));
  service.prisma = new Proxy({ $transaction }, { get: (target: any, name) => target[name] ?? (closed as any)[name] });
  service.rateProvider.getRatesForPeriodInTransaction = (options: never) => service.rateProvider.getRatesForPeriod(options);
  const result = await service.computeCaseBalance('t1', 'c1', '2025-01-11');
  expect(result.currencyResults[0].result.totalInterest).toBe(100);
  expect($transaction).toHaveBeenCalledTimes(1);
  expect($transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
});

it('çağıranın kendi işlemi varsa yeni işlem açılmaz', async () => {
  const service = balanceService({ items: [principal('a', 10_000, '2025-01-01')] }) as any;
  const tx = { ...service.prisma };
  const $transaction = jest.fn();
  service.prisma = { $transaction };
  service.rateProvider.getRatesForPeriodInTransaction = (options: never) => service.rateProvider.getRatesForPeriod(options);
  await service.computeCaseBalance('t1', 'c1', '2025-01-11', tx);
  expect($transaction).not.toHaveBeenCalled();
});
