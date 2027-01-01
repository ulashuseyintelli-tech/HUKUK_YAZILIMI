import { describe, expect, it } from 'vitest';
import { unsavedInstrumentNotice } from '@/lib/unsaved-instrument-fields';

/** Elle girilen çek / senet kaydı kapalıyken hangi dolu alanların kaydedilmeyeceği söylenir. */
describe('unsavedInstrumentNotice', () => {
  const cek = (cekBilgileri: object) => ({ kalemTuru: 'CEK', cekBilgileri: { ibrazTarihi: '', ibrazDayanagi: '', duzenlemeYeri: '', cekSeriNo: '', hesapNo: '', bankaVeSube: '', cekiImzalayanlar: '', ...cekBilgileri } });

  it('yalnız dolu alanlar, çek ve senet ayrı yazılır; aynı alan iki kalemde bir kez geçer', () => {
    const notice = unsavedInstrumentNotice([
      cek({ cekSeriNo: 'S-1', bankaVeSube: 'Sentetik Banka' }), cek({ cekSeriNo: 'S-2', ibrazTarihi: '2026-02-03', ibrazDayanagi: 'sentetik şerh' }),
      { kalemTuru: 'SENET', senetBilgileri: { senetNo: 'N-1', duzenlemeYeri: ' ', duzenlemeTarihi: '' } },
    ], false);
    expect(notice).toContain('KAYDEDİLMEYECEK: çekte çek seri no, banka ve şube, ibraz günü, ibraz gününün dayanağı; senette senet no.');
    expect(notice).toContain('yalnız faiz başlangıcı olarak kullanılır');
  });

  it('kaydedilmeyecek dolu alan yoksa ya da çek / senet kaydı açıksa uyarı yoktur', () => {
    expect(unsavedInstrumentNotice([cek({}), { kalemTuru: 'FATURA', cekBilgileri: { cekSeriNo: 'S-1' } }, null], false)).toBeNull();
    expect(unsavedInstrumentNotice([cek({ cekSeriNo: 'S-1' })], true)).toBeNull();
  });
});
