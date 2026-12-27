/**
 * R06 faiz MOTOR — on durum gerçek PostgreSQL'de: kayıtlar tabloya yazılır, servis kendi sorgularıyla okur (ClaimItem,
 * LedgerEntry, rate_schedule). Beklentiler elle hesaplanmıştır (r06f-scenarios.fixture.ts). Dosyalar sentetiktir.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { RateProviderService } from '../../rates/rate-provider.service';
import { CaseBalanceService } from '../case-balance.service';
import { day, engine, rate } from './r06f-balance.fixture';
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
      await prisma.rateSchedule.create({
        data: { tenantId: office.id, interestType: r.interestType, validFrom: day(r.validFrom), validTo: r.validTo ? day(r.validTo) : null, annualRate: r.annualRate, source: 'TCMB', versionHash: `${run}-${r.id}` },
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

  it('veritabanı kısıtı: çizelge ve çevrim kaydı boş dizi ya da dizi olmayan değer olamaz', async () => {
    const { caseId } = await store(R06F_SCENARIOS[0]);
    for (const data of [{ interestRateSchedule: [] }, { interestRateSchedule: { a: 1 } }, { paymentConversions: [] }]) {
      await expect(prisma.claimItem.updateMany({ where: { caseId }, data })).rejects.toThrow(/check constraint/i);
    }
  });
});
