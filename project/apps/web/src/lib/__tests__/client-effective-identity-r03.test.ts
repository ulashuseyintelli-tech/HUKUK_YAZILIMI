import { describe, expect, it } from 'vitest';
import { clientIdentityNo, partyIdentityFields } from '../client-display';

/**
 * FINAL-R03 K-EK-20 / Z-9, Y-17 — ekranda kimlik numarası kaydın ETKİN TÜRÜNE göre okunur (sunucudaki
 * `client-effective-identity.ts` ile aynı kural). Bütün numaralar sentetiktir.
 */
const TCKN = '10000000146';
const VKN = '1234567890';

describe('clientIdentityNo — etkin türün tek kimlik numarası', () => {
  it.each(['COMPANY', 'PUBLIC'])('%s: eski TCKN dursa da VKN gösterilir', (type) => {
    expect(clientIdentityNo({ type, tckn: TCKN, vkn: VKN, identityNo: VKN })).toBe(VKN);
  });

  it('şirkette VKN yoksa eski TCKN şirket kimliği gibi gösterilmez (birleşik alanda kalmışsa da)', () => {
    expect(clientIdentityNo({ type: 'COMPANY', tckn: TCKN, vkn: null, identityNo: TCKN })).toBeNull();
    expect(clientIdentityNo({ type: 'COMPANY', identityNo: TCKN })).toBeNull();
    expect(clientIdentityNo({ type: 'COMPANY', tckn: '100****46', identityNo: '100****46' })).toBeNull();
  });

  it('şirkette yalnız birleşik kimlik geldiyse o gösterilir', () => {
    expect(clientIdentityNo({ type: 'COMPANY', identityNo: VKN })).toBe(VKN);
  });

  it.each(['PERSON', 'INDIVIDUAL', undefined])('%s: önce TCKN, yoksa VKN, yoksa birleşik kimlik (bugünkü sıra)', (type) => {
    expect(clientIdentityNo({ type, tckn: TCKN, vkn: VKN })).toBe(TCKN);
    expect(clientIdentityNo({ type, vkn: VKN })).toBe(VKN);
    expect(clientIdentityNo({ type, identityNo: 'P-1' })).toBe('P-1');
    expect(clientIdentityNo({ type })).toBeNull();
  });
});

describe('partyIdentityFields — belge alanı (T.C. kimlik / vergi no)', () => {
  it.each(['COMPANY', 'PUBLIC', 'PUBLIC_INSTITUTION', 'TUZEL'])('%s: numara yalnız vergi no alanına yazılır', (type) => {
    expect(partyIdentityFields({ type, tckn: TCKN, vkn: VKN })).toEqual({ identityNo: '', taxNo: VKN });
    expect(partyIdentityFields({ type, identityNo: VKN })).toEqual({ identityNo: '', taxNo: VKN });
    expect(partyIdentityFields({ type, taxNo: VKN })).toEqual({ identityNo: '', taxNo: VKN });
  });

  it('şahıs: TCKN kimlik alanına; yalnız VKN varsa vergi no alanına yazılır', () => {
    expect(partyIdentityFields({ type: 'PERSON', tckn: TCKN, vkn: VKN })).toEqual({ identityNo: TCKN, taxNo: '' });
    expect(partyIdentityFields({ type: 'PERSON', vkn: VKN, identityNo: VKN })).toEqual({ identityNo: '', taxNo: VKN });
    expect(partyIdentityFields({ type: 'INDIVIDUAL', identityNo: TCKN })).toEqual({ identityNo: TCKN, taxNo: '' });
  });

  it('ikinci kez uygulanınca sonuç değişmez; numara yoksa iki alan da boştur', () => {
    const once = partyIdentityFields({ type: 'PERSON', vkn: VKN });
    expect(partyIdentityFields({ type: 'PERSON', ...once })).toEqual(once);
    expect(partyIdentityFields({ type: 'COMPANY' })).toEqual({ identityNo: '', taxNo: '' });
  });
});
