import { DebtorRole } from '@prisma/client';
import { OFFICIAL_ROLE_REGISTRY } from '../official/official-codelist-registry';
import { resolveOfficialRole } from '../official/official-role-translator';
import { UYAP_ALACAKLI_ROLU, uyapBorcluRolu } from '../uyap-kod-eslemesi';

/** DBP-P2-SEC-P01 (LRV-02): borçlu sıfatı UYAP listesinde yoksa "borçlu" yazılmaz, neden söylenir. */
describe('borçlu sıfatı → UYAP taraf rolü', () => {
  it.each([
    [DebtorRole.ASIL_BORCLU, '22'],
    [DebtorRole.MUSETEREK_BORCLU, '22'],
    [DebtorRole.ADI_KEFIL, '33'],
    [DebtorRole.MUTESELSIL_KEFIL, '33'],
  ])('%s → %s', (role, no) => {
    expect(uyapBorcluRolu(role)).toMatchObject({ ok: true, kod: { no } });
  });

  it.each([
    DebtorRole.AVAL, DebtorRole.CIRANTA, DebtorRole.LEHDAR, DebtorRole.KESIDECI, DebtorRole.MUHATAP, DebtorRole.MIRASCI,
    DebtorRole.TASFIYE_MEMURU, DebtorRole.IFLAS_MASASI,
  ])('%s: rol yazılmaz, borçluya dönüşmez', (role) => {
    expect(uyapBorcluRolu(role)).toEqual({ ok: false, neden: expect.stringContaining(role) });
  });

  it('bütün sıfatlar ele alınır; alacaklı rolü 21', () => {
    for (const role of Object.values(DebtorRole)) expect(() => uyapBorcluRolu(role)).not.toThrow();
    expect(UYAP_ALACAKLI_ROLU).toEqual({ no: '21', ad: OFFICIAL_ROLE_REGISTRY.find((entry) => entry.rolID === '21')!.label });
  });

  it('eşleme, onaylı resmî rol çeviricisiyle bire bir aynıdır', () => {
    for (const role of Object.values(DebtorRole)) {
      const official = resolveOfficialRole(role);
      expect(uyapBorcluRolu(role)).toMatchObject(official.kind === 'RESOLVED' ? { ok: true, kod: { no: official.rolID, ad: official.rol } } : { ok: false });
    }
  });
});
