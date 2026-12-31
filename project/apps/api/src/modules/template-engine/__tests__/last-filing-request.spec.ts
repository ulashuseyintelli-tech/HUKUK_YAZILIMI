import type { EngineAccount } from '../../interest-engine/engine-account/engine-account';
import { filingRequestChanges } from '../last-filing-request';

/** Soru 12-A: ödeme emri son üretilen takip talebinden farklı alacak yazmaz. Değerler sentetik. */
describe('son takip talebinden sonra değişen alacak', () => {
  const hesap = (satir: object = {}, hesapGunu = '2026-08-16'): EngineAccount => ({
    hesapGunu,
    paraBirimleri: [{
      paraBirimi: 'TRY', asilAlacak: 777.43, takipOncesiFaiz: 6.6, masrafVeFeri: 61.17, borcaSayilanTahsilat: 0, kalanBorc: 845.2,
      donemler: [{ asama: 'TAKIP_ONCESI', oranYuzde: 24, matrah: 777.43 }, { asama: 'TAKIP_SONRASI', oranYuzde: 31, matrah: 777.43 }], ...satir,
    }],
  }) as unknown as EngineAccount;

  it('tahsilat, kalan borç ve takip öncesi oran dönemi takipte istenen alacağı değiştirmez; kayan nokta artığı fark değildir', () => {
    expect(filingRequestChanges(hesap(), hesap({ asilAlacak: 777.4300000001, borcaSayilanTahsilat: 100, kalanBorc: 745.2, donemler: [{ asama: 'TAKIP_SONRASI', oranYuzde: 31, matrah: 677.43 }] }))).toEqual([]);
  });

  it.each([
    ['asıl alacak', { asilAlacak: 777.44 }], ['işlemiş faiz', { takipOncesiFaiz: 0 }], ['masraf ve yan alacak', { masrafVeFeri: 0 }],
    ['faiz oranı', { donemler: [{ asama: 'TAKIP_SONRASI', oranYuzde: 9, matrah: 777.43 }] }], ['para birimi', { paraBirimi: 'USD' }],
  ])('%s farkı yazılır', (alan, satir) => {
    const farklar = filingRequestChanges(hesap(), hesap(satir));
    expect(farklar.length).toBeGreaterThan(0);
    for (const fark of farklar) expect(fark).toContain(alan);
  });

  it('takip günü değiştiyse yalnız o yazılır; bilinmeyen tutar sıfır sayılıp fark üretilmez', () => {
    expect(filingRequestChanges(hesap(), hesap({ asilAlacak: 1 }, '2026-07-21'))).toEqual(['takip günü (takip talebi: 15.08.2026; bugün: 20.07.2026)']);
    expect(filingRequestChanges(hesap({ takipOncesiFaiz: null }), hesap())).toEqual([]);
  });
});
