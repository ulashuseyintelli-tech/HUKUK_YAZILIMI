import { DebtorService } from "../debtor.service";
import { withCaseFinance } from "../../../common/__tests__/case-order-prisma.mock";

/**
 * Kesinleştirme talebi uygunluğu (MPB-028(a) PR-4; owner kararı 27.12.2026, soru 27 ve 71).
 *
 * Kart tarihine yedi gün eklenerek üretilen tahmini `finalizationDate` kalktı. Uygunluk yalnız evrakın kendi doğrulanmış gününden hesaplanır,
 * LEGAL_TIME_CUTOVER bayrağına bağlı değildir: CANONICAL (tarih var), UNRESOLVED (belirlenemedi, tarih yok), LEGACY (henüz tebliğ yok).
 * Hesap, kesinleşme olgusu değildir; hiçbir dosya kendiliğinden kesinleşmez.
 */
describe("DebtorService finalizationRequestEligibleDate", () => {
  const ORIGINAL_ENV = process.env.LEGAL_TIME_CUTOVER;
  const tenantId = "tenant-1";
  const caseId = "case-1";
  const deliveredAt = new Date("2026-05-01T00:00:00.000Z");
  /** Kartla aynı günde teslim edilmiş ödeme emri. */
  const served = {
    id: "tebligat-1", caseId, caseDebtorId: "cd-1", tebligatType: "ODEME_EMRI", channel: "PTT", status: "TESLIM_EDILDI", tk21Type: null,
    deliveredAt, ilanDate: null, tebligSayilmaDate: null, metadata: null, createdAt: deliveredAt,
  };
  const period = { firstDay: new Date("2026-05-02T00:00:00.000Z"), lastDay: new Date("2026-05-08T00:00:00.000Z"), holidayNote: null, objectionDays: 7 };

  afterEach(() => {
    if (ORIGINAL_ENV === undefined) {
      delete process.env.LEGAL_TIME_CUTOVER;
    } else {
      process.env.LEGAL_TIME_CUTOVER = ORIGINAL_ENV;
    }
  });

  const address = { id: "addr-1", district: "Kadikoy", city: "Istanbul", fullText: "Adres 1" };

  const makeCaseDebtor = (overrides: Record<string, unknown> = {}) => ({
    id: "cd-1",
    caseId,
    lifecycleStatus: "ACTIVE",
    role: "ASIL_BORCLU",
    serviceStatus: "DELIVERED",
    serviceChannel: null,
    trackingNo: null,
    sentAt: null,
    deliveredAt,
    returnedAt: null,
    returnReason: null,
    assetVehicle: "UNKNOWN",
    assetRealEstate: "UNKNOWN",
    assetBank: "UNKNOWN",
    assetSgkWage: "UNKNOWN",
    assetLastQueryAt: null,
    selectedAddress: address,
    updatedAt: new Date("2026-05-02T00:00:00.000Z"),
    debtor: {
      id: "debtor-1",
      name: "Test Borclu",
      type: "INDIVIDUAL",
      identityNo: "11111111111",
      tckn: "11111111111",
      vkn: null,
      phone: "05551234567",
      email: null,
      riskLevel: null,
      status: null,
      debtorAddresses: [address],
    },
    ...overrides,
  });

  function makeService(options: {
    caseDebtors?: Array<Record<string, unknown>>;
    tebligat?: object | null;
    canonicalResult?: unknown;
    withLegalPeriodService?: boolean;
  } = {}) {
    const { caseDebtors = [makeCaseDebtor()], tebligat = null, canonicalResult, withLegalPeriodService = true } = options;

    const prisma: any = {
      case: { findFirst: jest.fn().mockResolvedValue({ id: caseId }) },
      caseDebtor: {
        findMany: jest.fn().mockResolvedValue(caseDebtors),
        findFirst: jest.fn().mockResolvedValue(caseDebtors[0] ?? null),
      },
      debtorAddress: { findMany: jest.fn().mockResolvedValue([]) },
      debtor: { findUnique: jest.fn().mockResolvedValue({ type: "INDIVIDUAL" }) }, // tereke evrakında süre verilmez; tür okunur
      addressResearch: { findUnique: jest.fn().mockResolvedValue(null) },
      tebligat: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn(async ({ where }: any) => (tebligat && !where.status ? [tebligat] : [])) },
      collection: { findMany: jest.fn().mockResolvedValue([]) },
    };

    withCaseFinance(prisma, { tenantId }); // Kesinleşme uygunluğu mali izin istemez: kimseye izin verilmez.
    const legalPeriodCalculationService = withLegalPeriodService
      ? { computeCanonicalLegalPeriod: jest.fn().mockResolvedValue(canonicalResult), termFor: jest.fn().mockResolvedValue(period) }
      : undefined;

    const service = new DebtorService(
      prisma,
      { logInTransaction: jest.fn().mockResolvedValue(undefined), log: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      undefined,
      undefined,
      legalPeriodCalculationService as any
    );

    return { service, prisma, legalPeriodCalculationService };
  }

  const eligibleDate = new Date("2026-05-10T00:00:00.000Z");
  const RESOLVED = { status: "RESOLVED", nextActionEligibleDate: eligibleDate };
  const list = async (service: DebtorService) => (await service.getDebtorsForCase(tenantId, caseId)).items[0] as any;
  const detail = async (service: DebtorService) => (await service.getCaseDebtorDetail(tenantId, caseId, "cd-1")) as any;

  describe.each([["getDebtorsForCase", list], ["getCaseDebtorDetail", detail]] as const)("%s", (_name, read) => {
    it.each([["açık", "true"], ["kapalı", undefined]])("bayrak %s: uygunluk evraktan (CANONICAL), +7 günlük tahmini kesinleşme günü yok", async (_label, value) => {
      if (value) process.env.LEGAL_TIME_CUTOVER = value;
      else delete process.env.LEGAL_TIME_CUTOVER;
      const { service, legalPeriodCalculationService } = makeService({ tebligat: served, canonicalResult: RESOLVED });
      const item = await read(service);
      expect([item.finalizationEligibilitySource, item.finalizationRequestEligibleDate]).toEqual(["CANONICAL", eligibleDate.toISOString()]);
      expect(item).not.toHaveProperty("finalizationDate");
      expect(item.serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-05-01", lastDay: "2026-05-08" });
      expect(legalPeriodCalculationService?.computeCanonicalLegalPeriod).toHaveBeenCalledWith({ tenantId, tebligatId: "tebligat-1", caseId });
    });

    it.each([
      ["süre servisi yoksa", { tebligat: served, withLegalPeriodService: false }],
      ["kartın tarihi hiçbir evraka dayanmıyorsa", { tebligat: null }],
      ["kart evraktan farklıysa", { tebligat: { ...served, deliveredAt: new Date("2026-05-03T00:00:00.000Z") } }],
      ["kanonik motor UNRESOLVED dönerse", { tebligat: served, canonicalResult: { status: "UNRESOLVED", reason: "LEGAL_PERIOD_RULE_UNRESOLVED" } }],
    ])("%s UNRESOLVED döner, tarih üretilmez", async (_label, options) => {
      const item = await read(makeService(options).service);
      expect([item.finalizationEligibilitySource, item.finalizationRequestEligibleDate]).toEqual(["UNRESOLVED", undefined]);
    });

    it("tebliğ yoksa tarih ve süre uyarısı yoktur (LEGACY)", async () => {
      const { service, legalPeriodCalculationService } = makeService({ caseDebtors: [makeCaseDebtor({ serviceStatus: "SENT", deliveredAt: null })] });
      const item = await read(service);
      expect([item.finalizationEligibilitySource, item.finalizationRequestEligibleDate, item.serviceTerm]).toEqual(["LEGACY", undefined, undefined]);
      expect(legalPeriodCalculationService?.computeCanonicalLegalPeriod).not.toHaveBeenCalled();
    });
  });

  it("Tebligat sorgusu her zaman doğru tenantId ile filtrelenir (cross-tenant sızıntısı yok)", async () => {
    const { service, prisma } = makeService();
    await service.getDebtorsForCase("tenant-OTHER", caseId);
    for (const [args] of prisma.tebligat.findMany.mock.calls) expect(args.where.tenantId).toBe("tenant-OTHER");
    expect(prisma.tebligat.findMany).toHaveBeenCalled();
  });
});
