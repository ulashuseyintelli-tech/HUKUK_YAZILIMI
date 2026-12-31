import { InterestTypeCode } from '@prisma/client';
import {
  UYAP_INTEREST_CROSSWALK,
  resolveUyapInterestProjection,
  verifiedOfficially,
} from './uyap-interest-crosswalk';
import { UYAP_FAIZ_KODLARI, UYAP_KOD_LISTESI_KAYNAGI } from './uyap-resmi-kod-listesi';

describe('PR-A4-R1 canonical UYAP interest crosswalk', () => {
  const accepted = [
    [InterestTypeCode.LEGAL_3095, 'FAIZT', 'FAIZT00002', 'OWNER_LEGAL_ACCEPTED'],
    [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, 'FAIZT', 'FAIZT00007', 'VERIFIED_OFFICIAL'],
    [InterestTypeCode.TTK_1530, 'FAIZT', 'FAIZT00017', 'VERIFIED_OFFICIAL'],
  ] as const;
  const RESMI = { kind: 'OFFICIAL_UYAP_DOCUMENT', reference: 'KodluBilgilerData.xml, paket 2026-12-11, sha256 8dbda33ce01de2214d4ac94a332985bf3db519afe3806aa41c68a726c24126a4' };
  const kanit = (verification: string) => (verification === 'VERIFIED_OFFICIAL' ? RESMI : { kind: 'OWNER_DECISION', reference: 'PR-A4-3_D1_D9' });

  it('all 11 canonical rich codes are represented exactly once', () => {
    expect(Object.keys(UYAP_INTEREST_CROSSWALK).sort())
      .toEqual([...Object.values(InterestTypeCode)].sort());
  });

  it.each(accepted)('%s %s projection is accepted as %s (%s)', (canonicalCode, projection, code, verification) => {
    const cell = UYAP_INTEREST_CROSSWALK[canonicalCode].faizt;
    expect(projection).toBe('FAIZT');
    expect(cell).toMatchObject({
      verification,
      code,
      evidence: kanit(verification),
    });
  });

  it('eşlenen üç tür resmî listede bu adla yazılıdır', () => {
    expect(accepted.map(([, , code]) => UYAP_FAIZ_KODLARI[code])).toEqual(['Adi Kanuni Faiz', 'Reeskont Avans', 'TTK.1530. Madde Temerrüt Faizi']);
  });

  it('eski sayısal kod uzayı yoktur', () => {
    for (const crosswalk of Object.values(UYAP_INTEREST_CROSSWALK)) expect(Object.keys(crosswalk)).toEqual(['faizt']);
  });

  it('every non-accepted cell remains code-less and unverified', () => {
    const acceptedKeys = new Set(accepted.map(([canonicalCode, projection]) => `${canonicalCode}:${projection}`));

    for (const canonicalCode of Object.values(InterestTypeCode)) {
      if (acceptedKeys.has(`${canonicalCode}:FAIZT`)) continue;
      expect(UYAP_INTEREST_CROSSWALK[canonicalCode].faizt).toMatchObject({ verification: 'UNVERIFIED', code: null });
    }
  });

  it('resmî adıyla doğrulanmış yalnız iki tür vardır; kanıt, kod listesinin kaynağıyla aynı dosyadır', () => {
    const resmi = Object.entries(UYAP_INTEREST_CROSSWALK).filter(([, { faizt }]) => faizt.verification === 'VERIFIED_OFFICIAL');
    expect(resmi.map(([code]) => code).sort()).toEqual([InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, InterestTypeCode.TTK_1530].sort());
    for (const parca of [UYAP_KOD_LISTESI_KAYNAGI.dosya, UYAP_KOD_LISTESI_KAYNAGI.paketTarihi, UYAP_KOD_LISTESI_KAYNAGI.sha256]) expect(RESMI.reference).toContain(parca);
  });

  it('resmî ad kodla birlikte birebir aranır: ad ya da kod değişirse doğrulama düşer', () => {
    expect(() => verifiedOfficially('FAIZT00007', 'Reeskont Avans')).not.toThrow();
    expect(() => verifiedOfficially('FAIZT00007', 'Reeskont İskonto' as never)).toThrow('FAIZT00007');
  });

  it.each(accepted)(
    'resolves %s %s without cross-projecting the other code space',
    (canonicalCode, projection, code, verification) => {
      expect(resolveUyapInterestProjection({ interestTypeCode: canonicalCode, projection })).toEqual({
        ok: true,
        status: 'PROJECTED',
        canonicalCode,
        projection,
        verification,
        evidence: kanit(verification),
        code,
        interestRate: null,
      });
    },
  );

  it.each([undefined, null, 0, -1, 18.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'CONTRACTUAL hiçbir oranla kod almaz (%s)',
    (interestRate) => {
      expect(resolveUyapInterestProjection({ interestTypeCode: InterestTypeCode.CONTRACTUAL, projection: 'FAIZT', interestRate }))
        .toMatchObject({ ok: false, status: 'UNVERIFIED_PROJECTION' });
    },
  );

  it('keeps CONTRACTUAL FAIZT independent and fail-closed', () => {
    expect(resolveUyapInterestProjection({
      interestTypeCode: InterestTypeCode.CONTRACTUAL,
      projection: 'FAIZT',
      interestRate: 18.5,
    })).toMatchObject({
      ok: false,
      status: 'UNVERIFIED_PROJECTION',
      requiredContext: ['POSITIVE_USER_SUPPLIED_RATE', 'EXACT_MAPPING_ACCEPTANCE'],
    });
  });

  it.each(['FAIZT'] as const)(
    'keeps COMMERCIAL_FIXED %s projection fail-closed',
    (projection) => {
      expect(resolveUyapInterestProjection({
        interestTypeCode: InterestTypeCode.COMMERCIAL_FIXED,
        projection,
        interestRate: 12,
      })).toMatchObject({
        ok: false,
        status: 'UNVERIFIED_PROJECTION',
      });
    },
  );

  it('does not assign a code to deposit types and requires explicit FAIZT context', () => {
    const depositCodes = Object.values(InterestTypeCode)
      .filter((code) => code.startsWith('MEVDUAT_'));

    for (const canonicalCode of depositCodes) {
      expect(UYAP_INTEREST_CROSSWALK[canonicalCode].faizt).toEqual(expect.objectContaining({
        verification: 'UNVERIFIED',
        code: null,
        requiredContext: [
          'EXACT_MAPPING_ACCEPTANCE',
          'EXPLICIT_LEGAL_BASIS',
          'EXPLICIT_DEPOSIT_TERM',
        ],
      }));
    }
  });

  it('rejects unknown canonical identity without a fallback code', () => {
    expect(resolveUyapInterestProjection({
      interestTypeCode: 'UNKNOWN_RICH_CODE',
      projection: 'FAIZT',
    })).toEqual({
      ok: false,
      status: 'UNKNOWN_CANONICAL_CODE',
      canonicalCode: 'UNKNOWN_RICH_CODE',
      projection: 'FAIZT',
      requiredContext: [],
    });
  });

  it('is deeply frozen against runtime crosswalk mutation', () => {
    expect(Object.isFrozen(UYAP_INTEREST_CROSSWALK)).toBe(true);
    for (const crosswalk of Object.values(UYAP_INTEREST_CROSSWALK)) {
      expect(Object.isFrozen(crosswalk)).toBe(true);
      expect(Object.isFrozen(crosswalk.faizt)).toBe(true);
      if (crosswalk.faizt.evidence) expect(Object.isFrozen(crosswalk.faizt.evidence)).toBe(true);
      expect(Object.isFrozen(crosswalk.faizt.requiredContext)).toBe(true);
    }
  });
});
