import { describe, expect, it } from 'vitest';
import { resolveMoneyInput } from '../money-input';

/** R06b Kontrol örneği — formların ortak tutar çözücüsü (saf birim). Tutarlar sentetiktir. */
const amount = (input: string, options?: { allowZero?: boolean }) => {
  const result = resolveMoneyInput(input, options);
  return result.ok ? result.amount : result.reason;
};

describe('resolveMoneyInput', () => {
  it.each([
    ['100,00', '100.00'], ['100.00', '100.00'], ['100', '100.00'], [' 100,5 ', '100.50'], ['100.5', '100.50'],
    ['0,10', '0.10'], ['0100,50', '100.50'], ['1234,56', '1234.56'], ['9999999999999,99', '9999999999999.99'],
  ])('%s → %s (virgül ve nokta aynı tutarı verir)', (input, expected) => expect(amount(input)).toBe(expected));

  it.each(['1.234', '1,234', '1.234,56', '1,234.56', '1.234.567', '1,234,567', '1 234,56', '1 234'])(
    'ayracı belirsiz ya da binlik ayraçlı "%s" tahmin edilmez; nasıl yazılacağı söylenir', (input) => {
      const result = resolveMoneyInput(input);
      expect(result).toMatchObject({ ok: false, reason: 'AMBIGUOUS' });
      expect(result.ok ? '' : result.message).toContain('Binlik ayraç kullanmadan');
    });

  it.each([['1.234,56', '1234,56'], ['1,234.56', '1234,56'], ['1.234.567', '1234567'], ['1 234', '1234'], ['1 234,5', '1234,5'], ['12.345.678,90', '12345678,90']])(
    'tek anlamlı "%s" için belirsiz denmez; doğru yazım verilir: %s', (input, expected) => {
      expect(resolveMoneyInput(input)).toEqual({ ok: false, reason: 'AMBIGUOUS', message: `Binlik ayraç kullanmadan yazın: ${expected}` });
    });

  it.each(['1.234', '1,234', '1.234.56', '1.234,567'])('gerçekten belirsiz "%s" için tahmin yazılmaz', (input) => {
    const result = resolveMoneyInput(input);
    expect(result.ok ? '' : result.message).toContain('belli değil');
  });

  it.each([
    ['', 'EMPTY'], ['   ', 'EMPTY'], ['abc', 'INVALID'], ['-5', 'INVALID'], ['+5', 'INVALID'], ['1e3', 'INVALID'], ['100 TL', 'INVALID'], ['5,', 'INVALID'],
    [',50', 'INVALID'], ['1,2345', 'INVALID'], ['1..2', 'INVALID'], ['NaN', 'INVALID'], ['Infinity', 'INVALID'], ['٣', 'INVALID'],
    ['10000000000000', 'TOO_LARGE'], ['0', 'NOT_POSITIVE'], ['0,00', 'NOT_POSITIVE'],
  ])('"%s" sıfıra çevrilmez, %s nedeniyle reddedilir', (input, reason) => {
    const result = resolveMoneyInput(input);
    expect(result).toMatchObject({ ok: false, reason });
    expect(result.ok ? '' : result.message.length).toBeGreaterThan(10);
  });

  it('sıfır yalnız açıkça istenirse geçer; boş ve geçersiz giriş yine sıfır sayılmaz', () => {
    expect([amount('0', { allowZero: true }), amount('0,00', { allowZero: true }), amount('', { allowZero: true }), amount('x', { allowZero: true })])
      .toEqual(['0.00', '0.00', 'EMPTY', 'INVALID']);
  });
});
