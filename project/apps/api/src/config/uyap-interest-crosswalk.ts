import { InterestTypeCode } from '@prisma/client';
import { UYAP_FAIZ_KODLARI, UYAP_KOD_LISTESI_KAYNAGI, type UyapFaizKodu } from './uyap-resmi-kod-listesi';

export type UyapInterestProjection = 'FAIZT';

export type UyapProjectionVerification =
  | 'OWNER_LEGAL_ACCEPTED'
  | 'VERIFIED_OFFICIAL'
  | 'UNVERIFIED';

export type UyapProjectionRequiredContext =
  | 'POSITIVE_USER_SUPPLIED_RATE'
  | 'EXACT_MAPPING_ACCEPTANCE'
  | 'EXPLICIT_LEGAL_BASIS'
  | 'EXPLICIT_DEPOSIT_TERM';

export type UyapFaiztInterestCode = Extract<UyapFaizKodu, 'FAIZT00002' | 'FAIZT00007' | 'FAIZT00017'>;

export type UyapProjectionEvidence =
  | Readonly<{
      kind: 'OWNER_DECISION';
      reference: 'PR-A4-3_D1_D9';
    }>
  | Readonly<{
      kind: 'OFFICIAL_UYAP_DOCUMENT' | 'CONTROLLED_PRODUCTION_VALIDATION';
      reference: string;
    }>;

export type UyapProjectionCell<Code extends string> =
  | Readonly<{
      verification: 'OWNER_LEGAL_ACCEPTED';
      code: Code;
      evidence: Extract<UyapProjectionEvidence, { kind: 'OWNER_DECISION' }>;
      requiredContext: readonly UyapProjectionRequiredContext[];
    }>
  | Readonly<{
      verification: 'VERIFIED_OFFICIAL';
      code: Code;
      evidence: Extract<
        UyapProjectionEvidence,
        { kind: 'OFFICIAL_UYAP_DOCUMENT' | 'CONTROLLED_PRODUCTION_VALIDATION' }
      >;
      requiredContext: readonly UyapProjectionRequiredContext[];
    }>
  | Readonly<{
      verification: 'UNVERIFIED';
      code: null;
      evidence: null;
      requiredContext: readonly UyapProjectionRequiredContext[];
    }>;

export interface UyapInterestCrosswalkEntry {
  readonly faizt: UyapProjectionCell<UyapFaiztInterestCode>;
}

const NO_CONTEXT = Object.freeze([]) as readonly UyapProjectionRequiredContext[];
const OWNER_DECISION_EVIDENCE = Object.freeze({
  kind: 'OWNER_DECISION' as const,
  reference: 'PR-A4-3_D1_D9' as const,
});

function accepted<Code extends string>(
  code: Code,
  requiredContext: readonly UyapProjectionRequiredContext[] = NO_CONTEXT,
): UyapProjectionCell<Code> {
  return Object.freeze({
    verification: 'OWNER_LEGAL_ACCEPTED' as const,
    code,
    evidence: OWNER_DECISION_EVIDENCE,
    requiredContext: Object.freeze([...requiredContext]),
  });
}

/** Kanıt: bakanlığın güncel kod dosyası (owner'ın indirmeye izin verdiği resmî paket). */
const OFFICIAL_LIST_EVIDENCE = Object.freeze({
  kind: 'OFFICIAL_UYAP_DOCUMENT' as const,
  reference: `${UYAP_KOD_LISTESI_KAYNAGI.dosya}, paket ${UYAP_KOD_LISTESI_KAYNAGI.paketTarihi}, sha256 ${UYAP_KOD_LISTESI_KAYNAGI.sha256}`,
});

/** Kodun resmî listedeki adı burada yazılanla birebir aynı değilse modül yüklenmez: liste yenilenip ad değişirse eşleme sessizce sürmez. */
/// <remarks>Çağrıldığı yerler: UYAP_INTEREST_CROSSWALK (avans ve TTK m. 1530).</remarks>
export function verifiedOfficially<Code extends UyapFaizKodu>(code: Code, officialName: (typeof UYAP_FAIZ_KODLARI)[Code]): UyapProjectionCell<Code> {
  if (UYAP_FAIZ_KODLARI[code] !== officialName) throw new Error(`${code} resmî listede "${officialName}" adıyla yazılı değil`);
  return Object.freeze({ verification: 'VERIFIED_OFFICIAL' as const, code, evidence: OFFICIAL_LIST_EVIDENCE, requiredContext: NO_CONTEXT });
}

function unverified<Code extends string>(
  requiredContext: readonly UyapProjectionRequiredContext[],
): UyapProjectionCell<Code> {
  return Object.freeze({
    verification: 'UNVERIFIED' as const,
    code: null,
    evidence: null,
    requiredContext: Object.freeze([...requiredContext]),
  });
}

function entry(faizt: UyapProjectionCell<UyapFaiztInterestCode>): UyapInterestCrosswalkEntry {
  return Object.freeze({ faizt });
}

const FIXED_MAPPING_REQUIRED = [
  'POSITIVE_USER_SUPPLIED_RATE',
  'EXACT_MAPPING_ACCEPTANCE',
] as const;
const DEPOSIT_FAIZT_CONTEXT_REQUIRED = [
  'EXACT_MAPPING_ACCEPTANCE',
  'EXPLICIT_LEGAL_BASIS',
  'EXPLICIT_DEPOSIT_TERM',
] as const;

/**
 * PR-A4-R1 canonical UYAP interest projection contract.
 *
 * Yalnız UYAP'ın güncel listesindeki FAIZT kodları (paket 11.12.2026). Adı açık olan üç tür eşlenir; avans ve TTK m. 1530'un adı
 * listede birebir aranır (soru 22-A'nın koşulu bu iki tür için gerçekleşti); akdi, sabit
 * oranlı ve mevduat faizinin kodu yoktur (karar 27.12.2026).
 */
export const UYAP_INTEREST_CROSSWALK = Object.freeze({
  [InterestTypeCode.LEGAL_3095]: entry(
    accepted('FAIZT00002'),
  ),
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: entry(
    verifiedOfficially('FAIZT00007', 'Reeskont Avans'),
  ),
  [InterestTypeCode.TTK_1530]: entry(
    verifiedOfficially('FAIZT00017', 'TTK.1530. Madde Temerrüt Faizi'),
  ),
  [InterestTypeCode.CONTRACTUAL]: entry(
    unverified<UyapFaiztInterestCode>(FIXED_MAPPING_REQUIRED),
  ),
  [InterestTypeCode.COMMERCIAL_FIXED]: entry(
    unverified<UyapFaiztInterestCode>(FIXED_MAPPING_REQUIRED),
  ),
  [InterestTypeCode.MEVDUAT_TL_BANKALARCA]: entry(
    unverified<UyapFaiztInterestCode>(DEPOSIT_FAIZT_CONTEXT_REQUIRED),
  ),
  [InterestTypeCode.MEVDUAT_USD_BANKALARCA]: entry(
    unverified<UyapFaiztInterestCode>(DEPOSIT_FAIZT_CONTEXT_REQUIRED),
  ),
  [InterestTypeCode.MEVDUAT_EUR_BANKALARCA]: entry(
    unverified<UyapFaiztInterestCode>(DEPOSIT_FAIZT_CONTEXT_REQUIRED),
  ),
  [InterestTypeCode.MEVDUAT_TL_KAMU]: entry(
    unverified<UyapFaiztInterestCode>(DEPOSIT_FAIZT_CONTEXT_REQUIRED),
  ),
  [InterestTypeCode.MEVDUAT_USD_KAMU]: entry(
    unverified<UyapFaiztInterestCode>(DEPOSIT_FAIZT_CONTEXT_REQUIRED),
  ),
  [InterestTypeCode.MEVDUAT_EUR_KAMU]: entry(
    unverified<UyapFaiztInterestCode>(DEPOSIT_FAIZT_CONTEXT_REQUIRED),
  ),
} satisfies Record<InterestTypeCode, UyapInterestCrosswalkEntry>);

export interface ResolveUyapInterestProjectionInput {
  readonly interestTypeCode: InterestTypeCode | string;
  readonly projection: UyapInterestProjection;
  readonly interestRate?: number | null;
}

export interface ResolvedUyapInterestProjection {
  readonly ok: true;
  readonly status: 'PROJECTED';
  readonly canonicalCode: InterestTypeCode;
  readonly projection: UyapInterestProjection;
  readonly verification: Exclude<UyapProjectionVerification, 'UNVERIFIED'>;
  readonly evidence: UyapProjectionEvidence;
  readonly code: UyapFaiztInterestCode;
  readonly interestRate: number | null;
}

export interface RejectedUyapInterestProjection {
  readonly ok: false;
  readonly status:
    | 'UNKNOWN_CANONICAL_CODE'
    | 'UNVERIFIED_PROJECTION'
    | 'REQUIRED_CONTEXT_MISSING';
  readonly canonicalCode: string;
  readonly projection: UyapInterestProjection;
  readonly requiredContext: readonly UyapProjectionRequiredContext[];
}

export type UyapInterestProjectionResult =
  | ResolvedUyapInterestProjection
  | RejectedUyapInterestProjection;

function isInterestTypeCode(value: string): value is InterestTypeCode {
  return (Object.values(InterestTypeCode) as string[]).includes(value);
}

/**
 * Resolves only canonical rich identity into a selected external code space.
 * Unknown, unverified, or context-incomplete inputs return an explicit rejected
 * result; this function never guesses, aliases, or supplies a fallback code.
 */
export function resolveUyapInterestProjection(
  input: ResolveUyapInterestProjectionInput,
): UyapInterestProjectionResult {
  if (!isInterestTypeCode(input.interestTypeCode)) {
    return {
      ok: false,
      status: 'UNKNOWN_CANONICAL_CODE',
      canonicalCode: input.interestTypeCode,
      projection: input.projection,
      requiredContext: NO_CONTEXT,
    };
  }

  const cell: UyapProjectionCell<UyapFaiztInterestCode> = UYAP_INTEREST_CROSSWALK[input.interestTypeCode].faizt;
  if (cell.verification === 'UNVERIFIED' || cell.code === null) {
    return {
      ok: false,
      status: 'UNVERIFIED_PROJECTION',
      canonicalCode: input.interestTypeCode,
      projection: input.projection,
      requiredContext: cell.requiredContext,
    };
  }

  if (
    cell.requiredContext.includes('POSITIVE_USER_SUPPLIED_RATE') &&
    (typeof input.interestRate !== 'number' ||
      !Number.isFinite(input.interestRate) ||
      input.interestRate <= 0)
  ) {
    return {
      ok: false,
      status: 'REQUIRED_CONTEXT_MISSING',
      canonicalCode: input.interestTypeCode,
      projection: input.projection,
      requiredContext: cell.requiredContext,
    };
  }

  return {
    ok: true,
    status: 'PROJECTED',
    canonicalCode: input.interestTypeCode,
    projection: input.projection,
    verification: cell.verification,
    evidence: cell.evidence,
    code: cell.code,
    interestRate: cell.requiredContext.includes('POSITIVE_USER_SUPPLIED_RATE')
      ? input.interestRate!
      : null,
  };
}
