/**
 * K-07: ekranın okuduğu hesap dökümü. Gerçek motor + CaseBalanceService; prisma ve oran sağlayıcı sahte, oranlar sentetik.
 */
import { InterestEngineService } from '../../interest-engine.service';
import { PolicyGateV2Service } from '../../policy-gate/policy-gate-v2.service';
import { SegmentBuilderService } from '../../segments/segment-builder.service';
import { AllocationEngineService } from '../../allocation/allocation-engine.service';
import { TBK100AllocatorService } from '../../allocation/tbk100-allocator.service';
import { ClaimPriorityService } from '../../allocation/claim-priority.service';
import { VersionPinningService } from '../../version/version-pinning.service';
import { CaseBalanceService } from '../../orchestration/case-balance.service';
import { InterestTypeCode } from '../../types/domain.types';
import { unsupportedInterestReason } from '../../supported-types/interest-type-catalog';
import { interestRatesVerified, loadEngineAccount } from '../load-engine-account';

const engine = () =>
  new InterestEngineService(
    new PolicyGateV2Service(),
    new SegmentBuilderService(),
    new AllocationEngineService(new TBK100AllocatorService(), new ClaimPriorityService()),
    {} as never,
    { record: () => undefined, clearAll: () => undefined } as never,
    new VersionPinningService(),
  );

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const item = (p: Record<string, unknown>) => ({
  itemType: 'PRINCIPAL', currency: 'TRY', status: 'ACTIVE', metadata: null, interestType: null, interestTypeCode: null,
  interestRate: null, interestStartDate: null, interestRateSchedule: null, paymentConversions: null, interestAccrualStatus: 'ACCRUES', interestStartDateProvenance: null,
  description: null, attorneyFeeBasis: null,
  ...p,
  demandedAmount: p.amount,
});
const yasal = (p: Record<string, unknown>) => item({ interestType: 'YASAL', interestStartDate: d('2026-01-01'), ...p });
const RATES = [
  { id: 'r1', interestType: InterestTypeCode.LEGAL_3095, validFrom: '2025-12-01', validTo: '2026-01-31', annualRate: 0.365, sourceId: 'x', sourceName: 'TEST', publishedAt: '2025-01-01T00:00:00.000Z', currency: 'TRY' },
  { id: 'r2', interestType: InterestTypeCode.LEGAL_3095, validFrom: '2026-02-01', validTo: null, annualRate: 0.73, sourceId: 'x', sourceName: 'TEST', publishedAt: '2025-01-01T00:00:00.000Z', currency: 'TRY' },
];
const RATE_ROWS = [
  { id: 'r1', source: 'MANUAL', sourceRef: 'Sentetik karar 1', sourceUrl: 'https://example.test/1', gazetteDate: new Date('2025-11-30'), gazetteNumber: '1', verifiedAt: new Date('2025-12-02') },
  { id: 'r2', source: 'MANUAL', sourceRef: null },
];

async function account(items: unknown[], options: { rates?: unknown[]; asOf?: string; caseDate?: string; payments?: Array<[string, number]> } = {}) {
  const prisma = {
    case: { findFirst: async () => ({ interestType: null, interestStartDate: null, caseDate: options.caseDate ? d(options.caseDate) : null, metadata: null }) },
    claimItem: { findMany: async () => items },
    ledgerEntry: {
      findMany: async () => (options.payments ?? []).map(([day, amount], i) => ({
        id: `p${i}`, tenantId: 't1', caseId: 'c1', entryType: 'PAYMENT', status: 'CONFIRMED', amount, currency: 'TRY',
        entryDate: d(day), effectiveDate: d(day), sourceType: 'COLLECTION', reversesLedgerEntryId: null,
      })),
    },
    collection: { findMany: async () => [] },
    collectionOverpayment: { findMany: async () => [] },
    icrabotTimelineEntry: { findMany: async () => [] },
    rateSchedule: { findMany: jest.fn(async () => RATE_ROWS) },
  };
  const service = new CaseBalanceService(prisma as never, { getRatesForPeriod: async () => options.rates ?? RATES } as never, engine());
  const balance = await service.computeCaseBalance('t1', 'c1', options.asOf ?? '2026-03-02');
  return { account: await loadEngineAccount(prisma as never, { tenantId: 't1', caseId: 'c1', balance }), balance, prisma };
}

describe('dosya hesabının dökümü', () => {
  it('dönem dönem gün, oran, matrah, tutar ve oran satırının kendi kaynağını verir', async () => {
    const { account: result, prisma } = await account([yasal({ id: 'A', amount: 1000, description: 'Fatura 1' })]);
    expect(result.durum).toBe('HESAPLANDI');
    const [row] = result.paraBirimleri;
    expect(row.donemler).toEqual([
      expect.objectContaining({ alacak: 'Asıl Alacak — Fatura 1', baslangic: '2026-01-01', bitis: '2026-02-01', gun: 31, oranYuzde: 36.5, matrah: 1000, tutar: 31, kaynak: 'Sentetik karar 1' }),
      expect.objectContaining({ baslangic: '2026-02-01', bitis: '2026-03-02', gun: 29, oranYuzde: 73, matrah: 1000, tutar: 58, kaynak: 'MANUAL' }),
    ]);
    expect(row).toMatchObject({ asilAlacak: 1000, toplamFaiz: 89, masrafVeFeri: 0, toplamBorc: 1089, borcaSayilanTahsilat: 0, kalanBorc: 1089 });
    expect(result.kuralSurumu).toBeTruthy();
    // rate_schedule.tenantId büro kimliğidir; kiracı kimliğiyle doğrudan aranırsa kaynak hiç bulunmaz
    expect(prisma.rateSchedule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['r1', 'r2'] }, tenant: { tenantId: 't1' } } }));
  });

  it('oran satırının bağlantısı, Resmî Gazetesi ve doğrulama günü döneme taşınır', async () => {
    const { account: result } = await account([yasal({ id: 'A', amount: 1000 })]);
    expect(result.paraBirimleri[0].donemler[0]).toMatchObject({
      bolum: 'ASIL_ALACAK', oranNiteligi: null, uyarilar: [],
      oranSatirlari: [{ id: 'r1', kaynak: 'Sentetik karar 1', baglanti: 'https://example.test/1', resmiGazeteGunu: '2025-11-30', resmiGazeteSayisi: '1', dogrulamaGunu: '2025-12-02' }],
    });
  });

  it('aynı oranla birleşen iki satırın ikisi de dökümde durur', async () => {
    const { account: result, prisma } = await account([yasal({ id: 'A', amount: 1000 })], { rates: [RATES[0], { ...RATES[1], annualRate: 0.365 }] });
    const { donemler } = result.paraBirimleri[0];
    expect(donemler).toHaveLength(1);
    expect(donemler[0]).toMatchObject({ gun: 60, tutar: 60, kaynak: 'Sentetik karar 1; MANUAL' });
    expect(donemler[0].oranSatirlari.map((row) => row.id)).toEqual(['r1', 'r2']);
    expect(prisma.rateSchedule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['r1', 'r2'] }, tenant: { tenantId: 't1' } } }));
  });

  it('sözleşme çizelgesinden gelen oranın niteliği ve kaynağı, 3095 m.2/3 uyarısı döneme taşınır', async () => {
    const schedule = [{ kind: 'AKDI', currency: 'TRY', validFrom: '2026-01-01', validTo: null, annualRatePercent: 73, sourceReference: 'Sentetik sözleşme m.4' }];
    const own = await account([item({ id: 'A', amount: 1000, interestTypeCode: 'CONTRACTUAL', interestRate: 73, interestStartDate: d('2026-01-01'), interestRateSchedule: schedule })]);
    expect(own.account.paraBirimleri[0].donemler[0]).toMatchObject({ oranNiteligi: 'AKDI', kaynak: 'Akdi faiz: Sentetik sözleşme m.4', oranSatirlari: [] });
    const higher = await account([yasal({ id: 'A', amount: 1000, interestRateSchedule: schedule })], { asOf: '2026-02-01' });
    expect(higher.account.paraBirimleri[0].donemler[0]).toMatchObject({ oranYuzde: 73, oranNiteligi: 'TEMERRUT', uyarilar: [expect.stringContaining('m.2/3')] });
  });

  it('döviz alacağına çevrilen TL ödeme kuru ve kaynağıyla yazılır', async () => {
    const usd = item({
      id: 'A', amount: 1000, currency: 'USD', interestTypeCode: 'MEVDUAT_USD_KAMU', interestStartDate: d('2026-01-01'),
      interestRateSchedule: [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2026-01-01', validTo: '2026-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı' }],
      paymentConversions: [{ paymentId: 'p0', paymentCurrency: 'TRY', rateDate: '2026-01-11', rate: 40, sourceReference: 'Sentetik kur bülteni' }],
    });
    const { account: result } = await account([usd], { payments: [['2026-01-11', 10_000]], asOf: '2026-01-21' });
    expect(result.paraBirimleri).toHaveLength(1);
    expect(result.paraBirimleri[0]).toMatchObject({
      paraBirimi: 'USD', toplamFaiz: 1.75, borcaSayilanTahsilat: 250, kalanBorc: 751.75,
      cevrilenOdemeler: [{ odemeId: 'p0', gun: '2026-01-11', tutar: 10_000, paraBirimi: 'TRY', kur: 40, kurGunu: '2026-01-11', kaynak: 'Sentetik kur bülteni', karsilik: 250 }],
    });
  });

  it('kayıtlı masraf toplam borca bir kez girer; tahsilat faiz ve asıl alacaktan düşülür', async () => {
    const { account: result } = await account(
      [yasal({ id: 'A', amount: 1000 }), item({ id: 'M', itemType: 'EXPENSE', amount: 200, interestAccrualStatus: null })],
      { payments: [['2026-02-01', 131]] },
    );
    const [row] = result.paraBirimleri;
    expect(row.masrafVeFeri).toBe(200);
    expect(row.borcaSayilanTahsilat).toBe(131);
    expect(Math.round((row.toplamBorc! - row.borcaSayilanTahsilat! - row.kalanBorc!) * 100)).toBe(0);
    expect(row.toplamBorc).toBe(Math.round((1200 + row.toplamFaiz!) * 100) / 100);
  });

  // E-1: masraf ve yan alacağın faizi hesaba girmiyorsa bu, sonuçta yazılır
  it.each([
    ['ACCRUES', 'Yargılama Gideri: faiz dayanağı belirlenmedi (faiz başlangıcının dayanağı seçilmemiş); bu kaleme faiz işletilmedi.'],
    ['UNKNOWN', 'Yargılama Gideri: faiz dayanağı belirlenmedi (faiz işleyip işlemeyeceği seçilmemiş); bu kaleme faiz işletilmedi.'],
    [null, 'Yargılama Gideri: faiz dayanağı belirlenmedi (faiz işleyip işlemeyeceği seçilmemiş); bu kaleme faiz işletilmedi.'],
  ])('faizi hesaba girmeyen yan alacak uyarıyla görünür: %s', async (interestAccrualStatus, uyari) => {
    const { account: result } = await account([
      yasal({ id: 'A', amount: 1000 }),
      yasal({ id: 'F', itemType: 'YARGILAMA_GIDERI', amount: 500, interestAccrualStatus, interestTypeCode: 'LEGAL_3095' }),
    ]);
    expect(result.paraBirimleri[0]).toMatchObject({ durum: 'HESAPLANDI', toplamFaiz: 89, masrafVeFeri: 500, uyarilar: [uyari] });
  });

  it('faiz istenmeyen ve iptal edilmiş yan alacak uyarı üretmez', async () => {
    const { account: result } = await account([
      yasal({ id: 'A', amount: 1000 }),
      item({ id: 'M', itemType: 'EXPENSE', amount: 200, interestAccrualStatus: 'NO_INTEREST' }),
      item({ id: 'X', itemType: 'EXPENSE', amount: 300, status: 'CANCELLED', interestAccrualStatus: 'UNKNOWN' }),
    ]);
    expect(result.paraBirimleri[0]).toMatchObject({ masrafVeFeri: 200, uyarilar: [] });
  });

  // E-3: takip öncesi işlemiş faiz kaydı toplama girmiyorsa sonuç bunu söyler
  it('takip günü yazılı değilse kayıtlı takip öncesi faizle hesap durur; tutar ve neden görünür', async () => {
    const { account: result } = await account([yasal({ id: 'A', amount: 1000 }), item({ id: 'I', itemType: 'PRE_INTEREST', amount: 1250.5 })]);
    expect(result.paraBirimleri[0]).toMatchObject({ durum: 'HESAPLANMADI', toplamBorc: null, kayitliFaizHaric: 1250.5, kayitliFaizDahil: 0 });
    expect(result.paraBirimleri[0].gerekceler.join(' ')).toContain('takip öncesi faiz kayıtlı ama takip günü kayıtlı değil');
  });

  it('kayıtlı takip öncesi faiz bir kez toplama girer; motor o dönemi yeniden hesaplamaz', async () => {
    const { account: result } = await account(
      [yasal({ id: 'A', amount: 1000 }), item({ id: 'I', itemType: 'PRE_INTEREST', amount: 31 })], { caseDate: '2026-02-01' });
    expect(result.paraBirimleri[0]).toMatchObject({ takipOncesiFaiz: 31, takipSonrasiFaiz: 58, toplamBorc: 1089, kalanBorc: 1089, kayitliFaizDahil: 31, kayitliFaizHaric: 0, uyarilar: [] });
  });

  it('toplama girmeyen takip sonrası faiz kaydı tutarı ve uyarısıyla yazılır', async () => {
    const { account: result } = await account([yasal({ id: 'A', amount: 1000 }), item({ id: 'I', itemType: 'POST_INTEREST', amount: 1250.5 })]);
    expect(result.paraBirimleri[0]).toMatchObject({
      toplamBorc: 1089, kayitliFaizHaric: 1250.5, kayitliFaizDahil: 0,
      uyarilar: ['Kayıtlı işlemiş faiz (1.250,50 TL) bu hesaba girmedi; toplam borca eklenmedi.'],
    });
  });

  it('motorun hesaba kattığı kayıtlı faiz dahil yazılır, "girmedi" uyarısı çıkmaz', async () => {
    const { balance, prisma } = await account([yasal({ id: 'A', amount: 1000 })]);
    const merged = { ...balance, recordedInterestItems: [{ claimItemId: 'I', itemType: 'PRE_INTEREST', amount: 250, currency: 'TRY' }] };
    const result = await loadEngineAccount(prisma as never, { tenantId: 't1', caseId: 'c1', balance: merged });
    expect(result.paraBirimleri[0]).toMatchObject({ kayitliFaizHaric: 0, kayitliFaizDahil: 250, uyarilar: [] });
  });

  // E-5: borcu aşan ve hesap gününden sonraki tahsilat kaybolmaz
  it('borcu aşan ve hesap gününden sonraki tahsilat ayrı yazılır', async () => {
    const { account: result } = await account([yasal({ id: 'A', amount: 1000 })], { payments: [['2026-02-01', 5000], ['2026-03-03', 40.25]] });
    expect(result.paraBirimleri[0]).toMatchObject({ borcaSayilanTahsilat: 1031, borcuAsanTahsilat: 3969, sonrakiTahsilat: 40.25, kalanBorc: 0 });
  });

  it('tahsilat borcu aşmıyorsa fark sıfırdır; hesap durduysa aşan tutar bilinmez, sonraki tahsilat yine yazılır', async () => {
    const paid = await account([yasal({ id: 'A', amount: 1000 })], { payments: [['2026-02-01', 100]] });
    expect(paid.account.paraBirimleri[0]).toMatchObject({ borcuAsanTahsilat: 0, sonrakiTahsilat: 0 });
    const stopped = await account([item({ id: 'A', amount: 500 })], { payments: [['2026-04-01', 10]] });
    expect(stopped.account.paraBirimleri[0]).toMatchObject({ borcuAsanTahsilat: null, sonrakiTahsilat: 10 });
  });

  it('oran eksikse faiz, toplam ve kalan boş kalır; gerekçe alacağın adını ve eksik günleri söyler', async () => {
    const { account: result } = await account([yasal({ id: 'cmkalem1', amount: 1000, description: 'Kira' })], { rates: [RATES[1]] });
    expect(result.durum).toBe('HESAPLANMADI');
    const [row] = result.paraBirimleri;
    expect(row).toMatchObject({ asilAlacak: 1000, toplamFaiz: null, takipOncesiFaiz: null, takipSonrasiFaiz: null, toplamBorc: null, kalanBorc: null, donemler: [] });
    const text = row.gerekceler.join(' ');
    expect(text).toContain('Asıl Alacak — Kira');
    expect(text).toContain('2026-01-01');
    expect(text).not.toMatch(/cmkalem1|LEGAL_3095|RATE_COVERAGE/);
    // Her neden koduyla da döner; cümleler `gerekceler` ile aynı sıradadır
    expect(row.nedenler.map((neden) => neden.kod)).toEqual(['INTEREST_UNRESOLVED', 'RATE_COVERAGE_MISSING', 'RATE_COVERAGE_MISSING']);
    expect(row.nedenler.map((neden) => neden.metin)).toEqual(row.gerekceler);
  });

  // E-2: ön izlemede reddedilen tür dosya hesabında da hesaplanmaz; oran satırı bulunsa bile
  it('desteklenmeyen faiz türünde hesap durur ve listedeki neden yazılır; öteki kalem de kesin toplam üretmez', async () => {
    const mevduat = InterestTypeCode.MEVDUAT_TL_BANKALARCA;
    const { account: result, balance } = await account(
      [yasal({ id: 'A', amount: 1000 }), yasal({ id: 'cmkalem2', amount: 500, interestType: 'OZEL', interestTypeCode: mevduat })],
      { rates: [...RATES, { ...RATES[1], id: 'r3', interestType: mevduat, validFrom: '2025-01-01' }] },
    );
    const [row] = result.paraBirimleri;
    expect(row).toMatchObject({ durum: 'HESAPLANMADI', asilAlacak: 1500, toplamFaiz: null, toplamBorc: null, donemler: [] });
    expect(row.gerekceler.join(' ')).toContain(unsupportedInterestReason(mevduat));
    expect(row.gerekceler.join(' ')).not.toContain(mevduat);
    expect(balance.unsimulatedPrincipals).toEqual([expect.objectContaining({ claimItemId: 'cmkalem2', kind: 'UNRESOLVED', reasonCode: 'UNSUPPORTED_INTEREST_TYPE' })]);
  });

  it('faiz türü seçilmemişse gerekçe bunu söyler, sıfır yazmaz', async () => {
    const { account: result } = await account([item({ id: 'A', amount: 500 })]);
    expect(result.paraBirimleri[0].toplamFaiz).toBeNull();
    expect(result.paraBirimleri[0].gerekceler.join(' ')).toContain('faiz türü seçilmemiş');
  });

  it('faiz başlangıcı hesap gününden sonraysa faiz sıfırdır ve nedeni yazılır', async () => {
    const { account: result } = await account([yasal({ id: 'A', amount: 500, interestStartDate: d('2026-05-01') })]);
    expect(result.paraBirimleri[0]).toMatchObject({
      durum: 'HESAPLANDI', toplamFaiz: 0, kalanBorc: 500, uyarilar: ['Faiz, 02.03.2026 gününden sonra başlıyor; bu hesapta henüz faiz işlemedi.'],
    });
  });

  it('alacak yoksa boş dosya gerekçesi döner', async () => {
    const { account: result } = await account([]);
    expect(result).toMatchObject({ durum: 'HESAPLANMADI', paraBirimleri: [], gerekceler: ['Dosyada hesaplanacak alacak kalemi yok.'], nedenler: [{ kod: 'NO_CLAIM_ITEM', metin: 'Dosyada hesaplanacak alacak kalemi yok.' }] });
  });
});

describe('faiz oranlarının doğrulanmışlığı (ekran uyarısı)', () => {
  const rows = [{ id: 'r1', verifiedAt: d('2026-01-05') }, { id: 'r2', verifiedAt: d('2026-01-06') }, { id: 'r3', verifiedAt: null }];
  const findMany = jest.fn(async ({ where }: any) => rows.filter((row) => where.id.in.includes(row.id)));
  const oku = (segments: unknown[]) => interestRatesVerified({ rateSchedule: { findMany } } as never, 't1', segments as never);

  it.each([
    ['bütün dönemler doğrulanmış satırdan', [{ rateId: 'r1' }, { rateId: 'r1', rateIds: ['r1', 'r2'] }], true],
    ['tek dönem doğrulanmamış', [{ rateId: 'r1' }, { rateId: 'r3' }], false],
    ['birleşen satırlardan biri doğrulanmamış', [{ rateId: 'r1', rateIds: ['r1', 'r3'] }], false],
    ['satırı bulunamayan dönem', [{ rateId: 'r1' }, { rateId: 'silinmis' }], false],
    ['alacağa elle yazılmış oran', [{ rateId: 'r1' }, { rateId: 'FIXED' }], false],
    ['kayıttan gelen takip öncesi faiz', [{ rateId: 'r1' }, { rateId: 'r1', component: 'RECORDED_INTEREST' }], false],
    ['dönem yok', [], false],
  ])('%s', async (_ad, segments, beklenen) => {
    expect(await oku(segments)).toBe(beklenen);
  });

  it('oran satırını yalnız kiracının bürosunda arar', async () => {
    await oku([{ rateId: 'r1' }]);
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: { in: ['r1'] }, tenant: { tenantId: 't1' } } }));
  });
});
