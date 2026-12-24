/**
 * Phase 5.6 - Contract Tests Module
 * 
 * Provider schema + semantic validation.
 * 
 * @see contracts/README.md
 */

// Rate Provider
export * from './providers/rate-provider/schema';
export {
  type SemanticViolation,
  type SemanticValidationResult,
  validateDateOrder,
  validateRateBounds,
  validateCurrency,
  validateRateEntry as validateRateEntrySemantics,
  validateNoOverlaps,
  validateGapsExplicit,
  validateCoverageConsistency,
  validateRateCollection,
} from './providers/rate-provider/semantic';

// Tariff Provider
export * from './providers/tariff-provider/schema';
export {
  type SemanticViolation as TariffSemanticViolation,
  type SemanticValidationResult as TariffSemanticValidationResult,
  validateAmountNonNegative,
  validateAmountFinite,
  validateFeeItem as validateFeeItemSemantics,
  validateTotalConsistency,
  validateTariffYear,
  validateCurrencyConsistency,
  validateFeeCalculationResult as validateFeeCalculationResultSemantics,
  validateAttorneyFeeConsistency,
  validateFeeRatio,
  validateVersionNotEmpty,
  validateFeePreviewResponse as validateFeePreviewResponseSemantics,
} from './providers/tariff-provider/semantic';

// Policy Engine
export * from './providers/policy-engine/schema';
export {
  type SemanticViolation as PolicySemanticViolation,
  type SemanticValidationResult as PolicySemanticValidationResult,
  KNOWN_REASON_CODE_PREFIXES,
  KNOWN_REASON_CODES,
  validateReasonCodeNamespace,
  validateSeverityMapping,
  validatePolicyReason as validatePolicyReasonSemantics,
  validateBlockHasReasons,
  validatePassNoErrors,
  validatePolicyVersionNotEmpty,
  validateGatesChecked,
  validatePolicySoftCheckResult as validatePolicySoftCheckResultSemantics,
  validatePolicyPreviewResponse as validatePolicyPreviewResponseSemantics,
  validateBlockHasExplanations,
  validatePassEmptyExplanations,
  validateExplanationsSeverityOrder,
  validatePolicyExplanations,
} from './providers/policy-engine/semantic';
