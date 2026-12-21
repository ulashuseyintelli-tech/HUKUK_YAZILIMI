/**
 * F08 R03 PR-9 (§3.17) — maskeli değer kaynağı ezemez: saf kural (DB / ağ yok).
 *
 * Maske biçimleri depodaki gerçek maske işlevlerinden ÜRETİLİR (elle yazılmış kalıp değil);
 * böylece gösterim biçimi değişirse koruma ile birlikte bu test de kırılır. Veri sentetiktir.
 */
import { maskEmail, maskIdentity, maskPhone, maskTckn } from '../../../common/pii-mask.util';
import {
  CLIENT_MASKED_VALUE_REJECTED,
  assertNoMaskedClientWrite,
  findMaskedClientWriteFields,
} from '../client-masked-write-guard';

const IDENTITY = '10000000146';
const TAX_NO = '1234567890';
const PHONE = '+905551112233';
const EMAIL = 'synthetic@example.test';

describe('F08 PR-9 — maskeli müvekkil yazımı (saf kural)', () => {
  it.each([
    ['tckn', maskTckn(IDENTITY)],
    ['vkn', maskIdentity(TAX_NO)],
    ['identityNo', maskIdentity(IDENTITY)],
    ['phone', maskPhone(PHONE)],
    ['email', maskEmail(EMAIL)],
    ['phone', maskPhone('12345')], // kısa değerin maskesi yalnız "****"
    ['email', maskEmail('a@example.test')], // kısa yerel kısım: "****@alan"
  ])('%s alanında gösterim maskesi (%s) yakalanır', (field, masked) => {
    expect(masked).toContain('****');
    expect(findMaskedClientWriteFields({ [field]: masked })).toEqual([field]);
  });

  it('iletişim listelerinde maskeli satır konumuyla bildirilir; maskesiz satır bildirilmez', () => {
    expect(
      findMaskedClientWriteFields({
        phones: [{ type: 'MOBILE', value: PHONE }, { type: 'MOBILE', value: maskPhone(PHONE) }],
        emails: [{ type: 'EMAIL', value: maskEmail(EMAIL) }],
      }),
    ).toEqual(['phones[1].value', 'emails[0].value']);
  });

  it('geçerli kullanıcı verisi reddedilmez (kimlik, telefon, e-posta, iletişim listeleri)', () => {
    const valid = {
      tckn: IDENTITY,
      vkn: TAX_NO,
      identityNo: 'P1234567',
      phone: PHONE,
      email: EMAIL,
      phones: [{ type: 'MOBILE', value: '0 (555) 111 22 33' }],
      emails: [{ type: 'EMAIL', value: 'ad.soyad+etiket@example.test' }],
    };
    expect(findMaskedClientWriteFields(valid)).toEqual([]);
    expect(() => assertNoMaskedClientWrite(valid)).not.toThrow();
  });

  it('denetim gösterimindeki üç yıldızlı e-posta maskesi de yakalanır', () => {
    expect(findMaskedClientWriteFields({ email: 's***@example.test' })).toEqual(['email']);
    expect(findMaskedClientWriteFields({ emails: [{ type: 'EMAIL', value: 's***@example.test' }] })).toEqual(['emails[0].value']);
  });

  it('tek ya da iki yıldız maske sayılmaz; kapsam dışı alanlara bakılmaz', () => {
    expect(findMaskedClientWriteFields({ phone: '*1122', email: 'a*b@example.test', identityNo: 'P**7' })).toEqual([]);
    expect(findMaskedClientWriteFields({ notes: 'not: **** yıldızlı metin', displayName: 'Ad ****' })).toEqual([]);
  });

  it('iletişim listesinde düz metin satır da okunur (nesne olmayan öğe)', () => {
    expect(findMaskedClientWriteFields({ phones: ['+905****33', '+905551112233'] } as any)).toEqual(['phones[0].value']);
  });

  it('boş, eksik ya da metin olmayan değerler güvenle geçer', () => {
    expect(findMaskedClientWriteFields(null)).toEqual([]);
    expect(findMaskedClientWriteFields({ phone: null, email: undefined, phones: 'x', emails: [null, 5] } as any)).toEqual([]);
  });

  it('ret 400 + sabit neden kodu taşır; alan ADI döner, DEĞERİ dönmez', () => {
    const masked = maskPhone(PHONE);
    try {
      assertNoMaskedClientWrite({ phone: masked, email: EMAIL });
      throw new Error('ret bekleniyordu');
    } catch (error: any) {
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({ reasonCode: CLIENT_MASKED_VALUE_REJECTED, fields: ['phone'] });
      expect(JSON.stringify(error.getResponse())).not.toContain(masked);
    }
  });
});
