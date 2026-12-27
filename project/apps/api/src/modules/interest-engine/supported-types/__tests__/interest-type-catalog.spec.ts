/**
 * K-19 / K-27: faiz türü listesi sunucuda tek kaynaktır. Desteklenmeyen tür hesaplanmaz ve nedeni yazılır; benzer türe düşülmez.
 */
import { InterestTypeCode } from '../../types/domain.types';
import { InterestEngineService } from '../../interest-engine.service';
import { requiresFixedRate } from '@shared/types';
import { INTEREST_TYPE_CATALOG, UNSUPPORTED_INTEREST_CLAIMS, unsupportedInterestReason } from '../interest-type-catalog';

describe('faiz türü listesi', () => {
  it('her hesap türü listede tam bir kez vardır; form kodları tektir', () => {
    expect(INTEREST_TYPE_CATALOG.map((t) => t.kod).sort()).toEqual(Object.values(InterestTypeCode).sort());
    expect(new Set(INTEREST_TYPE_CATALOG.map((t) => t.formKodu)).size).toBe(INTEREST_TYPE_CATALOG.length);
  });

  it('desteklenmeyen her türün nedeni, desteklenen türün ise nedensiz olması gerekir', () => {
    for (const tur of INTEREST_TYPE_CATALOG) expect(Boolean(tur.neden)).toBe(!tur.destekleniyor);
    for (const talep of UNSUPPORTED_INTEREST_CLAIMS) expect(talep.neden.length).toBeGreaterThan(20);
  });

  it('oranı avukatın yazdığı türler, sabit oran kuralıyla aynıdır', () => {
    for (const tur of INTEREST_TYPE_CATALOG) expect(tur.oranKullanicidan).toBe(requiresFixedRate(tur.kod));
  });

  it('TL oranlı türler dövize açık değildir', () => {
    for (const kod of [InterestTypeCode.LEGAL_3095, InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530]) {
      expect(INTEREST_TYPE_CATALOG.find((t) => t.kod === kod)?.paraBirimleri).toEqual(['TRY']);
    }
  });

  it('hukuk raporlarındaki desteklenmeyen talepler nedenleriyle listededir', () => {
    const adlar = INTEREST_TYPE_CATALOG.filter((t) => !t.destekleniyor).map((t) => t.kod as string).concat(UNSUPPORTED_INTEREST_CLAIMS.map((t) => t.kod));
    expect(adlar).toEqual(expect.arrayContaining(['MEVDUAT_TL_BANKALARCA', 'GECIKME_ZAMMI', 'AIDAT_GECIKME', 'KREDI_KARTI', 'REESKONT', 'TABAN_ORANLI']));
    expect(unsupportedInterestReason('REESKONT')).toContain('Yasal Faiz');
    expect(unsupportedInterestReason(InterestTypeCode.TTK_1530)).toBeNull();
  });
});

describe('ön izleme desteklenmeyen türü hesaplamaz', () => {
  const provider = { getRatesForPeriod: jest.fn() };
  const service = new (InterestEngineService as any)(undefined, undefined, undefined, undefined, undefined, undefined, undefined, provider) as InterestEngineService;
  const istek = { principalAmount: 1000, startDate: '2026-01-01', endDate: '2026-03-01', tenantId: 'kiraci' };

  it.each([
    [InterestTypeCode.MEVDUAT_TL_BANKALARCA, 'TRY', 'fesih gününde sabitlenir'],
    [InterestTypeCode.MEVDUAT_USD_KAMU, 'USD', 'devlet bankalarından sorulur'],
    ['KREDI_KARTI', 'TRY', 'bileşik faiz yasaktır'],
  ])('%s: neden döner, oran okunmaz, tutar yoktur', async (interestType, currency, neden) => {
    const sonuc = await service.previewCalculation({ ...istek, interestType, currency });
    expect(sonuc).toMatchObject({ success: false, error: { code: 'UNSUPPORTED_INTEREST_TYPE' } });
    expect(sonuc.error?.message).toContain(neden);
    expect(sonuc.data).toBeUndefined();
    expect(provider.getRatesForPeriod).not.toHaveBeenCalled();
  });
});
