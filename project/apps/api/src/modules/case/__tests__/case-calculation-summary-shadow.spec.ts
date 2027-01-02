import { CaseService } from '../case.service';
import { FeeEngineService } from '../../fee-engine/fee-engine.service';
import { TariffService } from '../../tariff/tariff.service';
import { buildCaseBalanceFeeProjection } from '../../interest-engine/orchestration/case-balance-fee-projection';

const stub = { allocationVerified: async () => true } as any; // soru 19-A: tahsilat ayrımı doğrulanmış dosya

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function deltaPercent(delta: number | null, legacyValue: number | null): number | null {
  return delta != null && legacyValue ? round2((delta / legacyValue) * 100) : null;
}

function hasUnavailableScopeStatus(entry: { scopeStatus: string }): boolean {
  return entry.scopeStatus === 'UNAVAILABLE';
}

function hasCandidateScopeStatus(entry: { scopeStatus: string }): boolean {
  return entry.scopeStatus === 'CANDIDATE_ONLY';
}

function makePrisma(overrides: Record<string, any> = {}) {
  return {
    case: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'case-1',
        type: 'GENERAL',
        currency: 'TRY',
        principalAmount: 500,
        caseDate: new Date('2026-01-02T00:00:00.000Z'),
        dues: [
          {
            id: 'due-1',
            type: 'PRINCIPAL',
            amount: 1000,
          },
        ],
        collections: [],
        debtors: [],
        formType: null,
        ...overrides,
      }),
    },
    // Due görünümü bağlı kanonik kalemleri okur (varsayılan: bağlı kalem yok → Due aynen)
    claimItem: { findMany: jest.fn().mockResolvedValue([]) },
    // K3-L: mahsubu bekletilen tahsilat okuyucusu (varsayılan: bekletme yok)
    collectionAllocationHold: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

function makeCanonical(overrides: Record<string, any> = {}) {
  return {
    computeCaseBalance: jest.fn().mockResolvedValue({
      asOfDate: '2026-06-21',
      source: 'LEDGER',
      currencyResults: [
        {
          currency: 'TRY',
          grossPrincipal: 1200,
          result: {
            totalDue: 1234.56,
            totalInterest: 34.56,
            preEnforcementInterest: 0,
            postEnforcementInterest: 34.56,
            allocations: [],
            segments: [],
            finalDebtStates: [
              { claimId: 'claim-1', currency: 'TRY', principal: 1200, accruedInterest: 34.56 },
            ],
            engineVersion: 'engine-v1',
          },
        },
      ],
      projections: {
        costs: { HARC: 12.5 },
        ancillaries: { VEKALET_UCRETI: 100 },
      },
      feeProjection: buildCaseBalanceFeeProjection({
        sourceItems: [],
        currencyResults: [{ currency: 'TRY', resultAvailable: true }],
      }),
      diagnostics: { fatal: [], assembler: [], payments: [], currency: [], perCurrency: [] },
      overpayments: { held: [], blocked: [] },
      ...overrides,
    }),
  };
}

function legacyShadowInput(overrides: Record<string, any> = {}) {
  return {
    legacyToplamBorc: 1000,
    legacySonBorc: 1000,
    legacyToplamTahsilat: 0,
    legacyKalanBorc: 1000,
    legacyTahsilHarci: 0,
    legacyIcraMasraflari: 0,
    legacyVekaletUcreti: 0,
    legacyCurrency: 'TRY',
    ...overrides,
  };
}

function makeService(prisma: any, canonical?: any) {
  return new CaseService(
    prisma,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    canonical,
    ...Array(CaseService.length - 12).fill(undefined),
    feeEngine as never,
  );
}

// Gerçek 2026 tarifesi; dosya ocak tarihli olduğu için ekimde başlayan tebligat ücreti bütün yıl geçerli sayılır
const tariff2026 = new TariffService().getTariff(2026)!;
const feeEngine = new FeeEngineService({
  getTariff: () => ({ ...tariff2026, postage: { NORMAL: { ...tariff2026.postage.NORMAL, effectiveFrom: undefined } } }), getActiveTariff: () => null, getAvailableYears: () => [2026],
});
beforeAll(() => feeEngine.onModuleInit());

describe('CaseService.getCalculationSummary canonicalShadow', () => {
  it('legacy hesap ozeti alanlarini koruyarak delta/deltaPercent diagnostic ekler', async () => {
    const prisma = makePrisma();
    const canonical = makeCanonical();
    const service = makeService(prisma, canonical);

    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    expect(prisma.case.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'case-1', tenantId: 'tenant-1' },
    }));
    expect(canonical.computeCaseBalance).toHaveBeenCalledWith('tenant-1', 'case-1', '2026-06-21');
    expect(canonical.computeCaseBalance).toHaveBeenCalledTimes(1);
    expect(result.kalemTuru).toBe('PRINCIPAL');
    expect(result.toplamTahsilat).toBe(0);
    // Kullanıcının okuduğu alanlar motorun sonucudur
    expect(result).toMatchObject({
      asilAlacak: 1200, takipOncesiFaiz: 0, takipSonrasiFaiz: 34.56, toplamBorc: 1234.56, sonBorc: 1234.56, kalanBorc: 1234.56, hesaplanamamaNedeni: null,
    });

    // Tanı karşılaştırmasının eski tarafı motora bağlanmadan önceki tutarlardır
    const legacy = await service.getLegacyCalculationSummary('tenant-1', 'case-1', '2026-06-21');
    expect(legacy.asilAlacak).toBe(1000);
    // Bu yol faizi hesaplamaz: 0 değil null; karşılaştırma da onu 0 TL faiz saymaz
    expect(legacy).toMatchObject({ takipOncesiFaiz: null, takipSonrasiFaiz: null });
    expect((legacy.canonicalCompatibility as any).parity.entries.find((entry: any) => entry.field === 'takipSonrasiFaiz')).toMatchObject({ legacyAmount: null, status: 'NOT_COMPARABLE' });
    expect(legacy.sonBorc).toBeCloseTo(3395.5, 2); // 1.000 + masraf 1.355 + vekâlet ücreti 1.000 (asıl alacağı geçemez) + tahsil harcı 40,50
    expect(legacy.kalanBorc).toBe(legacy.sonBorc);

    const expectedDelta = round2(1234.56 - legacy.sonBorc!);
    const expectedDeltaPercent = deltaPercent(expectedDelta, legacy.sonBorc);
    const expectedProjectedWithCosts = round2(1234.56 + 12.5);
    const expectedProjectedWithCostsAndAncillaries = round2(1234.56 + 12.5 + 100);

    expect(result.canonicalShadow).toMatchObject({
      status: 'OK',
      source: 'computeCaseBalance',
      asOfDate: '2026-06-21',
      alignmentStatus: 'SCOPE_MISMATCH',
      comparisonScope: 'RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE',
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
      canonicalTotalDuePaymentScope: 'NET_OF_PAYMENTS',
      canonicalInterestPaymentScope: 'GROSS_INTEREST',
      legacyToplamBorcPaymentScope: 'GROSS_OF_COLLECTIONS',
      legacySonBorcPaymentScope: 'GROSS_OF_COLLECTIONS',
      legacyKalanBorcPaymentScope: 'NET_OF_COLLECTIONS',
      legacyPaymentSource: 'COLLECTIONS_STATUS_NOT_CANCELLED',
      canonicalPaymentSource: 'LEDGER_CONFIRMED_OR_CONFIRMED_COLLECTION_FALLBACK',
      paymentSourceParity: 'NOT_PROVEN',
      paymentSourceParityReason: 'LEGACY_COLLECTION_FILTER_DIFFERS_FROM_CANONICAL_PAYMENT_MAPPER',
      legacyToplamBorc: legacy.toplamBorc,
      legacySonBorc: legacy.sonBorc,
      legacyToplamTahsilat: result.toplamTahsilat,
      legacyKalanBorc: legacy.kalanBorc,
      legacyTahsilHarci: legacy.pesinHarcHaricTahsilHarci,
      legacyIcraMasraflari: legacy.icraMasraflari,
      legacyVekaletUcreti: legacy.vekaletUcreti,
      legacyCurrency: 'TRY',
      canonicalTotalDue: 1234.56,
      canonicalProjectionCostsTotal: 12.5,
      canonicalProjectionAncillariesTotal: 100,
      canonicalProjectedTotalDue: expectedProjectedWithCostsAndAncillaries,
      canonicalClaimOnlyTotal: 1234.56,
      canonicalProjectedWithCosts: expectedProjectedWithCosts,
      canonicalProjectedWithCostsAndAncillaries: expectedProjectedWithCostsAndAncillaries,
      rawDelta: expectedDelta,
      engineSource: 'LEDGER',
      currencyResults: [
        {
          currency: 'TRY',
          totalDue: 1234.56,
          canonicalTotalDue: 1234.56,
          totalInterest: 34.56,
          preEnforcementInterest: 0,
          postEnforcementInterest: 34.56,
          skippedReason: null,
          delta: expectedDelta,
          deltaPercent: expectedDeltaPercent,
          rawDelta: expectedDelta,
          alignmentStatus: 'SCOPE_MISMATCH',
          comparisonScope: 'RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE',
          canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
          canonicalProjectionCurrency: 'TRY',
          matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
          matchStatus: 'MAJOR_DELTA',
        },
      ],
      diagnostics: { fatal: [], assembler: [], payments: [], currency: [], perCurrency: [] },
    });
    expect(result.canonicalShadow.scopeComparisonMatrix).toHaveLength(9);
    expect(result.canonicalShadow.scopeComparisonMatrix.every(hasCandidateScopeStatus)).toBe(true);
    expect(result.canonicalShadow.scopeComparisonMatrix).toEqual(expect.arrayContaining([
      {
        legacyField: 'toplamBorc',
        canonicalScope: 'CLAIM_ONLY',
        legacyValue: legacy.toplamBorc,
        canonicalValue: 1234.56,
        delta: round2(1234.56 - legacy.toplamBorc!),
        deltaPercent: deltaPercent(round2(1234.56 - legacy.toplamBorc!), legacy.toplamBorc),
        scopeStatus: 'CANDIDATE_ONLY',
        paymentScopeAlignment: 'MISMATCH_NET_TO_GROSS',
        paymentSourceParity: 'NOT_PROVEN',
      },
      {
        legacyField: 'sonBorc',
        canonicalScope: 'PROJECTED_WITH_COSTS_AND_ANCILLARIES',
        legacyValue: legacy.sonBorc,
        canonicalValue: expectedProjectedWithCostsAndAncillaries,
        delta: round2(expectedProjectedWithCostsAndAncillaries - legacy.sonBorc!),
        deltaPercent: deltaPercent(
          round2(expectedProjectedWithCostsAndAncillaries - legacy.sonBorc!),
          legacy.sonBorc,
        ),
        scopeStatus: 'CANDIDATE_ONLY',
        paymentScopeAlignment: 'MISMATCH_NET_TO_GROSS',
        paymentSourceParity: 'NOT_PROVEN',
      },
      {
        legacyField: 'kalanBorc',
        canonicalScope: 'PROJECTED_WITH_COSTS_AND_ANCILLARIES',
        legacyValue: legacy.kalanBorc,
        canonicalValue: expectedProjectedWithCostsAndAncillaries,
        delta: round2(expectedProjectedWithCostsAndAncillaries - legacy.kalanBorc!),
        deltaPercent: deltaPercent(
          round2(expectedProjectedWithCostsAndAncillaries - legacy.kalanBorc!),
          legacy.kalanBorc!,
        ),
        scopeStatus: 'CANDIDATE_ONLY',
        paymentScopeAlignment: 'POSSIBLE_NET_TO_NET',
        paymentSourceParity: 'NOT_PROVEN',
      },
    ]));
    expect((result.canonicalShadow as any).canonicalSonBorc).toBeUndefined();
    expect(result.canonicalCompatibility).toMatchObject({
      mode: 'ADDITIVE_SHADOW_ONLY',
      consumerSwitchAuthorized: false,
      primaryAuthorityPromoted: false,
      legacyFieldsPreserved: true,
    });
    const { canonicalShadow, canonicalCompatibility, motorHesabi, ...legacyResponse } = result;
    expect(motorHesabi.durum).toBe('HESAPLANDI');
    expect(canonicalShadow).toBeDefined();
    expect(canonicalCompatibility).toBeDefined();
    expect(Object.keys(legacyResponse).sort()).toEqual([
      'hesaplanamamaNedeni',
      'caseId',
      'hesapTarihi',
      'tahsilatAyrimiDogrulandi',
      'takipTarihi',
      'kalemTuru',
      // K3-L KP-2 (owner kararı 2026-10-01): eklemeli — dosya faiz türü ve kaynağı
      'dosyaFaizTuru',
      // Eklemeli — tutarların para birimi ve geçerliliği (dövizli / karma dosyada tek toplam gösterilemez)
      'paraBirimiDurumu',
      'asilAlacak',
      'tazminat',
      // K3-L (owner kararı 2026-09-28): eklemeli alan — kalem bazlı sorumlular + durum + ayrı bilgi tahmini.
      'tazminatDurumu',
      'komisyon',
      'takipOncesiFaiz',
      'takipTutari',
      'basvurmaHarci',
      'vekaletHarci',
      'pesinHarc',
      'dosyaGideri',
      'tebligatGideri',
      'vekaletPulu',
      'icraMasraflari',
      'pesinHarcDahilTahsilHarci',
      'pesinHarcHaricTahsilHarci',
      'vekaletUcreti',
      'takipSonrasiFaiz',
      'toplamBorc',
      'sonBorc',
      'toplamTahsilat',
      // K3-L KP-7 (owner kararı 2026-10-01): eklemeli bilgi — toplamTahsilat içindeki hesap tarihinden sonraki kısım
      'hesapTarihindenSonrakiTahsilat',
      'hesapTarihindenSonrakiTahsilatAdedi',
      'mahsubuBekleyenTahsilat',
      // K3-L KP-3 / TK-7: eklemeli — talep edilmiş işlemiş faiz (hesaba dahil DEĞİL; kayıt yoksa null)
      'talepEdilenIslemisFaiz',
      'tarifeDurumu',
      // Eklemeli — bütün faiz dönemleri doğrulanmış oran satırına mı dayanıyor (yalnız ekran uyarısı)
      'faizOranlariDogrulandi',
      'kalanBorc',
      'kalanAnapara',
      'mahsupDetaylari',
      'faizSegmentleri',
      'tahsilOranlari',
    ].sort());
  });

  it('computeCaseBalance hata verirse legacy response kirilmadan ERROR diagnostic doner', async () => {
    const prisma = makePrisma();
    const canonical = {
      computeCaseBalance: jest.fn().mockRejectedValue(new Error('engine down')),
    };
    const service = makeService(prisma, canonical);

    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    // Hesap servisi yokken tutar yazılmaz; neden yazılır
    expect(result).toMatchObject({ toplamBorc: null, sonBorc: null, kalanBorc: null, kalanAnapara: null, takipSonrasiFaiz: null });
    expect(result.hesaplanamamaNedeni).toContain('Faiz motoru yanıt vermedi');
    expect(canonical.computeCaseBalance).toHaveBeenCalledTimes(1);
    const legacy = await service.getLegacyCalculationSummary('tenant-1', 'case-1', '2026-06-21');
    expect(result.asilAlacak).toBe(1000);
    expect(result.kalemTuru).toBe('PRINCIPAL');
    expect(result.canonicalShadow).toMatchObject({
      status: 'ERROR',
      source: 'computeCaseBalance',
      asOfDate: '2026-06-21',
      alignmentStatus: 'SCOPE_MISMATCH',
      comparisonScope: 'RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE',
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
      canonicalTotalDuePaymentScope: 'NET_OF_PAYMENTS',
      canonicalInterestPaymentScope: 'GROSS_INTEREST',
      legacyToplamBorcPaymentScope: 'GROSS_OF_COLLECTIONS',
      legacySonBorcPaymentScope: 'GROSS_OF_COLLECTIONS',
      legacyKalanBorcPaymentScope: 'NET_OF_COLLECTIONS',
      legacyPaymentSource: 'COLLECTIONS_STATUS_NOT_CANCELLED',
      canonicalPaymentSource: 'LEDGER_CONFIRMED_OR_CONFIRMED_COLLECTION_FALLBACK',
      paymentSourceParity: 'NOT_PROVEN',
      paymentSourceParityReason: 'LEGACY_COLLECTION_FILTER_DIFFERS_FROM_CANONICAL_PAYMENT_MAPPER',
      legacyToplamBorc: legacy.toplamBorc,
      legacySonBorc: legacy.sonBorc,
      legacyToplamTahsilat: result.toplamTahsilat,
      legacyKalanBorc: legacy.kalanBorc,
      legacyTahsilHarci: legacy.pesinHarcHaricTahsilHarci,
      legacyIcraMasraflari: legacy.icraMasraflari,
      legacyVekaletUcreti: legacy.vekaletUcreti,
      legacyCurrency: 'TRY',
      canonicalTotalDue: null,
      canonicalProjectionCostsTotal: null,
      canonicalProjectionAncillariesTotal: null,
      canonicalProjectedTotalDue: null,
      canonicalClaimOnlyTotal: null,
      canonicalProjectedWithCosts: null,
      canonicalProjectedWithCostsAndAncillaries: null,
      rawDelta: null,
      matchStatus: 'ERROR',
      errorCode: 'CANONICAL_SHADOW_COMPUTE_FAILED',
    });
    expect(result.canonicalShadow.scopeComparisonMatrix).toHaveLength(9);
    expect(result.canonicalShadow.scopeComparisonMatrix.every(hasUnavailableScopeStatus)).toBe(true);
    expect(result.canonicalShadow.scopeComparisonMatrix).toEqual(expect.arrayContaining([
      expect.objectContaining({
        legacyField: 'toplamBorc',
        paymentScopeAlignment: 'MISMATCH_NET_TO_GROSS',
        paymentSourceParity: 'NOT_PROVEN',
      }),
      expect.objectContaining({
        legacyField: 'kalanBorc',
        paymentScopeAlignment: 'POSSIBLE_NET_TO_NET',
        paymentSourceParity: 'NOT_PROVEN',
      }),
    ]));
    expect((result.canonicalShadow as any).error).toBeUndefined();
    expect(JSON.stringify(result.canonicalShadow)).not.toContain('engine down');
    expect(result.canonicalCompatibility).toMatchObject({
      status: 'UNAVAILABLE',
      canonical: null,
      unavailableReason: 'CANONICAL_COMPUTE_FAILED',
    });
  });

  it('canonical servis yoksa UNAVAILABLE stable errorCode doner', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);

    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    // Hesap servisi yokken tutar yazılmaz; neden yazılır
    expect(result).toMatchObject({ toplamBorc: null, sonBorc: null, kalanBorc: null, kalanAnapara: null, takipSonrasiFaiz: null });
    expect(result.hesaplanamamaNedeni).toContain('Faiz motoru yanıt vermedi');
    const legacy = await service.getLegacyCalculationSummary('tenant-1', 'case-1', '2026-06-21');
    expect(result.asilAlacak).toBe(1000);
    expect(result.canonicalShadow).toMatchObject({
      status: 'UNAVAILABLE',
      source: 'computeCaseBalance',
      asOfDate: '2026-06-21',
      alignmentStatus: 'SCOPE_MISMATCH',
      comparisonScope: 'RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE',
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
      canonicalTotalDuePaymentScope: 'NET_OF_PAYMENTS',
      canonicalInterestPaymentScope: 'GROSS_INTEREST',
      legacyToplamBorcPaymentScope: 'GROSS_OF_COLLECTIONS',
      legacySonBorcPaymentScope: 'GROSS_OF_COLLECTIONS',
      legacyKalanBorcPaymentScope: 'NET_OF_COLLECTIONS',
      legacyPaymentSource: 'COLLECTIONS_STATUS_NOT_CANCELLED',
      canonicalPaymentSource: 'LEDGER_CONFIRMED_OR_CONFIRMED_COLLECTION_FALLBACK',
      paymentSourceParity: 'NOT_PROVEN',
      paymentSourceParityReason: 'LEGACY_COLLECTION_FILTER_DIFFERS_FROM_CANONICAL_PAYMENT_MAPPER',
      legacyToplamBorc: legacy.toplamBorc,
      legacySonBorc: legacy.sonBorc,
      legacyToplamTahsilat: result.toplamTahsilat,
      legacyKalanBorc: legacy.kalanBorc,
      legacyTahsilHarci: legacy.pesinHarcHaricTahsilHarci,
      legacyIcraMasraflari: legacy.icraMasraflari,
      legacyVekaletUcreti: legacy.vekaletUcreti,
      legacyCurrency: 'TRY',
      canonicalTotalDue: null,
      canonicalProjectionCostsTotal: null,
      canonicalProjectionAncillariesTotal: null,
      canonicalProjectedTotalDue: null,
      canonicalClaimOnlyTotal: null,
      canonicalProjectedWithCosts: null,
      canonicalProjectedWithCostsAndAncillaries: null,
      rawDelta: null,
      matchStatus: 'UNAVAILABLE',
      errorCode: 'CASE_BALANCE_SERVICE_UNAVAILABLE',
    });
    expect(result.canonicalShadow.scopeComparisonMatrix).toHaveLength(9);
    expect(result.canonicalShadow.scopeComparisonMatrix.every(hasUnavailableScopeStatus)).toBe(true);
    expect(result.canonicalShadow.scopeComparisonMatrix).toEqual(expect.arrayContaining([
      expect.objectContaining({
        legacyField: 'sonBorc',
        paymentScopeAlignment: 'MISMATCH_NET_TO_GROSS',
        paymentSourceParity: 'NOT_PROVEN',
      }),
      expect.objectContaining({
        legacyField: 'kalanBorc',
        paymentScopeAlignment: 'POSSIBLE_NET_TO_NET',
        paymentSourceParity: 'NOT_PROVEN',
      }),
    ]));
    expect(result.canonicalCompatibility).toMatchObject({
      status: 'UNAVAILABLE',
      canonical: null,
      unavailableReason: 'CASE_BALANCE_SERVICE_UNAVAILABLE',
    });
  });

  it('legacySonBorc sifirsa deltaPercent null ve LEGACY_ZERO doner', async () => {
    const prisma = makePrisma();
    const canonical = makeCanonical();
    const service = makeService(prisma, canonical);

    const shadow = await (service as any).buildCalculationSummaryCanonicalShadow(
      'tenant-1',
      'case-1',
      '2026-06-21',
      legacyShadowInput({ legacySonBorc: 0, legacyKalanBorc: 0 }),
    );

    expect(canonical.computeCaseBalance).toHaveBeenCalledWith('tenant-1', 'case-1', '2026-06-21');
    expect(shadow).toMatchObject({
      alignmentStatus: 'SCOPE_MISMATCH',
      comparisonScope: 'RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE',
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
      canonicalTotalDue: 1234.56,
      canonicalProjectionCostsTotal: 12.5,
      canonicalProjectionAncillariesTotal: 100,
      canonicalProjectedTotalDue: 1347.06,
      canonicalClaimOnlyTotal: 1234.56,
      canonicalProjectedWithCosts: 1247.06,
      canonicalProjectedWithCostsAndAncillaries: 1347.06,
      rawDelta: 1234.56,
    });
    expect(shadow.scopeComparisonMatrix).toContainEqual({
      legacyField: 'sonBorc',
      canonicalScope: 'CLAIM_ONLY',
      legacyValue: 0,
      canonicalValue: 1234.56,
      delta: 1234.56,
      deltaPercent: null,
      scopeStatus: 'CANDIDATE_ONLY',
      paymentScopeAlignment: 'MISMATCH_NET_TO_GROSS',
      paymentSourceParity: 'NOT_PROVEN',
    });
    expect(shadow.scopeComparisonMatrix).toContainEqual({
      legacyField: 'kalanBorc',
      canonicalScope: 'CLAIM_ONLY',
      legacyValue: 0,
      canonicalValue: 1234.56,
      delta: 1234.56,
      deltaPercent: null,
      scopeStatus: 'CANDIDATE_ONLY',
      paymentScopeAlignment: 'POSSIBLE_NET_TO_NET',
      paymentSourceParity: 'NOT_PROVEN',
    });
    expect(shadow.currencyResults[0]).toMatchObject({
      currency: 'TRY',
      totalDue: 1234.56,
      canonicalTotalDue: 1234.56,
      delta: 1234.56,
      deltaPercent: null,
      rawDelta: 1234.56,
      matchStatus: 'LEGACY_ZERO',
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
    });
  });

  it('legacy para birimi disindaki canonical currency CURRENCY_MISMATCH olur', async () => {
    const prisma = makePrisma();
    const canonical = makeCanonical({
      currencyResults: [
        {
          currency: 'USD',
          result: {
            totalDue: 500,
            totalInterest: 0,
            preEnforcementInterest: 0,
            postEnforcementInterest: 0,
          },
        },
      ],
    });
    const service = makeService(prisma, canonical);

    const shadow = await (service as any).buildCalculationSummaryCanonicalShadow(
      'tenant-1',
      'case-1',
      '2026-06-21',
      legacyShadowInput(),
    );

    expect(shadow).toMatchObject({
      canonicalTotalDue: null,
      canonicalProjectionCostsTotal: 12.5,
      canonicalProjectionAncillariesTotal: 100,
      canonicalProjectedTotalDue: null,
      canonicalClaimOnlyTotal: null,
      canonicalProjectedWithCosts: null,
      canonicalProjectedWithCostsAndAncillaries: null,
      rawDelta: null,
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
    });
    expect(shadow.scopeComparisonMatrix).toHaveLength(9);
    expect(shadow.scopeComparisonMatrix.every(hasUnavailableScopeStatus)).toBe(true);
    expect(shadow.scopeComparisonMatrix).toEqual(expect.arrayContaining([
      expect.objectContaining({
        legacyField: 'toplamBorc',
        paymentScopeAlignment: 'MISMATCH_NET_TO_GROSS',
        paymentSourceParity: 'NOT_PROVEN',
      }),
      expect.objectContaining({
        legacyField: 'kalanBorc',
        paymentScopeAlignment: 'POSSIBLE_NET_TO_NET',
        paymentSourceParity: 'NOT_PROVEN',
      }),
    ]));
    expect(shadow.currencyResults[0]).toMatchObject({
      currency: 'USD',
      totalDue: 500,
      canonicalTotalDue: 500,
      delta: null,
      deltaPercent: null,
      rawDelta: null,
      alignmentStatus: 'SCOPE_MISMATCH',
      comparisonScope: 'RAW_LEGACY_SON_BORC_VS_CANONICAL_TOTAL_DUE',
      canonicalProjectionCurrencyScope: 'UNSCOPED_CASE_CURRENCY_ASSUMED',
      canonicalProjectionCurrency: 'TRY',
      matchStatusInterpretation: 'RAW_DELTA_DIAGNOSTIC_ONLY',
      matchStatus: 'CURRENCY_MISMATCH',
    });
  });
});

describe('K3-L KP-7 / KP-3: legacy hesap özeti — tarih kapsamı ve talep edilmiş işlemiş faiz (eklemeli bilgi)', () => {
  it('hesap tarihinden sonraki kayıtlı tahsilat ayrıca yazılır; toplamTahsilat değişmez, kalanBorc motorun o günkü kalanıdır', async () => {
    const prisma = makePrisma({
      collections: [
        { id: 'c1', status: 'CONFIRMED', amount: 300, date: new Date('2026-06-01T00:00:00.000Z') },
        { id: 'c2', status: 'CONFIRMED', amount: 120, date: new Date('2026-07-05T00:00:00.000Z') },
      ],
    });
    const service = makeService(prisma, makeCanonical());

    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    // Tahsilat toplamı tarih süzgeçsizdir: 300 + 120
    expect(result.toplamTahsilat).toBe(420);
    expect(result.kalanBorc).toBe(1234.56);
    // Yeni bilgi: 120'si hesap tarihinden (21.06) sonra
    expect(result.hesapTarihindenSonrakiTahsilat).toBe(120);
    expect(result.hesapTarihindenSonrakiTahsilatAdedi).toBe(1);
  });

  it('talep edilmiş işlemiş faiz görünür, hesaba dahil değil; faiz kalemi tazminat SAYILMAZ (ortak okuma ayrımı)', async () => {
    const prisma = makePrisma({
      claimItems: [
        { id: 'i1', itemType: 'PRE_INTEREST', status: 'ACTIVE', amount: 500, demandedAmount: null, currency: 'TRY' },
        { id: 'i0', itemType: 'INTEREST', status: 'ACTIVE', amount: 0, demandedAmount: null, currency: 'TRY' },
        { id: 'i9', itemType: 'POST_INTEREST', status: 'WAIVED', amount: 90, demandedAmount: 90, currency: 'TRY' },
      ],
    });
    const service = makeService(prisma, makeCanonical());

    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    expect(result.talepEdilenIslemisFaiz).toEqual({
      hesabaDahil: false,
      gerekce: 'TALEP_EDILEN_ISLEMIS_FAIZ_HESAPLAMAYA_DAHIL_DEGIL',
      toplamParaBirimiBazinda: { TRY: 500 },
      kalemler: [{ claimItemId: 'i1', kalemTuru: 'PRE_INTEREST', paraBirimi: 'TRY', tutar: 500 }],
    });
    // Hiçbir toplama eklenmedi; faiz kalemleri kesin tazminat olarak okunmadı
    expect(result.tazminat).toBe(0);
    expect(result.takipOncesiFaiz).toBe(0);
    expect(result.takipTutari).toBe(result.asilAlacak + result.tazminat + result.komisyon);
  });

  it('talep edilmiş faiz kaydı yoksa alan null', async () => {
    const service = makeService(makePrisma(), makeCanonical());
    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');
    expect(result.talepEdilenIslemisFaiz).toBeNull();
    expect(result.hesapTarihindenSonrakiTahsilat).toBe(0);
  });
});

describe('K3-L KP-2: legacy hesap özeti — dosya faiz türü ve kaynağı (eklemeli bilgi; tür değiştirilmez)', () => {
  it('eski dosya (kaynak kaydı yok) + YASAL → uyarı: doğrulanamadı; tür aynen', async () => {
    const service = makeService(makePrisma({ interestType: 'YASAL', metadata: null }), makeCanonical());
    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    expect(result.dosyaFaizTuru).toMatchObject({ tur: 'YASAL', kaynak: 'DOGRULANAMADI' });
    expect(result.dosyaFaizTuru.uyari).toContain('kaynağı doğrulanamadı');
  });

  it('açılışta seçilmemiş (sistem varsayılanı) → uyarı: kesin tercih sayılmaz', async () => {
    const service = makeService(
      makePrisma({ interestType: 'YASAL', metadata: { interestTypeSource: 'SYSTEM_DEFAULT' } }),
      makeCanonical(),
    );
    const result = await service.getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    expect(result.dosyaFaizTuru).toMatchObject({ tur: 'YASAL', kaynak: 'SISTEM_VARSAYILANI' });
    expect(result.dosyaFaizTuru.uyari).toContain('Kesin tercih sayılmaz');
  });

  it('açıkça seçilmiş YASAL ya da YASAL dışı tür → uyarı yok', async () => {
    const explicit = await makeService(
      makePrisma({ interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } }),
      makeCanonical(),
    ).getCalculationSummary('tenant-1', 'case-1', '2026-06-21');
    const ticari = await makeService(makePrisma({ interestType: 'TICARI', metadata: null }), makeCanonical())
      .getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    expect(explicit.dosyaFaizTuru).toEqual({ tur: 'YASAL', kaynak: 'ACIK_SECIM', uyari: null });
    expect(ticari.dosyaFaizTuru).toEqual({ tur: 'TICARI', kaynak: 'DOGRULANAMADI', uyari: null });
  });
});

describe('Legacy hesap özeti — para birimi bağlamı (tutar çevrilmez; tek toplam gösterilemezse alan boştur)', () => {
  const summaryOf = (overrides: Record<string, any>) =>
    makeService(makePrisma(overrides), makeCanonical()).getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

  it('TL dosya: tek toplam gösterilebilir, bütün alanlar TRY', async () => {
    const result = await summaryOf({ dues: [{ id: 'due-1', type: 'PRINCIPAL', amount: 1000, currency: 'TRY' }] });

    expect(result.paraBirimiDurumu).toMatchObject({
      dosyaParaBirimi: 'TRY',
      durum: 'TEK_PARA_BIRIMI_TL',
      toplamGosterilebilir: true,
      gerekce: null,
      mesaj: null,
      asilAlacakParaBirimiBazinda: [{ paraBirimi: 'TRY', tutar: 1000 }],
    });
    expect(Object.values(result.paraBirimiDurumu.alanlar).every((alan: any) => alan.durum === 'GECERLI' && alan.paraBirimi === 'TRY')).toBe(true);
  });

  it('dövizli dosya: sabit tarife satırları TL dosyayla aynı; orana bağlı satırlar, toplam ve kalan boştur, nedeni yazılıdır', async () => {
    const tl = await summaryOf({ dues: [{ id: 'due-1', type: 'PRINCIPAL', amount: 10_000, currency: 'TRY' }] });
    const usd = await summaryOf({
      currency: 'USD',
      dues: [{ id: 'due-1', type: 'PRINCIPAL', amount: 10_000, currency: 'USD' }],
      collections: [{ id: 'c1', status: 'CONFIRMED', amount: 1_000, currency: 'USD', date: new Date('2026-06-01T00:00:00.000Z') }],
    });

    for (const field of ['basvurmaHarci', 'vekaletHarci', 'dosyaGideri', 'tebligatGideri', 'vekaletPulu'] as const) {
      expect(usd[field]).toBe(tl[field]);
      expect(usd[field]).toBeGreaterThan(0);
    }
    // S42: TL tarifesinin oranı döviz tutarına uygulanmaz
    expect(usd).toMatchObject({ pesinHarc: null, icraMasraflari: null, pesinHarcDahilTahsilHarci: null, pesinHarcHaricTahsilHarci: null, vekaletUcreti: null });
    // Dövizli dosyada tek toplam yoktur; motorun taklidi yalnız TL satırı verdiği için USD faiz ve kalan da boştur
    expect(usd).toMatchObject({ asilAlacak: 10_000, toplamBorc: null, sonBorc: null, kalanBorc: null, takipSonrasiFaiz: null, kalanAnapara: null });
    expect(usd.hesaplanamamaNedeni).toContain('USD cinsindendir');

    expect(usd.paraBirimiDurumu).toMatchObject({
      dosyaParaBirimi: 'USD',
      durum: 'TEK_PARA_BIRIMI_DOVIZ',
      toplamGosterilebilir: false,
      gerekce: 'DOVIZ_ALACAK_ILE_TL_TARIFE_TEK_TOPLAMDA_BIRLESTIRILEMEZ',
      alacakParaBirimi: 'USD',
      asilAlacakParaBirimiBazinda: [{ paraBirimi: 'USD', tutar: 10_000 }],
      tahsilatParaBirimiBazinda: [{ paraBirimi: 'USD', tutar: 1_000 }],
    });
    const alanlar = usd.paraBirimiDurumu.alanlar;
    expect(alanlar.asilAlacak).toEqual({ paraBirimi: 'USD', durum: 'GECERLI' });
    expect(alanlar.toplamTahsilat).toEqual({ paraBirimi: 'USD', durum: 'GECERLI' });
    expect(alanlar.basvurmaHarci).toEqual({ paraBirimi: 'TRY', durum: 'GECERLI' });
    for (const field of ['pesinHarc', 'icraMasraflari', 'pesinHarcDahilTahsilHarci', 'pesinHarcHaricTahsilHarci', 'vekaletUcreti'] as const) {
      expect(alanlar[field]).toEqual({ paraBirimi: null, durum: 'HESAPLANAMADI' });
    }
    for (const field of ['toplamBorc', 'sonBorc', 'kalanBorc', 'tahsilOranlari'] as const) {
      expect(alanlar[field]).toEqual({ paraBirimi: null, durum: 'GOSTERILEMEZ' });
    }
  });

  it('karma anapara: legacy asilAlacak tek sayıdır (değişmedi); blok tutarları para birimi bazında ayırır', async () => {
    const result = await summaryOf({
      currency: 'USD',
      dues: [
        { id: 'due-1', type: 'PRINCIPAL', amount: 10_000, currency: 'USD' },
        { id: 'due-2', type: 'PRINCIPAL', amount: 5_000, currency: 'EUR' },
        { id: 'due-3', type: 'PRINCIPAL', amount: 2_000, currency: 'TRY' },
        { id: 'due-4', type: 'EXPENSE', amount: 999, currency: 'GBP' }, // özet masraf kalemini okumaz → para birimi kümesine girmez
      ],
    });

    expect(result.asilAlacak).toBe(17_000);
    expect(result.paraBirimiDurumu).toMatchObject({
      durum: 'KARMA_PARA_BIRIMI',
      gerekce: 'FARKLI_PARA_BIRIMLERI_TEK_TOPLAMDA_BIRLESTIRILEMEZ',
      alacakParaBirimi: null,
      asilAlacakParaBirimiBazinda: [
        { paraBirimi: 'EUR', tutar: 5_000 },
        { paraBirimi: 'TRY', tutar: 2_000 },
        { paraBirimi: 'USD', tutar: 10_000 },
      ],
    });
    expect(result.paraBirimiDurumu.alanlar.asilAlacak).toEqual({ paraBirimi: null, durum: 'GOSTERILEMEZ' });
  });

  it('anapara kalemi yoksa dosya anaparası dosya para biriminde sayılır; mahsubu bekletilen tahsilat ayrı kümededir', async () => {
    const prisma = makePrisma({
      currency: 'EUR',
      dues: [],
      principalAmount: 500,
      collections: [
        { id: 'c1', status: 'CONFIRMED', amount: 100, currency: 'EUR', date: new Date('2026-06-01T00:00:00.000Z') },
        { id: 'c2', status: 'CONFIRMED', amount: 40, currency: 'EUR', date: new Date('2026-06-02T00:00:00.000Z') },
      ],
    });
    prisma.collectionAllocationHold.findMany.mockResolvedValue([
      { id: 'h1', collectionId: 'c2', amount: 40, currency: 'EUR', holdReason: 'DEBTOR_UNRESOLVED', createdAt: new Date() },
    ]);
    const result = await makeService(prisma, makeCanonical()).getCalculationSummary('tenant-1', 'case-1', '2026-06-21');

    expect(result.asilAlacak).toBe(500);
    expect(result.toplamTahsilat).toBe(100);
    expect(result.mahsubuBekleyenTahsilat).toBe(40);
    expect(result.paraBirimiDurumu).toMatchObject({
      durum: 'TEK_PARA_BIRIMI_DOVIZ',
      asilAlacakParaBirimiBazinda: [{ paraBirimi: 'EUR', tutar: 500 }],
      tahsilatParaBirimiBazinda: [{ paraBirimi: 'EUR', tutar: 100 }], // bekletilen 40 borçtan düşülen tahsilata girmez
    });
    expect(result.paraBirimiDurumu.alanlar.mahsubuBekleyenTahsilat).toEqual({ paraBirimi: 'EUR', durum: 'GECERLI' });
  });
});
