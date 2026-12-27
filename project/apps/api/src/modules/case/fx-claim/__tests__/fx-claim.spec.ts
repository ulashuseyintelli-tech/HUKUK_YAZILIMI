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

  // E-8: kur günü yalnız takvimde var olan, saatsiz gün
  it.each(['2026-02-30', '2026-06-31', '2026-02-01T23:00:00-05:00', '2026-2-1', '01.02.2026'])('kur günü olmayan değer reddedilir: %s', (exchangeDate) => {
    expect(refusal({ ...usd, exchangeDate })).toContain('takvimde var olan bir gün');
  });

  // E-9: saklanınca sıfıra dönen ya da sütuna sığmayan değer
  it.each([
    [{ fxRate: 0.0000001 }, 'Kur en az 0,000001'],
    [{ fxRate: 1e15 }, 'Kur çok büyük'],
    [{ fxRate: 999999999999.9999999 }, 'Kur çok büyük'],
    [{ fxTlEquivalent: 0.001 }, 'Türk Lirası karşılığı en az 0,01'],
    [{ fxTlEquivalent: 1e16 }, 'Türk Lirası karşılığı çok büyük'],
  ])('saklanınca bozulacak tutar reddedilir: %j', (fields, message) => {
    expect(refusal({ ...usd, fxRateSource: 'x', exchangeDate: '2026-02-01', ...fields })).toContain(message);
  });

  // E-7: karşılık, asıl alacağın aynı kurla bulunan tutarından düşük olamaz
  it.each([
    [5, 'asıl alacağın yazdığınız kurla bulunan tutarından (41.250,00 TL) düşük'],
    [41249.98, 'düşük'],
    [41249.99, null],
    [41250, null],
    [42000, null],
  ])('Türk Lirası karşılığı kurla karşılaştırılır: %s', (fxTlEquivalent, message) => {
    const result = refusal({ ...usd, principal: 1000, exchangeDate: '2026-02-01', fxRate: 41.25, fxRateSource: 'x', fxTlEquivalent });
    if (message) expect(result).toContain(message);
    else expect(result).toBeNull();
  });

  it('kur yoksa ya da asıl alacak bilinmiyorsa karşılık denetlenmez', () => {
    expect(refusal({ ...usd, principal: 1000, exchangeDate: '2026-02-01', fxTlEquivalent: 5 })).toBeNull();
    expect(refusal({ ...usd, exchangeDate: '2026-02-01', fxRate: 41.25, fxRateSource: 'x', fxTlEquivalent: 5 })).toBeNull();
  });

  // E-6: takip günü Türkiye takvimiyle okunur; ret, çıkış yolunu söyler
  it('takip tarihi kurunda uyuşmayan gün reddedilir ve sıra yazılır; saatli takip tarihi Türkiye gününe çevrilir', () => {
    const fields = { currency: 'USD', fxClaimForm: 'TAKIP_TARIHI_KURU', exchangeDate: '2026-02-01' };
    expect(refusal({ ...fields, caseDate: new Date('2026-01-31T22:30:00Z') })).toBeNull();
    const message = refusal({ ...fields, caseDate: new Date('2026-02-10T00:00:00Z') });
    expect(message).toContain('takip tarihiyle aynı');
    expect(message).toContain('önce kur gününü, kuru ve Türk Lirası karşılığını boşaltın');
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
