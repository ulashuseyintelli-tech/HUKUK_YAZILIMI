import { assertPaymentOrderMatchesRequest, paymentOrderDifferences } from '../payment-order-parity';

/** Owner kararı 31.12.2026, soru 12-A: tutar, kalem ya da para birimi farklıysa ödeme emri çıkmaz. */
describe('takip talebi / ödeme emri tutar farkı', () => {
  const talep = { currency: 'TRY', principal: 777.43, interest: 15.85, expenses: 61.17, total: 854.45 };

  it('aynı tutarlarda fark yoktur; ikili kayan nokta artığı fark sayılmaz', () => {
    expect(paymentOrderDifferences(talep, { ...talep, total: 854.4500000001 })).toEqual([]);
    expect(() => assertPaymentOrderMatchesRequest(talep, { ...talep })).not.toThrow();
  });

  it.each([
    ['asıl alacak', { principal: 777.42 }], ['işlemiş faiz', { interest: 0 }], ['işlemiş faiz', { interest: null }],
    ['masraf ve yan alacak', { expenses: 61.18 }], ['toplam', { total: 854.44 }], ['para birimi', { currency: 'USD' }],
  ])('%s farkı %j belgeyi durdurur ve alanı söyler', (alan, fark) => {
    const farklar = paymentOrderDifferences(talep, { ...talep, ...fark });
    expect(farklar).toHaveLength(1);
    expect(farklar[0]).toContain(alan);
    expect(() => assertPaymentOrderMatchesRequest(talep, { ...talep, ...fark })).toThrow(/aynı değil/);
  });

  it('iki tarafta da bilinmeyen toplam eşit sayılmaz', () => {
    expect(paymentOrderDifferences({ ...talep, total: null }, { ...talep, total: null })).toHaveLength(1);
  });
});
