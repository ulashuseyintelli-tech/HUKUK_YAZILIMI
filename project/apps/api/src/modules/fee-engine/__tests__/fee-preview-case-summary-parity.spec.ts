import 'reflect-metadata';
import { CaseService } from '../../case/case.service';
import { TariffService } from '../../tariff/tariff.service';
import { FeeEngineService } from '../fee-engine.service';

/**
 * Sihirbaz önizlemesi ↔ dosya açıldıktan sonraki hesap özeti: AYNI girdi, AYNI masraf (owner kararı 12, kapanış ölçütü).
 *
 * Ölçülen kusur: aynı 10.000 TL genel alacak için sihirbaz paneli İCRA MASRAFLARI 0,00 gösteriyor, dosya açılınca hesap
 * özeti 1.431,10 yazıyordu. Burada GERÇEK `FeeEngineService.previewCalculation` (gerçek 2026 tarife dosyası) ile GERÇEK
 * `CaseService.getCalculationSummary` (Prisma yerine sahte veri katmanı; DB yok) karşılaştırılır.
 *
 * KAPSAM: masraf satırları, tahsil harcı ve vekâlet ücreti; takip türleri (S42: iki ekran aynı tarifeyi ve aynı profili okur).
 * Tarife yoksa ya da takip günü tarifede eksikse iki ekran da "hesaplanamadı" der; eski yılın tutarı kullanılmaz.
 */
function makePrisma(principal: number, debtorCount: number, overrides: Record<string, unknown> = {}) {
  return {
    case: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'case-1',
        type: 'GENERAL_EXECUTION',
        currency: 'TRY',
        principalAmount: principal,
        caseDate: new Date('2026-10-01T00:00:00.000Z'),
        dues: [{ id: 'due-1', type: 'ASIL_ALACAK', amount: principal, currency: 'TRY' }],
        collections: [],
        debtors: Array.from({ length: debtorCount }, (_, i) => ({ debtorId: `d${i}`, debtor: { name: `Borclu ${i}` } })),
        formType: null,
        claimItems: [],
        caseInstruments: [],
        ...overrides,
      }),
    },
    // Due görünümü bağlı kanonik kalemleri okur (varsayılan: bağlı kalem yok → Due aynen)
    claimItem: { findMany: jest.fn().mockResolvedValue([]) },
    collectionAllocationHold: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

describe('sihirbaz önizlemesi ↔ dosya hesap özeti — masraf, tahsil harcı ve vekâlet ücreti eşit (gerçek 2026 tarifesi)', () => {
  const stub = { allocationVerified: async () => true } as any; // soru 19-A: tahsilat ayrımı doğrulanmış dosya
  let fee: FeeEngineService;

  beforeAll(async () => {
    const tariffs = new TariffService();
    expect(tariffs.getTariff(2026)).toBeTruthy(); // test BAKTIĞI tarifeyi kanıtlar
    fee = new FeeEngineService(tariffs);
    await fee.onModuleInit();
  });

  const summaryOf = async (principal: number, debtorCount: number, overrides: Record<string, unknown> = {}, hesapTarihi = '2026-10-01', engine: FeeEngineService | undefined = fee) => {
    // Faizi olmayan alacak: motorun satırı asıl alacaktır (takip tutarı motor hesabından okunur)
    const canonical = {
      computeCaseBalance: async () => ({
        asOfDate: '2026-10-01', source: 'LEDGER', projections: { costs: {}, ancillaries: {} }, feeProjection: { groups: [] }, overpayments: { held: [], blocked: [] },
        diagnostics: { fatal: [], assembler: [], payments: [], currency: [], perCurrency: [] },
        currencyResults: [{
          currency: 'TRY', grossPrincipal: principal,
          result: { totalInterest: 0, preEnforcementInterest: 0, postEnforcementInterest: 0, allocations: [], segments: [], finalDebtStates: [{ claimId: 'k', currency: 'TRY', principal, accruedInterest: 0 }] },
        }],
      }),
    };
    const service = new CaseService(makePrisma(principal, debtorCount, overrides) as any, stub, stub, stub, stub, stub, stub, stub, stub, stub, canonical as any, ...Array(CaseService.length - 12).fill(undefined), engine as never);
    const summary: any = await service.getCalculationSummary('tenant-1', 'case-1', hesapTarihi);
    return summary;
  };

  it.each([
    [10_000, 1, 'GENERAL_EXECUTION', 'ILAMSIZ_GENEL'],
    [100_000, 1, 'CAMBIO', 'KAMBIYO_CEK'],
    [1_000_000, 2, 'JUDGMENT_ENFORCEMENT', 'ILAMLI'],
    [777_430, 1, 'EVICTION', 'ILAMSIZ_TAHLIYE'],
    [5_000_000, 3, 'BANKRUPTCY', 'IFLAS_ADI'],
  ])('takip %s TL, %s borçlu, %s: satırlar ve toplamlar eşit', async (principal, debtorCount, proceedingType, takipTuruCode) => {
    const summary = await summaryOf(principal, debtorCount, { proceedingType });

    // Özet kalemi ASIL_ALACAK + takip öncesi faiz 0 → takipTutari = anapara; önizleme aynı matrahla çağrılır
    expect(summary.takipTutari).toBe(principal);
    const preview = fee.previewCalculation({ principalAmount: summary.takipTutari, takipTuruCode, debtorCount, takipTarihi: '2026-10-01', hesapTarihi: '2026-10-01' });

    expect(preview.success).toBe(true);
    expect(preview.data!.breakdown).toEqual({
      basvurmaHarci: summary.basvurmaHarci,
      vekaletHarci: summary.vekaletHarci,
      pesinHarc: summary.pesinHarc,
      dosyaGideri: summary.dosyaGideri,
      tebligatGideri: summary.tebligatGideri,
      vekaletPulu: summary.vekaletPulu,
    });
    expect(preview.data!.estimatedFees).toBe(Math.round(summary.icraMasraflari * 100) / 100);
    expect([preview.data!.estimatedAttorneyFee, preview.data!.tahsilHarci]).toEqual([
      summary.vekaletUcreti, { oran: 0.0455, tutar: summary.pesinHarcDahilTahsilHarci, pesinHarcDusulmus: summary.pesinHarcHaricTahsilHarci },
    ]);
    // Sıfır olmayan: kusurun kendisi (panelde 0) bu testte kalıcı olarak yakalanır
    expect(preview.data!.estimatedFees).toBeGreaterThan(0);
  });

  it('vekâlet ücreti hesap gününün tarifesinden, dayanağıyla; sabit 9.000 / 600.000 yok', async () => {
    const once = await summaryOf(777_430, 1, {}, '2026-11-02');
    const sonra = await summaryOf(777_430, 1, {}, '2026-11-03');
    expect([once.vekaletUcreti, sonra.vekaletUcreti]).toEqual([122_614.5, 124_388.8]);
    expect(sonra.tarifeDurumu).toEqual({ nedenler: [], vekaletUcreti: { aciklama: expect.stringContaining('03.11.2026'), kaynak: expect.stringContaining('resmigazete.gov.tr'), odemeSuresindeTutar: 93_291.6 } });
  });

  it('tarife yılı kayıtlı değilse masraf ve ona bağlı satırlar boş, nedeni yazılı; vekâlet ücreti görünür', async () => {
    const summary = await summaryOf(777_430, 1, { caseDate: new Date('2027-01-04T00:00:00.000Z') }, '2027-01-05');
    expect(summary).toMatchObject({ basvurmaHarci: null, pesinHarc: null, tebligatGideri: null, icraMasraflari: null, pesinHarcDahilTahsilHarci: null, vekaletUcreti: 124_388.8 });
    expect(summary.tarifeDurumu.nedenler).toEqual(['2027 yılı harç tarifesi kayıtlı değil; harç ve masraflar hesaplanamadı.']);
  });

  it('tebligat ücreti takip gününde yürürlükte değilse yalnız o satır ve toplam boş', async () => {
    const summary = await summaryOf(777_430, 1, { caseDate: new Date('2025-02-03T00:00:00.000Z') });
    expect(summary).toMatchObject({ basvurmaHarci: 615.4, pesinHarc: 3_887.15, tebligatGideri: null, icraMasraflari: null, pesinHarcDahilTahsilHarci: 35_373.07 });
    expect(summary.tarifeDurumu.nedenler).toHaveLength(1);
  });

  it('yıl içinde değişen tebligat ücretinde takip gününün dönemi kullanılır (D05-07)', async () => {
    const summary = await summaryOf(777_430, 1, { caseDate: new Date('2026-05-04T00:00:00.000Z') });
    expect([summary.tebligatGideri, summary.tarifeDurumu.nedenler]).toEqual([265, []]);
  });

  it('tarife hizmeti yoksa sabit tutara düşülmez', async () => {
    const service = await summaryOf(777_430, 1, {}, '2026-10-01', null as never);
    expect(service).toMatchObject({ icraMasraflari: null, vekaletUcreti: null, takipTutari: 777_430 });
  });
});
