import { assertFxClaimFields, FX_CLAIM_FORM_OPTIONS, FX_CLAIM_FORMS, fxClaimSentence, legacyRateTypeFor } from '../fx-claim';

const refusal = (fields: Parameters<typeof assertFxClaimFields>[0]): string | null => {
  try {
    assertFxClaimFields(fields);
    return null;
  } catch (error: any) {
    return error.getResponse().message;
  }
};
const usd = { currency: 'USD', caseDate: '2026-02-01' };

describe('döviz talep biçimi (K-20)', () => {
  it('seçilmemiş talep biçimi hata değildir, yalnız belirlenmemiştir', () => {
    expect(refusal(usd)).toBeNull();
    expect(refusal({ currency: 'TRY' })).toBeNull();
  });

  it.each([
    [{ currency: 'TRY', fxClaimForm: 'AYNEN_ODEME' }, 'Türk Lirası'],
    [{ ...usd, fxClaimForm: 'ODEME_TARIHI' }, 'talep biçimi geçersiz'],
    [{ ...usd, fxRateType: 'ORTALAMA' }, 'Kur türü geçersiz'],
    [{ ...usd, fxClaimForm: 'VADE_KURU' }, 'vade gününü yazın'],
    [{ ...usd, fxClaimForm: 'TL_KARSILIGI', exchangeDate: '2026-01-10' }, 'karşılığını yazın'],
    [{ ...usd, fxTlEquivalent: 1000 }, 'hangi güne ait'],
    [{ ...usd, fxRate: 40, exchangeDate: '2026-02-01' }, 'kaynağını yazın'],
    [{ ...usd, fxRate: 0, fxRateSource: 'x', exchangeDate: '2026-02-01' }, 'sıfırdan büyük'],
    [{ ...usd, fxClaimForm: 'TAKIP_TARIHI_KURU', exchangeDate: '2026-02-02' }, 'takip tarihiyle aynı'],
  ])('tutarsız bilgi nedeni söylenerek geri çevrilir: %j', (fields, message) => {
    expect(refusal(fields)).toContain(message);
  });

  it('tutarlı bilgi kabul edilir', () => {
    expect(refusal({ ...usd, fxClaimForm: 'VADE_KURU', exchangeDate: new Date('2026-01-10T00:00:00Z') })).toBeNull();
    expect(refusal({ ...usd, fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', fxRate: '41.5', fxRateSource: 'Sentetik', fxTlEquivalent: 41500, exchangeDate: '2026-02-01' })).toBeNull();
  });

  it('talep cümlesi seçime uyar; seçim yoksa kur cümlesi kurulmaz', () => {
    expect(fxClaimSentence({ currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS' }))
      .toBe('fiili ödeme tarihindeki T.C. Merkez Bankası ABD Doları efektif satış kuru üzerinden Türk Lirası karşılığının tahsili talebidir.');
    expect(fxClaimSentence({ currency: 'EUR', fxClaimForm: 'FIILI_ODEME_KURU' })).toContain('Euro kuru üzerinden');
    expect(fxClaimSentence({ currency: 'EUR', fxClaimForm: 'AYNEN_ODEME' })).toBe('alacağın aynen Euro olarak ödenmesi talebidir.');
    expect(fxClaimSentence({ currency: 'USD' })).not.toMatch(/kur|fiili/);
  });

  it('her talep biçiminin seçeneği vardır; aynen ödeme takip iptali riskini söyler', () => {
    expect(FX_CLAIM_FORM_OPTIONS.map((option) => option.kod)).toEqual([...FX_CLAIM_FORMS]);
    expect(FX_CLAIM_FORM_OPTIONS.find((option) => option.kod === 'AYNEN_ODEME')!.uyari).toContain('Takip iptali riski');
    expect(FX_CLAIM_FORM_OPTIONS.filter((option) => !option.dovizFaiziSurer).every((option) => option.uyari)).toBe(true);
    expect(legacyRateTypeFor('VADE_KURU')).toBeNull();
  });
});
