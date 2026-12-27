import { InterestTypeCode } from '@prisma/client';
import type { UyapFaizKodu } from './uyap-resmi-kod-listesi';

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
 * Yalnız UYAP'ın güncel listesindeki FAIZT kodları (paket 11.12.2026). Adı açık olan üç tür eşlenir; akdi, sabit
 * oranlı ve mevduat faizinin kodu yoktur (karar 27.12.2026).
 */
export const UYAP_INTEREST_CROSSWALK = Object.freeze({
  [InterestTypeCode.LEGAL_3095]: entry(
    accepted('FAIZT00002'),
  ),
  [InterestTypeCode.COMMERCIAL_AVANS_3095_2_2]: entry(
    accepted('FAIZT00007'),
  ),
  [InterestTypeCode.TTK_1530]: entry(
    accepted('FAIZT00017'),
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
