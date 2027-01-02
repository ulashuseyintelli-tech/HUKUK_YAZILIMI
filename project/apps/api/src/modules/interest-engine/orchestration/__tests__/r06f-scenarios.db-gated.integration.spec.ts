/**
 * R06 faiz MOTOR — on durum gerçek PostgreSQL'de: kayıtlar tabloya yazılır, servis kendi sorgularıyla okur (ClaimItem,
 * LedgerEntry, rate_schedule). Beklentiler elle hesaplanmıştır (r06f-scenarios.fixture.ts). Dosyalar sentetiktir.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { RateProviderService } from '../../rates/rate-provider.service';
import { CaseBalanceService } from '../case-balance.service';
import { day, engine, feri, payment, principal, rate } from './r06f-balance.fixture';
import { R06F_SCENARIOS, type R06fScenario } from './r06f-scenarios.fixture';
import { expectScenario } from './r06f-scenarios.assert';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env as Record<string, string | undefined>);
if (process.env.CI && !TEST_DB_URL) throw new Error('R06F scenarios DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

describeWithDisposableDb('R06f on durum — PostgreSQL', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.rateSchedule.deleteMany({ where: { tenant: { tenantId: { in: tenantIds } } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  });

  async function store(s: R06fScenario): Promise<{ tenantId: string; caseId: string }> {
    const run = randomUUID().slice(0, 8);
    const tenantId = `test-r06f-${run}`;
    tenantIds.push(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, name: 'R06f sentetik', slug: tenantId } });
    const office = await prisma.office.create({ data: { tenantId, name: 'R06f sentetik büro' } });
    const user = await prisma.user.create({ data: { tenantId, email: `${run}@example.test`, name: 'Sentetik', surname: 'Avukat' } });
    const row = await prisma.case.create({
      data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION', caseDate: day(s.caseDate ?? '2025-01-01') },
    });
    for (const r of s.rates ?? [rate('l1', '2024-01-01', null, 36.5)]) {
      await sentetikOranYaz(prisma, {
        data: { ...SENTETIK_DOGRULAMA, tenantId: office.id, interestType: r.interestType, validFrom: day(r.validFrom), validTo: r.validTo ? day(r.validTo) : SENTETIK_ORAN_SONU, annualRate: r.annualRate, source: 'TCMB', versionHash: `${run}-${r.id}` },
      });
    }
    for (const item of s.items) {
      const { id, tenantId: _t, caseId: _c, demandedAmount: _d, isVirtual: _v, metadata: _m, noInterestConfirmedById, paymentConversions, ...data } = item as Record<string, any>;
      await prisma.claimItem.create({
        data: {
          ...data, id: `${run}-${id}`, tenantId, caseId: row.id, originalAmount: data.amount, demandedAmount: data.amount, liableDebtorIds: [],
          ...(noInterestConfirmedById ? { noInterestConfirmedById: user.id } : {}),
          ...(paymentConversions ? { paymentConversions: paymentConversions.map((c: Record<string, unknown>) => ({ ...c, paymentId: `${run}-${c.paymentId}` })) } : {}),
        } as unknown as Prisma.ClaimItemUncheckedCreateInput,
      });
    }
    for (const entry of s.payments ?? []) {
      await prisma.ledgerEntry.create({
        data: { id: `${run}-${entry.id}`, tenantId, caseId: row.id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: entry.amount, currency: entry.currency, entryDate: entry.entryDate },
      });
    }
    return { tenantId, caseId: row.id };
  }

  it.each(R06F_SCENARIOS.map((s) => [s.name, s] as const))('%s', async (_name, s) => {
    const { tenantId, caseId } = await store(s);
    const service = new CaseBalanceService(prisma as never, new RateProviderService(prisma as never), engine());
    const before = await prisma.claimItem.findMany({ where: { caseId }, orderBy: { id: 'asc' } });
    expectScenario(await service.computeCaseBalance(tenantId, caseId, s.asOf), s);
    // Hesap yazmaz
    expect(await prisma.claimItem.findMany({ where: { caseId }, orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('inceleme bulguları: günü yazılmamış masraf, hangi alacağa ait olduğu yazılmamış kayıtlı faiz, masraflı dosyada kur', async () => {
    const run = async (s: Pick<R06fScenario, 'items' | 'payments' | 'caseDate' | 'asOf'>) => {
      const { tenantId, caseId } = await store({ name: '', periods: [], expected: { totalInterest: 0, totalDue: 0 }, ...s });
      return new CaseBalanceService(prisma as never, new RateProviderService(prisma as never), engine()).computeCaseBalance(tenantId, caseId, s.asOf);
    };
    const asil = (id: string, amount: number, from: string) => principal(id, amount, from, { interestStartDateProvenance: 'DOCUMENT_DUE_DATE' });
    const codes = (raw: Awaited<ReturnType<typeof run>>) => raw.diagnostics.perCurrency.map((d) => d.code);
    const cost = (extra: Record<string, unknown>) => feri('m1', 'EXPENSE', 300, extra);

    // M-1: kayıt günü (12.01) ödemeden (11.01) sonra, masraf günü yok
    const undated = await run({ items: [asil('p1', 1000, '2025-01-01'), cost({ createdAt: day('2025-01-12') })], payments: [payment('o1', '2025-01-11', 300)], asOf: '2025-01-21' });
    expect(undated.currencyResults).toEqual([expect.objectContaining({ result: null, skippedReason: 'INTEREST_UNRESOLVED' })]);
    expect(codes(undated)).toContain('FEE_DAY_MISSING');

    // M-2 / M-4
    const recorded = (extra = {}) => feri('i1', 'INTEREST', 300, { interestAccrualStatus: 'UNKNOWN', ...extra });
    const two = await run({ caseDate: '2025-02-01', items: [asil('p1', 10000, '2025-01-02'), asil('p2', 20000, '2025-01-02'), recorded()], asOf: '2025-02-11' });
    expect(two.currencyResults[0].result!.totalInterest).toBe(600);
    expect(codes(two)).toContain('RECORDED_INTEREST_CLAIM_UNKNOWN');
    const cancelled = await run({ caseDate: '2025-02-01', items: [asil('p1', 10000, '2025-01-02'), recorded({ status: 'CANCELLED' })], asOf: '2025-02-11' });
    expect(codes(cancelled)).toContain('RECORDED_INTEREST_NOT_CLAIMED');

    // M-3: 10.300 TL = 300 TL masraf + 250 USD
    const usd = R06F_SCENARIOS[R06F_SCENARIOS.length - 1];
    const split = await run({ items: [...usd.items, cost({ issueDate: day('2025-01-01') })], payments: [payment('o1', '2025-01-11', 10_300)], asOf: '2025-01-21' });
    expect(split.currencyResults.map((r) => [r.currency, r.result!.totalDue]).sort()).toEqual([['TRY', 0], ['USD', 751.75]]);
  });

  it('veritabanı kısıtı: çizelge ve çevrim kaydı boş dizi ya da dizi olmayan değer olamaz', async () => {
    const { caseId } = await store(R06F_SCENARIOS[0]);
    for (const data of [{ interestRateSchedule: [] }, { interestRateSchedule: { a: 1 } }, { paymentConversions: [] }]) {
      await expect(prisma.claimItem.updateMany({ where: { caseId }, data })).rejects.toThrow(/check constraint/i);
    }
  });
});
