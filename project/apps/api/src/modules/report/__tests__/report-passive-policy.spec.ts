import { DEBT_SIDE_LEDGER } from "../../../common/collection-confirmed.util";
import { ReportService } from "../report.service";

const collectionService = {
  allocationVerified: jest.fn().mockResolvedValue(true),
  getCollectedBreakdown: jest.fn().mockResolvedValue({ PRINCIPAL: 50 }),
};

const validationGate = {
  checkPreHacizIntelligence: jest.fn().mockResolvedValue({
    overallLevel: "YOK",
    debtors: [],
  }),
};

describe("PR-RE2 report passive policy", () => {
  it("case debt report lifecycleStatus alanini tasir", async () => {
    const prisma: any = {
      case: {
        findFirst: jest.fn().mockResolvedValue({
          id: "case-1",
          fileNumber: "2026/1",
          executionFileNumber: null,
          client: { displayName: "Alacakli", name: "Alacakli" },
          caseStatus: "DERDEST",
          caseDate: new Date("2026-01-01"),
          createdAt: new Date("2026-01-01"),
          principalAmount: 100,
          interestRate: 0,
          currency: "TRY",
          debtors: [
            {
              id: "cd-active",
              role: "ASIL_BORCLU",
              lifecycleStatus: "ACTIVE",
              debtor: { id: "d1", name: "Aktif", tckn: "111", vkn: null },
            },
            {
              id: "cd-passive",
              role: "ASIL_BORCLU",
              lifecycleStatus: "PASSIVE",
              debtor: { id: "d2", name: "Pasif", tckn: "222", vkn: null },
            },
          ],
        }),
      },
      collection: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new ReportService(prisma, collectionService as any, validationGate as any);

    const result = await service.getCaseDebtReport("tenant-1", "case-1");

    expect(result.debtors.map((d) => d.lifecycleStatus)).toEqual(["ACTIVE", "PASSIVE"]);
    expect(result.debtors[1]).toMatchObject({
      caseDebtorId: "cd-passive",
      lifecycleLabel: "PASSIVE",
    });
  });

  it("case debt report collection sorgusunu tenant ve case scope ile yapar", async () => {
    const scopedCollectionService = {
      allocationVerified: jest.fn().mockResolvedValue(true),
      getCollectedBreakdown: jest.fn().mockResolvedValue({ PRINCIPAL: 40 }),
    };
    const prisma: any = {
      case: {
        findFirst: jest.fn().mockResolvedValue({
          id: "case-1",
          fileNumber: "2026/1",
          executionFileNumber: null,
          client: { displayName: "Alacakli", name: "Alacakli" },
          caseStatus: "DERDEST",
          caseDate: new Date("2026-01-01"),
          createdAt: new Date("2026-01-01"),
          principalAmount: 100,
          interestRate: 0,
          currency: "TRY",
          debtors: [],
        }),
      },
      collection: {
        findMany: jest.fn().mockResolvedValue([
          { id: "col-1", amount: 40, date: new Date("2026-01-02"), allocations: [] },
        ]),
      },
    };
    // Rapor faizi ve kalan borç hesap motorundan gelir; motorun gördüğü 40 TL ödeme anaparaya sayılmıştır
    const caseBalance = {
      computeCaseBalance: async () => ({ currencyResults: [{ currency: "TRY", grossPrincipal: 100, result: { totalInterest: 0, interestType: "LEGAL_3095", segments: [], finalDebtStates: [{ claimId: "k1", currency: "TRY", principal: 60, accruedInterest: 0 }], allocations: [{ claimBucketId: "k1", allocations: [{ category: "PRINCIPAL", amountAllocated: 40 }] }] } }], feeProjection: { groups: [] }, asOfDate: "2026-01-31", diagnostics: { perCurrency: [], fatal: [] } }),
    } as any;
    const service = new ReportService(prisma, scopedCollectionService as any, validationGate as any, undefined, caseBalance);

    const result = await service.getCaseDebtReport("tenant-1", "case-1");

    expect(prisma.collection.findMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", caseId: "case-1", status: "CONFIRMED" },
      include: { allocations: true, ledgerEntries: DEBT_SIDE_LEDGER }, // S7-A: kurla çevrilen TL ödeme dövizle sayılır
    });
    expect(result.collectionDetails.totalCollected).toBe(40);
    expect(result.balance.remainingDebt).toBe(60);
  });

  it("soru 56-A: doğrulanmamış oranla hesaplanan faiz tutarı işaretlenir; faizsiz dosyada işaret yoktur", async () => {
    const report = (interestRate: number) => new ReportService({
      case: {
        findFirst: jest.fn().mockResolvedValue({
          id: "case-1", fileNumber: "2026/1", caseStatus: "DERDEST", caseDate: new Date("2026-01-01"), createdAt: new Date("2026-01-01"),
          interestStartDate: new Date("2026-01-01"), principalAmount: 1000, interestRate, currency: "TRY", debtors: [],
        }),
      },
      collection: { findMany: jest.fn().mockResolvedValue([]) },
    } as any, collectionService as any, validationGate as any, undefined, {
      // Rapor faizi hesap motorundan gelir: faizli dosyada tutar vardır, faizsiz dosyada sıfırdır
      computeCaseBalance: async () => ({ currencyResults: [{ currency: "TRY", grossPrincipal: 1000, result: { totalInterest: interestRate, interestType: "LEGAL_3095", segments: interestRate ? [{ claimBucketId: "k1", periodStart: "2026-01-01", periodEnd: "2026-06-01", days: 151, rate: 0.1, principal: 1000, segmentInterest: interestRate }] : [], finalDebtStates: [{ claimId: "k1", currency: "TRY", principal: 1000, accruedInterest: interestRate }], allocations: [] } }], feeProjection: { groups: [] }, asOfDate: "2026-06-01", diagnostics: { perCurrency: [], fatal: [] } }),
    } as any);
    const flags = async (interestRate: number) => {
      const debt = await report(interestRate).getCaseDebtReport("tenant-1", "case-1", "2026-06-01");
      const interest = await report(interestRate).getInterestReport("tenant-1", "case-1", undefined, "2026-06-01");
      return [Number(debt.claimDetails.interestAmount) > 0, debt.claimDetails.interestVerified, interest.interestDetails.interestVerified];
    };
    expect(await flags(10)).toEqual([true, false, false]);
    expect(await flags(0)).toEqual([false, true, true]);
  });

  it("collection history PASSIVE kaydi saklar ve lifecycle metadata ekler", async () => {
    const prisma: any = {
      collection: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "col-1",
            caseDebtorId: "cd-passive",
            date: new Date("2026-01-02"),
            amount: 100,
            currency: "TRY",
            channel: "BANKA",
            sourceType: "MANUAL",
            status: "CONFIRMED",
            case: { fileNumber: "2026/1" },
            description: "Tahsilat",
          },
        ]),
      },
      caseDebtor: {
        findMany: jest.fn().mockResolvedValue([
          { id: "cd-passive", lifecycleStatus: "PASSIVE" },
        ]),
      },
    };
    const service = new ReportService(prisma, collectionService as any, validationGate as any);

    const result = await service.getCollectionHistoryReport("tenant-1", {});

    expect(result.collections).toHaveLength(1);
    expect(result.collections[0]).toMatchObject({
      id: "col-1",
      caseDebtorId: "cd-passive",
      caseDebtorLifecycleStatus: "PASSIVE",
      caseDebtorLifecycleLabel: "PASSIVE",
    });
    expect(prisma.caseDebtor.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["cd-passive"] }, case: { tenantId: "tenant-1" } },
      select: { id: true, lifecycleStatus: true },
    });
  });

  it("pre-haciz summary debtor count ACTIVE-only semantigiyle sayar", async () => {
    const prisma: any = {
      case: { findMany: jest.fn().mockResolvedValue([{ id: "case-1" }]) },
      caseDebtor: { count: jest.fn().mockResolvedValue(1) },
    };
    const service = new ReportService(prisma, collectionService as any, validationGate as any);

    const result = await service.getPreHacizRiskDistribution("tenant-1", {});

    expect(prisma.caseDebtor.count).toHaveBeenCalledWith({
      where: { caseId: { in: ["case-1"] }, lifecycleStatus: "ACTIVE" },
    });
    expect(result.params.debtorLifecycleScope).toBe("ACTIVE_ONLY");
  });

  it("collection summary deterministic lifecycle semantics dondurur", async () => {
    const prisma: any = {
      collection: {
        findMany: jest.fn().mockResolvedValue([{ currency: 'TRY' }]),
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({ _sum: { amount: 10 }, _count: { id: 1 } })
          .mockResolvedValueOnce({ _sum: { amount: 100 } })
          .mockResolvedValueOnce({ _sum: { amount: 5 }, _count: { id: 1 } }),
      },
    };
    const service = new ReportService(prisma, collectionService as any, validationGate as any);

    const result = await service.getCollectionSummary("tenant-1", "month");

    expect(result.semantics).toEqual({
      collectionScope: "ALL_COLLECTIONS_BY_STATUS",
      debtorLifecycleScope: "HISTORICAL_COLLECTIONS_INCLUDE_PASSIVE_WHEN_LINKED",
    });
  });
});
