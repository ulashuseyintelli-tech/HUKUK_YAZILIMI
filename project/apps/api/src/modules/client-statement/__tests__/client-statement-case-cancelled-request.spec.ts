import { Prisma } from '@prisma/client';
import { ClientStatementService } from '../client-statement.service';

/**
 * F07 R03 PR-8 (8.3) — İPTAL EDİLMİŞ masraf talebi DOSYA ekstresine girmez (servis düzeyi; prisma taklidi).
 *
 * Kusur: dosya ekstresi (`collect`) talepleri durum süzgeci olmadan okuyordu; iptal edilmiş talep bilgi satırı olarak
 * "(işlemde)" notuyla görünüyordu. Aynı eksik para birimi denetiminde de vardı: iptal edilmiş TL dışı talep dosya
 * ekstresini reddettiriyordu. Müvekkil düzeyi ekstre üç okumasında da iptal talebi zaten dışlıyor; bu test iki düzeyi eşitler.
 *
 * "X hariç" süzgeci ve boş (NULL) satır tuzağı: Prisma `not` boş değerli satırı da düşürür. Burada tuzak DOĞMAZ:
 * `ExpenseRequest.status` şemada zorunlu enum alanıdır (`status ExpenseRequestStatus @default(PENDING)`; veritabanında
 * NOT NULL). Boş durumlu talep satırı olamayacağı için `{ not: 'CANCELLED' }` yalnız iptal edilmiş talebi dışlar.
 *
 * Değişmeyenler: bakiye yalnız BalanceLedger satırlarından yürür; talep satırı 0/0 bilgi satırıdır. Bu süzgeç tahakkuk
 * fişine, BalanceLedger'a ve durum etiketi işlevine dokunmaz. Gerçek PostgreSQL + HTTP kabulü ayrı dosyadadır
 * (client-statement-f07-cancelled-and-no-recipient.http.db-gated.integration.spec.ts).
 */
const D = (n: number) => new Prisma.Decimal(n);
const TENANT = 'tenant-1';
const CASE = 'case-1';
const CLIENT = 'client-1';
const USER = 'user-1';
const NOT_CANCELLED = { not: 'CANCELLED' };

function buildHarness() {
  const prisma: any = {
    case: { findFirst: jest.fn().mockResolvedValue({ id: CASE, clientId: CLIENT, caseClients: [], expenseRequests: [] }) }, // Y-77: başka müvekkil izi yok
    collection: { findFirst: async () => null }, // mahsup kaydı olmayan eski tahsilat yok (soru 50-A)
    client: { findFirst: jest.fn().mockResolvedValue({ id: CLIENT }) },
    caseClient: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    caseBalance: { findFirst: jest.fn().mockResolvedValue({ id: 'cb-1' }) },
    balanceLedger: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: D(100) } }),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    expenseRequest: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: null } }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    expensePayment: { findMany: jest.fn().mockResolvedValue([]), aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
    expensePaymentReversal: { findMany: jest.fn().mockResolvedValue([]), aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
    collectionDisposition: { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
    collectionDispositionLine: { findMany: jest.fn().mockResolvedValue([]), aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
    ledgerAllocation: { findMany: jest.fn().mockResolvedValue([]) },
    clientPayout: { findMany: jest.fn().mockResolvedValue([]), aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }), groupBy: jest.fn().mockResolvedValue([]) },
    clientOffset: { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
    clientStatement: {
      create: jest.fn().mockResolvedValue({ id: 'st-1' }),
      update: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue({ id: 'st-1', lines: [] }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    clientStatementLine: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([{ now: new Date('2026-12-24T09:00:00Z') }]), // lockCaseOwnership: kilit altındaki veritabanı saati
  };
  prisma.$transaction = jest.fn((fn: any) => fn(prisma));
  const audit: any = { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn() };
  const caseBalance: any = { computeCaseBalance: jest.fn().mockResolvedValue({ currencyResults: [] }) };
  const service = new ClientStatementService(prisma, audit, caseBalance);
  return { prisma, service };
}

const dto = { clientId: CLIENT, periodStart: '2026-06-01T00:00:00Z', periodEnd: '2026-06-30T23:59:59Z' };

describe('F07 PR-8 — iptal edilmiş masraf talebi dosya ekstresine girmez', () => {
  it('dosya ekstresi talep okuması iptal edilmiş talebi dışlar (büro + dosya + dönem kapsamı korunur)', async () => {
    const { prisma, service } = buildHarness();

    await service.create(TENANT, CASE, USER, dto as any);

    expect(prisma.expenseRequest.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.expenseRequest.findMany.mock.calls[0][0].where).toEqual({
      tenantId: TENANT,
      caseId: CASE,
      clientId: CLIENT, // Y-77: yalnız belgenin müvekkilinin talebi
      status: NOT_CANCELLED,
      createdAt: { gte: new Date(dto.periodStart), lte: new Date(dto.periodEnd) },
    });
  });

  it('dosya ekstresi para birimi denetimi iptal edilmiş talebi saymaz (iptal edilmiş TL dışı talep üretimi reddettirmez)', async () => {
    const { prisma, service } = buildHarness();

    await service.create(TENANT, CASE, USER, dto as any);

    expect(prisma.expenseRequest.groupBy).toHaveBeenCalledTimes(1);
    const args = prisma.expenseRequest.groupBy.mock.calls[0][0];
    expect(args.by).toEqual(['currency']);
    expect(args.where).toEqual({
      tenantId: TENANT,
      caseId: CASE,
      clientId: CLIENT, // Y-77: yalnız belgenin müvekkilinin talebi
      status: NOT_CANCELLED,
      createdAt: { gte: new Date(dto.periodStart), lte: new Date(dto.periodEnd) },
    });
  });

  it('süzgeçten geçen talep satırı bilgi satırıdır: bakiyeyi oynatmaz; defter okumasına durum süzgeci EKLENMEZ', async () => {
    const { prisma, service } = buildHarness();
    prisma.balanceLedger.findMany.mockResolvedValue([
      { id: 'l1', amount: D(50), type: 'CREDIT', description: 'avans', createdAt: new Date('2026-06-05T10:00:00Z') },
    ]);
    prisma.expenseRequest.findMany.mockResolvedValue([
      { id: 'er-sent', totalAmount: D(75), currency: 'TRY', status: 'SENT', createdAt: new Date('2026-06-06T10:00:00Z'), requestItems: [] },
    ]);

    await service.create(TENANT, CASE, USER, dto as any);

    const header = prisma.clientStatement.create.mock.calls[0][0].data;
    expect(header.openingBalance.toString()).toBe('100');
    expect(header.closingBalance.toString()).toBe('150');
    const lines = prisma.clientStatementLine.createMany.mock.calls[0][0].data;
    const info = lines.filter((line: any) => line.refType === 'ExpenseRequest');
    expect(info).toHaveLength(1);
    expect(info[0]).toMatchObject({ refId: 'er-sent', lineType: 'EXPENSE_REQUESTED' });
    expect(info[0].debit.toString()).toBe('0');
    expect(info[0].credit.toString()).toBe('0');
    expect(info[0].runningBalance.toString()).toBe('150');
    for (const call of [...prisma.balanceLedger.findMany.mock.calls, ...prisma.balanceLedger.groupBy.mock.calls, ...prisma.balanceLedger.aggregate.mock.calls]) {
      expect(call[0].where).not.toHaveProperty('status');
    }
  });

  it('müvekkil düzeyi ekstre ile eşit: iki düzeyin talep okuması aynı durum süzgecini kullanır', async () => {
    const caseLevel = buildHarness();
    await caseLevel.service.create(TENANT, CASE, USER, dto as any);
    const caseStatus = caseLevel.prisma.expenseRequest.findMany.mock.calls[0][0].where.status;

    const clientLevel = buildHarness();
    await clientLevel.service.createClientLevel(TENANT, CLIENT, USER, { periodStart: dto.periodStart, periodEnd: dto.periodEnd } as any);
    const clientReads = clientLevel.prisma.expenseRequest.findMany.mock.calls.map((call: any[]) => call[0].where);
    expect(clientReads.length).toBeGreaterThan(0);
    for (const where of clientReads) expect(where.status).toEqual(NOT_CANCELLED);

    expect(caseStatus).toEqual(NOT_CANCELLED);
  });

  it('includeRequests=false: talep okunmaz ve para birimi denetimine girmez (davranış değişmez)', async () => {
    const { prisma, service } = buildHarness();
    await service.create(TENANT, CASE, USER, { ...dto, includeRequests: false } as any);
    expect(prisma.expenseRequest.findMany).not.toHaveBeenCalled();
    expect(prisma.expenseRequest.groupBy).not.toHaveBeenCalled();
  });
});
