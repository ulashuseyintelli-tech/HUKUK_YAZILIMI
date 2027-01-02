#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCHEMA_VERSION = 1;
const EFFECTIVE_FROM_MAIN_SHA = 'c046819b968d16f20cf2834ba805beb22e4aa488';
const PROJECT_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PROJECT_ROOT, '..');
const GOVERNANCE_ROOT = path.join(PROJECT_ROOT, 'docs', 'governance');
const POLICY_PATH = path.join(
  GOVERNANCE_ROOT,
  'governance-writer-coordination-protected-paths.json',
);
const REGISTER_PATH = path.join(
  GOVERNANCE_ROOT,
  'governance-writer-coordination-register.md',
);
const REQUESTS_ROOT = path.join(GOVERNANCE_ROOT, 'coordination-requests');
const RESULTS_ROOT = path.join(GOVERNANCE_ROOT, 'coordination-results');
const GRANT_REPO_PATH =
  'project/docs/governance/coordination-execution-grants/GOV-COORD-V1-CODEX-LOCAL.md';
const GIT_DEFAULT_PROCESS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const GIT_CANONICAL_TEXT_BLOB_LIMIT_BYTES = 8 * 1024 * 1024;
const GIT_CANONICAL_TEXT_BLOB_PROCESS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const GIT_DIAGNOSTIC_EXCERPT_MAX_CHARS = 4096;

const REQUEST_KEYS = [
  'schemaVersion',
  'requestId',
  'requestFingerprint',
  'requestedBy',
  'createdAt',
  'baseMainSha',
  'semanticAuthorityRef',
  'executionGrantRef',
  'operation',
  'declaredTargetAllowlist',
];
const AUTHORITY_REF_KEYS = ['kind', 'path', 'recordId', 'evidenceSha'];
const AUTHORITY_KINDS = new Set(['SEMANTIC_AUTHORITY', 'EXECUTION_GRANT']);
const AUTHORITY_RECORD_ID_PATTERN = /^[A-Z0-9][A-Z0-9-]*$/;
const OPERATION_KEYS = [
  'type',
  'changeClass',
  'targetFile',
  'recordIdentity',
  'anchor',
  'expectedOldValue',
  'newValue',
  'evidenceSha',
  'expectedResultSha256',
];
const GENERIC_REGISTERED_OPERATION = 'EXACT_REGISTERED_CHANGESET';
const GENERIC_EXECUTION_GRANT_KEYS = [
  'schemaVersion',
  'taskId',
  'semanticAuthorityId',
  'executionGrantId',
  'grantNonce',
  'baseSha',
  'publicationBindingSha',
  'executionMode',
  'effectiveFrom',
  'expiresAt',
  'modifiedPaths',
  'createdPaths',
  'expectedResultSha256',
];
const GENERIC_MODIFIED_PATH_KEYS = [
  'path',
  'expectedBaseMode',
  'expectedBaseSha256',
  'expectedResultMode',
  'expectedResultSha256',
];
const GENERIC_CREATED_PATH_KEYS = [
  'path',
  'expectedResultMode',
  'expectedResultSha256',
];
const GENERIC_EXECUTION_GRANTS_PREFIX =
  'project/docs/governance/coordination-execution-grants/';
const GENERIC_EXECUTION_GRANT_SENTINEL_KIND = 'generic_execution_grant';
const RESULT_KEYS = [
  'schemaVersion',
  'resultId',
  'requestId',
  'requestFingerprint',
  'status',
  'executionPrNumber',
  'executionMergeSha',
  'effectiveMainSha',
  'completedAt',
  'validationEvidence',
];
const EVIDENCE_KEYS = ['name', 'status', 'evidenceSha'];
const RESULT_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'BLOCKED', 'REJECTED']);
const EXECUTION_MODEL_KEYS = [
  'taskId',
  'executionMode',
  'status',
  'semanticDecision',
  'eligibility',
  'executionGrant',
  'mergeAuthority',
  'checkpoint',
  'stage',
  'writer',
  'scope',
  'priority',
];
const EXECUTION_MODEL_SEMANTIC_KEYS = ['status', 'tupleSha256'];
const EXECUTION_MODEL_ELIGIBILITY_KEYS = ['eligible', 'dispatchCandidate'];
const EXECUTION_MODEL_AUTHORITY_KEYS = ['present', 'taskId', 'reusable'];
const EXECUTION_MODEL_CHECKPOINT_KEYS = ['type', 'ownerRequired'];
const EXECUTION_MODEL_STAGE_KEYS = [
  'name',
  'successorTaskId',
  'successorDeterministic',
  'separateGrantRequired',
  'separateGrantPresent',
];
const EXECUTION_MODEL_WRITER_KEYS = ['competing', 'uniqueWip', 'unknown'];
const EXECUTION_MODEL_SCOPE_KEYS = [
  'changed',
  'productionActivation',
  'migration',
  'irreversible',
];
const EXECUTION_MODEL_PRIORITY_KEYS = ['class', 'programLocked'];
const LEVEL_2_OPERATIONS = new Set([
  'EXACT_APPEND_AT_DECLARED_ANCHOR',
  'EXACT_LITERAL_REPLACEMENT',
  'EXACT_REFERENCE_REWRITE',
  'DETERMINISTIC_REGISTER_REGENERATION',
  // MERGE-FLOW-TRANSITION-GENERIC-CREATE-R01.
  //
  // Every operation above rewrites a file that already exists, so the generic
  // request/execution chain could authorise modification but never creation.
  // Any task that had to add a file therefore needed a hard-coded branch
  // binding, which is how sixty branch constants accumulated.
  //
  // EXACT_FILE_CREATION closes that gap without widening anything else: the
  // path must be absent from the base commit, the head status must be exactly
  // A, and the content hash must be pinned in the base-side request. It
  // authorises one file, byte-for-byte, and nothing more.
  'EXACT_FILE_CREATION',
  // A base-side, immutable task grant carries the exact M/A tuple, modes and
  // hashes. The production entry point resolves that registration instead of
  // growing another task-specific branch constant.
  GENERIC_REGISTERED_OPERATION,
]);

// Creation is the one operation whose target does not exist yet, so it cannot
// be validated by comparing against base content. These invariants replace
// that check.
const FILE_CREATION_INVARIANTS = Object.freeze({
  requiresAbsentInBase: true,
  requiredHeadStatus: 'A',
  requiresPinnedContentHash: true,
  requiresRegularFileMode: true,
  forbidsSymlink: true,
  forbidsSubmodule: true,
  forbidsPathTraversal: true,
  forbidsRenameCopyDelete: true,
  reusable: false,
  terminalOnConsumption: true,
});

const GIT_REGULAR_FILE_MODES = Object.freeze(['100644', '100755']);

const BOOTSTRAP_MODIFY = new Set([
  '.github/workflows/ci.yml',
  'AGENTS.md',
  'project/docs/governance/GOVERNANCE-INDEX.md',
  'project/docs/governance/decision-log.md',
]);
const BOOTSTRAP_ADD = new Set([
  'project/docs/governance/governance-writer-coordination-contract.md',
  'project/docs/governance/governance-writer-coordination-cutover-record.md',
  'project/docs/governance/governance-writer-coordination-protected-paths.json',
  'project/docs/governance/governance-writer-coordination-register.md',
  'project/docs/governance/coordination-execution-grants/GOV-COORD-V1-CODEX-LOCAL.md',
  'project/docs/governance/coordination-requests/README.md',
  'project/docs/governance/coordination-requests/_template/request.md',
  'project/docs/governance/coordination-results/README.md',
  'project/docs/governance/coordination-results/_template/result.md',
  'project/scripts/governance-coordination.cjs',
  'project/scripts/governance-coordination.test.cjs',
]);
const BOOTSTRAP_ALL = new Set([...BOOTSTRAP_MODIFY, ...BOOTSTRAP_ADD]);
const AUTHORITY_LOCATOR_REPAIR_I01 = Object.freeze({
  mode: 'AUTHORITY_LOCATOR_REPAIR_I01',
  baseSha: 'feadf408e9b6d02738d43a0ae78e38f75e594996',
  headRef: 'codex/gov-coord-v1-authority-locator-repair-i01',
  changedPaths: Object.freeze([
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
    'project/docs/governance/governance-writer-coordination-contract.md',
    'project/docs/governance/decision-log.md',
    GRANT_REPO_PATH,
  ]),
  semanticAuthority: Object.freeze({
    kind: 'SEMANTIC_AUTHORITY',
    path: 'project/docs/governance/decision-log.md',
    recordId: 'CLIENT-P2-U03-TRACK-B-D01-GOV',
  }),
  executionGrant: Object.freeze({
    kind: 'EXECUTION_GRANT',
    path: GRANT_REPO_PATH,
    recordId: 'GOV-COORD-V1-CODEX-LOCAL',
  }),
});
const AUTHORITY_LOCATOR_REPAIR_I01_PATHS = new Set(
  AUTHORITY_LOCATOR_REPAIR_I01.changedPaths,
);
const REGISTER_TEST_FIXTURE_REPAIR_I01 = Object.freeze({
  mode: 'REGISTER_TEST_FIXTURE_REPAIR_I01',
  baseSha: 'a02498dfd50e349b2cb1eddfbde0561ece30fba6',
  headRef: 'codex/gov-coord-v1-register-test-fixture-repair-i01',
  changedPaths: Object.freeze([
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
    'project/docs/governance/governance-writer-coordination-contract.md',
  ]),
});
const REGISTER_TEST_FIXTURE_REPAIR_I01_PATHS = new Set(
  REGISTER_TEST_FIXTURE_REPAIR_I01.changedPaths,
);
const EXECUTION_BASE_ANCESTRY_REPAIR_I01 = Object.freeze({
  mode: 'EXECUTION_BASE_ANCESTRY_REPAIR_I01',
  baseSha: 'c714769b10a60152b14c61b7fd75e76386fedfb9',
  headRef: 'codex/gov-coord-v1-execution-base-ancestry-repair-i01',
  changedPaths: Object.freeze([
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
  ]),
});
const EXECUTION_BASE_ANCESTRY_REPAIR_I01_PATHS = new Set(
  EXECUTION_BASE_ANCESTRY_REPAIR_I01.changedPaths,
);
const NONCOORD_PR_CLASSIFIER_REPAIR_R01 = Object.freeze({
  mode: 'NONCOORD_PR_CLASSIFIER_REPAIR_R01',
  baseSha: 'ba26f6adb98e3c1a7687f025e6d7dcd470e3fb6b',
  headRef: 'codex/gov-coord-noncoord-classifier-repair-r01',
  changedPaths: Object.freeze([
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
  ]),
});
const NONCOORD_PR_CLASSIFIER_REPAIR_R01_PATHS = new Set(
  NONCOORD_PR_CLASSIFIER_REPAIR_R01.changedPaths,
);
const GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01 = Object.freeze({
  taskId: 'GOVERNANCE-COORDINATION-ROOT-SA-RECORD-SCOPING-REPAIR-R01',
  mode: 'GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01',
  baseSha: '3f3d672197722f8f7d9ebdebdf979d715cfb601d',
  headRef: 'codex/governance-coordination-root-sa-record-scoping-repair-r02',
  changedPaths: Object.freeze([
    Object.freeze({
      status: 'M',
      path: 'project/scripts/governance-coordination.cjs',
    }),
    Object.freeze({
      status: 'M',
      path: 'project/scripts/governance-coordination.test.cjs',
    }),
    Object.freeze({
      status: 'M',
      path:
        'project/docs/governance/governance-writer-coordination-contract.md',
    }),
  ]),
});
const ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02 = Object.freeze({
  mode: 'ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02',
  baseSha: '344259a80ce790c9c09455b978ff124ced54bf63',
  headRef: 'codex/dx-006-analyze-first-conditional-execution-r02',
  changedPaths: Object.freeze([
    Object.freeze({ status: 'M', path: 'AGENTS.md' }),
    Object.freeze({ status: 'M', path: 'CLAUDE.md' }),
    Object.freeze({ status: 'M', path: '.claude/CLAUDE.md' }),
    Object.freeze({
      status: 'M',
      path: 'project/PROJECT_MEMORY_PACK/03_OPERATING_MODEL.md',
    }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/coordination-v2/governance-orchestration-contract-v2.md',
    }),
    Object.freeze({
      status: 'A',
      path: 'project/docs/governance/coordination-execution-grants/DX-006-ANALYZE-FIRST-CONDITIONAL-EXECUTION-R02.md',
    }),
    Object.freeze({ status: 'M', path: 'project/docs/governance/decision-log.md' }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/governance-writer-coordination-contract.md',
    }),
    Object.freeze({ status: 'M', path: 'project/docs/governance/process-rules.md' }),
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.test.cjs' }),
  ]),
  semanticAuthority: Object.freeze({
    kind: 'SEMANTIC_AUTHORITY',
    path: 'project/docs/governance/decision-log.md',
    recordId: 'DX-006-ANALYZE-FIRST-CONDITIONAL-EXECUTION-R02',
  }),
  executionGrant: Object.freeze({
    kind: 'EXECUTION_GRANT',
    path: 'project/docs/governance/coordination-execution-grants/DX-006-ANALYZE-FIRST-CONDITIONAL-EXECUTION-R02.md',
    recordId: 'DX-006-ANALYZE-FIRST-CONDITIONAL-EXECUTION-R02-GRANT',
  }),
});
const ORCHESTRA_EXECUTION_MODEL_REVISION_R01 = Object.freeze({
  taskId: 'ORCHESTRA-EXECUTION-MODEL-REVISION-R01-GOVERNANCE-RECONCILIATION',
  mode: 'ORCHESTRA_EXECUTION_MODEL_REVISION_R01_GOVERNANCE_RECONCILIATION',
  baseSha: 'ca133055d4c162976820bd319854f9de96910187',
  headRef: 'codex/orchestra-execution-model-revision-r01-governance-reconciliation',
  changedPaths: Object.freeze([
    Object.freeze({ status: 'M', path: 'AGENTS.md' }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/governance-writer-coordination-contract.md',
    }),
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.test.cjs' }),
  ]),
});
const OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01 =
  Object.freeze({
    bootstrapId:
      'OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_R01',
    programId:
      'REPOSITORY-WIDE-CAPABILITY-BINDING-ACTIVATION-AND-OPERABILITY-RECONCILIATION-R01',
    wave: 'WAVE 1 — CRITICAL PATH',
    taskId:
      'OFFICE-SC-F01-AUTHORIZATION-AND-SENSITIVE-PROJECTION-AUTHORITY-BOOTSTRAP-STAGE1-BINDING-R01',
    mode:
      'OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01',
    baseSha: 'b3d8075969d4ec7b8902004e2216c5110e4c05a3',
    headRef: 'codex/office-sc-f01-authority-bootstrap-stage1-binding-r01',
    executionMode: 'GO-COMPLETE — STAGE 1 ONLY',
    workspace: 'SHARED CONTROL PLANE / OFFICE',
    priority: 'P0',
    ownerName: 'Av. Ulaş Hüseyin Telli',
    ownerRole: 'Repository Owner / Semantic Authority',
    ownerDecisions: '8/8 RATIFIED',
    reRatification: 'NOT REQUIRED',
    targetSuccessorTaskId:
      'OFFICE-SC-F01-AUTHORIZATION-AND-SENSITIVE-PROJECTION-AUTHORITY-MATERIALIZATION-R01',
    finalImplementationTaskId:
      'OFFICE-SC-F01-AUTHORIZATION-BREADTH-AND-SENSITIVE-PROJECTION-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/governance-writer-coordination-contract.md',
      }),
    ]),
    stage2: Object.freeze({
      taskId:
        'OFFICE-SC-F01-AUTHORIZATION-AND-SENSITIVE-PROJECTION-AUTHORITY-MATERIALIZATION-R01',
      mode:
        'OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_MATERIALIZATION_R01',
      headRef: 'codex/office-sc-f01-authority-materialization-r01',
      contractHeadRef: 'codex/office-sc-f01-authority-materialization-r01',
      statusTuple: 'M / A / A / A',
      pathCount: 4,
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/office-sc-f01-authorization/office-authorization-decision-matrix.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/office-sc-f01-authorization/office-sensitive-field-classification-matrix.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/OFFICE-SC-F01-AUTHORIZATION-BREADTH-AND-SENSITIVE-PROJECTION-R01-EG01.md',
        }),
      ]),
      semanticAuthorityId:
        'OFFICE-SC-F01-AUTHORIZATION-BREADTH-AND-SENSITIVE-PROJECTION-R01-SA01',
      semanticAuthorityPath: 'project/docs/governance/decision-log.md',
      executionGrantId:
        'OFFICE-SC-F01-AUTHORIZATION-BREADTH-AND-SENSITIVE-PROJECTION-R01-EG01',
      executionGrantPath:
        'project/docs/governance/coordination-execution-grants/OFFICE-SC-F01-AUTHORIZATION-BREADTH-AND-SENSITIVE-PROJECTION-R01-EG01.md',
      eligibility: 'ELIGIBLE / EXECUTION AUTHORITY MISSING',
      dispatchable: 'NO',
      mutation: 'FORBIDDEN',
    }),
  });

const OFFICE_F01_STAGE2_VALIDATOR_OWNER_EVIDENCE = [
  'Av. Ulaş Hüseyin Telli olarak,',
  'OFFICE-SC-F01-AUTHORIZATION-AND-SENSITIVE-PROJECTION-',
  'AUTHORITY-MATERIALIZATION-R01 görevinin;',
  '',
  'yalnız exact M/A/A/A dört-path Stage 2 tuple’ı üzerinde,',
  'ayrı task-bound ve non-reusable GO-COMPLETE — STAGE 2 ONLY',
  'execution authority ile yürütülmesini;',
  '',
  'Stage 1 grant’inin yeniden kullanılmamasını;',
  'OFFICE implementation, schema/migration ve production activation',
  'yapılmamasını;',
  '',
  'required CI PASS ve mergeability hâlinde squash-merge, canonical',
  'doğrulama ve güvenli cleanup’a kadar tamamlanmasını onaylıyorum.',
].join('\n') + '\n';

const OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01 = Object.freeze({
  taskId:
    'OFFICE-SC-F01-AUTHORIZATION-AND-SENSITIVE-PROJECTION-STAGE2-VALIDATOR-RECONCILIATION-R01',
  mode:
    'OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_STAGE2_VALIDATOR_RECONCILIATION_R01',
  baseSha: '8f2426d6df5cd9e92d1511ad2588a8d0ffb7edd1',
  headRef: 'codex/office-f01-stage2-validator-reconciliation-r01',
  followupHeadRef: 'codex/office-f01-validator-mapping-followup-r01',
  ownerName: 'Av. Ulaş Hüseyin Telli',
  ownerRole: 'Repository Owner / Semantic Authority',
  ownerDecisions: '8/8 RATIFIED',
  stage1MergeSha: 'de310fb16aa9681c15770e74e681ed24e64e553e',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  changedPaths: Object.freeze([
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.test.cjs' }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/governance-writer-coordination-contract.md',
    }),
  ]),
  targetTaskId:
    'OFFICE-SC-F01-AUTHORIZATION-AND-SENSITIVE-PROJECTION-AUTHORITY-MATERIALIZATION-R01',
  targetMode:
    'OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_MATERIALIZATION_R01',
  targetHeadRef: 'codex/office-sc-f01-authority-materialization-r01',
  ownerRatificationEvidence: Object.freeze({
    exactExcerpt: OFFICE_F01_STAGE2_VALIDATOR_OWNER_EVIDENCE,
    excerptSha256: '7b2ffeb93ae6b91a88eee84991852bf19b3682ebc587f9152442e04388de4302',
  }),
});

function officeF01ValidatorRepairBaseIsValid(base, cwd = REPO_ROOT) {
  const repair = OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  if (base === repair.baseSha) return true;
  const commitAvailable = runGit(['cat-file', '-e', `${base}^{commit}`], cwd, {
    allowFailure: true,
  }).status === 0;
  return commitAvailable && gitIsAncestor(repair.baseSha, base, cwd);
}
/**
 * REPOSITORY-WIDE-MERGE-FLOW-REMEDIATION-R01 — TERMINAL BOOTSTRAP
 *
 * Owner-approved, single-use. This is the last hard-coded branch binding this
 * repository should ever need, and its only purpose is to make further ones
 * unnecessary.
 *
 * WHY IT HAS TO EXIST
 * The generic request/execution chain is unreachable for the control plane:
 * classifyPrChangeSet rejects any control-plane diff (CONTROL_PLANE_SCOPE_FORBIDDEN)
 * *before* it ever evaluates the execution branch. So every control-plane change
 * requires a hard-coded binding — including the change that would remove that
 * requirement. Sixty accumulated branch constants are the arithmetic of that
 * paradox, not carelessness. It cannot be broken from inside; the owner
 * authorised exactly one terminal exception to break it from outside.
 *
 * WHAT IT AUTHORISES — AND WHAT IT DOES NOT
 * It authorises the TRANSITION pull request only: one exact branch, one exact
 * M/M/M path tuple. It does NOT authorise the bootstrap pull request that
 * introduces it; that PR is expected to fail Architectural Guardrails with
 * CONTROL_PLANE_SCOPE_FORBIDDEN and is admitted by an owner web-UI bypass of
 * that single check, with every other check required to pass.
 *
 * ANTI-SELF-AUTHORISATION
 * validateTransitionBootstrapScope re-reads this declaration from the pull
 * request's BASE commit and requires it to be byte-identical to the head copy.
 * A transition PR that edits its own authorisation is rejected. The authority
 * therefore always predates the change it authorises.
 *
 * TERMINALITY
 * reusable=false. The tuple pins one branch name and one exact change set; once
 * that branch merges the binding is spent. Re-use with a different base or a
 * different diff fails the exact-tuple check.
 */
const MERGE_FLOW_TRANSITION_TERMINAL_BOOTSTRAP_R01 = Object.freeze({
  programId: 'REPOSITORY-WIDE-MERGE-FLOW-REMEDIATION-R01',
  taskId: 'MERGE-FLOW-TRANSITION-GENERIC-CREATE-R01',
  mode: 'MERGE_FLOW_TRANSITION_GENERIC_CREATE_R01',
  headRef: 'claude/merge-flow-transition-generic-create-r01',
  ownerDecision: 'APPROVED — single-use terminal bootstrap',
  reusable: false,
  terminalOnMerge: true,
  // The transition PR is limited to generic control-plane reachability and the
  // EXACT_FILE_CREATION operation class. Taxonomy, installer and adapter
  // remediation are explicitly NOT authorised here and must go through the
  // generic chain afterwards.
  authorisedSubject: 'GENERIC_CONTROL_PLANE_REACHABILITY_AND_EXACT_FILE_CREATION',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  changedPaths: Object.freeze([
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
    Object.freeze({
      status: 'M',
      path: 'project/scripts/governance-coordination.test.cjs',
    }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/governance-writer-coordination-contract.md',
    }),
  ]),
});
const CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01 = Object.freeze({
  taskId: 'CLIENT-X1-SEMANTIC-AUTHORITY-BOOTSTRAP-R01',
  programId: 'CLIENT-MODULE-TERMINAL-COMPLETION-PROGRAM-R01',
  targetTaskId: 'CODEX-CLIENT-X1-GOVERNANCE-RECONCILIATION-R02',
  workspaceModule: 'CLIENT / SHARED_CONTROL_PLANE',
  ownerDecision: 'RATIFIED — CHARTER §48 CONTROLS',
  reusable: false,
  singleUse: true,
  productionActivation: 'NOT_AUTHORIZED',
  standingAuthority: 'PROHIBITED',
  bindingPr: Object.freeze({
    mode: 'CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01',
    baseSha: 'f732004f7383426dc1a8afc71e5f85666c754c33',
    headRef: 'codex/client-x1-semantic-authority-bootstrap-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
    ]),
  }),
  materializationPr: Object.freeze({
    mode: 'CLIENT_X1_GOV_RECON_R02_SEMANTIC_AUTHORITY_MATERIALIZATION_R01',
    headRef: 'codex/client-x1-gov-recon-r02-semantic-authority',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/CLIENT-MODULE-TERMINAL-COMPLETION-PROGRAM-R01/CLIENT-X1-GOV-RECON-R02-SA01.md',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path:
        'project/docs/governance/CLIENT-MODULE-TERMINAL-COMPLETION-PROGRAM-R01/CLIENT-X1-GOV-RECON-R02-SA01.md',
      recordId: 'CLIENT-X1-GOV-RECON-R02-SA01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/CLIENT-X1-GOV-RECON-R02-EG01.md',
      recordId: 'CLIENT-X1-GOV-RECON-R02-EG01',
    }),
    requestId: 'GOV-REQ-20260803-CLIENT-X1-GOV-RECON-R02',
    executionTargets: Object.freeze([
      'project/docs/governance/CLIENT-MODULE-TERMINAL-COMPLETION-PROGRAM-R01/CODEX-CLIENT-X1.md',
      'project/docs/governance/CLIENT-MODULE-TERMINAL-COMPLETION-PROGRAM-R01/MASTER-PLAN.md',
    ]),
  }),
  canonicalAuthority: Object.freeze({
    path: 'project/docs/governance/CLIENT-GOVERNANCE-CHARTER.md',
    section: '§48',
    status: 'CONTROLS',
  }),
  authorizedSemantics: Object.freeze({
    x1Engineering: 'ENGINEERING_COMPLETE / MERGED / CANONICAL',
    x1RemainingProductWork: 'NONE',
    u03TrackB: 'CLOSED / CANONICAL / PASS',
    productionVerification: 'CLOSED / CANONICAL / VERIFIED ONCE',
    currentFlags: 'DEFAULT OFF',
    persistentFlagActivation: 'OWNER-GATED / NOT PERFORMED',
  }),
});
const GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01 = Object.freeze({
  taskId: 'GITHUB-PLATFORM-BASELINE-GH02-CONTROL-PLANE-BINDING-R01',
  bindingPr: Object.freeze({
    mode: 'GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01',
    baseSha: 'ad7e00a85be748dcfc5a8b5049e13d3744a3e15e',
    headRef: 'codex/github-platform-gh02-control-plane-binding-r01',
    changedPaths: Object.freeze([
      'project/scripts/governance-coordination.cjs',
      'project/scripts/governance-coordination.test.cjs',
      'project/docs/governance/governance-writer-coordination-contract.md',
    ]),
  }),
  workflowPr: Object.freeze({
    mode: 'GITHUB_PLATFORM_GH02_WORKFLOW_HARDENING_R01',
    pullRequestNumber: 1622,
    originalBaseSha: '1b682a9a0474d9c94b6a98fc8251ca92fea48766',
    canonicalMergeSha: 'ea84c9f5b71716588ac06933ee30b3b72dc52395',
    expectedTargetBlobSha: '5644cf69ce5d43a5a63fd1d796cf4cdfc8dccf00',
    headRef: 'codex/github-platform-gh02-workflow-hardening-r01',
    targetPath: '.github/workflows/ci.yml',
    changedPaths: Object.freeze([
      Object.freeze({ status: 'M', path: '.github/workflows/ci.yml' }),
    ]),
  }),
});
const GITHUB_PLATFORM_GH02_BINDING_PATHS = new Set(
  GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01.bindingPr.changedPaths,
);
const RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01 = Object.freeze({
  taskId: 'GOV-COORD-RCV-COL-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  bindingPr: Object.freeze({
    mode: 'RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
    baseSha: '7ba8d8e69fcd236bb1ca902eabc9cff0837fea04',
    headRef: 'codex/gov-coord-rcv-col-bootstrap-control-plane-binding-r01',
    changedPaths: Object.freeze([
      Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/governance-writer-coordination-contract.md',
      }),
    ]),
  }),
  targetPr: Object.freeze({
    taskId: 'RCV-COL-FULL-REMEDIATION-BOOTSTRAP-R01',
    mode: 'RCV_COL_FULL_REMEDIATION_BOOTSTRAP_R01',
    pullRequestNumber: 1721,
    originalBaseSha: '1018c6b521e9159b3b5e9e1b82ed307fec6ff79f',
    headRef: 'codex/rcv-col-full-remediation-bootstrap-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/decision-log.md',
      }),
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-COL-FULL-REMEDIATION-EXECUTION-GRANT-R01.md',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId: 'RCV-COL-FULL-REMEDIATION-RATIFICATION-R01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/RCV-COL-FULL-REMEDIATION-EXECUTION-GRANT-R01.md',
      recordId: 'RCV-COL-FULL-REMEDIATION-EXECUTION-GRANT-R01',
    }),
  }),
});
const RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-HCR-08-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode: 'RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: '7854504b25ef1c988606b1885d1562ef44ce54aa',
      headRef:
        'codex/rcv-claim-form-hcr-08-authority-bootstrap-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RCV-CLAIM-FORM-HCR-08-AUTHORITY-BOOTSTRAP-R01',
      mode: 'RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_R01',
      pullRequestNumber: 1728,
      originalBaseSha: '14d0f2931ac464321278e05f81ffc5053a8a7719',
      headRef: 'codex/rcv-claim-form-hcr-08-authority-bootstrap-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-HCR-08-FINAL-CLOSURE-AUDIT-R01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RCV-CLAIM-FORM-HCR-08-FINAL-CLOSURE-AUDIT-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-HCR-08-FINAL-CLOSURE-AUDIT-R01.md',
        recordId: 'RCV-CLAIM-FORM-HCR-08-FINAL-CLOSURE-AUDIT-R01-GRANT',
      }),
    }),
  });
const UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-AUTHORITY-CONTROL-PLANE-BINDING-R01',
    programId: 'UYAP-MODULE-FULL-GAP-CLOSURE-R02',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    ownerRatificationEvidence: Object.freeze({
      exactExcerpt:
        'Av. Ulaş Hüseyin Telli olarak, UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01 görevinin canonical RECEIVABLE Legal-Basis release’ini UYAP içinde consumer-only, exact-version, checksum-bound, fail-closed ve production activation oluşturmayan biçimde bağlamasını; gerekli task-specific Semantic Authority ve Execution Grant kayıtlarının oluşturulmasını; analiz, implementasyon, test, PR, required CI, squash-merge, main sync, post-merge doğrulama ve güvenli cleanup işlemlerinin aynı görev içinde GO-COMPLETE yetkisiyle tamamlanmasını onaylıyorum.',
      excerptSha256:
        'b6e5202f14c49eba84c66a4173bf11d0ff1674b1e60cfdce2da6ab1c3e7374ae',
    }),
    bindingPr: Object.freeze({
      mode:
        'UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01',
      baseSha: 'ca749dd61376fc9e393489ca5f5e13d3efab8f18',
      headRef: 'codex/uyap-m01-authority-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-AUTHORITY-MATERIALIZATION-R01',
      mode:
        'UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_I01_AUTHORITY_MATERIALIZATION_R01',
      originalBaseSha: 'ca749dd61376fc9e393489ca5f5e13d3efab8f18',
      headRef: 'codex/uyap-m01-authority-materialization-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-EG01.md',
        recordId: 'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-EG01',
      }),
    }),
    closeoutBindingPr: Object.freeze({
      taskId:
        'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-TERMINAL-CLOSEOUT-CONTROL-PLANE-BINDING-R01',
      mode:
        'UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_I01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01',
      baseSha: '5338a6214e21a52bd7e0fa4e82f85384952bd19d',
      headRef: 'codex/uyap-m01-terminal-closeout-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    closeoutPr: Object.freeze({
      taskId: 'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01',
      mode: 'UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_I01_TERMINAL_CLOSEOUT_R01',
      originalBaseSha: '5338a6214e21a52bd7e0fa4e82f85384952bd19d',
      headRef: 'codex/uyap-m01-terminal-closeout',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/coordination-execution-grants/UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-EG01.md',
        recordId: 'UYAP-M01-LEGAL-BASIS-RESOLVER-BINDING-I01-EG01',
      }),
      implementation: Object.freeze({
        pullRequestNumber: 2033,
        squashSha: '5338a6214e21a52bd7e0fa4e82f85384952bd19d',
      }),
    }),
  });
const UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-AUTHORITY-CONTROL-PLANE-BINDING-R01',
    programId: 'UYAP-MODULE-FULL-GAP-CLOSURE-R02',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    grantScopeLiteral: 'UYAP STRUCTURED-EMISSION-I01 ONLY',
    secondUseLiteral: 'SECOND USE: FAIL-CLOSED',
    ownerRatificationEvidence: Object.freeze({
      exactExcerpt:
        'Av. Ulaş Hüseyin Telli olarak, UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01 görevinin canonical M01 Legal-Basis sonucunu değiştirmeden tüketmesini; yalnız W-01…W-05 ile doğrulanmış resmî çek, senet, poliçe ve ilam sarmalayıcıları altında deterministik ve fail-closed structured emission üretmesini; gerekli SA01 ve EG01 kayıtlarının oluşturulmasını; bounded reconstruction, test, required CI, PR, squash-merge, main sync, post-merge doğrulama, terminal closeout ve güvenli cleanup işlemlerinin aynı görev içinde GO-COMPLETE yetkisiyle tamamlanmasını onaylıyorum.',
      excerptSha256:
        '5975da98c0e8f2cdf5db86743bf6caa2ed21fde941515791ea27de422b6d1b10',
    }),
    bindingPr: Object.freeze({
      mode:
        'UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_AUTHORITY_CONTROL_PLANE_BINDING_R01',
      baseSha: '9e55f0bf2b65fa3914087e6f5f21ad2c72eedd3e',
      headRef:
        'codex/uyap-official-alacakkalemi-structured-emission-i01-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-AUTHORITY-MATERIALIZATION-R01',
      mode:
        'UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_AUTHORITY_MATERIALIZATION_R01',
      originalBaseSha: '9e55f0bf2b65fa3914087e6f5f21ad2c72eedd3e',
      headRef:
        'codex/uyap-official-alacakkalemi-structured-emission-i01-authority-materialization-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId:
          'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-EG01.md',
        recordId:
          'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-EG01',
      }),
    }),
    closeoutBindingPr: Object.freeze({
      taskId:
        'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-TERMINAL-CLOSEOUT-CONTROL-PLANE-BINDING-R01',
      mode:
        'UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01',
      baseSha: '7082d49a5f78deebc4983726683506abeb0a2ab2',
      headRef:
        'codex/uyap-official-alacakkalemi-structured-emission-i01-terminal-closeout-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    closeoutPr: Object.freeze({
      taskId: 'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01',
      mode:
        'UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_TERMINAL_CLOSEOUT_R01',
      originalBaseSha: '7082d49a5f78deebc4983726683506abeb0a2ab2',
      headRef:
        'codex/uyap-official-alacakkalemi-structured-emission-i01-terminal-closeout',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId:
          'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-EG01.md',
        recordId:
          'UYAP-OFFICIAL-ALACAKKALEMI-STRUCTURED-EMISSION-I01-EG01',
      }),
      implementation: Object.freeze({
        pullRequestNumber: 2048,
        squashSha: '7082d49a5f78deebc4983726683506abeb0a2ab2',
      }),
    }),
  });
const UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-AUTHORITY-CONTROL-PLANE-BINDING-R01',
    programId: 'UYAP-MODULE-FULL-GAP-CLOSURE-R02',
    knownGoodFloor: '2694d1e4bbc4173ee8dc328d97edb853d0d32b78',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    grantScopeLiteral: 'UYAP SERIALIZER-BYPASS-HARDENING-I01 ONLY',
    secondUseLiteral: 'SECOND USE: FAIL-CLOSED',
    ownerRatificationEvidence: Object.freeze({
      exactExcerpt: [
        'OWNER TASK-BOUND AUTHORITY',
        'SEMANTIC AUTHORITY + EXECUTION GRANT',
        'GO-COMPLETE',
        '',
        'OWNER:',
        'Av. Ulaş Hüseyin Telli',
        '',
        'PROGRAM:',
        'UYAP-MODULE-FULL-GAP-CLOSURE-R02',
        '',
        'CURRENT PHASE:',
        'POST-STRUCTURED-EMISSION AUTHORITY HARDENING',
        '',
        'EXACT TASK:',
        'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01',
        '',
        'TITLE:',
        'Canonical Resolution Provenance / Capability Enforcement',
        '',
        'SEMANTIC AUTHORITY:',
        'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-SA01',
        '',
        'EXECUTION GRANT:',
        'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01',
        '',
        'KNOWN GOOD FLOOR:',
        '2694d1e4bbc4173ee8dc328d97edb853d0d32b78',
        '',
        'OWNER DECISION:',
        'RATIFIED',
        '',
        'EXECUTION:',
        'GO-COMPLETE',
        '',
        'GRANT:',
        'ONE-SHOT / TASK-BOUND',
        '',
        'GRANT EXPIRY:',
        'TERMINAL CLOSEOUT',
      ].join('\n'),
      excerptSha256:
        '7f935ec61b02222e556a237f6cdadd700aa7f457dcdc0935778e89bfb0eae5b6',
    }),
    bindingPr: Object.freeze({
      mode:
        'UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_AUTHORITY_CONTROL_PLANE_BINDING_R01',
      baseSha: 'ee0ebe1fbd825b007de71c5f4a9deed6cc4d9a6e',
      headRef:
        'codex/uyap-official-serializer-bypass-hardening-i01-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-AUTHORITY-MATERIALIZATION-R01',
      mode:
        'UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_AUTHORITY_MATERIALIZATION_R01',
      originalBaseSha: 'ee0ebe1fbd825b007de71c5f4a9deed6cc4d9a6e',
      headRef:
        'codex/uyap-official-serializer-bypass-hardening-i01-authority-materialization-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01.md',
        recordId: 'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01',
      }),
    }),
    closeoutBindingPr: Object.freeze({
      taskId:
        'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-TERMINAL-CLOSEOUT-CONTROL-PLANE-BINDING-R01',
      mode:
        'UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01',
      baseSha: '11ffb62994e95d7e6a051dbf609d5db74101a6b7',
      headRef:
        'codex/uyap-official-serializer-bypass-hardening-i01-terminal-closeout-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    closeoutPr: Object.freeze({
      taskId: 'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01',
      mode:
        'UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_TERMINAL_CLOSEOUT_R01',
      originalBaseSha: '11ffb62994e95d7e6a051dbf609d5db74101a6b7',
      headRef:
        'codex/uyap-official-serializer-bypass-hardening-i01-terminal-closeout',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01.md',
        recordId: 'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01-EG01',
      }),
      implementation: Object.freeze({
        pullRequestNumber: 2067,
        squashSha: '11ffb62994e95d7e6a051dbf609d5db74101a6b7',
      }),
    }),
  });
const UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01 = Object.freeze({
  taskId:
    'UYAP-FINAL-CI-ELIGIBILITY-I01-AUTHORITY-CONTROL-PLANE-BINDING-R01',
  programId: 'UYAP-MODULE-FULL-GAP-CLOSURE-R02',
  knownGoodFloor: 'f68c86d28be8eab8e980db758864c334245dabd0',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  grantScopeLiteral: 'UYAP FINAL-CI-ELIGIBILITY-I01 ONLY',
  secondUseLiteral: 'SECOND USE: FAIL-CLOSED',
  ownerRatificationEvidence: Object.freeze({
    exactExcerpt: [
      'FULL OWNER EXECUTION AUTHORITY — GO-COMPLETE',
      '',
      'OWNER:',
      'Av. Ulaş Hüseyin Telli',
      '',
      'CURRENT PROGRAM:',
      'UYAP-MODULE-FULL-GAP-CLOSURE-R02',
      '',
      'PROGRAM LOCK:',
      'ACTIVE',
      '',
      'PREDECESSOR:',
      'UYAP-OFFICIAL-SERIALIZER-BYPASS-HARDENING-I01',
      'CLOSED / CANONICAL / PASS',
      '',
      'KNOWN-GOOD FLOOR:',
      'f68c86d28be8eab8e980db758864c334245dabd0',
      '',
      'NEXT TASK:',
      'UYAP-FINAL-CI-ELIGIBILITY-I01',
      '',
      'TITLE:',
      'UYAP Official Pipeline Final CI Qualification and Technical Readiness Closure',
      '',
      'AUTHORITY MODE:',
      'FULL OWNER AUTHORITY',
      'TASK-BOUND',
      'SINGLE-EXECUTOR',
      'FENCE-FIRST',
      'GO-COMPLETE',
      '',
      'OWNER DECISION:',
      '',
      'Av. Ulaş Hüseyin Telli olarak,',
      'UYAP-FINAL-CI-ELIGIBILITY-I01 görevinin fresh canonical main',
      'üzerinden başlatılmasını; gerekli control-plane binding, SA01 ve EG01',
      'kayıtlarının materialize edilmesini; UYAP official pipeline’ın tüm',
      'canonical predecessor’larıyla birlikte kapsamlı CI, regresyon,',
      'authority-integrity, default-OFF ve production-unreachable',
      'doğrulamalarından geçirilmesini; görev kapsamındaki teknik test/CI',
      'kusurlarının semantik sınırlar değiştirilmeden düzeltilmesini; required',
      'CI tamamen PASS olduğunda PR, squash-merge, post-merge verification,',
      'terminal closeout ve güvenli cleanup işlemlerinin kesintisiz biçimde',
      'tamamlanmasını GO-COMPLETE yetkisiyle onaylıyorum.',
      '',
      'Bu yetki yeni hukuki mapping, Strict DTD uygunluk iddiası, production',
      'wiring, runtime activation, Canary, gerçek transport veya cutover',
      'yetkisi vermez.',
    ].join('\n'),
    excerptSha256:
      'd44e460f2673f4e806f5a1c2e5ef45246cea38e9ae7033c588ef659e8f70f5d1',
  }),
  bindingPr: Object.freeze({
    mode: 'UYAP_FINAL_CI_ELIGIBILITY_I01_AUTHORITY_CONTROL_PLANE_BINDING_R01',
    baseSha: '7e6c39591d96757aec1c2f799a04ec60e97e2c71',
    headRef:
      'codex/uyap-final-ci-eligibility-i01-control-plane-binding-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/governance-writer-coordination-contract.md',
      }),
    ]),
  }),
  targetPr: Object.freeze({
    taskId: 'UYAP-FINAL-CI-ELIGIBILITY-I01-AUTHORITY-MATERIALIZATION-R01',
    mode: 'UYAP_FINAL_CI_ELIGIBILITY_I01_AUTHORITY_MATERIALIZATION_R01',
    originalBaseSha: '7e6c39591d96757aec1c2f799a04ec60e97e2c71',
    headRef:
      'codex/uyap-final-ci-eligibility-i01-authority-materialization-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/decision-log.md',
      }),
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-FINAL-CI-ELIGIBILITY-I01-EG01.md',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId: 'UYAP-FINAL-CI-ELIGIBILITY-I01-SA01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/UYAP-FINAL-CI-ELIGIBILITY-I01-EG01.md',
      recordId: 'UYAP-FINAL-CI-ELIGIBILITY-I01-EG01',
    }),
  }),
  closeoutBindingPr: Object.freeze({
    taskId:
      'UYAP-FINAL-CI-ELIGIBILITY-I01-TERMINAL-CLOSEOUT-CONTROL-PLANE-BINDING-R01',
    mode:
      'UYAP_FINAL_CI_ELIGIBILITY_I01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01',
    baseSha: 'e95d0c36a127a2ee022a3bcc8e7cb5fa74f04272',
    headRef:
      'codex/uyap-final-ci-eligibility-i01-terminal-closeout-binding-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/governance-writer-coordination-contract.md',
      }),
    ]),
  }),
  closeoutPr: Object.freeze({
    taskId: 'UYAP-FINAL-CI-ELIGIBILITY-I01',
    mode: 'UYAP_FINAL_CI_ELIGIBILITY_I01_TERMINAL_CLOSEOUT_R01',
    originalBaseSha: 'e95d0c36a127a2ee022a3bcc8e7cb5fa74f04272',
    headRef: 'codex/uyap-final-ci-eligibility-i01-terminal-closeout-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/coordination-execution-grants/UYAP-FINAL-CI-ELIGIBILITY-I01-EG01.md',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId: 'UYAP-FINAL-CI-ELIGIBILITY-I01-SA01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/UYAP-FINAL-CI-ELIGIBILITY-I01-EG01.md',
      recordId: 'UYAP-FINAL-CI-ELIGIBILITY-I01-EG01',
    }),
    implementation: Object.freeze({
      pullRequestNumber: 2081,
      squashSha: 'e95d0c36a127a2ee022a3bcc8e7cb5fa74f04272',
    }),
  }),
});
const RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-P02-S08-D02-PB01-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode: 'RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: '1801748aab2f2197ffc5882b46d182613b1e92b1',
      headRef:
        'codex/rcv-claim-form-pb01-authority-bootstrap-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RCV-CLAIM-FORM-P02-S08-D02-PB01-AUTHORITY-BOOTSTRAP-R01',
      mode: 'RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_R01',
      pullRequestNumber: 1797,
      originalBaseSha: 'a62e078a33803774ef5595343092ab2ad36d48a9',
      headRef:
        'codex/rcv-claim-form-p02-s08-d02-pb01-authority-bootstrap-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01-GRANT',
      }),
    }),
  });
const RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-D02-KC01-AWS-KMS-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: 'a23e074589236bd451e797fd0f6a2b7e24c66fb9',
      headRef:
        'codex/rcv-claim-form-d02-kc01-aws-kms-authority-bootstrap-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RCV-CLAIM-FORM-D02-KC01-AWS-KMS-AUTHORITY-BOOTSTRAP-R01',
      mode: 'RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_R01',
      pullRequestNumber: 1859,
      originalBaseSha: '74d1950deb632380a7ca6574a009e85c206c7f14',
      headRef:
        'codex/rcv-claim-form-d02-kc01-aws-kms-authority-bootstrap-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01-GRANT',
      }),
    }),
  });
const RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-D02-TR01-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: '75790c059acb69a558ba2f835179dcedbbef2a45',
      headRef:
        'codex/rcv-claim-form-d02-tr01-authority-bootstrap-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RCV-CLAIM-FORM-D02-TR01-AUTHORITY-BOOTSTRAP-R01',
      mode: 'RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_R01',
      pullRequestNumber: 1903,
      originalBaseSha: 'd284befcc37dc3ba499440b71dfb506589916503',
      headRef:
        'codex/rcv-claim-form-d02-tr01-authority-bootstrap-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-TR01-CLOSURE-R01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RCV-CLAIM-FORM-P02-S08-D02-TR01-CLOSURE-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-TR01-CLOSURE-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-TR01-CLOSURE-R01-GRANT',
      }),
    }),
  });
const RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: 'ebb82762a6ecf24c214b6b6a5d2fede8caa4c206',
      headRef:
        'codex/rcv-claim-form-kc01-tr01-ownership-authority-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-AUTHORITY-BOOTSTRAP-R01',
      mode:
        'RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_R01',
      pullRequestNumber: 1914,
      originalBaseSha: 'abd06a6b221faba42671104df0302114d4ec9ba5',
      headRef:
        'codex/rcv-claim-form-kc01-tr01-ownership-authority-bootstrap-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01-GRANT',
      }),
    }),
  });
const RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01',
      baseSha: '68badf34cdf63dbfe3f860efb97f61fbe05a6f71',
      headRef:
        'codex/rcv-claim-form-kc01-tr01-ownership-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01',
      mode:
        'RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_R01',
      pullRequestNumber: 1925,
      originalBaseSha: '11f0657af70d4b292ebd609f45398574cd99ec8f',
      headRef:
        'codex/rcv-claim-form-kc01-tr01-ownership-reconciliation-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/GOVERNANCE-INDEX.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/canonicalization-register.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/product-backlog.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-KC01-TR01-OWNERSHIP-RECONCILIATION-R01-GRANT',
      }),
      implementation: Object.freeze({
        kc01SquashSha: '74d1950deb632380a7ca6574a009e85c206c7f14',
        tr01SquashSha: '3472052b2efb08d5e3fbcda7ce0654b012225689',
        sequenceAuthoritySha: '76fb4c3440586453f2380a866aeda58322c778bf',
        nextTaskId:
          'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01',
      }),
    }),
  });
const GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01 =
  Object.freeze({
    protocolModeId:
      'GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01',
    programId: 'GOVERNANCE-CLOSEOUT-OPERABILITY-REMEDIATION-R01',
    targetTaskId: 'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01',
    workspaceModule: 'SHARED_CONTROL_PLANE',
    ownerName: 'Av. Ulaş Hüseyin Telli',
    ownerRole: 'Repository Owner / Semantic Authority',
    issuedAt: '2026-07-29',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      taskId:
        'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
      mode:
        'GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: '35e215cde413dd3de42093f967c01b4929f37fed',
      headRef:
        'codex/governance-closeout-live-ledger-gap-r01-authority-bootstrap-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-AUTHORITY-MATERIALIZATION-R01',
      mode:
        'GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_AUTHORITY_MATERIALIZATION_R01',
      headRef:
        'codex/governance-closeout-live-ledger-gap-r01-authority-bootstrap',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-EG01.md',
        recordId: 'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-EG01',
      }),
    }),
  });
const OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01 =
  Object.freeze({
    bootstrapId:
      'OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01',
    programId: 'OFFICE-SPRING-CLEANING-R01',
    targetTaskId: 'OFFICE-SPRING-CLEANING-RECONCILIATION-R01',
    workspaceModule: 'CROSS_MODULE',
    workspaceScope: 'OFFICE / SHARED_CONTROL_PLANE',
    ownerName: 'Av. Ulaş Hüseyin Telli',
    ownerRole: 'Repository Owner / Semantic Authority',
    ownerAuthorityRef:
      'OWNER-RATIFICATION-AND-EXECUTION-GRANT-PR1954-POST-MERGE-RECONCILIATION-2026-07-30',
    issuedAt: '2026-07-30',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      taskId:
        'OFFICE-SPRING-CLEANING-RECONCILIATION-R01-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
      mode:
        'OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: '057f1c84cbdc3f7845c5722aa348e34876dbfb0e',
      headRef:
        'codex/office-spring-cleaning-authority-bootstrap-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    historicalAuthorityPr: Object.freeze({
      pullRequestNumber: 1967,
      disposition: 'CLOSED_NOT_MERGED_NOT_REOPENED',
      canonicalAuthoritySource: 'NO',
    }),
    targetPr: Object.freeze({
      taskId:
        'OFFICE-SPRING-CLEANING-RECONCILIATION-R01-AUTHORITY-MATERIALIZATION-R02',
      mode:
        'OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_MATERIALIZATION_R02',
      materializationBasePolicy: 'CURRENT_CANONICAL_BINDING_DESCENDANT',
      headRef:
        'codex/office-spring-cleaning-reconciliation-r01-authority-r02',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/OFFICE-SPRING-CLEANING-RECONCILIATION-R01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'OFFICE-SPRING-CLEANING-RECONCILIATION-R01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/OFFICE-SPRING-CLEANING-RECONCILIATION-R01-EG01.md',
        recordId: 'OFFICE-SPRING-CLEANING-RECONCILIATION-R01-EG01',
      }),
    }),
  });
const RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01 =
  Object.freeze({
    protocolModeId:
      'RECEIVABLE_LEGAL_BASIS_REGISTRY_CONTENT_RATIFICATION_R01_ROOT_AUTHORITY_BOOTSTRAP_R01',
    programId: 'RECEIVABLE-LEGAL-BASIS-MODEL-COMPLETION',
    targetTaskId:
      'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01',
    workspaceModule: 'RECEIVABLE',
    ownerName: 'Av. Ulaş Hüseyin Telli',
    ownerRole: 'Repository Owner / Semantic Authority',
    issuedAt: '2026-07-30',
    expiresAt: '2026-07-30T19:30:00Z',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    design: Object.freeze({
      id: 'ROOT-AUTHORITY-BOOTSTRAP-DESIGN-R01',
      mergeSha: '8738bfcde7d962dda7729fc92ff1dfb929881f33',
    }),
    bindingPr: Object.freeze({
      taskId:
        'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
      mode:
        'RECEIVABLE_LEGAL_BASIS_REGISTRY_CONTENT_RATIFICATION_R01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01',
      baseSha: 'b5bf8977e3e4458c2da294f75aa48558df5e581c',
      exactBaseOnly: true,
      headRef:
        'codex/receivable-legal-basis-registry-content-ratification-r01-authority-bootstrap-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-AUTHORITY-MATERIALIZATION-R01',
      mode:
        'RECEIVABLE_LEGAL_BASIS_REGISTRY_CONTENT_RATIFICATION_R01_AUTHORITY_MATERIALIZATION_R01',
      headRef:
        'codex/receivable-legal-basis-registry-content-ratification-r01-authority-bootstrap',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId:
          'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-EG01.md',
        recordId:
          'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-EG01',
      }),
    }),
    decisionPack: Object.freeze({
      id: 'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01',
      version: '1',
      sha256:
        '94a98d53ea6f1d785f811ffe24a199e9fecd5cb8b46f138c3c3932079666b357',
    }),
    legalDomainOfficer: Object.freeze({
      name: 'Av. Fatma Uluca Telli',
      role: 'LEGAL DOMAIN OFFICER / LEGAL REVIEWER',
      ratifierCode: 'TELLI-LEGAL-REVIEWER-01',
      disposition: 'APPROVED',
    }),
    finalRatifier: Object.freeze({
      name: 'Av. Ulaş Hüseyin Telli',
      role: 'OWNER / FINAL LEGAL RATIFIER',
      ratifierCode: 'TELLI-FINAL-LEGAL-RATIFIER-01',
      disposition: 'RATIFIED',
    }),
    ratificationEffectiveAtUtc: '2026-07-30T12:03:52Z',
    model: Object.freeze({
      id: 'MODEL_B_SIX_CLAIM_LEVEL_SUBTYPES',
      subtypes: Object.freeze([
        'INTERIM_MAINTENANCE',
        'MINOR_CHILD_MAINTENANCE',
        'ADULT_CHILD_EDUCATION_MAINTENANCE',
        'POVERTY_MAINTENANCE',
        'SEPARATE_LIVING_SPOUSAL_MAINTENANCE',
        'FAMILY_SUPPORT_MAINTENANCE',
      ]),
    }),
  });
const RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02 =
  Object.freeze({
    ...RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01,
    protocolModeId:
      'RECEIVABLE_LEGAL_BASIS_REGISTRY_CONTENT_RATIFICATION_R01_STAGE1_FRESH_REBINDING_R02',
    issuedAt: '2026-07-31',
    expiresAt: null,
    bindingPr: Object.freeze({
      taskId:
        'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-STAGE1-FRESH-REBINDING-R02',
      mode:
        'RECEIVABLE_LEGAL_BASIS_REGISTRY_CONTENT_RATIFICATION_R01_STAGE1_FRESH_REBINDING_R02',
      baseSha: '6c34395d4ade84603b340b197f2c4e5d13c1ec4f',
      exactBaseOnly: true,
      headRef: 'codex/receivable-legal-basis-stage1-fresh-rebinding-r02',
      changedPaths:
        RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01
          .bindingPr.changedPaths,
    }),
    historicalPredecessor: Object.freeze({
      taskId:
        'RECEIVABLE-LEGAL-BASIS-REGISTRY-CONTENT-RATIFICATION-R01-AUTHORITY-BOOTSTRAP-CONTROL-PLANE-BINDING-R01',
      mergeSha: '1bcda6874c1119073fe90a566a5174ab35062173',
      disposition: 'HISTORICAL_CANONICAL_IMMUTABLE',
    }),
    targetPr:
      RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01
        .targetPr,
    decisionPack: null,
    authorityPolicy: Object.freeze({
      masterTaskId: 'RECEIVABLE-NAFAKA-LEGAL-BASIS-TERMINAL-CLOSURE-R01',
      policy: 'CONDITIONAL_DECISION_PACK_V2_RECONSTRUCTION',
      legacyDecisionPackV1Status: 'UNVERIFIABLE_NOT_USABLE',
      decisionPackV2Status: 'PENDING_RECONSTRUCTION',
      contentRatificationStatus: 'NOT_YET_CLAIMED',
    }),
    legalDomainOfficer:
      RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01
        .legalDomainOfficer,
    finalRatifier:
      RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01
        .finalRatifier,
    productionSigner: Object.freeze({
      identity: 'TELLI-PROD-LEGAL-01',
      role: 'PRODUCTION_RELEASE_SIGNER',
      signatureStatus: 'PENDING_NOT_EXECUTED',
    }),
    stage2PredecessorLiteral:
      'stage2Predecessor : FRESH_R02_CANONICAL_MERGE_REQUIRED',
    stage2BaseLiteral: 'stage2Base : FENCE_FIRST_CAPTURED_CURRENT_MAIN',
    stage2StatusLiteral:
      'STAGE 2 STATUS: OWNER_AUTHORIZED_AFTER_R02_MERGE',
  });
const RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-CONTROL-PLANE-BINDING-R01',
    programId: 'RECEIVABLE-NAFAKA-TERMINAL-COMPLETION-R01',
    targetTaskId: 'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01',
    knownGoodFloor: '0c799a7d90a5782d921a546a1cd4ed09d6a609b0',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    grantScopeLiteral: 'NAFAKA TERMINAL STATE RECONCILIATION ONLY',
    secondUseLiteral: 'SECOND USE: FAIL-CLOSED',
    ownerRatificationEvidence: Object.freeze({
      exactExcerpt: [
        'FULL OWNER AUTHORITY — CONTROL-PLANE BINDING + RESUME GO-COMPLETE',
        '',
        'OWNER:',
        'Av. Ulaş Hüseyin Telli',
        '',
        'CURRENT PROGRAM:',
        'RECEIVABLE-NAFAKA-TERMINAL-COMPLETION-R01',
        '',
        'PROGRAM LOCK:',
        'NAFAKA FIRST',
        '',
        'BLOCKED TASK:',
        'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01',
        '',
        'KNOWN-GOOD FLOOR:',
        '0c799a7d90a5782d921a546a1cd4ed09d6a609b0',
        '',
        'PHASE A TASK:',
        'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-',
        'CONTROL-PLANE-BINDING-R01',
        '',
        'PHASE B TASK:',
        'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01',
        '',
        'AUTHORITY:',
        'SINGLE-EXECUTOR',
        'FENCE-FIRST',
        'TWO-PHASE SEQUENTIAL',
        'GO-COMPLETE',
      ].join('\n'),
      excerptSha256:
        '1566f6e81ef697952b1eaee672136b87ddf82007e6efe7cf9c9b6725f5ab151c',
    }),
    bindingPr: Object.freeze({
      mode:
        'RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01',
      baseSha: '8981c6bb23d91e152a04cdd9cb2fb9a8b805c585',
      headRef:
        'codex/receivable-nafaka-terminal-state-reconciliation-r01-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01',
      mode: 'RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01',
      headRef:
        'codex/receivable-nafaka-terminal-state-reconciliation-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/canonicalization-register.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/product-backlog.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-EG01.md',
        recordId: 'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-EG01',
      }),
      requiredStateLiterals: Object.freeze([
        'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01',
        'CLOSED / CANONICAL / UYAP-CONSUMABLE',
        'OPEN — PRODUCTION SIGNATURE RESIDUAL',
        '0/3 / PENDING_NOT_EXECUTED',
        'DORMANT / DEFAULT OFF',
        'NAFAKA PRODUCTION-SIGNATURE AUTHORITY PREFLIGHT',
        'READ-ONLY ONLY',
        'NAFAKA FIRST',
      ]),
    }),
    closeoutPr: Object.freeze({
      taskId: 'RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01',
      mode: 'RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CLOSEOUT_R01',
      headRef:
        'codex/receivable-nafaka-terminal-state-reconciliation-r01-closeout',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/coordination-execution-grants/RECEIVABLE-NAFAKA-TERMINAL-STATE-RECONCILIATION-R01-EG01.md',
        }),
      ]),
    }),
  });
const OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01 =
  Object.freeze({
    taskId:
      'OFFICE-CAP-09A-CONSUMER-01-R01-GOVERNANCE-MATERIALIZATION-BINDING-R01',
    programId: 'OFFICE-P4-AUTHORIZATION-COMPLETION-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01',
      baseSha: '11a2c555e4c23658b713c62ce6095f2d11182af5',
      headRef: 'codex/office-cap09a-r01-validator-binding',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'OFFICE-CAP-09A-CONSUMER-01-R01-GOVERNANCE-MATERIALIZATION-R01',
      targetTaskId: 'OFFICE-CAP-09A-CONSUMER-01-R01',
      mode: 'OFFICE_CAP09A_CONSUMER_01_R01',
      headRef: 'codex/office-cap09a-consumer-r01-gov',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/decision-log.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/OFFICE-OWNER-DECISIONS.md',
        }),
        Object.freeze({
          status: 'A',
          path:
            'project/docs/governance/coordination-execution-grants/OFFICE-CAP-09A-CONSUMER-01-R01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'OFFICE-CAP-09A-CONSUMER-01-R01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/OFFICE-CAP-09A-CONSUMER-01-R01-EG01.md',
        recordId: 'OFFICE-CAP-09A-CONSUMER-01-R01-EG01',
      }),
      decisionLogRequiredLiterals: Object.freeze([
        'OFFICE-CAP-09A-CONSUMER-01-R01-SA01',
        'decision : RATIFIED',
        'producerDisposition : DORMANT_CANONICAL / NOT_AUTHORIZED / DO_NOT_OPEN',
        'coreConsumer : StaffService TRANSACTIONAL AUDIT PARITY',
        'OFFICE-SC-F06-OPEN-OD-DECISION-PACK-R01-OD01',
        'optionB : OFF/OD-02, OFF/OD-03, OFF/OD-06, OFF/OD-07, OFF/OD-12, OFF/OD-13, OFF/OD-16, OFF/OD-19',
        'keepDeferred : OFF/OD-04',
      ]),
      ownerDecisionsRequiredLiterals: Object.freeze([
        '19 CLOSED / CANONICAL',
        '1 DEFERRED / CANONICAL:',
        'OWNER SELECTION: OPTION B — CLOSED / CANONICAL (2026-08-13, F06 pack)',
        'OWNER SELECTION: KEEP_DEFERRED — DEFERRED / CANONICAL (2026-08-13, F06 pack)',
      ]),
      executionGrantRequiredLiterals: Object.freeze([
        'GO-COMPLETE — IMPLEMENTATION PR ONLY',
        'singleUseConsumption : REQUIRED',
        'transfer : PROHIBITED',
        'expansion : PROHIBITED',
        'DORMANT_CANONICAL / NOT AUTHORIZED / DO NOT OPEN',
      ]),
    }),
  });
const OFFICE_CAP09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'OFFICE-CAP-09A-CONSUMER-01-R01-TERMINAL-CLOSEOUT-CONTROL-PLANE-BINDING-R01',
    programId: 'OFFICE-P4-AUTHORIZATION-COMPLETION-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'OFFICE_CAP_09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01',
      baseSha: 'f5ccdb0bfa95ee0f5e0a86b1a926a261d3a50595',
      headRef:
        'codex/office-cap-09a-consumer-01-r01-terminal-closeout-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    closeoutPr: Object.freeze({
      taskId: 'OFFICE-CAP-09A-CONSUMER-01-R01',
      mode: 'OFFICE_CAP_09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_R01',
      originalBaseSha: 'f5ccdb0bfa95ee0f5e0a86b1a926a261d3a50595',
      headRef: 'codex/office-cap-09a-consumer-01-r01-terminal-closeout',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/coordination-execution-grants/OFFICE-CAP-09A-CONSUMER-01-R01-EG01.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'OFFICE-CAP-09A-CONSUMER-01-R01-SA01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/OFFICE-CAP-09A-CONSUMER-01-R01-EG01.md',
        recordId: 'OFFICE-CAP-09A-CONSUMER-01-R01-EG01',
      }),
      implementation: Object.freeze({
        pullRequestNumber: 2405,
        squashSha: '943a9bbb59b2f9c5d05253c5b41e44cf3bc14a2d',
      }),
    }),
  });
const OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01 =
  Object.freeze({
    taskId:
      'OFFICE-CAP-09A-CONSUMER-01-R01-VALIDATOR-WHITESPACE-REPAIR-BINDING-R01',
    programId: 'OFFICE-P4-AUTHORIZATION-COMPLETION-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01',
      baseSha: '1dd2dea901dbe1f5f94eb8eb09011966fe4f7ee7',
      headRef:
        'codex/office-cap09a-r01-validator-whitespace-repair-binding',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId:
        'OFFICE-CAP-09A-CONSUMER-01-R01-VALIDATOR-WHITESPACE-REPAIR-R01',
      mode: 'OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_R01',
      headRef: 'codex/office-cap09a-r01-validator-whitespace-repair',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
      ]),
    }),
  });
const OFFICE_F03_F04_AUTHORITY_BINDING_R01 = Object.freeze({
  taskId: 'OFFICE-F03-F04-AUTHORITY-BINDING-R01',
  programId: 'OFFICE-P4-AUTHORIZATION-COMPLETION-R01',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  bindingPr: Object.freeze({
    mode: 'OFFICE_F03_F04_AUTHORITY_BINDING_R01',
    baseSha: '943a9bbb59b2f9c5d05253c5b41e44cf3bc14a2d',
    headRef: 'codex/office-f03-f04-authority-binding-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/governance-writer-coordination-contract.md',
      }),
    ]),
  }),
  f03AuthorityPr: Object.freeze({
    taskId:
      'OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01-AUTHORITY-MATERIALIZATION-R01',
    mode:
      'OFFICE_SC_F03_DEDICATED_OFFICE_E2E_R01_AUTHORITY_MATERIALIZATION_R01',
    headRef: 'codex/office-f03-authority-materialization-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/decision-log.md',
      }),
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/coordination-execution-grants/OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01-EG01.md',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId: 'OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01-SA01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01-EG01.md',
      recordId: 'OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01-EG01',
    }),
    decisionLogRequiredLiterals: Object.freeze([
      'OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01-SA01',
      'decision : RATIFIED',
      'scope : TEST-ONLY DEDICATED OFFICE E2E',
      'reportingLine : ORGANIZATIONAL EVIDENCE ONLY / NOT POLICY AUTHORITY',
      'database : DISPOSABLE POSTGRESQL ONLY',
      'cap09aProducer : DORMANT_CANONICAL / NOT_AUTHORIZED / DO_NOT_OPEN',
      'runtime : BLOCKED_BY_RUNTIME_MODEL',
    ]),
    executionGrantRequiredLiterals: Object.freeze([
      'GO-COMPLETE — F03 IMPLEMENTATION PR ONLY',
      'singleUseConsumption : REQUIRED',
      'branch : codex/office-f03-dedicated-e2e-r01',
      'M project/apps/api/src/modules/office/__tests__/office-e2e.db-gated.integration.spec.ts',
      'database : DISPOSABLE POSTGRESQL ONLY',
      'transfer : PROHIBITED',
      'expansion : PROHIBITED',
      'terminalDisposition : CONSUMED / EXPIRED',
    ]),
  }),
  f03ImplementationPr: Object.freeze({
    taskId: 'OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01',
    mode: 'OFFICE_SC_F03_DEDICATED_OFFICE_E2E_R01',
    headRef: 'codex/office-f03-dedicated-e2e-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path:
          'project/apps/api/src/modules/office/__tests__/office-e2e.db-gated.integration.spec.ts',
      }),
    ]),
    requiredLiterals: Object.freeze([
      'F03-01 - authorized same-tenant approval succeeds',
      'F03-02 - unauthorized actor receives 403',
      'F03-03 - cross-tenant approval remains invisible',
      'F03-04 - generic CHANGE_STATUS self-approval is forbidden',
      'F03-05 - staff deactivation writes CAP-09A AuditLog read-back',
      'F03-06 - audit failure rolls back Staff and linked User',
      'F03-07 - office approval differential regression remains intact',
    ]),
  }),
  f04ReconciliationPr: Object.freeze({
    taskId: 'OFFICE-SC-F04-STATUS-RECONCILIATION-R01',
    mode: 'OFFICE_SC_F04_STATUS_RECONCILIATION_R01',
    headRef: 'codex/office-f04-status-reconciliation-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/decision-log.md',
      }),
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/coordination-execution-grants/OFFICE-SC-F04-STATUS-RECONCILIATION-R01-EG01.md',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/office-spring-cleaning-reconciliation-r01/successor-execution-order.md',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/office-spring-cleaning-reconciliation-r01/successor-task-register.json',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId: 'OFFICE-SC-F04-STATUS-RECONCILIATION-R01-SA01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/OFFICE-SC-F04-STATUS-RECONCILIATION-R01-EG01.md',
      recordId: 'OFFICE-SC-F04-STATUS-RECONCILIATION-R01-EG01',
    }),
    decisionLogRequiredLiterals: Object.freeze([
      'OFFICE-SC-F04-STATUS-RECONCILIATION-R01-SA01',
      'decision : RATIFIED',
      'scope : VERIFIED STATUS RECONCILIATION ONLY',
      'newPolicy : PROHIBITED',
      'runtime : BLOCKED_BY_RUNTIME_MODEL',
    ]),
    executionGrantRequiredLiterals: Object.freeze([
      'GO-COMPLETE — F04 RECONCILIATION PR ONLY',
      'singleUseConsumption : REQUIRED',
      'branch : codex/office-f04-status-reconciliation-r01',
      'transfer : PROHIBITED',
      'expansion : PROHIBITED',
      'terminalDisposition : CONSUMED / EXPIRED',
    ]),
    reconciliationRequiredLiterals: Object.freeze([
      'OFFICE-CAP-09A-CONSUMER-01-R01',
      '943a9bbb59b2f9c5d05253c5b41e44cf3bc14a2d',
      'ENGINEERING_COMPLETE / MERGED / CANONICAL',
      'OFFICE-P6B-EXECUTION-OFFICE-CONSUMER-IMPLEMENTATION-R01',
      '76cd85f38324a9b4a79c192c5da10be2e4f54402',
      'OFFICE-SC-F03-DEDICATED-OFFICE-E2E-R01',
      'NON-CANONICAL / NOT_CREATED',
      'NOT_AUTHORIZED',
      'NOT_STARTED / ORDER_LOCKED',
      'DORMANT_CANONICAL / NOT_AUTHORIZED / DO NOT OPEN',
      'BLOCKED_BY_RUNTIME_MODEL',
      'production activation : NONE',
    ]),
  }),
});
const OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01 = Object.freeze({
  taskId: 'OFFICE-SC-F07-CAP02-ORPHAN-DISPOSITION-BINDING-R01',
  programId: 'OFFICE-P4-AUTHORIZATION-COMPLETION-R01',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  physicalTargets: Object.freeze([
    Object.freeze({
      targetId: 'p6a',
      absolutePath:
        'C:\\Development\\HUKUK_YAZILIMI\\HY_office_p6a_runtime_truth',
    }),
    Object.freeze({
      targetId: 'p3_reportingline',
      absolutePath:
        'C:\\Development\\HUKUK_YAZILIMI\\HY_office_p3_reportingline',
    }),
  ]),
  bindingPr: Object.freeze({
    mode: 'OFFICE_SC_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01',
    baseSha: 'd848df01d4e08735926edd001b0b78f3e3b85d97',
    headRef: 'codex/office-f07-orphan-binding-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/governance-writer-coordination-contract.md',
      }),
    ]),
  }),
  authorityPr: Object.freeze({
    taskId:
      'OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01-AUTHORITY-MATERIALIZATION-R01',
    mode:
      'OFFICE_SC_F07_CAP02_PHYSICAL_ORPHAN_DISPOSITION_R01_AUTHORITY_MATERIALIZATION_R01',
    headRef: 'codex/office-f07-authority-materialization-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/decision-log.md',
      }),
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/coordination-execution-grants/OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01-EG01.md',
      }),
    ]),
    semanticAuthority: Object.freeze({
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId:
        'OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01-SA01',
    }),
    executionGrant: Object.freeze({
      kind: 'EXECUTION_GRANT',
      path:
        'project/docs/governance/coordination-execution-grants/OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01-EG01.md',
      recordId:
        'OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01-EG01',
    }),
    decisionLogRequiredLiterals: Object.freeze([
      'OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01-SA01',
      'decision : RATIFIED',
      'scope : PHYSICAL ORPHAN DISPOSITION ONLY',
      'recoverability : FIRST',
      'productCode : PROHIBITED',
      'W3F07 : PROHIBITED / UNTOUCHED',
    ]),
    executionGrantRequiredLiterals: Object.freeze([
      'GO-COMPLETE — F07 EXECUTION/CLOSURE PR ONLY',
      'singleUseConsumption : REQUIRED',
      'branch : codex/office-f07-orphan-disposition-r01',
      'A project/docs/governance/office-p4-authz-r01/f07-cap02-physical-orphan-disposition.md',
      'M project/docs/governance/office-spring-cleaning-reconciliation-r01/successor-execution-order.md',
      'M project/docs/governance/office-spring-cleaning-reconciliation-r01/successor-task-register.json',
      'transfer : PROHIBITED',
      'expansion : PROHIBITED',
      'terminalDisposition : CONSUMED / EXPIRED',
    ]),
  }),
  closurePr: Object.freeze({
    taskId: 'OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01',
    mode: 'OFFICE_SC_F07_CAP02_PHYSICAL_ORPHAN_DISPOSITION_R01',
    headRef: 'codex/office-f07-orphan-disposition-r01',
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/office-p4-authz-r01/f07-cap02-physical-orphan-disposition.md',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/office-spring-cleaning-reconciliation-r01/successor-execution-order.md',
      }),
      Object.freeze({
        status: 'M',
        path:
          'project/docs/governance/office-spring-cleaning-reconciliation-r01/successor-task-register.json',
      }),
    ]),
    requiredLiterals: Object.freeze([
      'OFFICE-SC-F07-CAP02-PHYSICAL-ORPHAN-DISPOSITION-R01',
      'F02 : NON-CANONICAL',
      'F05 : NOT_AUTHORIZED',
      'CAP-09A producer : DORMANT_CANONICAL',
      'runtime : BLOCKED_BY_RUNTIME_MODEL',
      'production activation : NONE',
      'W3F07 : UNTOUCHED',
      'EG01 : CONSUMED / EXPIRED',
    ]),
  }),
});
const GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01 =
  Object.freeze({
    taskId:
      'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-STAGE2-VALIDATOR-BASE-BINDING-RECONCILIATION-R01',
    mode:
      'GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_BASE_BINDING_RECONCILIATION_R01',
    baseSha: '989dac5b18ee895a1e621586c84adb3cabeb4c02',
    headRef: 'codex/governance-closeout-stage2-validator-base-binding-r01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    reconciliationPath:
      'project/docs/governance/governance-closeout-live-ledger-gap-r01-stage1-drift-reconciliation/stage2-base-reconciliation-authority.json',
    recordType: 'ROOT_BOOTSTRAP_STAGE2_BASE_RECONCILIATION',
    recordId:
      'GOVERNANCE-CLOSEOUT-LIVE-LEDGER-GAP-R01-STAGE2-BASE-RECONCILIATION-R01',
    documentRole: 'CANONICAL_TASK_BOUND_RECONCILIATION_AUTHORITY',
    sourceReconciliation: Object.freeze({
      pullRequest: 1915,
      mergeSha: '0f78a5ea49b0c3be91172de4939ae8bd95a25f17',
      path:
        'project/docs/governance/governance-closeout-live-ledger-gap-r01-stage1-drift-reconciliation/reconciliation-result.json',
      blobSha: '3dd425493777b47f939a83eb9a8776004aa1b35c',
    }),
    allowedDriftClassifications: Object.freeze([
      'PRESERVED_EXACTLY',
      'PRESERVED_SEMANTICALLY_EQUIVALENT',
      'EXTENDED_BACKWARD_COMPATIBLY',
      'SUPERSEDED_BY_CANONICAL_SUCCESSOR',
    ]),
    changedPaths: Object.freeze([
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/scripts/governance-coordination.test.cjs',
      }),
      Object.freeze({
        status: 'M',
        path: 'project/docs/governance/governance-writer-coordination-contract.md',
      }),
      Object.freeze({
        status: 'A',
        path:
          'project/docs/governance/governance-closeout-live-ledger-gap-r01-stage1-drift-reconciliation/stage2-base-reconciliation-authority.json',
      }),
    ]),
  });
const RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-P02-S08-D02-KC01-FORMAL-CLOSURE-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode:
        'RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01',
      baseSha: '42fb9dcd0d8d33a4992973d091c77e5798d5cab7',
      headRef:
        'codex/rcv-claim-form-d02-kc01-formal-closure-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RCV-CLAIM-FORM-P02-S08-D02-KC01-FORMAL-CLOSURE-R01',
      mode: 'RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_R01',
      pullRequestNumber: 1867,
      originalBaseSha: 'a43918b6d58417a951337328d4fc4b0b72675746',
      headRef:
        'codex/rcv-claim-form-d02-kc01-formal-closure-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/GOVERNANCE-INDEX.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/canonicalization-register.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/product-backlog.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-KC01-CLOSURE-R01-GRANT',
      }),
      implementation: Object.freeze({
        pullRequestNumber: 1856,
        squashSha: '74d1950deb632380a7ca6574a009e85c206c7f14',
        provider: 'AWS_KMS',
        publicManifestChecksum:
          '1e80168ebc52e6601f9231834ddde81a339e69a2337a0630bd9daa993f0519ec',
        nextTaskId: 'RCV-CLAIM-FORM-P02-S08-D02-TR01',
      }),
    }),
  });
const RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01 =
  Object.freeze({
    taskId:
      'RCV-CLAIM-FORM-P02-S08-D02-PB01-FORMAL-CLOSURE-CONTROL-PLANE-BINDING-R01',
    contractPath:
      'project/docs/governance/governance-writer-coordination-contract.md',
    bindingPr: Object.freeze({
      mode: 'RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01',
      baseSha: '0335c4cff8879a3246bddd33ad439c7567be7bf9',
      headRef:
        'codex/rcv-claim-form-pb01-formal-closure-control-plane-binding-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.cjs',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/scripts/governance-coordination.test.cjs',
        }),
        Object.freeze({
          status: 'M',
          path:
            'project/docs/governance/governance-writer-coordination-contract.md',
        }),
      ]),
    }),
    targetPr: Object.freeze({
      taskId: 'RCV-CLAIM-FORM-P02-S08-D02-PB01-FORMAL-CLOSURE-R01',
      mode: 'RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_R01',
      pullRequestNumber: 1807,
      originalBaseSha: '11010e1d771929eec13e76d080c4243fc31db6c2',
      headRef:
        'codex/rcv-claim-form-p02-s08-d02-pb01-formal-closure-r01',
      changedPaths: Object.freeze([
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/GOVERNANCE-INDEX.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/canonicalization-register.md',
        }),
        Object.freeze({
          status: 'M',
          path: 'project/docs/governance/product-backlog.md',
        }),
      ]),
      semanticAuthority: Object.freeze({
        kind: 'SEMANTIC_AUTHORITY',
        path: 'project/docs/governance/decision-log.md',
        recordId: 'RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01',
      }),
      executionGrant: Object.freeze({
        kind: 'EXECUTION_GRANT',
        path:
          'project/docs/governance/coordination-execution-grants/RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01.md',
        recordId:
          'RCV-CLAIM-FORM-P02-S08-D02-PB01-CLOSURE-R01-GRANT',
      }),
      implementation: Object.freeze({
        pullRequestNumber: 1794,
        squashSha: 'a62e078a33803774ef5595343092ab2ad36d48a9',
        contractId: 'RCV-CLAIM-LEGAL-BASIS-PROJECTION-BINDING@1',
        nextTaskId: 'RCV-CLAIM-FORM-P02-S08-D02-KC01',
      }),
    }),
  });
const RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01 = Object.freeze({
  taskId: 'GOV-COORD-RCV-COL-LARGE-AUTHORITY-READ-REPAIR-R01',
  mode: 'GOV_COORD_RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01',
  baseSha: 'd4ffd3ef277554d3c45e6471bf96f14af4b3fcd1',
  headRef: 'codex/gov-coord-rcv-col-large-authority-read-repair-r01',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  changedPaths: Object.freeze([
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
    Object.freeze({
      status: 'M',
      path: 'project/scripts/governance-coordination.test.cjs',
    }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/governance-writer-coordination-contract.md',
    }),
  ]),
});
const OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01 = Object.freeze({
  taskId: 'OWNER-WIP-MULTI-SOURCE-DISPOSITION-AND-PATH-OWNERSHIP-R01',
  mode: 'OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01',
  baseSha: '36208cdbab07a712a79756151b065270b88c64ae',
  headRef: 'codex/owner-wip-path-ownership-r01',
  contractPath:
    'project/docs/governance/governance-writer-coordination-contract.md',
  changedPaths: Object.freeze([
    Object.freeze({ status: 'M', path: 'project/scripts/governance-coordination.cjs' }),
    Object.freeze({
      status: 'M',
      path: 'project/scripts/governance-coordination.test.cjs',
    }),
    Object.freeze({
      status: 'M',
      path: 'project/docs/governance/governance-writer-coordination-contract.md',
    }),
    Object.freeze({
      status: 'M',
      path:
        'project/docs/governance/governance-writer-coordination-protected-paths.json',
    }),
    Object.freeze({
      status: 'M',
      path:
        'project/docs/governance/governance-writer-coordination-cutover-record.md',
    }),
  ]),
});
const GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02 = Object.freeze({
  taskId: 'GITHUB-PLATFORM-BASELINE-GH02-CONTROL-PLANE-RECOVERY-R02',
  mode: 'GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02',
  baseSha: '627c76e4549196153da0cf2401ed706047ca38c9',
  headRef: 'codex/github-platform-gh02-control-plane-recovery-r02',
  changedPaths: Object.freeze([
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
    'project/docs/governance/governance-writer-coordination-contract.md',
  ]),
});
const GITHUB_PLATFORM_GH02_RECOVERY_PATHS = new Set(
  GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02.changedPaths,
);
const GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01 = Object.freeze({
  taskId: 'GITHUB-PLATFORM-BASELINE-GH03-CONTROL-PLANE-BINDING-R01',
  mode: 'GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01',
  baseSha: '8a917fb3d3136ac48faf405f021d13ca54c6c254',
  headRef: 'codex/gh03-control-plane-binding-r01',
  targetPath: '.github/workflows/ci.yml',
  // Content pin is a BLOB sha, never a commit sha. Blobs are content-addressed:
  // they survive squash-merge and branch deletion. GH-02 pinned a branch commit
  // that was later deleted and main stayed RED across five PRs.
  expectedTargetBlobSha: '2d75a88c5ef9bc466c609029985ffa700982cbe1',
  changedPaths: Object.freeze([
    '.github/workflows/ci.yml',
    'project/docs/governance/governance-writer-coordination-contract.md',
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
  ]),
});
const GITHUB_PLATFORM_GH03_BINDING_PATHS = new Set(
  GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01.changedPaths,
);
const GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01 = Object.freeze({
  taskId: 'GITHUB-PLATFORM-BASELINE-GH05-GH06-CI-CUTOVER-R01',
  mode: 'GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01',
  baseSha: '06be6be78f3530a940194d79b1fbf57015653655',
  headRef: 'codex/gh05-gh06-ci-cutover-r01',
  targetPath: '.github/workflows/ci.yml',
  // Content pin is a BLOB sha, never a commit sha (see the GH-03 record).
  expectedTargetBlobSha: '53d5afd7d9317f96416bbe455d44b97d115d951c',
  changedPaths: Object.freeze([
    '.github/workflows/ci.yml',
    'project/apps/api/scripts/ci-8-jest-invocation-budget-gate.sh',
    'project/docs/governance/governance-writer-coordination-contract.md',
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
  ]),
});
const GITHUB_PLATFORM_GH05_GH06_CUTOVER_PATHS = new Set(
  GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01.changedPaths,
);
const GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01 = Object.freeze({
  taskId: 'GITHUB-PLATFORM-BASELINE-GH08-GATE-JEST-SEPARATION-R01',
  mode: 'GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01',
  baseSha: '562c34d1abc955d3d70fb0b6f7e6e8851c62d0bb',
  headRef: 'codex/gh08-gate-jest-separation-r01',
  targetPath: '.github/workflows/ci.yml',
  // Content pin is a BLOB sha, never a commit sha (see the GH-03 record).
  expectedTargetBlobSha: 'b4543870e99d732a1b13c27cd657a189bc0f91b0',
  changedPaths: Object.freeze([
    '.github/workflows/ci.yml',
    'project/apps/api/ci-manifests/pure/platform-scripts-shared.txt',
    'project/apps/api/ci-manifests/pure/uyap-icrabot-tebligat.txt',
    'project/apps/api/scripts/ci-8-jest-invocation-budget-gate.sh',
    'project/docs/governance/governance-writer-coordination-contract.md',
    'project/scripts/governance-coordination.cjs',
    'project/scripts/governance-coordination.test.cjs',
  ]),
});
const GITHUB_PLATFORM_GH08_SEPARATION_PATHS = new Set(
  GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01.changedPaths,
);
const REGISTER_REPO_PATH =
  'project/docs/governance/governance-writer-coordination-register.md';
const REQUEST_ONLY_BRANCH_PATTERN =
  /^codex\/gov-coord-(?:[a-z0-9]+-)*request-only(?:-[a-z0-9]+)*$/;
const EXECUTION_BRANCH_PATTERN =
  /^codex\/gov-exec\/(GOV-REQ-\d{8}-[A-Z0-9][A-Z0-9-]*)$/;
const RESULT_ONLY_BRANCH_PATTERN =
  /^codex\/gov-result\/(GOV-REQ-\d{8}-[A-Z0-9][A-Z0-9-]*)$/;

class CoordinationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'CoordinationError';
    this.code = code;
  }
}

function reject(code, message) {
  throw new CoordinationError(code, message);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function assertExactKeys(value, expectedKeys, label) {
  if (!isPlainObject(value)) {
    reject('SCHEMA_INVALID', `${label} must be a plain object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    const unknown = actual.filter((key) => !expected.includes(key));
    const missing = expected.filter((key) => !actual.includes(key));
    reject(
      'UNKNOWN_OR_MISSING_FIELD',
      `${label} unknown=[${unknown.join(',')}] missing=[${missing.join(',')}]`,
    );
  }
}

function assertNonEmptyString(value, label, template = false) {
  if (typeof value !== 'string' || value.length === 0) {
    reject('SCHEMA_INVALID', `${label} must be a non-empty string`);
  }
  if (value.includes('\u0000')) {
    reject('SCHEMA_INVALID', `${label} contains NUL`);
  }
  if (!template && value.startsWith('TEMPLATE_')) {
    reject('TEMPLATE_VALUE_FORBIDDEN', `${label} contains an unresolved template value`);
  }
}

function assertAuthorityRecordId(value, label, template = false) {
  assertNonEmptyString(value, label, template);
  if (template && value.startsWith('TEMPLATE_')) return;
  if (!AUTHORITY_RECORD_ID_PATTERN.test(value)) {
    reject(
      'AUTHORITY_RECORD_ID_INVALID',
      `${label} must contain only uppercase ASCII letters, digits, and hyphens`,
    );
  }
}

function assertSha(value, label, template = false) {
  assertNonEmptyString(value, label, template);
  if (template && value.startsWith('TEMPLATE_')) return;
  if (!/^[0-9a-f]{40}$/.test(value)) {
    reject('SHA_INVALID', `${label} must be a lowercase 40-character Git SHA`);
  }
}

function assertSha256(value, label, template = false) {
  assertNonEmptyString(value, label, template);
  if (template && value === 'TEMPLATE_COMPUTE_BEFORE_SUBMISSION') return;
  if (template && value.startsWith('TEMPLATE_')) return;
  if (!/^[0-9a-f]{64}$/.test(value)) {
    reject('DIGEST_INVALID', `${label} must be a lowercase SHA-256 digest`);
  }
}

function assertTimestamp(value, label, template = false) {
  assertNonEmptyString(value, label, template);
  if (template && value.startsWith('TEMPLATE_')) return;
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    reject('TIMESTAMP_INVALID', `${label} must be UTC RFC3339 at second precision`);
  }
}

function normalizeRepoPath(value, label = 'path') {
  assertNonEmptyString(value, label);
  if (
    path.isAbsolute(value) ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('/') ||
    value.startsWith('\\\\')
  ) {
    reject('ABSOLUTE_PATH_FORBIDDEN', `${label} must be repository-relative`);
  }
  if (value.includes('\\')) {
    reject('BACKSLASH_PATH_FORBIDDEN', `${label} must use POSIX separators`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    reject('PATH_TRAVERSAL_FORBIDDEN', `${label} contains an unsafe segment`);
  }
  const normalized = path.posix.normalize(value);
  if (normalized !== value || normalized.startsWith('../')) {
    reject('PATH_TRAVERSAL_FORBIDDEN', `${label} is not canonical`);
  }
  return normalized;
}

function matchesPattern(repoPath, pattern) {
  if (pattern.includes('<requestId>')) {
    const escaped = pattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace('<requestId>', '[A-Za-z0-9._-]+');
    return new RegExp(`^${escaped}$`).test(repoPath);
  }
  if (pattern.endsWith('/**')) {
    return repoPath.startsWith(pattern.slice(0, -2));
  }
  if (pattern.endsWith('*')) {
    return repoPath.startsWith(pattern.slice(0, -1));
  }
  return repoPath === pattern;
}

function matchesAny(repoPath, patterns) {
  return patterns.some((pattern) => matchesPattern(repoPath, pattern));
}

function loadPolicy(policyPath = POLICY_PATH) {
  const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    reject('POLICY_SCHEMA_INVALID', 'protected-path policy schemaVersion must be 1');
  }
  if (parsed.effectiveFromMainSha !== EFFECTIVE_FROM_MAIN_SHA) {
    reject('POLICY_BASELINE_INVALID', 'protected-path policy effectiveFromMainSha mismatch');
  }
  deriveActiveOwnerWipExactPaths(parsed);
  return parsed;
}

function deriveActiveOwnerWipExactPaths(policy) {
  const flatPaths = policy.grandfatheredOwnerWipExactPaths;
  if (!Array.isArray(flatPaths)) {
    reject(
      'OWNER_WIP_SOURCE_REGISTRY_INVALID',
      'grandfatheredOwnerWipExactPaths must be an array',
    );
  }

  const normalizedFlatPaths = flatPaths.map((repoPath) =>
    normalizeRepoPath(repoPath, 'grandfatheredOwnerWipExactPaths'),
  );
  const sortedFlatPaths = [...new Set(normalizedFlatPaths)].sort();
  if (
    sortedFlatPaths.length !== normalizedFlatPaths.length ||
    sortedFlatPaths.some((repoPath, index) => repoPath !== normalizedFlatPaths[index])
  ) {
    reject(
      'OWNER_WIP_SOURCE_REGISTRY_INVALID',
      'grandfatheredOwnerWipExactPaths must be unique and sorted',
    );
  }

  if (policy.grandfatheredOwnerWipSources === undefined) {
    return sortedFlatPaths;
  }
  if (!Array.isArray(policy.grandfatheredOwnerWipSources)) {
    reject(
      'OWNER_WIP_SOURCE_REGISTRY_INVALID',
      'grandfatheredOwnerWipSources must be an array',
    );
  }

  const sourceIds = new Set();
  const activePaths = new Set();
  for (const source of policy.grandfatheredOwnerWipSources) {
    for (const key of [
      'sourceId',
      'sourceType',
      'sourceLocation',
      'baseSha',
      'owner',
      'semanticPurpose',
      'disposition',
      'archiveReference',
    ]) {
      if (typeof source[key] !== 'string' || source[key].trim() === '') {
        reject('OWNER_WIP_SOURCE_REGISTRY_INVALID', `${key} must be nonblank`);
      }
    }
    if (sourceIds.has(source.sourceId)) {
      reject(
        'OWNER_WIP_SOURCE_REGISTRY_INVALID',
        `duplicate sourceId ${source.sourceId}`,
      );
    }
    sourceIds.add(source.sourceId);
    if (typeof source.activeProtection !== 'boolean' || !Array.isArray(source.exactPaths)) {
      reject(
        'OWNER_WIP_SOURCE_REGISTRY_INVALID',
        `${source.sourceId} requires activeProtection and exactPaths`,
      );
    }

    const sourcePaths = new Set();
    let previousPath = '';
    let hasActivePath = false;
    for (const entry of source.exactPaths) {
      for (const key of [
        'exactPath',
        'blobSha256',
        'workingTreeState',
        'ownership',
        'semanticPurpose',
        'disposition',
      ]) {
        if (typeof entry[key] !== 'string' || entry[key].trim() === '') {
          reject(
            'OWNER_WIP_SOURCE_REGISTRY_INVALID',
            `${source.sourceId}.${key} must be nonblank`,
          );
        }
      }
      const exactPath = normalizeRepoPath(
        entry.exactPath,
        `${source.sourceId}.exactPath`,
      );
      if (!/^[0-9a-f]{64}$/.test(entry.blobSha256)) {
        reject(
          'OWNER_WIP_SOURCE_REGISTRY_INVALID',
          `${source.sourceId}.${exactPath} blobSha256 must be lowercase SHA-256`,
        );
      }
      if (typeof entry.activeProtection !== 'boolean') {
        reject(
          'OWNER_WIP_SOURCE_REGISTRY_INVALID',
          `${source.sourceId}.${exactPath} activeProtection must be boolean`,
        );
      }
      if (sourcePaths.has(exactPath) || (previousPath && previousPath > exactPath)) {
        reject(
          'OWNER_WIP_SOURCE_REGISTRY_INVALID',
          `${source.sourceId}.exactPaths must be unique and sorted`,
        );
      }
      sourcePaths.add(exactPath);
      previousPath = exactPath;
      if (entry.activeProtection) {
        hasActivePath = true;
        activePaths.add(exactPath);
      }
    }
    if (source.activeProtection !== hasActivePath) {
      reject(
        'OWNER_WIP_SOURCE_REGISTRY_INVALID',
        `${source.sourceId}.activeProtection must equal any active exact path`,
      );
    }
  }

  const derivedActivePaths = [...activePaths].sort();
  if (
    derivedActivePaths.length !== sortedFlatPaths.length ||
    derivedActivePaths.some((repoPath, index) => repoPath !== sortedFlatPaths[index])
  ) {
    reject(
      'OWNER_WIP_SOURCE_REGISTRY_INVALID',
      'flat exact paths must equal the deterministic union of active source paths',
    );
  }
  return derivedActivePaths;
}

function isRequestInstancePath(repoPath) {
  return /^project\/docs\/governance\/coordination-requests\/[A-Za-z0-9._-]+\/request\.md$/.test(
    repoPath,
  );
}

function isResultInstancePath(repoPath) {
  return /^project\/docs\/governance\/coordination-results\/[A-Za-z0-9._-]+\/result\.md$/.test(
    repoPath,
  );
}

function isCoordinationControlPlane(repoPath, policy) {
  return matchesAny(repoPath, policy.coordinationControlPlane);
}

function validateTargetPolicy(targetFile, operationType, policy = loadPolicy()) {
  const normalized = normalizeRepoPath(targetFile, 'operation.targetFile');
  const activeOwnerWipExactPaths = deriveActiveOwnerWipExactPaths(policy);

  if (policy.deniedTargetPrefixes.some((prefix) => normalized.startsWith(prefix))) {
    reject('PRODUCTION_TARGET_FORBIDDEN', `${normalized} is outside governance scope`);
  }
  if (
    activeOwnerWipExactPaths.includes(normalized) ||
    policy.grandfatheredOwnerWipPrefixes.some((prefix) => normalized.startsWith(prefix))
  ) {
    reject('OWNER_WIP_TARGET_FORBIDDEN', `${normalized} overlaps grandfathered owner WIP`);
  }
  if (isRequestInstancePath(normalized) || isResultInstancePath(normalized)) {
    reject('QUEUE_TARGET_FORBIDDEN', `${normalized} is governed by request/result PR mode`);
  }

  const registerRegeneration =
    operationType === 'DETERMINISTIC_REGISTER_REGENERATION' &&
    normalized === REGISTER_REPO_PATH;
  if (isCoordinationControlPlane(normalized, policy) && !registerRegeneration) {
    reject('CONTROL_PLANE_TARGET_FORBIDDEN', `${normalized} requires owner policy authority`);
  }
  if (!matchesAny(normalized, policy.canonicalSemanticGovernance) && !registerRegeneration) {
    reject('PROTECTED_PATH_ESCAPE', `${normalized} is not a protected governance path`);
  }
  return normalized;
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function genericExecutionGrantPath(recordId) {
  assertAuthorityRecordId(recordId, 'executionGrantRef.recordId');
  return `${GENERIC_EXECUTION_GRANTS_PREFIX}${recordId}.md`;
}

function validateRegisteredTargetPolicy(repoPath, policy = loadPolicy()) {
  const normalized = normalizeRepoPath(repoPath, 'registered target path');
  if (normalized.normalize('NFC') !== normalized) {
    reject('PATH_NORMALIZATION_FORBIDDEN', `${normalized} must use NFC normalization`);
  }
  const activeOwnerWipExactPaths = deriveActiveOwnerWipExactPaths(policy);
  if (policy.deniedTargetPrefixes.some((prefix) => normalized.startsWith(prefix))) {
    reject('PRODUCTION_TARGET_FORBIDDEN', `${normalized} is outside governance scope`);
  }
  if (
    activeOwnerWipExactPaths.includes(normalized) ||
    policy.grandfatheredOwnerWipPrefixes.some((prefix) => normalized.startsWith(prefix))
  ) {
    reject('OWNER_WIP_TARGET_FORBIDDEN', `${normalized} overlaps grandfathered owner WIP`);
  }
  if (
    isRequestInstancePath(normalized) ||
    isResultInstancePath(normalized) ||
    normalized === REGISTER_REPO_PATH ||
    normalized.startsWith(GENERIC_EXECUTION_GRANTS_PREFIX)
  ) {
    reject('QUEUE_TARGET_FORBIDDEN', `${normalized} is not a registered execution target`);
  }
  if (
    !matchesAny(normalized, policy.canonicalSemanticGovernance) &&
    !isCoordinationControlPlane(normalized, policy)
  ) {
    reject('PROTECTED_PATH_ESCAPE', `${normalized} is not protected governance`);
  }
  return normalized;
}

function registeredExpectedChanges(registration) {
  return [
    ...registration.modifiedPaths.map((entry) => ({
      status: 'M',
      path: entry.path,
      mode: entry.expectedResultMode,
      sha256: entry.expectedResultSha256,
    })),
    ...registration.createdPaths.map((entry) => ({
      status: 'A',
      path: entry.path,
      mode: entry.expectedResultMode,
      sha256: entry.expectedResultSha256,
    })),
  ].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

function computeRegisteredChangesetSha256(registration) {
  return sha256(
    canonicalize({
      executionMode: GENERIC_REGISTERED_OPERATION,
      changes: registeredExpectedChanges(registration),
    }),
  );
}

function validateGenericExecutionGrantRegistration(registration, options = {}) {
  const { policy = loadPolicy(), now = new Date(), enforceWindow = true } = options;
  assertExactKeys(registration, GENERIC_EXECUTION_GRANT_KEYS, 'genericExecutionGrant');
  if (registration.schemaVersion !== SCHEMA_VERSION) {
    reject('GENERIC_EXECUTION_GRANT_SCHEMA_INVALID', 'schemaVersion must be 1');
  }
  assertAuthorityRecordId(registration.taskId, 'genericExecutionGrant.taskId');
  assertAuthorityRecordId(
    registration.semanticAuthorityId,
    'genericExecutionGrant.semanticAuthorityId',
  );
  assertAuthorityRecordId(
    registration.executionGrantId,
    'genericExecutionGrant.executionGrantId',
  );
  assertSha256(registration.grantNonce, 'genericExecutionGrant.grantNonce');
  assertSha(registration.baseSha, 'genericExecutionGrant.baseSha');
  assertSha(
    registration.publicationBindingSha,
    'genericExecutionGrant.publicationBindingSha',
  );
  if (registration.executionMode !== GENERIC_REGISTERED_OPERATION) {
    reject(
      'GENERIC_EXECUTION_MODE_INVALID',
      `executionMode must be ${GENERIC_REGISTERED_OPERATION}`,
    );
  }
  assertTimestamp(registration.effectiveFrom, 'genericExecutionGrant.effectiveFrom');
  assertTimestamp(registration.expiresAt, 'genericExecutionGrant.expiresAt');
  const effectiveAt = Date.parse(registration.effectiveFrom);
  const expiresAt = Date.parse(registration.expiresAt);
  if (effectiveAt >= expiresAt) {
    reject('GENERIC_EXECUTION_WINDOW_INVALID', 'effectiveFrom must precede expiresAt');
  }
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (enforceWindow && (Number.isNaN(nowMs) || nowMs < effectiveAt || nowMs > expiresAt)) {
    reject('GENERIC_EXECUTION_GRANT_INACTIVE', 'execution grant is not currently effective');
  }

  if (!Array.isArray(registration.modifiedPaths) || !Array.isArray(registration.createdPaths)) {
    reject('GENERIC_EXECUTION_PATHS_INVALID', 'modifiedPaths and createdPaths must be arrays');
  }
  if (registration.modifiedPaths.length + registration.createdPaths.length === 0) {
    reject('GENERIC_EXECUTION_PATHS_INVALID', 'at least one exact target is required');
  }

  const allPaths = [];
  let previousModified = '';
  for (const [index, entry] of registration.modifiedPaths.entries()) {
    assertExactKeys(entry, GENERIC_MODIFIED_PATH_KEYS, `modifiedPaths[${index}]`);
    entry.path = validateRegisteredTargetPolicy(entry.path, policy);
    if (previousModified && previousModified >= entry.path) {
      reject('GENERIC_EXECUTION_PATHS_INVALID', 'modifiedPaths must be unique and sorted');
    }
    previousModified = entry.path;
    if (!GIT_REGULAR_FILE_MODES.includes(entry.expectedBaseMode)) {
      reject('GENERIC_EXECUTION_MODE_FORBIDDEN', `${entry.path} base mode is forbidden`);
    }
    if (!GIT_REGULAR_FILE_MODES.includes(entry.expectedResultMode)) {
      reject('GENERIC_EXECUTION_MODE_FORBIDDEN', `${entry.path} result mode is forbidden`);
    }
    assertSha256(entry.expectedBaseSha256, `modifiedPaths[${index}].expectedBaseSha256`);
    assertSha256(entry.expectedResultSha256, `modifiedPaths[${index}].expectedResultSha256`);
    allPaths.push(entry.path);
  }

  let previousCreated = '';
  for (const [index, entry] of registration.createdPaths.entries()) {
    assertExactKeys(entry, GENERIC_CREATED_PATH_KEYS, `createdPaths[${index}]`);
    entry.path = validateRegisteredTargetPolicy(entry.path, policy);
    if (previousCreated && previousCreated >= entry.path) {
      reject('GENERIC_EXECUTION_PATHS_INVALID', 'createdPaths must be unique and sorted');
    }
    previousCreated = entry.path;
    if (!GIT_REGULAR_FILE_MODES.includes(entry.expectedResultMode)) {
      reject('GENERIC_EXECUTION_MODE_FORBIDDEN', `${entry.path} result mode is forbidden`);
    }
    assertSha256(entry.expectedResultSha256, `createdPaths[${index}].expectedResultSha256`);
    allPaths.push(entry.path);
  }

  const exactPaths = new Set(allPaths);
  const caseFoldedPaths = new Set(allPaths.map((repoPath) => repoPath.toLowerCase()));
  if (exactPaths.size !== allPaths.length || caseFoldedPaths.size !== allPaths.length) {
    reject(
      'GENERIC_EXECUTION_PATH_COLLISION',
      'modified/created paths must be exact, disjoint and case-unique',
    );
  }
  assertSha256(
    registration.expectedResultSha256,
    'genericExecutionGrant.expectedResultSha256',
  );
  const computed = computeRegisteredChangesetSha256(registration);
  if (computed !== registration.expectedResultSha256) {
    reject(
      'GENERIC_EXECUTION_RESULT_DIGEST_MISMATCH',
      `registered digest ${registration.expectedResultSha256} does not match ${computed}`,
    );
  }
  return registration;
}

function parseGenericExecutionGrantMarkdown(markdown, options = {}) {
  return validateGenericExecutionGrantRegistration(
    extractStructuredJson(markdown, GENERIC_EXECUTION_GRANT_SENTINEL_KIND),
    options,
  );
}

function validateGrantCreationRequest(request, options = {}) {
  const { policy = loadPolicy() } = options;
  const operation = request.operation;
  const registration = parseGenericExecutionGrantMarkdown(operation.newValue, {
    policy,
    enforceWindow: false,
  });
  const expectedPath = genericExecutionGrantPath(
    registration.executionGrantId,
  );
  if (operation.targetFile !== expectedPath) {
    reject(
      'GENERIC_EXECUTION_GRANT_PATH_MISMATCH',
      `${operation.targetFile} does not match ${expectedPath}`,
    );
  }
  const marker = buildAuthorityMarker({
    kind: 'EXECUTION_GRANT',
    recordId: registration.executionGrantId,
  });
  if (countOccurrences(operation.newValue, marker) !== 1) {
    reject(
      'GENERIC_EXECUTION_GRANT_MARKER_INVALID',
      'created grant must contain one exact execution-grant authority marker',
    );
  }
  if (
    registration.taskId !== operation.recordIdentity ||
    registration.semanticAuthorityId !== request.semanticAuthorityRef.recordId ||
    registration.grantNonce !== operation.anchor ||
    operation.expectedOldValue !== 'ABSENT' ||
    registration.baseSha !== request.baseMainSha ||
    registration.publicationBindingSha !== request.baseMainSha
  ) {
    reject('GENERIC_EXECUTION_GRANT_BINDING_MISMATCH', 'grant creation tuple is not exact');
  }
  const createdAt = Date.parse(request.createdAt);
  if (
    createdAt < Date.parse(registration.effectiveFrom) ||
    createdAt > Date.parse(registration.expiresAt)
  ) {
    reject('GENERIC_EXECUTION_REQUEST_OUTSIDE_WINDOW', request.createdAt);
  }
  const contentDigest = sha256(operation.newValue);
  if (contentDigest !== operation.expectedResultSha256) {
    reject(
      'EXPECTED_RESULT_DIGEST_MISMATCH',
      `created grant digest ${contentDigest} does not match ${operation.expectedResultSha256}`,
    );
  }
  return registration;
}

function computeRequestFingerprint(request) {
  const copy = JSON.parse(JSON.stringify(request));
  delete copy.requestFingerprint;
  return sha256(canonicalize(copy));
}

function validateAuthorityRef(ref, expectedKind, label, template) {
  assertExactKeys(ref, AUTHORITY_REF_KEYS, label);
  if (ref.kind !== expectedKind) {
    reject('AUTHORITY_KIND_INVALID', `${label}.kind must be ${expectedKind}`);
  }
  ref.path = normalizeRepoPath(ref.path, `${label}.path`);
  assertAuthorityRecordId(ref.recordId, `${label}.recordId`, template);
  assertSha(ref.evidenceSha, `${label}.evidenceSha`, template);
}

function validateRequestObject(request, options = {}) {
  const { template = false, policy = loadPolicy() } = options;
  assertExactKeys(request, REQUEST_KEYS, 'request');
  if (request.schemaVersion !== SCHEMA_VERSION) {
    reject('SCHEMA_INVALID', 'request.schemaVersion must be 1');
  }
  assertNonEmptyString(request.requestId, 'request.requestId', template);
  if (!template && !/^GOV-REQ-\d{8}-[A-Z0-9][A-Z0-9-]*$/.test(request.requestId)) {
    reject('REQUEST_ID_INVALID', 'requestId must match GOV-REQ-YYYYMMDD-ID');
  }
  assertSha256(request.requestFingerprint, 'request.requestFingerprint', template);
  assertNonEmptyString(request.requestedBy, 'request.requestedBy', template);
  assertTimestamp(request.createdAt, 'request.createdAt', template);
  assertSha(request.baseMainSha, 'request.baseMainSha', template);

  validateAuthorityRef(
    request.semanticAuthorityRef,
    'SEMANTIC_AUTHORITY',
    'semanticAuthorityRef',
    template,
  );
  validateAuthorityRef(
    request.executionGrantRef,
    'EXECUTION_GRANT',
    'executionGrantRef',
    template,
  );
  if (
    request.semanticAuthorityRef.path === request.executionGrantRef.path &&
    request.semanticAuthorityRef.recordId === request.executionGrantRef.recordId
  ) {
    reject(
      'AUTHORITY_REFERENCE_COLLISION',
      'semanticAuthorityRef and executionGrantRef cannot resolve to the same authority record',
    );
  }
  if (
    !matchesAny(
      request.semanticAuthorityRef.path,
      policy.canonicalSemanticGovernance,
    ) ||
    isCoordinationControlPlane(request.semanticAuthorityRef.path, policy) ||
    isRequestInstancePath(request.semanticAuthorityRef.path) ||
    isResultInstancePath(request.semanticAuthorityRef.path)
  ) {
    reject(
      'SEMANTIC_AUTHORITY_PATH_INVALID',
      'semanticAuthorityRef must resolve inside canonical semantic governance',
    );
  }
  assertExactKeys(request.operation, OPERATION_KEYS, 'operation');
  if (!LEVEL_2_OPERATIONS.has(request.operation.type)) {
    reject('OPERATION_NOT_ALLOWED', `${request.operation.type} is not a Level 2 operation`);
  }
  if (request.operation.changeClass !== 'LEVEL_2_MECHANICAL') {
    reject('FREE_FORM_EDIT_FORBIDDEN', 'operation.changeClass must be LEVEL_2_MECHANICAL');
  }
  const registeredExecution = request.operation.type === GENERIC_REGISTERED_OPERATION;
  const grantCreation = request.operation.type === 'EXACT_FILE_CREATION';
  if (registeredExecution) {
    const expectedGrantPath = genericExecutionGrantPath(request.executionGrantRef.recordId);
    if (
      request.executionGrantRef.recordId === 'GOV-COORD-V1-CODEX-LOCAL' ||
      request.executionGrantRef.path !== expectedGrantPath
    ) {
      reject(
        'EXECUTION_GRANT_INVALID',
        'registered execution must cite its exact task-bound grant path and record',
      );
    }
    request.operation.targetFile = validateRegisteredTargetPolicy(
      request.operation.targetFile,
      policy,
    );
  } else {
    if (
      request.executionGrantRef.path !== GRANT_REPO_PATH ||
      request.executionGrantRef.recordId !== 'GOV-COORD-V1-CODEX-LOCAL'
    ) {
      reject(
        'EXECUTION_GRANT_INVALID',
        'executionGrantRef must point to the V1 CODEX_LOCAL grant',
      );
    }
    if (grantCreation) {
      request.operation.targetFile = normalizeRepoPath(
        request.operation.targetFile,
        'operation.targetFile',
      );
      if (!request.operation.targetFile.startsWith(GENERIC_EXECUTION_GRANTS_PREFIX)) {
        reject(
          'FILE_CREATION_TARGET_FORBIDDEN',
          'EXACT_FILE_CREATION may only materialize a task-bound execution grant',
        );
      }
    } else {
      request.operation.targetFile = validateTargetPolicy(
        request.operation.targetFile,
        request.operation.type,
        policy,
      );
    }
  }
  assertNonEmptyString(request.operation.recordIdentity, 'operation.recordIdentity', template);
  assertNonEmptyString(request.operation.anchor, 'operation.anchor', template);
  assertNonEmptyString(request.operation.expectedOldValue, 'operation.expectedOldValue', template);
  assertNonEmptyString(request.operation.newValue, 'operation.newValue', template);
  assertSha(request.operation.evidenceSha, 'operation.evidenceSha', template);
  assertSha256(
    request.operation.expectedResultSha256,
    'operation.expectedResultSha256',
    template,
  );

  if (!Array.isArray(request.declaredTargetAllowlist)) {
    reject('SCHEMA_INVALID', 'declaredTargetAllowlist must be an array');
  }
  if (registeredExecution) {
    if (request.declaredTargetAllowlist.length === 0) {
      reject('TARGET_ALLOWLIST_INVALID', 'registered execution requires exact targets');
    }
    request.declaredTargetAllowlist = request.declaredTargetAllowlist.map((target) =>
      validateRegisteredTargetPolicy(target, policy),
    );
    const sortedTargets = [...new Set(request.declaredTargetAllowlist)].sort();
    if (
      sortedTargets.length !== request.declaredTargetAllowlist.length ||
      sortedTargets.some((target, index) => target !== request.declaredTargetAllowlist[index])
    ) {
      reject('TARGET_ALLOWLIST_INVALID', 'registered target allowlist must be unique and sorted');
    }
    if (!request.declaredTargetAllowlist.includes(request.operation.targetFile)) {
      reject('TARGET_ALLOWLIST_INVALID', 'operation.targetFile must be in the exact allowlist');
    }
  } else {
    if (request.declaredTargetAllowlist.length !== 1) {
      reject('TARGET_ALLOWLIST_INVALID', 'V1 request must declare exactly one target');
    }
    request.declaredTargetAllowlist = request.declaredTargetAllowlist.map((target, index) =>
      normalizeRepoPath(target, `declaredTargetAllowlist[${index}]`),
    );
    if (request.declaredTargetAllowlist[0] !== request.operation.targetFile) {
      reject('TARGET_ALLOWLIST_INVALID', 'declared target must equal operation.targetFile');
    }
  }

  if (grantCreation && !template) {
    validateGrantCreationRequest(request, { policy });
  }

  if (!template) {
    const expectedFingerprint = computeRequestFingerprint(request);
    if (request.requestFingerprint !== expectedFingerprint) {
      reject('REQUEST_FINGERPRINT_MISMATCH', 'requestFingerprint does not match canonical request');
    }
  }
  return request;
}

/**
 * Reconciled Orkestra execution model. This is a pure readiness classifier:
 * eligibility and dispatch candidacy never become mutation authority.
 */
function validateExecutionModelState(state) {
  assertExactKeys(state, EXECUTION_MODEL_KEYS, 'executionModel');
  assertNonEmptyString(state.taskId, 'executionModel.taskId');
  if (!['GO-ANALYZE', 'GO-COMPLETE'].includes(state.executionMode)) {
    reject('EXECUTION_MODE_INVALID', 'executionModel.executionMode is invalid');
  }
  if (!['OPEN', 'CLOSED', 'BLOCKED', 'ELIGIBLE', 'DISPATCHED'].includes(state.status)) {
    reject('TASK_STATUS_INVALID', 'executionModel.status is invalid');
  }
  assertExactKeys(state.semanticDecision, EXECUTION_MODEL_SEMANTIC_KEYS, 'semanticDecision');
  if (!['RATIFIED', 'CHANGED', 'MISSING'].includes(state.semanticDecision.status)) {
    reject('SEMANTIC_DECISION_STATUS_INVALID', 'semanticDecision.status is invalid');
  }
  assertSha256(state.semanticDecision.tupleSha256, 'semanticDecision.tupleSha256');
  assertExactKeys(state.eligibility, EXECUTION_MODEL_ELIGIBILITY_KEYS, 'eligibility');
  for (const key of EXECUTION_MODEL_ELIGIBILITY_KEYS) {
    if (typeof state.eligibility[key] !== 'boolean') {
      reject('EXECUTION_MODEL_SCHEMA_INVALID', `eligibility.${key} must be boolean`);
    }
  }
  for (const [label, authority] of [
    ['executionGrant', state.executionGrant],
    ['mergeAuthority', state.mergeAuthority],
  ]) {
    assertExactKeys(authority, EXECUTION_MODEL_AUTHORITY_KEYS, label);
    if (typeof authority.present !== 'boolean' || typeof authority.reusable !== 'boolean') {
      reject('EXECUTION_MODEL_SCHEMA_INVALID', `${label}.present/reusable must be boolean`);
    }
    if (authority.taskId !== null && typeof authority.taskId !== 'string') {
      reject('EXECUTION_MODEL_SCHEMA_INVALID', `${label}.taskId must be string or null`);
    }
  }
  assertExactKeys(state.checkpoint, EXECUTION_MODEL_CHECKPOINT_KEYS, 'checkpoint');
  if (!['SEMANTIC', 'MECHANICAL'].includes(state.checkpoint.type)) {
    reject('CHECKPOINT_TYPE_INVALID', 'checkpoint.type is invalid');
  }
  if (typeof state.checkpoint.ownerRequired !== 'boolean') {
    reject('EXECUTION_MODEL_SCHEMA_INVALID', 'checkpoint.ownerRequired must be boolean');
  }
  assertExactKeys(state.stage, EXECUTION_MODEL_STAGE_KEYS, 'stage');
  if (!['STAGE_1', 'STAGE_2', 'IMPLEMENTATION', 'CERTIFICATION'].includes(state.stage.name)) {
    reject('STAGE_INVALID', 'stage.name is invalid');
  }
  if (state.stage.successorTaskId !== null && typeof state.stage.successorTaskId !== 'string') {
    reject('EXECUTION_MODEL_SCHEMA_INVALID', 'stage.successorTaskId must be string or null');
  }
  for (const key of EXECUTION_MODEL_STAGE_KEYS.slice(2)) {
    if (typeof state.stage[key] !== 'boolean') {
      reject('EXECUTION_MODEL_SCHEMA_INVALID', `stage.${key} must be boolean`);
    }
  }
  assertExactKeys(state.writer, EXECUTION_MODEL_WRITER_KEYS, 'writer');
  assertExactKeys(state.scope, EXECUTION_MODEL_SCOPE_KEYS, 'scope');
  assertExactKeys(state.priority, EXECUTION_MODEL_PRIORITY_KEYS, 'priority');
  for (const group of [state.writer, state.scope, state.priority]) {
    for (const [key, value] of Object.entries(group)) {
      if (typeof value !== 'boolean' && !(group === state.priority && key === 'class' && typeof value === 'string')) {
        reject('EXECUTION_MODEL_SCHEMA_INVALID', `${key} has invalid type`);
      }
    }
  }
  if (!['P0', 'P1', 'PRODUCT', 'RUNTIME', 'PRODUCTION', 'GOVERNANCE'].includes(state.priority.class)) {
    reject('PRIORITY_INVALID', 'priority.class is invalid');
  }

  const codes = [];
  const ownerReasons = [];
  const semanticRatified = state.semanticDecision.status === 'RATIFIED';
  codes.push(semanticRatified ? 'SEMANTIC_DECISION_ALREADY_RATIFIED' : 'SEMANTIC_DECISION_CHANGED');
  if (!semanticRatified) ownerReasons.push('SEMANTIC_DECISION_REQUIRED');

  const grant = state.executionGrant;
  const grantValid = grant.present && grant.taskId === state.taskId && !grant.reusable;
  if (!grant.present) codes.push('EXECUTION_GRANT_MISSING');
  else if (grant.reusable) codes.push('EXECUTION_GRANT_REUSED');
  else if (grant.taskId !== state.taskId) codes.push('EXECUTION_GRANT_WRONG_TASK');
  else codes.push('EXECUTION_GRANT_PRESENT');

  const merge = state.mergeAuthority;
  const mergeValid = merge.present && merge.taskId === state.taskId && !merge.reusable;
  if (mergeValid) codes.push('MERGE_AUTHORITY_PRESENT');
  else codes.push('MERGE_AUTHORITY_MISSING');

  const writerBlocked = state.writer.competing || state.writer.uniqueWip || state.writer.unknown;
  const scopeBlocked =
    state.scope.changed ||
    state.scope.productionActivation ||
    state.scope.migration ||
    state.scope.irreversible;
  if (writerBlocked) ownerReasons.push('WRITER_OR_WIP_CONFLICT');
  if (scopeBlocked) ownerReasons.push('SCOPE_OR_IRREVERSIBLE_CHANGE');
  const stage2GrantMissing =
    state.stage.name === 'STAGE_2' &&
    state.stage.separateGrantRequired &&
    !state.stage.separateGrantPresent;
  if (stage2GrantMissing) {
    codes.push('STAGE2_SEPARATE_GRANT_REQUIRED');
    ownerReasons.push('STAGE2_SEPARATE_GRANT_REQUIRED');
  }
  if (state.checkpoint.type === 'SEMANTIC' || state.checkpoint.ownerRequired) {
    ownerReasons.push('SEMANTIC_CHECKPOINT_REQUIRED');
  }

  const successorEligible =
    state.eligibility.eligible &&
    state.stage.successorTaskId !== null &&
    state.stage.successorDeterministic &&
    (state.status === 'CLOSED' || state.stage.name === 'STAGE_1');
  if (successorEligible) codes.push('MECHANICAL_SUCCESSOR_ELIGIBLE');

  const continuationAllowed =
    state.executionMode === 'GO-COMPLETE' &&
    semanticRatified &&
    grantValid &&
    !writerBlocked &&
    !scopeBlocked &&
    !stage2GrantMissing;
  if (state.executionMode === 'GO-ANALYZE') codes.push('GO_ANALYZE_MUTATION_FORBIDDEN');
  else if (continuationAllowed) codes.push('GO_COMPLETE_CONTINUATION_ALLOWED');

  const dispatchable =
    state.eligibility.dispatchCandidate &&
    successorEligible &&
    grantValid &&
    !writerBlocked &&
    !scopeBlocked &&
    !stage2GrantMissing;
  return {
    semanticCheckpoint: semanticRatified && !ownerReasons.includes('SEMANTIC_CHECKPOINT_REQUIRED')
      ? 'CLEAR'
      : 'OWNER_REQUIRED',
    eligibility: state.eligibility.eligible ? 'ELIGIBLE' : 'INELIGIBLE',
    dispatch: dispatchable ? 'DISPATCHABLE' : 'CANDIDATE_ONLY',
    mutation: state.executionMode === 'GO-COMPLETE' && continuationAllowed ? 'ALLOWED' : 'FORBIDDEN',
    merge: continuationAllowed && mergeValid ? 'AUTHORIZED' : 'AUTHORITY_REQUIRED',
    ordering: state.priority.programLocked ? 'PROGRAM_LOCK_PRESERVED' : 'NORMAL',
    ownerRequired: [...new Set(ownerReasons)],
    codes,
  };
}

function validateResultObject(result, options = {}) {
  const { template = false } = options;
  assertExactKeys(result, RESULT_KEYS, 'result');
  if (result.schemaVersion !== SCHEMA_VERSION) {
    reject('SCHEMA_INVALID', 'result.schemaVersion must be 1');
  }
  assertNonEmptyString(result.resultId, 'result.resultId', template);
  assertNonEmptyString(result.requestId, 'result.requestId', template);
  if (!template && !/^GOV-REQ-\d{8}-[A-Z0-9][A-Z0-9-]*$/.test(result.requestId)) {
    reject('REQUEST_ID_INVALID', 'result.requestId must identify a valid request');
  }
  assertSha256(result.requestFingerprint, 'result.requestFingerprint', template);
  if (!RESULT_STATUSES.has(result.status)) {
    reject('RESULT_STATUS_INVALID', `unknown result status ${result.status}`);
  }
  if (!Number.isInteger(result.executionPrNumber) || result.executionPrNumber < (template ? 0 : 1)) {
    reject('SCHEMA_INVALID', 'executionPrNumber must be a positive integer');
  }
  assertSha(result.executionMergeSha, 'result.executionMergeSha', template);
  assertSha(result.effectiveMainSha, 'result.effectiveMainSha', template);
  assertTimestamp(result.completedAt, 'result.completedAt', template);
  if (!Array.isArray(result.validationEvidence) || result.validationEvidence.length === 0) {
    reject('SCHEMA_INVALID', 'validationEvidence must be a non-empty array');
  }
  for (const [index, evidence] of result.validationEvidence.entries()) {
    assertExactKeys(evidence, EVIDENCE_KEYS, `validationEvidence[${index}]`);
    assertNonEmptyString(evidence.name, `validationEvidence[${index}].name`, template);
    if (!['PASS', 'FAIL', 'BLOCKED'].includes(evidence.status)) {
      reject('EVIDENCE_STATUS_INVALID', `invalid evidence status at index ${index}`);
    }
    assertSha(evidence.evidenceSha, `validationEvidence[${index}].evidenceSha`, template);
  }
  if (
    !template &&
    result.status === 'SUCCEEDED' &&
    result.validationEvidence.some((evidence) => evidence.status !== 'PASS')
  ) {
    reject('RESULT_EVIDENCE_CONTRADICTION', 'SUCCEEDED result requires all evidence to PASS');
  }
  return result;
}

function extractStructuredJson(markdown, kind) {
  const upper = kind.toUpperCase();
  const begin = `<!-- GOV_COORD_${upper}_JSON_BEGIN -->`;
  const end = `<!-- GOV_COORD_${upper}_JSON_END -->`;
  if (markdown.split(begin).length !== 2 || markdown.split(end).length !== 2) {
    reject('STRUCTURED_BLOCK_INVALID', `${kind} must contain exactly one sentinel pair`);
  }
  const start = markdown.indexOf(begin) + begin.length;
  const finish = markdown.indexOf(end, start);
  if (finish < start) {
    reject('STRUCTURED_BLOCK_INVALID', `${kind} sentinel order is invalid`);
  }
  const block = markdown.slice(start, finish).trim();
  const match = /^```json\r?\n([\s\S]*?)\r?\n```$/.exec(block);
  if (!match) {
    reject('STRUCTURED_BLOCK_INVALID', `${kind} must contain exactly one fenced JSON object`);
  }
  try {
    const parsed = JSON.parse(match[1]);
    if (!isPlainObject(parsed)) reject('SCHEMA_INVALID', `${kind} JSON must be an object`);
    return parsed;
  } catch (error) {
    if (error instanceof CoordinationError) throw error;
    reject('JSON_INVALID', `${kind} JSON parse failed: ${error.message}`);
  }
}

function parseRequestMarkdown(markdown, options = {}) {
  return validateRequestObject(extractStructuredJson(markdown, 'request'), options);
}

function parseRequestFile(filePath, options = {}) {
  return parseRequestMarkdown(fs.readFileSync(filePath, 'utf8'), options);
}

function parseResultMarkdown(markdown, options = {}) {
  return validateResultObject(extractStructuredJson(markdown, 'result'), options);
}

function parseResultFile(filePath, options = {}) {
  return parseResultMarkdown(fs.readFileSync(filePath, 'utf8'), options);
}

function countOccurrences(content, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let offset = 0;
  while ((offset = content.indexOf(needle, offset)) !== -1) {
    count += 1;
    offset += needle.length;
  }
  return count;
}

/**
 * Normalise and reject any path that could escape the repository or address
 * something other than a plain in-tree file.
 */
function assertCreatablePath(repoPath) {
  const value = String(repoPath || '');
  if (!value) reject('FILE_CREATION_PATH_INVALID', 'empty target path');
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    reject('FILE_CREATION_PATH_INVALID', `absolute path is not creatable: ${value}`);
  }
  if (value.indexOf(String.fromCharCode(92)) !== -1) {
    reject('FILE_CREATION_PATH_INVALID', `backslash separator is not accepted: ${value}`);
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    reject('FILE_CREATION_PATH_TRAVERSAL', `path traversal is forbidden: ${value}`);
  }
  if (value.normalize('NFC') !== value) {
    reject('FILE_CREATION_PATH_INVALID', `path must use NFC normalization: ${value}`);
  }
  return value;
}

/**
 * Authorise the creation of exactly one file.
 *
 * Creation cannot be checked the way modification is: there is no base content
 * to compare against. So the authority pins the content hash in the base-side
 * request, and every other property is asserted directly — the path must be
 * absent from base, the head entry must be an addition of a regular file, and
 * the head blob must hash to the pinned value. Anything unexpected fails
 * closed; there is no permissive branch.
 *
 * @param {object} options
 * @param {string} options.base           base commit
 * @param {string} options.head           head commit
 * @param {object} options.operation      base-side pinned operation
 * @param {object[]} options.changes      parsed git changes
 * @param {string} [options.cwd]
 */
function validateExactFileCreation(options) {
  const {
    base,
    head,
    operation,
    changes,
    cwd = REPO_ROOT,
    allowAdditionalChanges = false,
  } = options;
  const targetFile = assertCreatablePath(operation && operation.targetFile);

  if (!operation || operation.type !== 'EXACT_FILE_CREATION') {
    reject('FILE_CREATION_OPERATION_INVALID', 'operation type must be EXACT_FILE_CREATION');
  }
  const pinnedHash = operation.expectedResultSha256;
  if (typeof pinnedHash !== 'string' || !/^[0-9a-f]{64}$/.test(pinnedHash)) {
    reject(
      'FILE_CREATION_HASH_UNPINNED',
      'the base-side request must pin a sha256 for the created file',
    );
  }

  // The file must not already exist in base. Creating over an existing file
  // would be an unreviewed overwrite wearing a creation label.
  const baseEntry = runGit(['cat-file', '-e', `${base}:${targetFile}`], cwd, { allowFailure: true });
  if (baseEntry.status === 0) {
    reject('FILE_CREATION_TARGET_EXISTS', `${targetFile} already exists in the base commit`);
  }
  const targetParent = path.posix.dirname(targetFile);
  const baseCaseCollision = runGit(
    ['ls-tree', '-r', '--name-only', base, '--', targetParent],
    cwd,
  )
    .stdout.split(/\r?\n/)
    .filter(Boolean)
    .find(
      (candidate) =>
        candidate !== targetFile && candidate.toLowerCase() === targetFile.toLowerCase(),
    );
  if (baseCaseCollision) {
    reject(
      'FILE_CREATION_CASE_COLLISION',
      `${targetFile} collides with base path ${baseCaseCollision}`,
    );
  }

  // Exactly one change, and it must be a plain addition of this path. Renames,
  // copies and deletions are excluded: git reports them with their own status
  // letters, and none of them is a creation.
  const additions = changes.filter((change) => change.path === targetFile);
  if (additions.length !== 1) {
    reject('FILE_CREATION_SCOPE_MISMATCH', `expected exactly one change for ${targetFile}`);
  }
  if (!allowAdditionalChanges && changes.length !== 1) {
    reject('FILE_CREATION_SCOPE_MISMATCH', 'direct creation must contain exactly one change');
  }
  const entry = additions[0];
  if (entry.status !== FILE_CREATION_INVARIANTS.requiredHeadStatus) {
    reject('FILE_CREATION_STATUS_INVALID', `${targetFile} head status is ${entry.status}, not A`);
  }
  if (entry.oldPath) {
    reject('FILE_CREATION_RENAME_FORBIDDEN', `${targetFile} is a rename or copy, not a creation`);
  }

  // Regular file only. A symlink or a gitlink would let the authorised hash
  // describe a pointer while the resolved content is something else entirely.
  const lsTree = runGit(['ls-tree', head, '--', targetFile], cwd, { allowFailure: true });
  const mode = String((lsTree.stdout || '').trim().split(/\s+/)[0] || '');
  if (!GIT_REGULAR_FILE_MODES.includes(mode)) {
    reject(
      'FILE_CREATION_MODE_FORBIDDEN',
      `${targetFile} must be a regular file; git mode is ${mode || 'absent'}`,
    );
  }

  const headContent = gitShow(head, targetFile, cwd);
  const actualHash = crypto.createHash('sha256').update(headContent, 'utf8').digest('hex');
  if (actualHash !== pinnedHash) {
    reject(
      'FILE_CREATION_HASH_MISMATCH',
      `${targetFile} content does not match the hash pinned in the base-side request`,
    );
  }
  return { targetFile, sha256: actualHash };
}

function applyMechanicalOperation(content, operation) {
  const recordMatches = countOccurrences(content, operation.recordIdentity);
  if (recordMatches !== 1) {
    reject('RECORD_IDENTITY_MATCH_INVALID', `recordIdentity matched ${recordMatches} times`);
  }
  const anchorMatches = countOccurrences(content, operation.anchor);
  if (anchorMatches !== 1) {
    reject('ANCHOR_MATCH_INVALID', `anchor matched ${anchorMatches} times`);
  }
  const oldMatches = countOccurrences(content, operation.expectedOldValue);
  if (oldMatches !== 1) {
    reject('EXPECTED_OLD_VALUE_MATCH_INVALID', `expectedOldValue matched ${oldMatches} times`);
  }

  let result;
  switch (operation.type) {
    case 'EXACT_APPEND_AT_DECLARED_ANCHOR':
      if (operation.expectedOldValue !== operation.anchor) {
        reject(
          'APPEND_PRECONDITION_INVALID',
          'append operation expectedOldValue must equal the declared anchor',
        );
      }
      result = content.replace(operation.anchor, `${operation.anchor}${operation.newValue}`);
      break;
    case 'EXACT_LITERAL_REPLACEMENT':
    case 'EXACT_REFERENCE_REWRITE':
      result = content.replace(operation.expectedOldValue, operation.newValue);
      break;
    case 'DETERMINISTIC_REGISTER_REGENERATION':
      result = operation.newValue;
      break;
    default:
      reject('OPERATION_NOT_ALLOWED', operation.type);
  }
  const actualDigest = sha256(result);
  if (actualDigest !== operation.expectedResultSha256) {
    reject(
      'EXPECTED_RESULT_DIGEST_MISMATCH',
      `expected ${operation.expectedResultSha256}, produced ${actualDigest}`,
    );
  }
  return result;
}

function assertNotSymlink(isSymbolicLink, label) {
  if (isSymbolicLink) {
    reject('SYMLINK_TARGET_FORBIDDEN', `${label} resolves through a symlink`);
  }
}

function assertNoSymlinkPath(repoRoot, repoPath) {
  const normalized = normalizeRepoPath(repoPath);
  let current = repoRoot;
  for (const segment of normalized.split('/')) {
    current = path.join(current, segment);
    if (fs.existsSync(current)) {
      assertNotSymlink(fs.lstatSync(current).isSymbolicLink(), normalized);
    }
  }
}

function boundedGitDiagnostic(
  value,
  maxChars = GIT_DIAGNOSTIC_EXCERPT_MAX_CHARS,
) {
  const text = String(value || '').trim();
  if (text.length <= maxChars) return text;
  const suffix = '...[diagnostic truncated]';
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

function gitOutputMetrics(value) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '');
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    characters: text.length,
  };
}

function sanitizeGitSubcommand(args) {
  return String(args[0] || 'command')
    .replace(/[^A-Za-z0-9-]/g, '?')
    .slice(0, 64);
}

function runGit(args, cwd = REPO_ROOT, options = {}) {
  const maxBufferBytes =
    options.maxBufferBytes ?? GIT_DEFAULT_PROCESS_MAX_BUFFER_BYTES;
  if (
    !Number.isSafeInteger(maxBufferBytes) ||
    maxBufferBytes <= 0 ||
    maxBufferBytes > GIT_CANONICAL_TEXT_BLOB_PROCESS_MAX_BUFFER_BYTES
  ) {
    reject(
      'GIT_CAPTURE_LIMIT_INVALID',
      `git maxBufferBytes must be a positive safe integer not greater than ${GIT_CANONICAL_TEXT_BLOB_PROCESS_MAX_BUFFER_BYTES}`,
    );
  }
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: options.stdio || 'pipe',
    maxBuffer: maxBufferBytes,
    windowsHide: true,
  });

  if (result.error?.code === 'ENOBUFS') {
    const stdout = gitOutputMetrics(result.stdout);
    const stderr = gitOutputMetrics(result.stderr);
    reject(
      'GIT_OUTPUT_LIMIT_EXCEEDED',
      `git ${sanitizeGitSubcommand(args)} output exceeded bounded limit ${maxBufferBytes} bytes (stdoutBytes=${stdout.bytes}, stdoutCharacters=${stdout.characters}, stderrBytes=${stderr.bytes}, stderrCharacters=${stderr.characters})`,
    );
  }
  if (result.error) {
    const errorCode = boundedGitDiagnostic(result.error.code || 'UNKNOWN', 64);
    reject('GIT_VALIDATION_FAILED', `git process failed (${errorCode})`);
  }
  if (result.signal) {
    const signal = boundedGitDiagnostic(result.signal, 64);
    reject(
      'GIT_VALIDATION_FAILED',
      `git ${sanitizeGitSubcommand(args)} terminated by signal ${signal}`,
    );
  }
  if (result.status !== 0 && !options.allowFailure) {
    const diagnostic = boundedGitDiagnostic(result.stderr || result.stdout);
    reject(
      'GIT_VALIDATION_FAILED',
      `git ${args[0] || 'command'} failed${diagnostic ? `: ${diagnostic}` : ''}`,
    );
  }
  return result;
}

function gitIsAncestor(ancestor, descendant, cwd = REPO_ROOT) {
  const result = runGit(['merge-base', '--is-ancestor', ancestor, descendant], cwd, {
    allowFailure: true,
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  reject('GIT_VALIDATION_FAILED', `cannot determine ancestry ${ancestor} -> ${descendant}`);
}

function parseGitBlobSize(value) {
  const text = String(value || '').trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(text)) {
    reject('GIT_BLOB_SIZE_INVALID', 'git blob size must be a base-10 integer');
  }
  const size = Number(text);
  if (!Number.isSafeInteger(size) || size < 0) {
    reject('GIT_BLOB_SIZE_INVALID', 'git blob size must be a non-negative safe integer');
  }
  return size;
}

function assertCanonicalGitBlobSize(size, blobSpec) {
  if (size > GIT_CANONICAL_TEXT_BLOB_LIMIT_BYTES) {
    reject(
      'GIT_BLOB_SIZE_LIMIT_EXCEEDED',
      `${blobSpec} is ${size} bytes; maximum canonical text blob size is ${GIT_CANONICAL_TEXT_BLOB_LIMIT_BYTES} bytes`,
    );
  }
}

function gitShow(ref, repoPath, cwd = REPO_ROOT) {
  const blobSpec = `${ref}:${repoPath}`;
  const size = parseGitBlobSize(runGit(['cat-file', '-s', blobSpec], cwd).stdout);
  assertCanonicalGitBlobSize(size, blobSpec);
  const stdout = runGit(['show', blobSpec], cwd, {
    maxBufferBytes: GIT_CANONICAL_TEXT_BLOB_PROCESS_MAX_BUFFER_BYTES,
  }).stdout;
  const observedBytes = Buffer.byteLength(stdout, 'utf8');
  if (observedBytes !== size) {
    reject(
      'GIT_BLOB_READ_SIZE_MISMATCH',
      `${blobSpec} expected ${size} bytes but read ${observedBytes} bytes`,
    );
  }
  return stdout;
}

function requireGitCommit(ref, code, cwd = REPO_ROOT) {
  const result = runGit(['cat-file', '-e', `${ref}^{commit}`], cwd, {
    allowFailure: true,
  });
  if (result.status !== 0) reject(code, `required canonical commit is unavailable: ${ref}`);
}

function gitBlobSha(ref, repoPath, code, cwd = REPO_ROOT) {
  const result = runGit(['rev-parse', `${ref}:${repoPath}`], cwd, { allowFailure: true });
  if (result.status !== 0) reject(code, `cannot resolve canonical blob ${ref}:${repoPath}`);
  return result.stdout.trim();
}

function gitTreeEntry(ref, repoPath, cwd = REPO_ROOT) {
  return runGit(['ls-tree', ref, '--', repoPath], cwd).stdout.trim();
}

function assertGitFileNotSymlink(ref, repoPath, cwd = REPO_ROOT) {
  const line = gitTreeEntry(ref, repoPath, cwd);
  if (!line) reject('TARGET_NOT_FOUND', `${repoPath} does not exist at ${ref}`);
  const mode = line.split(/\s+/)[0];
  assertNotSymlink(mode === '120000', `${ref}:${repoPath}`);
}

function buildAuthorityMarker(authorityRef) {
  if (!AUTHORITY_KINDS.has(authorityRef.kind)) {
    reject(
      'AUTHORITY_KIND_INVALID',
      `authorityRef.kind must be one of ${[...AUTHORITY_KINDS].join(', ')}`,
    );
  }
  assertAuthorityRecordId(authorityRef.recordId, 'authorityRef.recordId');
  return `<!-- GOV-COORD-AUTHORITY kind=${authorityRef.kind} recordId=${authorityRef.recordId} -->`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function authorityMarkerLocatesSemanticRow(line, marker, recordId) {
  const markerIndex = line.indexOf(marker);
  if (markerIndex === -1) return false;
  const afterMarker = line.slice(markerIndex + marker.length);
  const headingPattern = new RegExp(
    `^[\\t ]*\\*\\*${escapeRegExp(recordId)}(?=[\\t ]|—|–|:|\\*\\*)`,
  );
  return headingPattern.test(afterMarker);
}

function validateAuthorityRecordAtRef(ref, authorityRef, cwd = REPO_ROOT) {
  const content = gitShow(ref, authorityRef.path, cwd);
  const marker = buildAuthorityMarker(authorityRef);
  const matches = countOccurrences(content, marker);
  if (matches === 0) {
    reject(
      'AUTHORITY_RECORD_MARKER_MISSING',
      `${authorityRef.path}#${authorityRef.recordId} has no exact authority marker at ${ref}`,
    );
  }
  if (matches > 1) {
    reject(
      'AUTHORITY_RECORD_MARKER_DUPLICATE',
      `${authorityRef.path}#${authorityRef.recordId} has ${matches} exact authority markers at ${ref}`,
    );
  }
  if (!gitIsAncestor(authorityRef.evidenceSha, ref, cwd)) {
    reject('AUTHORITY_EVIDENCE_NOT_IN_MAIN', `${authorityRef.evidenceSha} is not ancestor of ${ref}`);
  }
}

function assertRequestBaseAncestor(requestBaseRef, executionBaseRef, cwd = REPO_ROOT) {
  const result = runGit(
    ['merge-base', '--is-ancestor', requestBaseRef, executionBaseRef],
    cwd,
    { allowFailure: true },
  );
  if (result.status !== 0) {
    reject(
      'REQUEST_BASE_NOT_ANCESTOR',
      `${requestBaseRef} is not an ancestor of execution base ${executionBaseRef}`,
    );
  }
  return true;
}

function loadGenericExecutionGrantRegistrationsAtRef(ref, cwd = REPO_ROOT) {
  return gitListFiles(ref, GENERIC_EXECUTION_GRANTS_PREFIX, cwd)
    .filter((repoPath) => repoPath.endsWith('.md'))
    .map((repoPath) => {
      const markdown = gitShow(ref, repoPath, cwd);
      const sentinel = `<!-- GOV_COORD_${GENERIC_EXECUTION_GRANT_SENTINEL_KIND.toUpperCase()}_JSON_BEGIN -->`;
      if (!markdown.includes(sentinel)) return null;
      return {
        path: repoPath,
        value: parseGenericExecutionGrantMarkdown(markdown, {
          enforceWindow: false,
        }),
      };
    })
    .filter(Boolean);
}

function assertGenericGrantUniqueAtRef(registration, grantPath, ref, cwd = REPO_ROOT) {
  const registrations = loadGenericExecutionGrantRegistrationsAtRef(ref, cwd);
  const tupleMatches = registrations.filter(
    ({ path: candidatePath, value }) =>
      candidatePath !== grantPath &&
      (value.taskId === registration.taskId ||
        value.executionGrantId === registration.executionGrantId ||
        value.grantNonce === registration.grantNonce),
  );
  if (tupleMatches.length > 0) {
    reject(
      'GENERIC_EXECUTION_REGISTRATION_DUPLICATE',
      `${registration.taskId} conflicts with ${tupleMatches.map(({ path: candidate }) => candidate).join(', ')}`,
    );
  }
}

function validateGenericGrantRequestBinding(request, baseRef, cwd = REPO_ROOT) {
  const grantPath = genericExecutionGrantPath(request.executionGrantRef.recordId);
  if (request.executionGrantRef.path !== grantPath) {
    reject('GENERIC_EXECUTION_GRANT_PATH_MISMATCH', request.executionGrantRef.path);
  }
  const evidenceContent = gitShow(request.executionGrantRef.evidenceSha, grantPath, cwd);
  const baseContent = gitShow(baseRef, grantPath, cwd);
  if (evidenceContent !== baseContent) {
    reject('GENERIC_EXECUTION_GRANT_MUTATED', `${grantPath} changed after authority evidence`);
  }
  const registration = parseGenericExecutionGrantMarkdown(baseContent);
  assertGenericGrantUniqueAtRef(registration, grantPath, baseRef, cwd);
  const exactAllowlist = [
    ...registration.modifiedPaths.map(({ path: repoPath }) => repoPath),
    ...registration.createdPaths.map(({ path: repoPath }) => repoPath),
  ].sort();
  const createdAt = Date.parse(request.createdAt);
  if (
    createdAt < Date.parse(registration.effectiveFrom) ||
    createdAt > Date.parse(registration.expiresAt)
  ) {
    reject('GENERIC_EXECUTION_REQUEST_OUTSIDE_WINDOW', request.createdAt);
  }
  if (
    registration.taskId !== request.operation.recordIdentity ||
    registration.semanticAuthorityId !== request.semanticAuthorityRef.recordId ||
    registration.executionGrantId !== request.executionGrantRef.recordId ||
    registration.grantNonce !== request.operation.anchor ||
    registration.baseSha !== request.operation.expectedOldValue ||
    registration.publicationBindingSha !== request.operation.newValue ||
    registration.expectedResultSha256 !== request.operation.expectedResultSha256 ||
    request.operation.evidenceSha !== request.executionGrantRef.evidenceSha ||
    request.operation.targetFile !== exactAllowlist[0] ||
    canonicalize(request.declaredTargetAllowlist) !== canonicalize(exactAllowlist)
  ) {
    reject('GENERIC_EXECUTION_GRANT_BINDING_MISMATCH', 'request and registration tuple differ');
  }
  if (
    !gitIsAncestor(registration.baseSha, request.baseMainSha, cwd) ||
    !gitIsAncestor(registration.publicationBindingSha, request.baseMainSha, cwd)
  ) {
    reject(
      'GENERIC_EXECUTION_PUBLICATION_BINDING_INVALID',
      'base/publication binding must be ancestors of the request base',
    );
  }
  return registration;
}

function registeredChangesetMatchesCommit(registration, commit, parent, cwd = REPO_ROOT) {
  const expectedChanges = [
    ...registration.modifiedPaths.map(({ path: repoPath }) => ({ status: 'M', path: repoPath })),
    ...registration.createdPaths.map(({ path: repoPath }) => ({ status: 'A', path: repoPath })),
  ];
  const changes = parseGitChanges(parent, commit, cwd);
  if (!hasExactChangeSet(changes, expectedChanges)) return false;
  for (const entry of registration.modifiedPaths) {
    const baseMetadata = gitRegularFileMetadata(parent, entry.path, cwd);
    const headMetadata = gitRegularFileMetadata(commit, entry.path, cwd);
    if (
      baseMetadata.mode !== entry.expectedBaseMode ||
      baseMetadata.sha256 !== entry.expectedBaseSha256 ||
      headMetadata.mode !== entry.expectedResultMode ||
      headMetadata.sha256 !== entry.expectedResultSha256
    ) {
      return false;
    }
  }
  for (const entry of registration.createdPaths) {
    if (gitTreeEntry(parent, entry.path, cwd)) return false;
    const headMetadata = gitRegularFileMetadata(commit, entry.path, cwd);
    if (
      headMetadata.mode !== entry.expectedResultMode ||
      headMetadata.sha256 !== entry.expectedResultSha256
    ) {
      return false;
    }
  }
  return true;
}

function assertGenericGrantSingleUse(request, registration, baseRef, cwd = REPO_ROOT) {
  const instances = loadRepositoryInstancesAtGitRef(baseRef, cwd);
  const conflictingRequests = instances.requests.filter(({ value }) => {
    if (value.requestId === request.requestId) return false;
    return (
      value.executionGrantRef.recordId === request.executionGrantRef.recordId ||
      (value.operation.type === GENERIC_REGISTERED_OPERATION &&
        value.operation.anchor === request.operation.anchor)
    );
  });
  if (conflictingRequests.length > 0) {
    reject(
      'GENERIC_EXECUTION_GRANT_REUSED',
      `${request.executionGrantRef.recordId} was already consumed by ${conflictingRequests
        .map(({ value }) => value.requestId)
        .join(', ')}`,
    );
  }
  const targetPaths = registeredExpectedChanges(registration).map(({ path: repoPath }) => repoPath);
  const candidateCommits = runGit(
    [
      'rev-list',
      '--ancestry-path',
      `${request.baseMainSha}..${baseRef}`,
      '--',
      ...targetPaths,
    ],
    cwd,
  ).stdout.trim();
  for (const commit of candidateCommits ? candidateCommits.split(/\r?\n/) : []) {
    const parentResult = runGit(['rev-parse', `${commit}^`], cwd, { allowFailure: true });
    if (parentResult.status !== 0) continue;
    const parent = parentResult.stdout.trim();
    if (registeredChangesetMatchesCommit(registration, commit, parent, cwd)) {
      reject(
        'GENERIC_EXECUTION_GRANT_REUSED',
        `${request.executionGrantRef.recordId} was already consumed at ${commit}`,
      );
    }
  }
}

function gitRegularFileMetadata(ref, repoPath, cwd = REPO_ROOT) {
  const entry = gitTreeEntry(ref, repoPath, cwd);
  if (!entry) reject('TARGET_NOT_FOUND', `${repoPath} does not exist at ${ref}`);
  const mode = entry.split(/\s+/)[0];
  if (!GIT_REGULAR_FILE_MODES.includes(mode)) {
    reject('GENERIC_EXECUTION_MODE_FORBIDDEN', `${repoPath} mode is ${mode}`);
  }
  const content = gitShow(ref, repoPath, cwd);
  return { mode, sha256: sha256(content), content };
}

function validateRegisteredChangesetExecution(options) {
  const { registration, base, head, changes, cwd = REPO_ROOT } = options;
  const expectedChanges = [
    ...registration.modifiedPaths.map(({ path: repoPath }) => ({ status: 'M', path: repoPath })),
    ...registration.createdPaths.map(({ path: repoPath }) => ({ status: 'A', path: repoPath })),
  ].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const actualChanges = [...changes].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  if (!hasExactChangeSet(actualChanges, expectedChanges)) {
    reject('GENERIC_EXECUTION_SCOPE_MISMATCH', 'actual M/A changes do not equal registration');
  }

  for (const entry of registration.modifiedPaths) {
    const baseMetadata = gitRegularFileMetadata(base, entry.path, cwd);
    const headMetadata = gitRegularFileMetadata(head, entry.path, cwd);
    if (
      baseMetadata.mode !== entry.expectedBaseMode ||
      baseMetadata.sha256 !== entry.expectedBaseSha256 ||
      headMetadata.mode !== entry.expectedResultMode ||
      headMetadata.sha256 !== entry.expectedResultSha256
    ) {
      reject('GENERIC_EXECUTION_FILE_MISMATCH', `${entry.path} mode/hash mismatch`);
    }
  }

  for (const entry of registration.createdPaths) {
    validateExactFileCreation({
      base,
      head,
      operation: {
        type: 'EXACT_FILE_CREATION',
        targetFile: entry.path,
        expectedResultSha256: entry.expectedResultSha256,
      },
      changes,
      cwd,
      allowAdditionalChanges: true,
    });
    const headMetadata = gitRegularFileMetadata(head, entry.path, cwd);
    if (headMetadata.mode !== entry.expectedResultMode) {
      reject('GENERIC_EXECUTION_FILE_MISMATCH', `${entry.path} result mode mismatch`);
    }
  }

  const actualDigest = sha256(
    canonicalize({
      executionMode: GENERIC_REGISTERED_OPERATION,
      changes: actualChanges.map((change) => {
        const metadata = gitRegularFileMetadata(head, change.path, cwd);
        return {
          status: change.status,
          path: change.path,
          mode: metadata.mode,
          sha256: metadata.sha256,
        };
      }),
    }),
  );
  if (actualDigest !== registration.expectedResultSha256) {
    reject('GENERIC_EXECUTION_RESULT_DIGEST_MISMATCH', 'head changeset digest is not pinned');
  }
  return registration;
}

function validateRequestAgainstGit(
  request,
  baseRef,
  headRef = null,
  cwd = REPO_ROOT,
  options = {},
) {
  assertRequestBaseAncestor(request.baseMainSha, baseRef, cwd);
  if (!gitIsAncestor(EFFECTIVE_FROM_MAIN_SHA, request.baseMainSha, cwd)) {
    reject(
      'EFFECTIVE_FROM_ANCESTRY_FAILED',
      `${EFFECTIVE_FROM_MAIN_SHA} is not ancestor of request base`,
    );
  }
  if (!gitIsAncestor(EFFECTIVE_FROM_MAIN_SHA, baseRef, cwd)) {
    reject('EFFECTIVE_FROM_ANCESTRY_FAILED', `${EFFECTIVE_FROM_MAIN_SHA} is not ancestor of base`);
  }
  if (!gitIsAncestor(request.operation.evidenceSha, baseRef, cwd)) {
    reject('OPERATION_EVIDENCE_NOT_IN_MAIN', 'operation evidence SHA is not in base main ancestry');
  }
  validateAuthorityRecordAtRef(baseRef, request.semanticAuthorityRef, cwd);
  validateAuthorityRecordAtRef(baseRef, request.executionGrantRef, cwd);

  if (request.operation.type === 'EXACT_FILE_CREATION') {
    validateAuthorityRecordAtRef(
      request.semanticAuthorityRef.evidenceSha,
      request.semanticAuthorityRef,
      cwd,
    );
    validateAuthorityRecordAtRef(
      request.executionGrantRef.evidenceSha,
      request.executionGrantRef,
      cwd,
    );
    const registration = validateGrantCreationRequest(request);
    assertGenericGrantUniqueAtRef(
      registration,
      request.operation.targetFile,
      baseRef,
      cwd,
    );
    if (gitTreeEntry(baseRef, request.operation.targetFile, cwd)) {
      reject('FILE_CREATION_TARGET_EXISTS', request.operation.targetFile);
    }
    if (headRef) {
      validateExactFileCreation({
        base: baseRef,
        head: headRef,
        operation: request.operation,
        changes: options.changes || parseGitChanges(baseRef, headRef, cwd),
        cwd,
      });
      if (gitShow(headRef, request.operation.targetFile, cwd) !== request.operation.newValue) {
        reject('EXACT_RESULTING_DIFF_MISMATCH', 'created grant content is not exact');
      }
    }
    return registration;
  }

  if (request.operation.type === GENERIC_REGISTERED_OPERATION) {
    validateAuthorityRecordAtRef(
      request.semanticAuthorityRef.evidenceSha,
      request.semanticAuthorityRef,
      cwd,
    );
    const registration = validateGenericGrantRequestBinding(request, baseRef, cwd);
    assertGenericGrantSingleUse(request, registration, baseRef, cwd);
    if (headRef) {
      validateRegisteredChangesetExecution({
        registration,
        base: baseRef,
        head: headRef,
        changes: options.changes || parseGitChanges(baseRef, headRef, cwd),
        cwd,
      });
    }
    return registration;
  }

  assertGitFileNotSymlink(baseRef, request.operation.targetFile, cwd);

  const baseContent = gitShow(baseRef, request.operation.targetFile, cwd);
  const expectedContent = applyMechanicalOperation(baseContent, request.operation);
  if (headRef) {
    assertGitFileNotSymlink(headRef, request.operation.targetFile, cwd);
    const headContent = gitShow(headRef, request.operation.targetFile, cwd);
    if (headContent !== expectedContent) {
      reject('EXACT_RESULTING_DIFF_MISMATCH', 'execution head does not equal mechanical result');
    }
  }
  return expectedContent;
}

function validateCanonicalRequestAtExecutionBase(
  requestId,
  baseRef,
  headRef,
  cwd = REPO_ROOT,
) {
  const requestPath =
    `project/docs/governance/coordination-requests/${requestId}/request.md`;
  const baseEntry = gitTreeEntry(baseRef, requestPath, cwd);
  if (!baseEntry) {
    reject(
      'CANONICAL_REQUEST_MISSING_AT_PR_BASE',
      `${requestPath} does not exist at ${baseRef}`,
    );
  }
  const baseMode = baseEntry.split(/\s+/)[0];
  assertNotSymlink(baseMode === '120000', `${baseRef}:${requestPath}`);

  const baseMarkdown = gitShow(baseRef, requestPath, cwd);
  const request = parseRequestMarkdown(baseMarkdown);
  if (request.requestId !== requestId) {
    reject(
      'CANONICAL_REQUEST_MISMATCH',
      `${requestPath} contains requestId ${request.requestId}`,
    );
  }

  const headEntry = gitTreeEntry(headRef, requestPath, cwd);
  if (!headEntry || gitShow(headRef, requestPath, cwd) !== baseMarkdown) {
    reject(
      'CANONICAL_REQUEST_MISMATCH',
      `${requestPath} is not byte-identical between execution base and head`,
    );
  }
  const headMode = headEntry.split(/\s+/)[0];
  assertNotSymlink(headMode === '120000', `${headRef}:${requestPath}`);

  const resultPath =
    `project/docs/governance/coordination-results/${requestId}/result.md`;
  if (gitTreeEntry(baseRef, resultPath, cwd)) {
    reject('RESULT_ALREADY_EXISTS', `${resultPath} exists at ${baseRef}`);
  }

  const instances = loadRepositoryInstancesAtGitRef(baseRef, cwd);
  const canonicalRequest = instances.requests.find(
    ({ value }) => value.requestId === requestId,
  );
  if (
    !canonicalRequest ||
    canonicalize(canonicalRequest.value) !== canonicalize(request)
  ) {
    reject(
      'CANONICAL_REQUEST_MISMATCH',
      `${requestId} does not resolve uniquely from execution base`,
    );
  }
  const expectedRegister = generateRegisterContent(instances);
  const actualRegister = gitShow(baseRef, REGISTER_REPO_PATH, cwd).replace(
    /\r\n/g,
    '\n',
  );
  if (actualRegister !== expectedRegister) {
    reject(
      'REQUEST_NOT_PENDING',
      `${requestId} is not represented by the current PENDING register at ${baseRef}`,
    );
  }
  return request;
}

function walkInstanceFiles(root, filename) {
  if (!fs.existsSync(root)) return [];
  const results = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '_template') continue;
    const candidate = path.join(root, entry.name, filename);
    if (fs.existsSync(candidate)) results.push(candidate);
  }
  return results.sort((a, b) => a.localeCompare(b));
}

function validateLoadedInstances(requests, results) {
  const requestIds = new Set();
  const fingerprints = new Set();
  for (const { value } of requests) {
    if (fingerprints.has(value.requestFingerprint)) {
      reject('DUPLICATE_REQUEST_FINGERPRINT', value.requestFingerprint);
    }
    if (requestIds.has(value.requestId)) {
      reject('DUPLICATE_REQUEST_ID', value.requestId);
    }
    requestIds.add(value.requestId);
    fingerprints.add(value.requestFingerprint);
  }

  const requestById = new Map(requests.map(({ value }) => [value.requestId, value]));
  const resultIds = new Set();
  for (const { value } of results) {
    if (resultIds.has(value.requestId)) {
      reject('DUPLICATE_RESULT', value.requestId);
    }
    const request = requestById.get(value.requestId);
    if (!request) reject('RESULT_WITHOUT_REQUEST', value.requestId);
    if (request.requestFingerprint !== value.requestFingerprint) {
      reject('RESULT_REQUEST_FINGERPRINT_MISMATCH', value.requestId);
    }
    resultIds.add(value.requestId);
  }
  return { requests, results };
}

function loadRepositoryInstances(options = {}) {
  const requestsRoot = options.requestsRoot || REQUESTS_ROOT;
  const resultsRoot = options.resultsRoot || RESULTS_ROOT;
  const policy = options.policy || loadPolicy();
  const requests = walkInstanceFiles(requestsRoot, 'request.md').map((file) => ({
    file,
    value: parseRequestFile(file, { policy }),
  }));
  const results = walkInstanceFiles(resultsRoot, 'result.md').map((file) => ({
    file,
    value: parseResultFile(file),
  }));
  return validateLoadedInstances(requests, results);
}

function gitListFiles(ref, repoPath, cwd = REPO_ROOT) {
  const output = runGit(
    ['ls-tree', '-r', '--name-only', ref, '--', repoPath],
    cwd,
  ).stdout.trim();
  if (!output) return [];
  return output.split(/\r?\n/).map((candidate) => normalizeRepoPath(candidate));
}

function loadRepositoryInstancesAtGitRef(ref, cwd = REPO_ROOT) {
  const requestFiles = gitListFiles(
    ref,
    'project/docs/governance/coordination-requests',
    cwd,
  ).filter(
    (file) =>
      isRequestInstancePath(file) &&
      !file.includes('/coordination-requests/_template/'),
  );
  const resultFiles = gitListFiles(
    ref,
    'project/docs/governance/coordination-results',
    cwd,
  ).filter(
    (file) =>
      isResultInstancePath(file) &&
      !file.includes('/coordination-results/_template/'),
  );
  const requests = requestFiles.map((file) => ({
    file,
    value: parseRequestMarkdown(gitShow(ref, file, cwd)),
  }));
  const results = resultFiles.map((file) => ({
    file,
    value: parseResultMarkdown(gitShow(ref, file, cwd)),
  }));
  return validateLoadedInstances(requests, results);
}

function escapeTable(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function generateRegisterContent(instances = loadRepositoryInstances()) {
  const resultByRequest = new Map(
    instances.results.map(({ value }) => [value.requestId, value]),
  );
  const rows = instances.requests
    .map(({ value: request }) => {
      const result = resultByRequest.get(request.requestId);
      return [
        request.requestId,
        request.requestFingerprint,
        request.baseMainSha,
        request.operation.type,
        request.operation.targetFile,
        result ? result.status : 'PENDING',
        result ? result.executionMergeSha : '_none_',
      ];
    })
    .sort((a, b) => a[0].localeCompare(b[0]));

  const lines = [
    '# Governance Writer Coordination Register',
    '',
    '<!-- GENERATED FILE: DO NOT EDIT MANUALLY -->',
    '',
    '```text',
    `Schema version         : ${SCHEMA_VERSION}`,
    `Effective-from main    : ${EFFECTIVE_FROM_MAIN_SHA}`,
    'Authority              : DERIVED / NON-AUTHORITATIVE',
    '```',
    '',
    '| Request ID | Request Fingerprint | Request Base | Operation | Target | Result | Execution Merge |',
    '|---|---|---|---|---|---|---|',
  ];
  if (rows.length === 0) {
    lines.push('| _none_ | _none_ | _none_ | _none_ | _none_ | _none_ | _none_ |');
  } else {
    for (const row of rows) {
      lines.push(`| ${row.map(escapeTable).join(' | ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function verifyRegister(registerPath = REGISTER_PATH, instances) {
  const expected = generateRegisterContent(instances);
  const actual = fs.readFileSync(registerPath, 'utf8').replace(/\r\n/g, '\n');
  if (actual !== expected) {
    reject('GENERATED_REGISTER_STALE', `${registerPath} is not byte-stable/current`);
  }
  return true;
}

function writeRegister(registerPath = REGISTER_PATH, instances) {
  const content = generateRegisterContent(instances);
  fs.writeFileSync(registerPath, content, 'utf8');
  return content;
}

function parseGitChanges(baseRef, headRef, cwd = REPO_ROOT) {
  const output = runGit(
    ['diff', '--name-status', '--find-renames', `${baseRef}...${headRef}`],
    cwd,
  ).stdout;
  if (!output.trim()) return [];
  return output
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const parts = line.split('\t');
      const status = parts[0];
      if (status.startsWith('R') || status.startsWith('C')) {
        return {
          status,
          oldPath: normalizeRepoPath(parts[1]),
          path: normalizeRepoPath(parts[2]),
        };
      }
      return { status, path: normalizeRepoPath(parts[1]) };
    });
}

function parseWorktreeChanges(cwd = REPO_ROOT) {
  const output = runGit(
    ['status', '--porcelain=v1', '--untracked-files=all'],
    cwd,
  ).stdout;
  if (!output.trim()) return [];
  return output
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => {
      const porcelainStatus = line.slice(0, 2);
      const rawPath = line.slice(3);
      if (rawPath.includes(' -> ')) {
        const [oldPath, newPath] = rawPath.split(' -> ');
        return {
          status: 'R',
          oldPath: normalizeRepoPath(oldPath.replace(/^"|"$/g, '')),
          path: normalizeRepoPath(newPath.replace(/^"|"$/g, '')),
        };
      }
      const status =
        porcelainStatus === '??'
          ? 'A'
          : porcelainStatus.includes('D')
            ? 'D'
            : porcelainStatus.includes('M')
              ? 'M'
              : porcelainStatus.includes('A')
                ? 'A'
                : porcelainStatus.trim();
      return {
        status,
        path: normalizeRepoPath(rawPath.replace(/^"|"$/g, '')),
      };
    });
}

function hasExactModifiedPathSet(changes, expectedPaths) {
  const paths = new Set(changes.map((change) => change.path));
  return (
    changes.length === expectedPaths.size &&
    paths.size === expectedPaths.size &&
    [...paths].every((candidate) => expectedPaths.has(candidate)) &&
    changes.every((change) => change.status === 'M' && !change.oldPath)
  );
}

function hasExactChangeSet(changes, expectedChanges) {
  const expectedByPath = new Map(
    expectedChanges.map((change) => [change.path, change.status]),
  );
  const actualPaths = new Set(changes.map((change) => change.path));
  return (
    changes.length === expectedByPath.size &&
    actualPaths.size === expectedByPath.size &&
    changes.every(
      (change) =>
        !change.oldPath && expectedByPath.get(change.path) === change.status,
    )
  );
}

function clientX1SemanticAuthorityPayload(
  base,
  bindingCommitSha,
  binding = CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01,
) {
  assertSha(base, 'clientX1.materializationBaseSha');
  assertSha(bindingCommitSha, 'clientX1.controlPlaneBindingSha');
  const target = binding.materializationPr;
  return {
    schemaVersion: 1,
    recordType: 'SEMANTIC_AUTHORITY',
    recordId: target.semanticAuthority.recordId,
    programId: binding.programId,
    taskId: binding.targetTaskId,
    executionGrantId: target.executionGrant.recordId,
    requestId: target.requestId,
    ownerDecision: binding.ownerDecision,
    canonicalAuthority: { ...binding.canonicalAuthority },
    authorizedSemantics: { ...binding.authorizedSemantics },
    executionTargets: [...target.executionTargets],
    materialization: {
      controlPlaneBaseSha: binding.bindingPr.baseSha,
      controlPlaneBindingSha: bindingCommitSha,
      baseSha: base,
      evidenceSha: binding.bindingPr.baseSha,
      headRef: target.headRef,
      targetPath: target.semanticAuthority.path,
      expectedHeadStatus: 'A',
      contentHashAlgorithm: 'SHA-256',
    },
    singleUse: binding.singleUse,
    staleReuse: 'PROHIBITED',
    productionActivation: binding.productionActivation,
    persistentFlagActivation: 'OWNER-GATED / NOT PERFORMED',
    standingAuthority: binding.standingAuthority,
    reusableAuthority: 'PROHIBITED',
  };
}

function buildClientX1SemanticAuthorityBootstrapContent(
  base,
  bindingCommitSha,
  binding = CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01,
) {
  const target = binding.materializationPr;
  const payload = clientX1SemanticAuthorityPayload(base, bindingCommitSha, binding);
  const payloadSha256 = sha256(canonicalize(payload));
  const marker = buildAuthorityMarker(target.semanticAuthority);
  return [
    '# CLIENT X1 R02 Task-Bound Semantic Authority',
    '',
    `${marker} **${target.semanticAuthority.recordId} — task-bound semantic authority**`,
    '',
    `payloadSha256 : ${payloadSha256}`,
    '',
    '<!-- GOV_COORD_CLIENT_X1_R02_SEMANTIC_AUTHORITY_JSON_BEGIN -->',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '<!-- GOV_COORD_CLIENT_X1_R02_SEMANTIC_AUTHORITY_JSON_END -->',
    '',
  ].join('\n');
}

function validateClientX1SemanticAuthorityBootstrapContent(
  content,
  base,
  bindingCommitSha,
  binding = CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01,
) {
  const target = binding.materializationPr;
  const expectedPayload = clientX1SemanticAuthorityPayload(
    base,
    bindingCommitSha,
    binding,
  );
  const payload = extractStructuredJson(
    content,
    'client_x1_r02_semantic_authority',
  );
  if (canonicalize(payload) !== canonicalize(expectedPayload)) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_BINDING_MISMATCH',
      'semantic-authority payload does not match the exact owner-ratified tuple',
    );
  }
  const expectedDigest = sha256(canonicalize(expectedPayload));
  if (countOccurrences(content, `payloadSha256 : ${expectedDigest}`) !== 1) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_CONTENT_HASH_MISMATCH',
      'semantic-authority payload hash is absent, duplicated, or mismatched',
    );
  }
  const marker = buildAuthorityMarker(target.semanticAuthority);
  const semanticRows = content
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        marker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1 || countOccurrences(content, marker) !== 1) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_MARKER_INVALID',
      'semantic-authority marker must identify exactly one canonical record',
    );
  }
  const expectedContent = buildClientX1SemanticAuthorityBootstrapContent(
    base,
    bindingCommitSha,
    binding,
  );
  if (content !== expectedContent) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_CONTENT_MISMATCH',
      'semantic-authority file is not byte-exact',
    );
  }
  return payload;
}

function findCanonicalClientX1SemanticAuthorityBootstrapCommit(
  base,
  cwd = REPO_ROOT,
  binding = CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01,
) {
  const guardPath = 'project/scripts/governance-coordination.cjs';
  const result = runGit(
    ['log', '--reverse', '--format=%H', '-S', binding.taskId, base, '--', guardPath],
    cwd,
    { allowFailure: true },
  );
  const candidates =
    result.status === 0
      ? result.stdout.trim().split(/\r?\n/).filter(Boolean)
      : [];
  if (candidates.length !== 1) {
    reject(
      candidates.length === 0
        ? 'CLIENT_X1_SA_BOOTSTRAP_PREDECESSOR_MISSING'
        : 'CLIENT_X1_SA_BOOTSTRAP_PREDECESSOR_AMBIGUOUS',
      'exactly one canonical control-plane binding introduction is required',
    );
  }
  const predecessor = candidates[0];
  if (!gitIsAncestor(predecessor, base, cwd)) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_PREDECESSOR_MISMATCH',
      'control-plane binding must be an ancestor of the materialization base',
    );
  }
  for (const { path: repoPath } of binding.bindingPr.changedPaths) {
    if (
      rootBootstrapGitBlobSha(predecessor, repoPath, cwd) !==
      rootBootstrapGitBlobSha(base, repoPath, cwd)
    ) {
      reject(
        'CLIENT_X1_SA_BOOTSTRAP_STALE',
        `control-plane binding changed before consumption: ${repoPath}`,
      );
    }
  }
  return predecessor;
}

function assertClientX1BootstrapIdentitiesAbsentAtRef(
  base,
  cwd = REPO_ROOT,
  binding = CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01,
) {
  const target = binding.materializationPr;
  for (const identity of [
    target.semanticAuthority.recordId,
    target.executionGrant.recordId,
    target.requestId,
  ]) {
    const result = runGit(
      ['grep', '-F', '-n', '-e', identity, base, '--', 'project/docs/governance'],
      cwd,
      { allowFailure: true },
    );
    if (result.status === 0) {
      reject(
        'CLIENT_X1_SA_BOOTSTRAP_IDENTITY_EXISTS',
        `${identity} already exists at the materialization base`,
      );
    }
    if (result.status !== 1) {
      reject(
        'CLIENT_X1_SA_BOOTSTRAP_IDENTITY_SCAN_FAILED',
        `canonical identity scan failed for ${identity}`,
      );
    }
  }
}

function validateClientX1SemanticAuthorityBootstrapControlPlaneScope(options) {
  const { base, headRef, changes, taskId, mode } = options;
  const binding =
    options.binding || CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01;
  const stage = binding.bindingPr;
  if (
    base !== stage.baseSha ||
    headRef !== stage.headRef ||
    taskId !== binding.taskId ||
    (mode && mode !== stage.mode) ||
    !hasExactChangeSet(changes, stage.changedPaths)
  ) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_CONTROL_PLANE_SCOPE_MISMATCH',
      'control-plane bootstrap requires the owner-pinned base, branch, task and M/M scope',
    );
  }
  if (
    binding.reusable !== false ||
    binding.singleUse !== true ||
    binding.productionActivation !== 'NOT_AUTHORIZED' ||
    binding.standingAuthority !== 'PROHIBITED'
  ) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_POLICY_INVALID',
      'bootstrap must remain single-use, non-production, and non-standing',
    );
  }
  return { mode: stage.mode, taskId: binding.taskId };
}

function validateClientX1SemanticAuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const binding =
    options.binding || CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01;
  const target = binding.materializationPr;
  if (
    headRef !== target.headRef ||
    taskId !== binding.targetTaskId ||
    (mode && mode !== target.mode) ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CLIENT_X1_SA_BOOTSTRAP_SCOPE_MISMATCH',
      'semantic-authority materialization requires its exact task, branch and A-only scope',
    );
  }
  if (
    target.semanticAuthority.path === target.executionGrant.path ||
    target.semanticAuthority.recordId === target.executionGrant.recordId
  ) {
    reject(
      'AUTHORITY_REFERENCE_COLLISION',
      'semantic authority and execution grant must remain distinct',
    );
  }
  const predecessor = findCanonicalClientX1SemanticAuthorityBootstrapCommit(
    base,
    cwd,
    binding,
  );
  const expectedContent = buildClientX1SemanticAuthorityBootstrapContent(
    base,
    predecessor,
    binding,
  );
  validateExactFileCreation({
    base,
    head,
    changes,
    cwd,
    operation: {
      type: 'EXACT_FILE_CREATION',
      targetFile: target.semanticAuthority.path,
      expectedResultSha256: sha256(expectedContent),
    },
  });
  assertClientX1BootstrapIdentitiesAbsentAtRef(base, cwd, binding);
  const content = gitShow(head, target.semanticAuthority.path, cwd);
  validateClientX1SemanticAuthorityBootstrapContent(
    content,
    base,
    predecessor,
    binding,
  );
  return { mode: target.mode, taskId: binding.targetTaskId };
}

function classifyPrChangeSet(changes, context = {}) {
  if (changes.length === 0) reject('EMPTY_PR_SCOPE', 'PR has no changes');

  for (const change of changes) {
    const paths = [change.path, change.oldPath].filter(Boolean);
    if (
      paths.some((candidate) => isRequestInstancePath(candidate)) &&
      change.status !== 'A'
    ) {
      reject('IMMUTABLE_REQUEST_MODIFIED', `${change.status} ${paths.join(' -> ')}`);
    }
    if (
      paths.some((candidate) => isResultInstancePath(candidate)) &&
      change.status !== 'A'
    ) {
      reject('IMMUTABLE_RESULT_MODIFIED', `${change.status} ${paths.join(' -> ')}`);
    }
  }

  const paths = new Set(changes.map((change) => change.path));
  if ((context.headRef || '').startsWith('codex/gov-atomic-')) {
    return require('./governance-atomic-publication.cjs').validateAtomicPublication({
      ...context, changes,
    });
  }
  if (
    context.base === REGISTER_TEST_FIXTURE_REPAIR_I01.baseSha &&
    context.headRef === REGISTER_TEST_FIXTURE_REPAIR_I01.headRef &&
    hasExactModifiedPathSet(changes, REGISTER_TEST_FIXTURE_REPAIR_I01_PATHS)
  ) {
    return { mode: REGISTER_TEST_FIXTURE_REPAIR_I01.mode };
  }

  if (
    context.base === AUTHORITY_LOCATOR_REPAIR_I01.baseSha &&
    context.headRef === AUTHORITY_LOCATOR_REPAIR_I01.headRef &&
    hasExactModifiedPathSet(changes, AUTHORITY_LOCATOR_REPAIR_I01_PATHS)
  ) {
    return { mode: AUTHORITY_LOCATOR_REPAIR_I01.mode };
  }

  if (
    context.base === EXECUTION_BASE_ANCESTRY_REPAIR_I01.baseSha &&
    context.headRef === EXECUTION_BASE_ANCESTRY_REPAIR_I01.headRef &&
    hasExactModifiedPathSet(changes, EXECUTION_BASE_ANCESTRY_REPAIR_I01_PATHS)
  ) {
    return { mode: EXECUTION_BASE_ANCESTRY_REPAIR_I01.mode };
  }

  if (
    context.base === NONCOORD_PR_CLASSIFIER_REPAIR_R01.baseSha &&
    context.headRef === NONCOORD_PR_CLASSIFIER_REPAIR_R01.headRef &&
    hasExactModifiedPathSet(changes, NONCOORD_PR_CLASSIFIER_REPAIR_R01_PATHS)
  ) {
    return { mode: NONCOORD_PR_CLASSIFIER_REPAIR_R01.mode };
  }

  const rootSaRecordScopingRepair =
    GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01;
  if (
    context.headRef === rootSaRecordScopingRepair.headRef ||
    (context.base === rootSaRecordScopingRepair.baseSha &&
      hasExactChangeSet(changes, rootSaRecordScopingRepair.changedPaths))
  ) {
    if (
      context.base !== rootSaRecordScopingRepair.baseSha ||
      context.headRef !== rootSaRecordScopingRepair.headRef ||
      !hasExactChangeSet(changes, rootSaRecordScopingRepair.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'root SA record-scoping repair requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: rootSaRecordScopingRepair.mode,
      taskId: rootSaRecordScopingRepair.taskId,
    };
  }

  const clientX1SemanticBootstrap =
    CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01;
  const clientX1BindingStage = clientX1SemanticBootstrap.bindingPr;
  const clientX1MaterializationStage =
    clientX1SemanticBootstrap.materializationPr;
  if (
    context.headRef === clientX1BindingStage.headRef ||
    (context.base === clientX1BindingStage.baseSha &&
      hasExactChangeSet(changes, clientX1BindingStage.changedPaths))
  ) {
    if (
      context.base !== clientX1BindingStage.baseSha ||
      context.headRef !== clientX1BindingStage.headRef ||
      !hasExactChangeSet(changes, clientX1BindingStage.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'CLIENT X1 semantic-authority bootstrap requires its exact base, branch and M/M scope',
      );
    }
    return {
      mode: clientX1BindingStage.mode,
      taskId: clientX1SemanticBootstrap.taskId,
    };
  }

  const clientX1SemanticPath =
    clientX1MaterializationStage.semanticAuthority.path;
  const touchesClientX1SemanticPath = changes.some(
    (change) =>
      change.path.toLowerCase() === clientX1SemanticPath.toLowerCase() ||
      (change.oldPath || '').toLowerCase() === clientX1SemanticPath.toLowerCase(),
  );
  if (
    context.headRef === clientX1MaterializationStage.headRef ||
    touchesClientX1SemanticPath
  ) {
    if (
      context.headRef !== clientX1MaterializationStage.headRef ||
      !hasExactChangeSet(changes, clientX1MaterializationStage.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'CLIENT X1 semantic-authority materialization requires its exact branch and A-only path',
      );
    }
    return {
      mode: clientX1MaterializationStage.mode,
      taskId: clientX1SemanticBootstrap.targetTaskId,
    };
  }

  if (
    context.base === ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.baseSha &&
    context.headRef === ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.headRef &&
    hasExactChangeSet(changes, ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.changedPaths)
  ) {
    return { mode: ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.mode };
  }

  if (
    context.base === ORCHESTRA_EXECUTION_MODEL_REVISION_R01.baseSha &&
    context.headRef === ORCHESTRA_EXECUTION_MODEL_REVISION_R01.headRef &&
    hasExactChangeSet(changes, ORCHESTRA_EXECUTION_MODEL_REVISION_R01.changedPaths)
  ) {
    return {
      mode: ORCHESTRA_EXECUTION_MODEL_REVISION_R01.mode,
      taskId: ORCHESTRA_EXECUTION_MODEL_REVISION_R01.taskId,
    };
  }
  if (
    context.headRef === ORCHESTRA_EXECUTION_MODEL_REVISION_R01.headRef ||
    hasExactChangeSet(changes, ORCHESTRA_EXECUTION_MODEL_REVISION_R01.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'Orkestra execution-model reconciliation requires its exact base, branch and four-file scope',
    );
  }

  const transitionBootstrap = MERGE_FLOW_TRANSITION_TERMINAL_BOOTSTRAP_R01;
  if (context.headRef === transitionBootstrap.headRef) {
    if (!hasExactChangeSet(changes, transitionBootstrap.changedPaths)) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'transition bootstrap branch requires its exact M/M/M scope',
      );
    }
    return { mode: transitionBootstrap.mode, taskId: transitionBootstrap.taskId };
  }

  const officeF01Stage1 =
    OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01;
  const officeF01ValidatorRepair =
    OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  if (
    [officeF01ValidatorRepair.headRef, officeF01ValidatorRepair.followupHeadRef].includes(
      context.headRef,
    ) &&
    officeF01ValidatorRepairBaseIsValid(context.base, context.cwd) &&
    hasExactChangeSet(changes, officeF01ValidatorRepair.changedPaths)
  ) {
    return {
      mode: officeF01ValidatorRepair.mode,
      taskId: officeF01ValidatorRepair.taskId,
    };
  }
  if (
    [officeF01ValidatorRepair.headRef, officeF01ValidatorRepair.followupHeadRef].includes(
      context.headRef,
    ) ||
    (context.base === officeF01ValidatorRepair.baseSha &&
      hasExactChangeSet(changes, officeF01ValidatorRepair.changedPaths))
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F01 Stage 2 validator reconciliation requires its exact base, branch and M/M/M scope',
    );
  }
  if (
    context.headRef === officeF01Stage1.stage2.headRef ||
    (context.headRef === officeF01Stage1.stage2.headRef &&
      hasExactChangeSet(changes, officeF01Stage1.stage2.changedPaths))
  ) {
    const stage2 = validateOfficeF01Stage2Tuple(changes, {
      headRef: context.headRef,
    });
    return { mode: stage2.mode, taskId: stage2.taskId };
  }
  if (
    context.headRef === officeF01Stage1.headRef ||
    (context.headRef === officeF01Stage1.headRef &&
      context.base === officeF01Stage1.baseSha &&
      hasExactChangeSet(changes, officeF01Stage1.changedPaths))
  ) {
    if (
      context.base !== officeF01Stage1.baseSha &&
      !rootStage1PublicationBaseIsValid(context.base, context.cwd, {
        bindingPr: officeF01Stage1,
      })
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE F01 Stage 1 binding requires the fresh canonical base or an unchanged protected-path descendant',
      );
    }
    if (context.headRef !== officeF01Stage1.headRef) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE F01 Stage 1 binding requires its exact branch',
      );
    }
    if (!hasExactChangeSet(changes, officeF01Stage1.changedPaths)) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE F01 Stage 1 binding requires the exact M/M/M scope',
      );
    }
    return { mode: officeF01Stage1.mode, taskId: officeF01Stage1.taskId };
  }

  if (
    context.base === GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02.baseSha &&
    context.headRef === GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02.headRef &&
    hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH02_RECOVERY_PATHS)
  ) {
    return {
      mode: GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02.mode,
      taskId: GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02.taskId,
    };
  }

  if (
    context.base === GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01.baseSha &&
    context.headRef === GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01.headRef &&
    hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH03_BINDING_PATHS)
  ) {
    return {
      mode: GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01.mode,
      taskId: GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01.taskId,
    };
  }

  if (
    context.base === GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01.baseSha &&
    context.headRef === GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01.headRef &&
    hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH05_GH06_CUTOVER_PATHS)
  ) {
    return {
      mode: GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01.mode,
      taskId: GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01.taskId,
    };
  }

  if (
    context.base === GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01.baseSha &&
    context.headRef === GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01.headRef &&
    hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH08_SEPARATION_PATHS)
  ) {
    return {
      mode: GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01.mode,
      taskId: GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01.taskId,
    };
  }

  if (
    context.base === RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.baseSha &&
    context.headRef === RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.headRef &&
    hasExactChangeSet(changes, RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.changedPaths)
  ) {
    return {
      mode: RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.mode,
      taskId: RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.taskId,
    };
  }

  if (
    context.base === OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.baseSha &&
    context.headRef === OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.headRef &&
    hasExactChangeSet(changes, OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.changedPaths)
  ) {
    return {
      mode: OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.mode,
      taskId: OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.taskId,
    };
  }

  const gh02Binding = GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01;
  const rcvColBinding =
    RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const hcr08Binding =
    RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const uyapM01Binding =
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01;
  const uyapStructuredEmissionBinding =
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01;
  const uyapSerializerBypassHardeningBinding =
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01;
  const uyapFinalCiEligibilityBinding =
    UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01;
  const pb01Binding =
    RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const pb01ClosureBinding =
    RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  const kc01AuthorityBinding =
    RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const tr01AuthorityBinding =
    RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const kc01Tr01OwnershipAuthorityBinding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const kc01Tr01OwnershipReconciliationBinding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01;
  const kc01ClosureBinding =
    RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  const rootAuthorityBootstrap =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const officeAuthorityBootstrap =
    OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01;
  const legalBasisContentBootstrap =
    RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const legalBasisContentFreshRebinding =
    RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02;
  const nafakaTerminalBinding =
    RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01;
  const rootStage2ValidatorReconciliation =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  const rootStage1 = rootAuthorityBootstrap.bindingPr;
  const rootStage2 = rootAuthorityBootstrap.targetPr;
  const officeStage1 = officeAuthorityBootstrap.bindingPr;
  const officeStage2 = officeAuthorityBootstrap.targetPr;
  const legalBasisContentStage1 = legalBasisContentBootstrap.bindingPr;
  const legalBasisContentStage1R02 = legalBasisContentFreshRebinding.bindingPr;
  const legalBasisContentStage2 = legalBasisContentFreshRebinding.targetPr;
  const nafakaTerminalBindingPr = nafakaTerminalBinding.bindingPr;
  const nafakaTerminalTargetPr = nafakaTerminalBinding.targetPr;
  const nafakaTerminalCloseoutPr = nafakaTerminalBinding.closeoutPr;

  if (
    context.headRef === nafakaTerminalBindingPr.headRef ||
    (context.base === nafakaTerminalBindingPr.baseSha &&
      hasExactChangeSet(changes, nafakaTerminalBindingPr.changedPaths))
  ) {
    if (
      context.base !== nafakaTerminalBindingPr.baseSha ||
      context.headRef !== nafakaTerminalBindingPr.headRef ||
      !hasExactChangeSet(changes, nafakaTerminalBindingPr.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'Nafaka terminal reconciliation binding requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: nafakaTerminalBindingPr.mode,
      taskId: nafakaTerminalBinding.taskId,
    };
  }

  const officeCap09aConsumerBinding =
    OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01;
  const officeCap09aConsumerBindingPr = officeCap09aConsumerBinding.bindingPr;
  const officeCap09aConsumerTargetPr = officeCap09aConsumerBinding.targetPr;

  if (
    context.headRef === officeCap09aConsumerBindingPr.headRef ||
    (context.base === officeCap09aConsumerBindingPr.baseSha &&
      hasExactChangeSet(changes, officeCap09aConsumerBindingPr.changedPaths))
  ) {
    if (
      context.base !== officeCap09aConsumerBindingPr.baseSha ||
      context.headRef !== officeCap09aConsumerBindingPr.headRef ||
      !hasExactChangeSet(changes, officeCap09aConsumerBindingPr.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE CAP-09A consumer governance materialization binding requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: officeCap09aConsumerBindingPr.mode,
      taskId: officeCap09aConsumerBinding.taskId,
    };
  }

  if (context.headRef === officeCap09aConsumerTargetPr.headRef) {
    if (!hasExactChangeSet(changes, officeCap09aConsumerTargetPr.changedPaths)) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE CAP-09A consumer governance materialization requires its exact M/M/A scope',
      );
    }
    return {
      mode: officeCap09aConsumerTargetPr.mode,
      taskId: officeCap09aConsumerTargetPr.taskId,
    };
  }

  const officeCap09aConsumerTerminalCloseoutBinding =
    OFFICE_CAP09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01;
  const officeCap09aConsumerTerminalCloseoutBindingPr =
    officeCap09aConsumerTerminalCloseoutBinding.bindingPr;
  const officeCap09aConsumerTerminalCloseoutPr =
    officeCap09aConsumerTerminalCloseoutBinding.closeoutPr;

  if (
    context.headRef === officeCap09aConsumerTerminalCloseoutBindingPr.headRef ||
    (context.base === officeCap09aConsumerTerminalCloseoutBindingPr.baseSha &&
      hasExactChangeSet(
        changes,
        officeCap09aConsumerTerminalCloseoutBindingPr.changedPaths,
      ))
  ) {
    if (
      context.base !== officeCap09aConsumerTerminalCloseoutBindingPr.baseSha ||
      context.headRef !== officeCap09aConsumerTerminalCloseoutBindingPr.headRef ||
      !hasExactChangeSet(
        changes,
        officeCap09aConsumerTerminalCloseoutBindingPr.changedPaths,
      )
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE CAP-09A consumer terminal closeout binding requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: officeCap09aConsumerTerminalCloseoutBindingPr.mode,
      taskId: officeCap09aConsumerTerminalCloseoutBinding.taskId,
    };
  }

  if (context.headRef === officeCap09aConsumerTerminalCloseoutPr.headRef) {
    if (
      !hasExactChangeSet(
        changes,
        officeCap09aConsumerTerminalCloseoutPr.changedPaths,
      )
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE CAP-09A consumer terminal closeout requires the exact single-file M scope',
      );
    }
    return {
      mode: officeCap09aConsumerTerminalCloseoutPr.mode,
      taskId: officeCap09aConsumerTerminalCloseoutPr.taskId,
    };
  }

  const officeCap09aWhitespaceRepairBinding =
    OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01;
  const officeCap09aWhitespaceRepairBindingPr =
    officeCap09aWhitespaceRepairBinding.bindingPr;
  const officeCap09aWhitespaceRepairTargetPr =
    officeCap09aWhitespaceRepairBinding.targetPr;

  if (
    context.headRef === officeCap09aWhitespaceRepairBindingPr.headRef ||
    (context.base === officeCap09aWhitespaceRepairBindingPr.baseSha &&
      hasExactChangeSet(changes, officeCap09aWhitespaceRepairBindingPr.changedPaths))
  ) {
    if (
      context.base !== officeCap09aWhitespaceRepairBindingPr.baseSha ||
      context.headRef !== officeCap09aWhitespaceRepairBindingPr.headRef ||
      !hasExactChangeSet(changes, officeCap09aWhitespaceRepairBindingPr.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE CAP-09A consumer validator whitespace repair binding requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: officeCap09aWhitespaceRepairBindingPr.mode,
      taskId: officeCap09aWhitespaceRepairBinding.taskId,
    };
  }

  if (context.headRef === officeCap09aWhitespaceRepairTargetPr.headRef) {
    if (!hasExactChangeSet(changes, officeCap09aWhitespaceRepairTargetPr.changedPaths)) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE CAP-09A consumer validator whitespace repair requires its exact M/M scope',
      );
    }
    return {
      mode: officeCap09aWhitespaceRepairTargetPr.mode,
      taskId: officeCap09aWhitespaceRepairTargetPr.taskId,
    };
  }

  const officeF03F04Binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const officeF03F04BindingPr = officeF03F04Binding.bindingPr;
  const officeF03AuthorityPr = officeF03F04Binding.f03AuthorityPr;
  const officeF03ImplementationPr = officeF03F04Binding.f03ImplementationPr;
  const officeF04ReconciliationPr = officeF03F04Binding.f04ReconciliationPr;

  if (
    context.headRef === officeF03F04BindingPr.headRef ||
    (context.base === officeF03F04BindingPr.baseSha &&
      hasExactChangeSet(changes, officeF03F04BindingPr.changedPaths))
  ) {
    if (
      context.base !== officeF03F04BindingPr.baseSha ||
      context.headRef !== officeF03F04BindingPr.headRef ||
      !hasExactChangeSet(changes, officeF03F04BindingPr.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE F03/F04 authority binding requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: officeF03F04BindingPr.mode,
      taskId: officeF03F04Binding.taskId,
    };
  }

  for (const target of [
    officeF03AuthorityPr,
    officeF03ImplementationPr,
    officeF04ReconciliationPr,
  ]) {
    if (context.headRef === target.headRef) {
      if (!hasExactChangeSet(changes, target.changedPaths)) {
        reject(
          'CONTROL_PLANE_SCOPE_FORBIDDEN',
          `${target.taskId} requires its exact path-status scope`,
        );
      }
      return { mode: target.mode, taskId: target.taskId };
    }
  }

  if (
    [
      officeF03F04BindingPr,
      officeF03AuthorityPr,
      officeF03ImplementationPr,
      officeF04ReconciliationPr,
    ].some(
      (target) =>
        context.headRef &&
        context.headRef !== target.headRef &&
        context.headRef.startsWith(target.headRef),
    )
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F03/F04 authority chain rejects prefix-like or wildcard branch transfer',
    );
  }

  const officeF07Binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  const officeF07BindingPr = officeF07Binding.bindingPr;
  const officeF07AuthorityPr = officeF07Binding.authorityPr;
  const officeF07ClosurePr = officeF07Binding.closurePr;

  if (
    context.headRef === officeF07BindingPr.headRef ||
    (context.base === officeF07BindingPr.baseSha &&
      hasExactChangeSet(changes, officeF07BindingPr.changedPaths))
  ) {
    if (
      context.base !== officeF07BindingPr.baseSha ||
      context.headRef !== officeF07BindingPr.headRef ||
      !hasExactChangeSet(changes, officeF07BindingPr.changedPaths)
    ) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'OFFICE F07 orphan disposition binding requires its exact base, branch and M/M/M scope',
      );
    }
    return {
      mode: officeF07BindingPr.mode,
      taskId: officeF07Binding.taskId,
    };
  }

  for (const target of [officeF07AuthorityPr, officeF07ClosurePr]) {
    if (context.headRef === target.headRef) {
      if (!hasExactChangeSet(changes, target.changedPaths)) {
        reject(
          'CONTROL_PLANE_SCOPE_FORBIDDEN',
          `${target.taskId} requires its exact path-status scope`,
        );
      }
      return { mode: target.mode, taskId: target.taskId };
    }
  }

  if (
    [officeF07BindingPr, officeF07AuthorityPr, officeF07ClosurePr].some(
      (target) =>
        context.headRef &&
        context.headRef !== target.headRef &&
        context.headRef.startsWith(target.headRef),
    )
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F07 orphan disposition chain rejects prefix-like or wildcard branch transfer',
    );
  }

  if (context.headRef === nafakaTerminalTargetPr.headRef) {
    if (!hasExactChangeSet(changes, nafakaTerminalTargetPr.changedPaths)) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'Nafaka terminal reconciliation requires its exact docs-only M/M/M/M/A scope',
      );
    }
    return {
      mode: nafakaTerminalTargetPr.mode,
      taskId: nafakaTerminalTargetPr.taskId,
    };
  }

  if (context.headRef === nafakaTerminalCloseoutPr.headRef) {
    if (!hasExactChangeSet(changes, nafakaTerminalCloseoutPr.changedPaths)) {
      reject(
        'CONTROL_PLANE_SCOPE_FORBIDDEN',
        'Nafaka terminal reconciliation closeout requires its exact single-file EG scope',
      );
    }
    return {
      mode: nafakaTerminalCloseoutPr.mode,
      taskId: nafakaTerminalCloseoutPr.taskId,
    };
  }

  if (
    context.base === rootStage2ValidatorReconciliation.baseSha &&
    context.headRef === rootStage2ValidatorReconciliation.headRef &&
    hasExactChangeSet(changes, rootStage2ValidatorReconciliation.changedPaths)
  ) {
    return {
      mode: rootStage2ValidatorReconciliation.mode,
      taskId: rootStage2ValidatorReconciliation.taskId,
    };
  }
  if (context.headRef === rootStage2ValidatorReconciliation.headRef) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'Stage 2 validator reconciliation requires its owner-pinned base and exact M/M/M/A scope',
    );
  }

  if (
    rootStage1PublicationBaseIsValid(
      context.base,
      context.cwd,
      officeAuthorityBootstrap,
    ) &&
    context.headRef === officeStage1.headRef &&
    hasExactChangeSet(changes, officeStage1.changedPaths)
  ) {
    return { mode: officeStage1.mode, taskId: officeStage1.taskId };
  }
  if (context.headRef === officeStage1.headRef) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE authority-bootstrap binding requires its exact base and M/M/M scope',
    );
  }

  if (
    context.headRef === officeStage2.headRef &&
    hasExactChangeSet(changes, officeStage2.changedPaths)
  ) {
    return { mode: officeStage2.mode, taskId: officeStage2.taskId };
  }
  if (
    context.headRef === officeStage2.headRef ||
    hasExactChangeSet(changes, officeStage2.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE authority materialization R02 requires its exact branch and M/A scope',
    );
  }

  if (
    context.headRef === legalBasisContentStage1R02.headRef ||
    (context.base === legalBasisContentStage1R02.baseSha &&
      hasExactChangeSet(changes, legalBasisContentStage1R02.changedPaths))
  ) {
    if (context.headRef !== legalBasisContentStage1R02.headRef) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_BRANCH_MISMATCH',
        'Legal Basis content-ratification fresh Stage 1 R02 requires its exact branch',
      );
    }
    if (context.base !== legalBasisContentStage1R02.baseSha) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_BASE_MISMATCH',
        'Legal Basis content-ratification fresh Stage 1 R02 requires its captured exact base',
      );
    }
    if (!hasExactChangeSet(changes, legalBasisContentStage1R02.changedPaths)) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_SCOPE_MISMATCH',
        'Legal Basis content-ratification fresh Stage 1 R02 requires the exact M/M/M scope',
      );
    }
    return {
      mode: legalBasisContentStage1R02.mode,
      taskId: legalBasisContentStage1R02.taskId,
    };
  }

  if (
    context.headRef === legalBasisContentStage1.headRef ||
    (context.base === legalBasisContentStage1.baseSha &&
      hasExactChangeSet(changes, legalBasisContentStage1.changedPaths))
  ) {
    if (context.headRef !== legalBasisContentStage1.headRef) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_BRANCH_MISMATCH',
        'Legal Basis content-ratification Stage 1 requires its exact branch',
      );
    }
    if (context.base !== legalBasisContentStage1.baseSha) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_BASE_MISMATCH',
        'Legal Basis content-ratification Stage 1 requires its owner-pinned exact base',
      );
    }
    if (!hasExactChangeSet(changes, legalBasisContentStage1.changedPaths)) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_SCOPE_MISMATCH',
        'Legal Basis content-ratification Stage 1 requires the exact M/M/M scope',
      );
    }
    return {
      mode: legalBasisContentStage1.mode,
      taskId: legalBasisContentStage1.taskId,
    };
  }

  if (
    context.headRef === legalBasisContentStage2.headRef ||
    hasExactChangeSet(changes, legalBasisContentStage2.changedPaths)
  ) {
    if (context.headRef !== legalBasisContentStage2.headRef) {
      reject(
        'ROOT_BOOTSTRAP_STAGE2_BRANCH_MISMATCH',
        'Legal Basis content-ratification Stage 2 requires its exact branch',
      );
    }
    if (!hasExactChangeSet(changes, legalBasisContentStage2.changedPaths)) {
      reject(
        'ROOT_BOOTSTRAP_STAGE2_SCOPE_MISMATCH',
        'Legal Basis content-ratification Stage 2 requires the exact M/A scope',
      );
    }
    return {
      mode: legalBasisContentStage2.mode,
      taskId: legalBasisContentStage2.taskId,
    };
  }

  if (
    context.headRef === rootStage1.headRef ||
    (rootStage1PublicationBaseIsValid(context.base, context.cwd) &&
      hasExactChangeSet(changes, rootStage1.changedPaths))
  ) {
    if (context.headRef !== rootStage1.headRef) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_BRANCH_MISMATCH',
        'root-authority bootstrap Stage 1 requires its exact branch',
      );
    }
    if (!rootStage1PublicationBaseIsValid(context.base, context.cwd)) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_BASE_MISMATCH',
        'root-authority bootstrap Stage 1 requires its owner-pinned base',
      );
    }
    if (!hasExactChangeSet(changes, rootStage1.changedPaths)) {
      reject(
        'ROOT_BOOTSTRAP_STAGE1_SCOPE_MISMATCH',
        'root-authority bootstrap Stage 1 requires the exact M/M/M scope',
      );
    }
    return { mode: rootStage1.mode, taskId: rootStage1.taskId };
  }

  if (
    context.headRef === rootStage2.headRef ||
    hasExactChangeSet(changes, rootStage2.changedPaths)
  ) {
    if (context.headRef !== rootStage2.headRef) {
      reject(
        'ROOT_BOOTSTRAP_STAGE2_BRANCH_MISMATCH',
        'root-authority bootstrap Stage 2 requires its exact branch',
      );
    }
    if (!hasExactChangeSet(changes, rootStage2.changedPaths)) {
      reject(
        'ROOT_BOOTSTRAP_STAGE2_SCOPE_MISMATCH',
        'root-authority bootstrap Stage 2 requires the exact M/A scope',
      );
    }
    return { mode: rootStage2.mode, taskId: rootStage2.taskId };
  }

  if (
    context.base === rcvColBinding.bindingPr.baseSha &&
    context.headRef === rcvColBinding.bindingPr.headRef &&
    hasExactChangeSet(changes, rcvColBinding.bindingPr.changedPaths)
  ) {
    return {
      mode: rcvColBinding.bindingPr.mode,
      taskId: rcvColBinding.taskId,
    };
  }

  if (
    context.headRef === rcvColBinding.targetPr.headRef &&
    hasExactChangeSet(changes, rcvColBinding.targetPr.changedPaths)
  ) {
    return {
      mode: rcvColBinding.targetPr.mode,
      taskId: rcvColBinding.targetPr.taskId,
    };
  }

  if (
    context.base === hcr08Binding.bindingPr.baseSha &&
    context.headRef === hcr08Binding.bindingPr.headRef &&
    hasExactChangeSet(changes, hcr08Binding.bindingPr.changedPaths)
  ) {
    return {
      mode: hcr08Binding.bindingPr.mode,
      taskId: hcr08Binding.taskId,
    };
  }

  if (
    context.headRef === hcr08Binding.targetPr.headRef &&
    hasExactChangeSet(changes, hcr08Binding.targetPr.changedPaths)
  ) {
    return {
      mode: hcr08Binding.targetPr.mode,
      taskId: hcr08Binding.targetPr.taskId,
    };
  }

  if (
    context.base === uyapM01Binding.closeoutBindingPr.baseSha &&
    context.headRef === uyapM01Binding.closeoutBindingPr.headRef &&
    hasExactChangeSet(changes, uyapM01Binding.closeoutBindingPr.changedPaths)
  ) {
    return {
      mode: uyapM01Binding.closeoutBindingPr.mode,
      taskId: uyapM01Binding.closeoutBindingPr.taskId,
    };
  }

  if (
    context.base === uyapM01Binding.bindingPr.baseSha &&
    context.headRef === uyapM01Binding.bindingPr.headRef &&
    hasExactChangeSet(changes, uyapM01Binding.bindingPr.changedPaths)
  ) {
    return {
      mode: uyapM01Binding.bindingPr.mode,
      taskId: uyapM01Binding.taskId,
    };
  }

  if (
    context.headRef === uyapM01Binding.targetPr.headRef &&
    hasExactChangeSet(changes, uyapM01Binding.targetPr.changedPaths)
  ) {
    return {
      mode: uyapM01Binding.targetPr.mode,
      taskId: uyapM01Binding.targetPr.taskId,
    };
  }

  if (
    context.headRef === uyapM01Binding.closeoutPr.headRef &&
    hasExactChangeSet(changes, uyapM01Binding.closeoutPr.changedPaths)
  ) {
    return {
      mode: uyapM01Binding.closeoutPr.mode,
      taskId: uyapM01Binding.closeoutPr.taskId,
    };
  }

  if (
    context.headRef === uyapM01Binding.bindingPr.headRef ||
    context.headRef === uyapM01Binding.targetPr.headRef ||
    context.headRef === uyapM01Binding.closeoutBindingPr.headRef ||
    context.headRef === uyapM01Binding.closeoutPr.headRef
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP-M01 authority binding requires its exact branch, base and bounded change set',
    );
  }

  if (
    context.base === uyapStructuredEmissionBinding.bindingPr.baseSha &&
    context.headRef === uyapStructuredEmissionBinding.bindingPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapStructuredEmissionBinding.bindingPr.changedPaths,
    )
  ) {
    return {
      mode: uyapStructuredEmissionBinding.bindingPr.mode,
      taskId: uyapStructuredEmissionBinding.taskId,
    };
  }

  if (
    context.headRef === uyapStructuredEmissionBinding.targetPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapStructuredEmissionBinding.targetPr.changedPaths,
    )
  ) {
    return {
      mode: uyapStructuredEmissionBinding.targetPr.mode,
      taskId: uyapStructuredEmissionBinding.targetPr.taskId,
    };
  }

  if (
    context.base ===
      uyapStructuredEmissionBinding.closeoutBindingPr.baseSha &&
    context.headRef ===
      uyapStructuredEmissionBinding.closeoutBindingPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapStructuredEmissionBinding.closeoutBindingPr.changedPaths,
    )
  ) {
    return {
      mode: uyapStructuredEmissionBinding.closeoutBindingPr.mode,
      taskId: uyapStructuredEmissionBinding.closeoutBindingPr.taskId,
    };
  }

  if (
    context.headRef === uyapStructuredEmissionBinding.closeoutPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapStructuredEmissionBinding.closeoutPr.changedPaths,
    )
  ) {
    return {
      mode: uyapStructuredEmissionBinding.closeoutPr.mode,
      taskId: uyapStructuredEmissionBinding.closeoutPr.taskId,
    };
  }

  if (
    context.headRef === uyapStructuredEmissionBinding.bindingPr.headRef ||
    context.headRef === uyapStructuredEmissionBinding.targetPr.headRef ||
    context.headRef ===
      uyapStructuredEmissionBinding.closeoutBindingPr.headRef ||
    context.headRef === uyapStructuredEmissionBinding.closeoutPr.headRef
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP structured-emission authority binding requires its exact branch, base and bounded change set',
    );
  }

  if (
    context.base === uyapSerializerBypassHardeningBinding.bindingPr.baseSha &&
    context.headRef === uyapSerializerBypassHardeningBinding.bindingPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapSerializerBypassHardeningBinding.bindingPr.changedPaths,
    )
  ) {
    return {
      mode: uyapSerializerBypassHardeningBinding.bindingPr.mode,
      taskId: uyapSerializerBypassHardeningBinding.taskId,
    };
  }

  if (
    context.headRef === uyapSerializerBypassHardeningBinding.targetPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapSerializerBypassHardeningBinding.targetPr.changedPaths,
    )
  ) {
    return {
      mode: uyapSerializerBypassHardeningBinding.targetPr.mode,
      taskId: uyapSerializerBypassHardeningBinding.targetPr.taskId,
    };
  }

  if (
    context.base ===
      uyapSerializerBypassHardeningBinding.closeoutBindingPr.baseSha &&
    context.headRef ===
      uyapSerializerBypassHardeningBinding.closeoutBindingPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapSerializerBypassHardeningBinding.closeoutBindingPr.changedPaths,
    )
  ) {
    return {
      mode: uyapSerializerBypassHardeningBinding.closeoutBindingPr.mode,
      taskId: uyapSerializerBypassHardeningBinding.closeoutBindingPr.taskId,
    };
  }

  if (
    context.headRef === uyapSerializerBypassHardeningBinding.closeoutPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapSerializerBypassHardeningBinding.closeoutPr.changedPaths,
    )
  ) {
    return {
      mode: uyapSerializerBypassHardeningBinding.closeoutPr.mode,
      taskId: uyapSerializerBypassHardeningBinding.closeoutPr.taskId,
    };
  }

  if (
    context.headRef === uyapSerializerBypassHardeningBinding.bindingPr.headRef ||
    context.headRef === uyapSerializerBypassHardeningBinding.targetPr.headRef ||
    context.headRef ===
      uyapSerializerBypassHardeningBinding.closeoutBindingPr.headRef ||
    context.headRef === uyapSerializerBypassHardeningBinding.closeoutPr.headRef
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP serializer-bypass hardening authority binding requires its exact branch, base and bounded change set',
    );
  }

  if (
    context.base === uyapFinalCiEligibilityBinding.bindingPr.baseSha &&
    context.headRef === uyapFinalCiEligibilityBinding.bindingPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapFinalCiEligibilityBinding.bindingPr.changedPaths,
    )
  ) {
    return {
      mode: uyapFinalCiEligibilityBinding.bindingPr.mode,
      taskId: uyapFinalCiEligibilityBinding.taskId,
    };
  }

  if (
    context.headRef === uyapFinalCiEligibilityBinding.targetPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapFinalCiEligibilityBinding.targetPr.changedPaths,
    )
  ) {
    return {
      mode: uyapFinalCiEligibilityBinding.targetPr.mode,
      taskId: uyapFinalCiEligibilityBinding.targetPr.taskId,
    };
  }

  if (
    context.base ===
      uyapFinalCiEligibilityBinding.closeoutBindingPr.baseSha &&
    context.headRef ===
      uyapFinalCiEligibilityBinding.closeoutBindingPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapFinalCiEligibilityBinding.closeoutBindingPr.changedPaths,
    )
  ) {
    return {
      mode: uyapFinalCiEligibilityBinding.closeoutBindingPr.mode,
      taskId: uyapFinalCiEligibilityBinding.closeoutBindingPr.taskId,
    };
  }

  if (
    context.headRef === uyapFinalCiEligibilityBinding.closeoutPr.headRef &&
    hasExactChangeSet(
      changes,
      uyapFinalCiEligibilityBinding.closeoutPr.changedPaths,
    )
  ) {
    return {
      mode: uyapFinalCiEligibilityBinding.closeoutPr.mode,
      taskId: uyapFinalCiEligibilityBinding.closeoutPr.taskId,
    };
  }

  if (
    context.headRef === uyapFinalCiEligibilityBinding.bindingPr.headRef ||
    context.headRef === uyapFinalCiEligibilityBinding.targetPr.headRef ||
    context.headRef ===
      uyapFinalCiEligibilityBinding.closeoutBindingPr.headRef ||
    context.headRef === uyapFinalCiEligibilityBinding.closeoutPr.headRef
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP final-CI eligibility authority binding requires its exact branch, base and bounded change set',
    );
  }

  if (
    context.base === pb01Binding.bindingPr.baseSha &&
    context.headRef === pb01Binding.bindingPr.headRef &&
    hasExactChangeSet(changes, pb01Binding.bindingPr.changedPaths)
  ) {
    return {
      mode: pb01Binding.bindingPr.mode,
      taskId: pb01Binding.taskId,
    };
  }

  if (
    context.headRef === pb01Binding.targetPr.headRef &&
    hasExactChangeSet(changes, pb01Binding.targetPr.changedPaths)
  ) {
    return {
      mode: pb01Binding.targetPr.mode,
      taskId: pb01Binding.targetPr.taskId,
    };
  }

  if (
    context.base === kc01AuthorityBinding.bindingPr.baseSha &&
    context.headRef === kc01AuthorityBinding.bindingPr.headRef &&
    hasExactChangeSet(changes, kc01AuthorityBinding.bindingPr.changedPaths)
  ) {
    return {
      mode: kc01AuthorityBinding.bindingPr.mode,
      taskId: kc01AuthorityBinding.taskId,
    };
  }

  if (
    context.headRef === kc01AuthorityBinding.targetPr.headRef &&
    hasExactChangeSet(changes, kc01AuthorityBinding.targetPr.changedPaths)
  ) {
    return {
      mode: kc01AuthorityBinding.targetPr.mode,
      taskId: kc01AuthorityBinding.targetPr.taskId,
    };
  }

  if (
    context.base === tr01AuthorityBinding.bindingPr.baseSha &&
    context.headRef === tr01AuthorityBinding.bindingPr.headRef &&
    hasExactChangeSet(changes, tr01AuthorityBinding.bindingPr.changedPaths)
  ) {
    return {
      mode: tr01AuthorityBinding.bindingPr.mode,
      taskId: tr01AuthorityBinding.taskId,
    };
  }

  if (
    context.headRef === tr01AuthorityBinding.targetPr.headRef &&
    hasExactChangeSet(changes, tr01AuthorityBinding.targetPr.changedPaths)
  ) {
    return {
      mode: tr01AuthorityBinding.targetPr.mode,
      taskId: tr01AuthorityBinding.targetPr.taskId,
    };
  }

  if (
    context.base === kc01Tr01OwnershipAuthorityBinding.bindingPr.baseSha &&
    context.headRef === kc01Tr01OwnershipAuthorityBinding.bindingPr.headRef &&
    hasExactChangeSet(
      changes,
      kc01Tr01OwnershipAuthorityBinding.bindingPr.changedPaths,
    )
  ) {
    return {
      mode: kc01Tr01OwnershipAuthorityBinding.bindingPr.mode,
      taskId: kc01Tr01OwnershipAuthorityBinding.taskId,
    };
  }

  if (
    context.headRef === kc01Tr01OwnershipAuthorityBinding.targetPr.headRef &&
    hasExactChangeSet(
      changes,
      kc01Tr01OwnershipAuthorityBinding.targetPr.changedPaths,
    )
  ) {
    return {
      mode: kc01Tr01OwnershipAuthorityBinding.targetPr.mode,
      taskId: kc01Tr01OwnershipAuthorityBinding.targetPr.taskId,
    };
  }

  if (
    context.base === kc01Tr01OwnershipReconciliationBinding.bindingPr.baseSha &&
    context.headRef === kc01Tr01OwnershipReconciliationBinding.bindingPr.headRef &&
    hasExactChangeSet(
      changes,
      kc01Tr01OwnershipReconciliationBinding.bindingPr.changedPaths,
    )
  ) {
    return {
      mode: kc01Tr01OwnershipReconciliationBinding.bindingPr.mode,
      taskId: kc01Tr01OwnershipReconciliationBinding.taskId,
    };
  }

  if (
    context.headRef === kc01Tr01OwnershipReconciliationBinding.targetPr.headRef &&
    hasExactChangeSet(
      changes,
      kc01Tr01OwnershipReconciliationBinding.targetPr.changedPaths,
    )
  ) {
    return {
      mode: kc01Tr01OwnershipReconciliationBinding.targetPr.mode,
      taskId: kc01Tr01OwnershipReconciliationBinding.targetPr.taskId,
    };
  }

  if (context.headRef === kc01Tr01OwnershipReconciliationBinding.targetPr.headRef) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01/TR01 ownership reconciliation target branch requires the exact four-file scope',
    );
  }

  if (
    context.base === kc01ClosureBinding.bindingPr.baseSha &&
    context.headRef === kc01ClosureBinding.bindingPr.headRef &&
    hasExactChangeSet(changes, kc01ClosureBinding.bindingPr.changedPaths)
  ) {
    return {
      mode: kc01ClosureBinding.bindingPr.mode,
      taskId: kc01ClosureBinding.taskId,
    };
  }

  if (
    context.headRef === kc01ClosureBinding.targetPr.headRef &&
    hasExactChangeSet(changes, kc01ClosureBinding.targetPr.changedPaths)
  ) {
    return {
      mode: kc01ClosureBinding.targetPr.mode,
      taskId: kc01ClosureBinding.targetPr.taskId,
    };
  }

  if (context.headRef === kc01ClosureBinding.targetPr.headRef) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01 formal-closure target branch requires the exact four-file scope',
    );
  }

  if (
    hasExactChangeSet(changes, kc01ClosureBinding.targetPr.changedPaths) &&
    context.headRef !== pb01ClosureBinding.targetPr.headRef
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01 formal-closure paths require the exact target branch binding',
    );
  }

  if (
    context.base === pb01ClosureBinding.bindingPr.baseSha &&
    context.headRef === pb01ClosureBinding.bindingPr.headRef &&
    hasExactChangeSet(changes, pb01ClosureBinding.bindingPr.changedPaths)
  ) {
    return {
      mode: pb01ClosureBinding.bindingPr.mode,
      taskId: pb01ClosureBinding.taskId,
    };
  }

  if (
    context.headRef === pb01ClosureBinding.targetPr.headRef &&
    hasExactChangeSet(changes, pb01ClosureBinding.targetPr.changedPaths)
  ) {
    return {
      mode: pb01ClosureBinding.targetPr.mode,
      taskId: pb01ClosureBinding.targetPr.taskId,
    };
  }

  if (context.headRef === pb01ClosureBinding.targetPr.headRef) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'PB01 formal-closure target branch requires the exact four-file scope',
    );
  }

  if (hasExactChangeSet(changes, pb01ClosureBinding.targetPr.changedPaths)) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'PB01 formal-closure paths require the exact target branch binding',
    );
  }

  if (
    context.base === gh02Binding.bindingPr.baseSha &&
    context.headRef === gh02Binding.bindingPr.headRef &&
    hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH02_BINDING_PATHS)
  ) {
    return { mode: gh02Binding.bindingPr.mode, taskId: gh02Binding.taskId };
  }

  if (
    context.headRef === gh02Binding.workflowPr.headRef &&
    hasExactChangeSet(changes, gh02Binding.workflowPr.changedPaths)
  ) {
    return { mode: gh02Binding.workflowPr.mode, taskId: gh02Binding.taskId };
  }

  if (
    paths.size === BOOTSTRAP_ALL.size &&
    [...paths].every((candidate) => BOOTSTRAP_ALL.has(candidate)) &&
    changes.every((change) => {
      if (BOOTSTRAP_MODIFY.has(change.path)) return change.status === 'M';
      return BOOTSTRAP_ADD.has(change.path) && change.status === 'A';
    })
  ) {
    return { mode: 'BOOTSTRAP' };
  }

  if (
    [
      REGISTER_TEST_FIXTURE_REPAIR_I01.headRef,
      AUTHORITY_LOCATOR_REPAIR_I01.headRef,
      EXECUTION_BASE_ANCESTRY_REPAIR_I01.headRef,
      NONCOORD_PR_CLASSIFIER_REPAIR_R01.headRef,
      GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01.headRef,
      ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.headRef,
      gh02Binding.bindingPr.headRef,
      gh02Binding.workflowPr.headRef,
      rcvColBinding.bindingPr.headRef,
      rcvColBinding.targetPr.headRef,
      RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.headRef,
      OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.headRef,
    ].includes(context.headRef) ||
    /^codex\/gov-coord-(?:v1-)?(?:authority-locator|register-test-fixture|execution-base-ancestry|noncoord-classifier)-repair-/.test(
      context.headRef || '',
    ) ||
    /^codex\/dx-006-analyze-first-conditional-execution-/.test(context.headRef || '') ||
    /^codex\/github-platform-gh02-/.test(context.headRef || '') ||
    /^codex\/(?:gov-coord-)?rcv-col-(?:full-remediation-)?bootstrap-/.test(
      context.headRef || '',
    ) ||
    /^codex\/gov-coord-rcv-col-large-authority-read-repair-/.test(
      context.headRef || '',
    ) ||
    /^codex\/owner-wip-path-ownership-/.test(
      context.headRef || '',
    )
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'control-plane repair binding mismatch');
  }

  const newRequests = changes.filter(
    (change) => change.status === 'A' && isRequestInstancePath(change.path),
  );
  const newResults = changes.filter(
    (change) => change.status === 'A' && isResultInstancePath(change.path),
  );
  const requestBranchMatches = REQUEST_ONLY_BRANCH_PATTERN.test(context.headRef || '');
  const executionBranchMatch = EXECUTION_BRANCH_PATTERN.exec(context.headRef || '');
  const resultBranchMatch = RESULT_ONLY_BRANCH_PATTERN.exec(context.headRef || '');
  const executionBranchIntent =
    (context.headRef || '').startsWith('codex/gov-exec/') ||
    /^codex\/gov-coord-(?:[a-z0-9]+-)*execution(?:-[a-z0-9]+)*$/.test(
      context.headRef || '',
    );
  const resultBranchIntent = (context.headRef || '').startsWith('codex/gov-result/');

  if (executionBranchIntent && !executionBranchMatch) {
    reject('EXECUTION_BRANCH_INVALID', 'execution branch must bind an exact requestId');
  }
  if (resultBranchIntent && !resultBranchMatch) {
    reject('RESULT_BRANCH_INVALID', 'result branch must bind an exact requestId');
  }
  if (newRequests.length > 0 && newResults.length > 0) {
    reject(
      'COORDINATION_CLASS_AMBIGUOUS',
      'PR cannot contain both request and result instances',
    );
  }

  const registerRegenerated = changes.some(
    (change) => change.status === 'M' && change.path === REGISTER_REPO_PATH,
  );
  if (newRequests.length > 0 || requestBranchMatches) {
    if (!requestBranchMatches) {
      reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'request path requires a request-only branch');
    }
    if (changes.length !== 2 || newRequests.length !== 1 || !registerRegenerated) {
      reject('REQUEST_SCOPE_INVALID', 'request-only PR requires one new request and register');
    }
    return { mode: 'REQUEST_ONLY', instancePath: newRequests[0].path };
  }

  if (newResults.length > 0 || resultBranchMatch) {
    if (!resultBranchMatch) {
      reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'result path requires an exact result branch');
    }
    if (changes.length !== 2 || newResults.length !== 1 || !registerRegenerated) {
      reject('RESULT_SCOPE_INVALID', 'result-only PR requires one new result and register');
    }
    return {
      mode: 'RESULT_ONLY',
      instancePath: newResults[0].path,
      requestId: resultBranchMatch[1],
    };
  }

  // Execution intent is resolved before the generic control-plane rejection.
  // The base-side immutable request and task grant decide whether an A/M tuple
  // is authorised; the branch name alone never does.
  if (executionBranchMatch && context.head) {
    const request = validateCanonicalRequestAtExecutionBase(
      executionBranchMatch[1],
      context.base,
      context.head,
      context.cwd,
    );
    if (request.operation.type === 'EXACT_FILE_CREATION') {
      if (changes.some((change) => change.status !== 'A' || change.oldPath)) {
        reject('EXECUTION_SCOPE_INVALID', 'exact creation execution requires A-only scope');
      }
      return { mode: 'EXECUTION', requestId: executionBranchMatch[1], request };
    }
    if (request.operation.type === GENERIC_REGISTERED_OPERATION) {
      if (changes.some((change) => !['M', 'A'].includes(change.status) || change.oldPath)) {
        reject('EXECUTION_SCOPE_INVALID', 'registered execution permits exact M/A only');
      }
      return { mode: 'EXECUTION', requestId: executionBranchMatch[1], request };
    }
  }

  if (
    changes.some(
      (change) =>
        isCoordinationControlPlane(change.path, loadPolicy()) ||
        isRequestInstancePath(change.path) ||
        isResultInstancePath(change.path) ||
        change.path === REGISTER_REPO_PATH,
    )
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'non-bootstrap control-plane diff');
  }
  if (executionBranchMatch) {
    if (changes.some((change) => change.status !== 'M')) {
      reject('EXECUTION_SCOPE_INVALID', 'execution PR may only modify declared target files');
    }
    return { mode: 'EXECUTION', requestId: executionBranchMatch[1] };
  }
  return { mode: 'NON_COORDINATION_PR' };
}

function validateAuthorityLocatorRepairScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  if (
    base !== AUTHORITY_LOCATOR_REPAIR_I01.baseSha ||
    headRef !== AUTHORITY_LOCATOR_REPAIR_I01.headRef ||
    !hasExactModifiedPathSet(changes, AUTHORITY_LOCATOR_REPAIR_I01_PATHS)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'authority locator repair binding mismatch');
  }

  if (
    changes.some(
      (change) =>
        isRequestInstancePath(change.path) ||
        isResultInstancePath(change.path) ||
        change.path === 'project/docs/governance/OFFICE-MASTER-SYNTHESIS.md',
    )
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'authority locator repair contains forbidden paths');
  }

  const semanticAuthority = {
    ...AUTHORITY_LOCATOR_REPAIR_I01.semanticAuthority,
    evidenceSha: base,
  };
  const executionGrant = {
    ...AUTHORITY_LOCATOR_REPAIR_I01.executionGrant,
    evidenceSha: base,
  };
  validateAuthorityRecordAtRef(head, semanticAuthority, cwd);
  validateAuthorityRecordAtRef(head, executionGrant, cwd);

  let rawIdFallbackRejected = false;
  try {
    validateAuthorityRecordAtRef(base, semanticAuthority, cwd);
  } catch (error) {
    if (
      error instanceof CoordinationError &&
      error.code === 'AUTHORITY_RECORD_MARKER_MISSING'
    ) {
      rawIdFallbackRejected = true;
    } else {
      throw error;
    }
  }
  if (!rawIdFallbackRejected) {
    reject(
      'AUTHORITY_REPAIR_RAW_ID_FALLBACK_PRESENT',
      'base semantic authority resolved without an exact marker',
    );
  }

  const semanticMarker = buildAuthorityMarker(semanticAuthority);
  const baseDecisionLog = gitShow(base, semanticAuthority.path, cwd);
  const headDecisionLog = gitShow(head, semanticAuthority.path, cwd);
  const markerLine = headDecisionLog
    .split(/\r?\n/)
    .find((line) => line.includes(semanticMarker));
  if (
    !markerLine ||
    !authorityMarkerLocatesSemanticRow(
      markerLine,
      semanticMarker,
      semanticAuthority.recordId,
    )
  ) {
    reject(
      'AUTHORITY_REPAIR_SEMANTIC_MARKER_INVALID',
      'semantic marker must locate the expected decision row',
    );
  }
  const normalizedDecisionLog = headDecisionLog.replace(`${semanticMarker} `, '');
  if (!normalizedDecisionLog.startsWith(baseDecisionLog)) {
    reject(
      'AUTHORITY_REPAIR_DECISION_LOG_NOT_ADDITIVE',
      'existing decision-log content must remain byte-preserved after marker normalization',
    );
  }
  const appendedDecisionLines = normalizedDecisionLog
    .slice(baseDecisionLog.length)
    .split(/\r?\n/)
    .filter(Boolean);
  if (
    appendedDecisionLines.length !== 1 ||
    !appendedDecisionLines[0].startsWith(
      '| 2026-07-25 | **GOV-COORD-V1-AUTHORITY-LOCATOR-REPAIR-I01',
    )
  ) {
    reject(
      'AUTHORITY_REPAIR_DECISION_LOG_NOT_ADDITIVE',
      'decision-log may only append the exact repair record',
    );
  }

  const grantMarker = buildAuthorityMarker(executionGrant);
  const baseGrant = gitShow(base, executionGrant.path, cwd);
  const headGrant = gitShow(head, executionGrant.path, cwd);
  if (headGrant.replace(`${grantMarker}\n\n`, '') !== baseGrant) {
    reject(
      'AUTHORITY_REPAIR_GRANT_CHANGED',
      'execution grant must remain byte-equivalent after marker removal',
    );
  }

  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    AUTHORITY_LOCATOR_REPAIR_I01.mode,
    AUTHORITY_LOCATOR_REPAIR_I01.baseSha,
    AUTHORITY_LOCATOR_REPAIR_I01.headRef,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'AUTHORITY_REPAIR_CONTRACT_INVALID',
        `contract is missing exact repair binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: AUTHORITY_LOCATOR_REPAIR_I01.mode };
}

function validateAnalyzeFirstConditionalExecutionR02Scope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  if (
    base !== ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.baseSha ||
    headRef !== ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.headRef ||
    !hasExactChangeSet(changes, ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'analyze-first conditional execution R02 binding mismatch',
    );
  }

  if (
    changes.some(
      (change) =>
        isRequestInstancePath(change.path) ||
        isResultInstancePath(change.path) ||
        change.path === REGISTER_REPO_PATH,
    )
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'analyze-first conditional execution R02 contains forbidden coordination instances',
    );
  }

  const semanticAuthority = {
    ...ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.semanticAuthority,
    evidenceSha: base,
  };
  const executionGrant = {
    ...ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.executionGrant,
    evidenceSha: base,
  };
  if (semanticAuthority.recordId === executionGrant.recordId) {
    reject(
      'AUTHORITY_IDENTITY_COLLISION',
      'semantic authority and execution grant must use distinct record identities',
    );
  }
  validateAuthorityRecordAtRef(head, semanticAuthority, cwd);
  validateAuthorityRecordAtRef(head, executionGrant, cwd);

  for (const authorityRef of [semanticAuthority, executionGrant]) {
    const marker = buildAuthorityMarker(authorityRef);
    const content = gitShow(head, authorityRef.path, cwd);
    const markerLine = content.split(/\r?\n/).find((line) => line.includes(marker));
    if (
      !markerLine ||
      !authorityMarkerLocatesSemanticRow(
        markerLine,
        marker,
        authorityRef.recordId,
      )
    ) {
      reject(
        'AUTHORITY_RECORD_MARKER_INVALID',
        `${authorityRef.path} marker must locate ${authorityRef.recordId}`,
      );
    }
  }

  let rawIdFallbackRejected = false;
  try {
    validateAuthorityRecordAtRef(base, semanticAuthority, cwd);
  } catch (error) {
    if (
      error instanceof CoordinationError &&
      error.code === 'AUTHORITY_RECORD_MARKER_MISSING'
    ) {
      rawIdFallbackRejected = true;
    } else {
      throw error;
    }
  }
  if (!rawIdFallbackRejected) {
    reject(
      'AUTHORITY_RAW_ID_FALLBACK_PRESENT',
      'base resolved the R02 semantic authority without its exact marker',
    );
  }

  const baseDecisionLog = gitShow(base, semanticAuthority.path, cwd);
  const headDecisionLog = gitShow(head, semanticAuthority.path, cwd);
  if (!headDecisionLog.startsWith(baseDecisionLog)) {
    reject(
      'ANALYZE_FIRST_DECISION_LOG_NOT_APPEND_ONLY',
      'existing decision-log bytes must be preserved',
    );
  }
  const appendedDecisionLines = headDecisionLog
    .slice(baseDecisionLog.length)
    .split(/\r?\n/)
    .filter(Boolean);
  const semanticMarker = buildAuthorityMarker(semanticAuthority);
  if (
    appendedDecisionLines.length !== 1 ||
    !appendedDecisionLines[0].startsWith(
      `| 2026-07-26 | ${semanticMarker} **${semanticAuthority.recordId}`,
    )
  ) {
    reject(
      'ANALYZE_FIRST_DECISION_LOG_SCOPE_INVALID',
      'decision-log may only append the exact R02 semantic record',
    );
  }

  const grant = gitShow(head, executionGrant.path, cwd);
  for (const expectedLiteral of [
    ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.mode,
    ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.baseSha,
    ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.headRef,
    'Standing/unattended GitHub',
  ]) {
    if (!grant.includes(expectedLiteral)) {
      reject(
        'ANALYZE_FIRST_GRANT_INVALID',
        `execution grant is missing exact binding ${expectedLiteral}`,
      );
    }
  }

  const agents = gitShow(head, 'AGENTS.md', cwd);
  const v1Contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  const v2Contract = gitShow(
    head,
    'project/docs/governance/coordination-v2/governance-orchestration-contract-v2.md',
    cwd,
  );
  for (const [label, content, literal] of [
    ['AGENTS.md', agents, 'GO-COMPLETE — ANALYZE-FIRST CONDITIONAL EXECUTION'],
    ['V1 contract', v1Contract, 'Owner-authorized conditional merge ayrımı'],
    ['V2 contract', v2Contract, 'STANDING / UNATTENDED AUTO-MERGE'],
  ]) {
    if (!content.includes(literal)) {
      reject(
        'ANALYZE_FIRST_POLICY_ALIGNMENT_INVALID',
        `${label} is missing ${literal}`,
      );
    }
  }

  return { mode: ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.mode };
}

function validateRegisterTestFixtureRepairScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  if (
    base !== REGISTER_TEST_FIXTURE_REPAIR_I01.baseSha ||
    headRef !== REGISTER_TEST_FIXTURE_REPAIR_I01.headRef ||
    !hasExactModifiedPathSet(changes, REGISTER_TEST_FIXTURE_REPAIR_I01_PATHS)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'register test fixture repair binding mismatch',
    );
  }

  if (
    changes.some(
      (change) =>
        isRequestInstancePath(change.path) ||
        isResultInstancePath(change.path) ||
        change.path === REGISTER_REPO_PATH ||
        change.path === 'project/docs/governance/OFFICE-MASTER-SYNTHESIS.md',
    )
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'register test fixture repair contains forbidden paths',
    );
  }

  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    REGISTER_TEST_FIXTURE_REPAIR_I01.mode,
    REGISTER_TEST_FIXTURE_REPAIR_I01.baseSha,
    REGISTER_TEST_FIXTURE_REPAIR_I01.headRef,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'REGISTER_TEST_FIXTURE_REPAIR_CONTRACT_INVALID',
        `contract is missing exact repair binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: REGISTER_TEST_FIXTURE_REPAIR_I01.mode };
}

function validateExecutionBaseAncestryRepairScope(options) {
  const { base, headRef, changes } = options;
  if (
    base !== EXECUTION_BASE_ANCESTRY_REPAIR_I01.baseSha ||
    headRef !== EXECUTION_BASE_ANCESTRY_REPAIR_I01.headRef ||
    !hasExactModifiedPathSet(changes, EXECUTION_BASE_ANCESTRY_REPAIR_I01_PATHS)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'execution base ancestry repair binding mismatch',
    );
  }
  return { mode: EXECUTION_BASE_ANCESTRY_REPAIR_I01.mode };
}

function validateNoncoordPrClassifierRepairScope(options) {
  const { base, headRef, changes } = options;
  if (
    base !== NONCOORD_PR_CLASSIFIER_REPAIR_R01.baseSha ||
    headRef !== NONCOORD_PR_CLASSIFIER_REPAIR_R01.headRef ||
    !hasExactModifiedPathSet(changes, NONCOORD_PR_CLASSIFIER_REPAIR_R01_PATHS)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'non-coordination PR classifier repair binding mismatch',
    );
  }
  return { mode: NONCOORD_PR_CLASSIFIER_REPAIR_R01.mode };
}

function validateRootSaRecordScopingRepairScope(options) {
  const { base, headRef, changes } = options;
  const repair = GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01;
  if (
    base !== repair.baseSha ||
    headRef !== repair.headRef ||
    !hasExactChangeSet(changes, repair.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'root SA record-scoping repair binding mismatch',
    );
  }
  return { mode: repair.mode, taskId: repair.taskId };
}

function validateGithubPlatformGh02BindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH02_BINDING_PATHS)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'GH-02 authority binding mismatch');
  }

  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.workflowPr.mode,
    String(binding.workflowPr.pullRequestNumber),
    binding.workflowPr.canonicalMergeSha,
    binding.workflowPr.expectedTargetBlobSha,
    binding.workflowPr.headRef,
    binding.workflowPr.targetPath,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'GH02_BINDING_CONTRACT_INVALID',
        `contract is missing exact GH-02 binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateGithubPlatformGh02RecoveryScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  const recovery = GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02;
  if (
    base !== recovery.baseSha ||
    headRef !== recovery.headRef ||
    !hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH02_RECOVERY_PATHS)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'GH-02 recovery binding mismatch');
  }
  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    recovery.taskId,
    recovery.mode,
    recovery.baseSha,
    recovery.headRef,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject('GH02_RECOVERY_CONTRACT_INVALID', `contract is missing exact recovery binding ${expectedLiteral}`);
    }
  }
  return { mode: recovery.mode, taskId: recovery.taskId };
}

function validateGithubPlatformGh08SeparationScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  const binding = GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01;
  if (
    base !== binding.baseSha ||
    headRef !== binding.headRef ||
    !hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH08_SEPARATION_PATHS)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'GH-08 gate/jest separation binding mismatch');
  }
  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    binding.taskId,
    binding.mode,
    binding.baseSha,
    binding.headRef,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject('GH08_SEPARATION_CONTRACT_INVALID', `contract is missing exact GH-08 binding ${expectedLiteral}`);
    }
  }
  const headBlob = gitBlobSha(head, binding.targetPath, 'GH08_WORKFLOW_CONTENT_DRIFT', cwd);
  if (headBlob !== binding.expectedTargetBlobSha) {
    reject(
      'GH08_WORKFLOW_CONTENT_DRIFT',
      `${binding.targetPath} differs from bound blob ${binding.expectedTargetBlobSha}`,
    );
  }
  return { mode: binding.mode, taskId: binding.taskId };
}

function validateGithubPlatformGh0506CutoverScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  const binding = GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01;
  if (
    base !== binding.baseSha ||
    headRef !== binding.headRef ||
    !hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH05_GH06_CUTOVER_PATHS)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'GH-05/GH-06 cutover binding mismatch');
  }
  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    binding.taskId,
    binding.mode,
    binding.baseSha,
    binding.headRef,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject('GH0506_CUTOVER_CONTRACT_INVALID', `contract is missing exact GH-05/GH-06 binding ${expectedLiteral}`);
    }
  }
  const headBlob = gitBlobSha(
    head,
    binding.targetPath,
    'GH0506_WORKFLOW_CONTENT_DRIFT',
    cwd,
  );
  if (headBlob !== binding.expectedTargetBlobSha) {
    reject(
      'GH0506_WORKFLOW_CONTENT_DRIFT',
      `${binding.targetPath} differs from bound blob ${binding.expectedTargetBlobSha}`,
    );
  }
  return { mode: binding.mode, taskId: binding.taskId };
}

function validateGithubPlatformGh03BindingScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  const binding = GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01;
  if (
    base !== binding.baseSha ||
    headRef !== binding.headRef ||
    !hasExactModifiedPathSet(changes, GITHUB_PLATFORM_GH03_BINDING_PATHS)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'GH-03 binding mismatch');
  }
  const contract = gitShow(
    head,
    'project/docs/governance/governance-writer-coordination-contract.md',
    cwd,
  );
  for (const expectedLiteral of [
    binding.taskId,
    binding.mode,
    binding.baseSha,
    binding.headRef,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject('GH03_BINDING_CONTRACT_INVALID', `contract is missing exact GH-03 binding ${expectedLiteral}`);
    }
  }
  const headBlob = gitBlobSha(
    head,
    binding.targetPath,
    'GH03_WORKFLOW_CONTENT_DRIFT',
    cwd,
  );
  if (headBlob !== binding.expectedTargetBlobSha) {
    reject(
      'GH03_WORKFLOW_CONTENT_DRIFT',
      `${binding.targetPath} differs from bound blob ${binding.expectedTargetBlobSha}`,
    );
  }
  return { mode: binding.mode, taskId: binding.taskId };
}

function validateGithubPlatformGh02WorkflowScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01;
  const workflow = binding.workflowPr;
  if (
    taskId !== binding.taskId ||
    headRef !== workflow.headRef ||
    !hasExactChangeSet(changes, workflow.changedPaths)
  ) {
    reject('CONTROL_PLANE_SCOPE_FORBIDDEN', 'GH-02 workflow binding mismatch');
  }

  requireGitCommit(
    workflow.canonicalMergeSha,
    'CONTROL_PLANE_BINDING_OBJECT_UNAVAILABLE',
    cwd,
  );
  const canonicalBlob = gitBlobSha(
    workflow.canonicalMergeSha,
    workflow.targetPath,
    'CANONICAL_BINDING_INTEGRITY_FAILED',
    cwd,
  );
  if (canonicalBlob !== workflow.expectedTargetBlobSha) {
    reject(
      'CANONICAL_BINDING_INTEGRITY_FAILED',
      `canonical ${workflow.targetPath} blob differs from ${workflow.expectedTargetBlobSha}`,
    );
  }

  if (base !== workflow.originalBaseSha) {
    const baseContract = gitShow(
      base,
      'project/docs/governance/governance-writer-coordination-contract.md',
      cwd,
    );
    for (const expectedLiteral of [binding.taskId, workflow.mode]) {
      if (!baseContract.includes(expectedLiteral)) {
        reject(
          'GH02_CANONICAL_BINDING_MISSING',
          `current PR base is missing canonical GH-02 binding ${expectedLiteral}`,
        );
      }
    }
  }

  const headBlob = gitBlobSha(
    head,
    workflow.targetPath,
    'GH02_WORKFLOW_CONTENT_DRIFT',
    cwd,
  );
  if (headBlob !== workflow.expectedTargetBlobSha) {
    reject(
      'GH02_WORKFLOW_CONTENT_DRIFT',
      `${workflow.targetPath} differs from canonical blob ${workflow.expectedTargetBlobSha}`,
    );
  }

  return { mode: workflow.mode, taskId: binding.taskId };
}

function validateRcvColFullRemediationBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'RCV-COL full-remediation control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact RCV-COL binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateHcr08AuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'HCR-08 authority-bootstrap control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact HCR-08 binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateUyapM01AuthorityBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP-M01 authority control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP-M01 binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateUyapStructuredEmissionAuthorityBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP structured-emission authority control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP structured-emission binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateUyapSerializerBypassHardeningAuthorityBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP serializer-bypass hardening authority control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP serializer-bypass hardening binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateUyapFinalCiEligibilityAuthorityBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP final-CI eligibility authority control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP final-CI eligibility binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateUyapFinalCiEligibilityTerminalCloseoutBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01;
  const closeoutBinding = binding.closeoutBindingPr;
  if (
    taskId !== closeoutBinding.taskId ||
    base !== closeoutBinding.baseSha ||
    headRef !== closeoutBinding.headRef ||
    !hasExactChangeSet(changes, closeoutBinding.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP final-CI eligibility terminal closeout control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    closeoutBinding.taskId,
    closeoutBinding.mode,
    closeoutBinding.baseSha,
    closeoutBinding.headRef,
    binding.closeoutPr.taskId,
    binding.closeoutPr.mode,
    binding.closeoutPr.originalBaseSha,
    binding.closeoutPr.headRef,
    ...binding.closeoutPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.closeoutPr.semanticAuthority.recordId,
    binding.closeoutPr.executionGrant.recordId,
    String(binding.closeoutPr.implementation.pullRequestNumber),
    binding.closeoutPr.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP final-CI eligibility closeout binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: closeoutBinding.mode, taskId: closeoutBinding.taskId };
}

function validateUyapM01TerminalCloseoutBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01;
  const closeoutBinding = binding.closeoutBindingPr;
  if (
    taskId !== closeoutBinding.taskId ||
    base !== closeoutBinding.baseSha ||
    headRef !== closeoutBinding.headRef ||
    !hasExactChangeSet(changes, closeoutBinding.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP-M01 terminal closeout control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    closeoutBinding.taskId,
    closeoutBinding.mode,
    closeoutBinding.baseSha,
    closeoutBinding.headRef,
    binding.closeoutPr.taskId,
    binding.closeoutPr.mode,
    binding.closeoutPr.originalBaseSha,
    binding.closeoutPr.headRef,
    ...binding.closeoutPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.closeoutPr.semanticAuthority.recordId,
    binding.closeoutPr.executionGrant.recordId,
    String(binding.closeoutPr.implementation.pullRequestNumber),
    binding.closeoutPr.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP-M01 closeout binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: closeoutBinding.mode, taskId: closeoutBinding.taskId };
}

function validateUyapStructuredEmissionTerminalCloseoutBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01;
  const closeoutBinding = binding.closeoutBindingPr;
  if (
    taskId !== closeoutBinding.taskId ||
    base !== closeoutBinding.baseSha ||
    headRef !== closeoutBinding.headRef ||
    !hasExactChangeSet(changes, closeoutBinding.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP structured-emission terminal closeout control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    closeoutBinding.taskId,
    closeoutBinding.mode,
    closeoutBinding.baseSha,
    closeoutBinding.headRef,
    binding.closeoutPr.taskId,
    binding.closeoutPr.mode,
    binding.closeoutPr.originalBaseSha,
    binding.closeoutPr.headRef,
    ...binding.closeoutPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.closeoutPr.semanticAuthority.recordId,
    binding.closeoutPr.executionGrant.recordId,
    String(binding.closeoutPr.implementation.pullRequestNumber),
    binding.closeoutPr.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP structured-emission closeout binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: closeoutBinding.mode, taskId: closeoutBinding.taskId };
}

function validateUyapSerializerBypassHardeningTerminalCloseoutBindingScope(
  options,
) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01;
  const closeoutBinding = binding.closeoutBindingPr;
  if (
    taskId !== closeoutBinding.taskId ||
    base !== closeoutBinding.baseSha ||
    headRef !== closeoutBinding.headRef ||
    !hasExactChangeSet(changes, closeoutBinding.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP serializer-bypass hardening terminal closeout control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    closeoutBinding.taskId,
    closeoutBinding.mode,
    closeoutBinding.baseSha,
    closeoutBinding.headRef,
    binding.closeoutPr.taskId,
    binding.closeoutPr.mode,
    binding.closeoutPr.originalBaseSha,
    binding.closeoutPr.headRef,
    ...binding.closeoutPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.closeoutPr.semanticAuthority.recordId,
    binding.closeoutPr.executionGrant.recordId,
    String(binding.closeoutPr.implementation.pullRequestNumber),
    binding.closeoutPr.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact UYAP serializer-bypass hardening closeout binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: closeoutBinding.mode, taskId: closeoutBinding.taskId };
}

function validatePb01AuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'PB01 authority-bootstrap control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact PB01 binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateKc01AuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01 authority-bootstrap control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact KC01 binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateTr01AuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'TR01 authority-bootstrap control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact TR01 binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateKc01Tr01OwnershipAuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01/TR01 ownership authority-bootstrap control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact KC01/TR01 ownership binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateKc01Tr01OwnershipReconciliationBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01/TR01 ownership-reconciliation control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    ...binding.bindingPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.targetPr.implementation.kc01SquashSha,
    binding.targetPr.implementation.tr01SquashSha,
    binding.targetPr.implementation.sequenceAuthoritySha,
    binding.targetPr.implementation.nextTaskId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact KC01/TR01 ownership-reconciliation binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function rootAuthorityBootstrapContractLiterals(binding) {
  const literals = [
    binding.protocolModeId,
    binding.programId,
    binding.targetTaskId,
    binding.workspaceModule,
    binding.ownerName,
    binding.ownerRole,
    binding.issuedAt,
    binding.bindingPr.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    ...binding.bindingPr.changedPaths.map(({ status, path: p }) => `${status} ${p}`),
    binding.targetPr.taskId,
    binding.targetPr.mode,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    binding.targetPr.semanticAuthority.kind,
    binding.targetPr.semanticAuthority.path,
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.kind,
    binding.targetPr.executionGrant.path,
    binding.targetPr.executionGrant.recordId,
    binding.stage2PredecessorLiteral ||
      'stage2Predecessor : OWNER_GRANT_2_REQUIRED',
    binding.stage2BaseLiteral || 'stage2Base : OWNER_GRANT_2_REQUIRED',
    binding.bindingPr.exactBaseOnly
      ? 'publicationBasePolicy : OWNER_PINNED_EXACT_ONLY'
      : 'publicationBasePolicy : OWNER_PINNED_START_OR_UNCHANGED_DESCENDANT',
    'globalAuthority : PROHIBITED',
    'reusableAuthority : PROHIBITED',
    'auditAsAuthority : PROHIBITED',
    binding.stage2StatusLiteral ||
      'STAGE 2 STATUS: NOT AUTHORIZED / OWNER RATIFICATION REQUIRED',
  ];
  if (binding.expiresAt) literals.push(binding.expiresAt);
  if (binding.design) literals.push(binding.design.id, binding.design.mergeSha);
  if (binding.historicalPredecessor) {
    literals.push(
      binding.historicalPredecessor.taskId,
      binding.historicalPredecessor.mergeSha,
      binding.historicalPredecessor.disposition,
    );
  }
  if (binding.authorityPolicy) {
    literals.push(
      binding.authorityPolicy.masterTaskId,
      binding.authorityPolicy.policy,
      binding.authorityPolicy.legacyDecisionPackV1Status,
      binding.authorityPolicy.decisionPackV2Status,
      binding.authorityPolicy.contentRatificationStatus,
      binding.legalDomainOfficer.name,
      binding.legalDomainOfficer.role,
      binding.legalDomainOfficer.ratifierCode,
      binding.finalRatifier.name,
      binding.finalRatifier.role,
      binding.finalRatifier.ratifierCode,
      binding.productionSigner.identity,
      binding.productionSigner.role,
      binding.productionSigner.signatureStatus,
    );
  }
  if (binding.decisionPack) {
    literals.push(
      binding.decisionPack.id,
      binding.decisionPack.version,
      binding.decisionPack.sha256,
      binding.legalDomainOfficer.name,
      binding.legalDomainOfficer.role,
      binding.legalDomainOfficer.ratifierCode,
      binding.legalDomainOfficer.disposition,
      binding.finalRatifier.name,
      binding.finalRatifier.role,
      binding.finalRatifier.ratifierCode,
      binding.finalRatifier.disposition,
      binding.ratificationEffectiveAtUtc,
      binding.model.id,
      ...binding.model.subtypes,
    );
  }
  return literals;
}

function validateRootBootstrapControlState(options) {
  const binding =
    options.binding ||
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const protocolModeId = options.protocolModeId || binding.protocolModeId;
  const programId = options.programId || binding.programId;
  const targetTaskId = options.targetTaskId || binding.targetTaskId;
  const bootstrapState = options.bootstrapState || 'ISSUED';
  const activeModeCount = options.activeModeCount ?? 1;

  if (binding.expiresAt && bootstrapState === 'ISSUED') {
    const now = Date.parse(options.nowUtc || new Date().toISOString());
    const expiry = Date.parse(binding.expiresAt);
    if (!Number.isFinite(now) || !Number.isFinite(expiry) || now >= expiry) {
      reject(
        'ROOT_BOOTSTRAP_GRANT_INACTIVE',
        'the root-authority bootstrap grant is expired',
      );
    }
  }

  if (protocolModeId !== binding.protocolModeId) {
    reject(
      'ROOT_BOOTSTRAP_STAGE1_TASK_MISMATCH',
      'root-authority bootstrap protocol mode ID mismatch',
    );
  }
  if (programId !== binding.programId || targetTaskId !== binding.targetTaskId) {
    reject(
      'ROOT_BOOTSTRAP_TARGET_MISMATCH',
      'root-authority bootstrap target program/task mismatch',
    );
  }
  if (activeModeCount !== 1) {
    reject(
      'ROOT_BOOTSTRAP_DUPLICATE_ACTIVE_MODE',
      'exactly one active root-authority bootstrap attempt is required',
    );
  }
  if (bootstrapState === 'CONSUMED') {
    reject(
      'ROOT_BOOTSTRAP_MODE_CONSUMED',
      'the root-authority bootstrap mode has already been consumed',
    );
  }
  if (bootstrapState === 'REVOKED' || bootstrapState === 'EXPIRED') {
    reject(
      'ROOT_BOOTSTRAP_GRANT_INACTIVE',
      `the root-authority bootstrap grant is ${bootstrapState.toLowerCase()}`,
    );
  }
  if (bootstrapState !== 'ISSUED' && bootstrapState !== 'STAGE1_MERGED') {
    reject(
      'ROOT_BOOTSTRAP_GRANT_INACTIVE',
      `unsupported root-authority bootstrap state ${bootstrapState}`,
    );
  }
}

function validateRootAuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const binding =
    options.binding ||
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const stage1 = binding.bindingPr;

  validateRootBootstrapControlState({ ...options, binding });
  if (headRef !== stage1.headRef) {
    reject(
      'ROOT_BOOTSTRAP_STAGE1_BRANCH_MISMATCH',
      'root-authority bootstrap Stage 1 branch mismatch',
    );
  }
  if (!rootStage1PublicationBaseIsValid(base, cwd, binding)) {
    reject(
      'ROOT_BOOTSTRAP_STAGE1_BASE_MISMATCH',
      'root-authority bootstrap Stage 1 base mismatch',
    );
  }
  if (!hasExactChangeSet(changes, stage1.changedPaths)) {
    reject(
      'ROOT_BOOTSTRAP_STAGE1_SCOPE_MISMATCH',
      'root-authority bootstrap Stage 1 path/status mismatch',
    );
  }
  if (taskId !== stage1.taskId || (mode && mode !== stage1.mode)) {
    reject(
      'ROOT_BOOTSTRAP_STAGE1_TASK_MISMATCH',
      'root-authority bootstrap Stage 1 task/mode mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of rootAuthorityBootstrapContractLiterals(binding)) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact root-authority binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: stage1.mode, taskId: stage1.taskId };
}

function nafakaTerminalBindingContractLiterals(binding) {
  const bindingPr = binding.bindingPr;
  const target = binding.targetPr;
  const closeout = binding.closeoutPr;
  return [
    binding.taskId,
    binding.programId,
    binding.targetTaskId,
    binding.knownGoodFloor,
    bindingPr.mode,
    bindingPr.baseSha,
    bindingPr.headRef,
    ...bindingPr.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    target.taskId,
    target.mode,
    target.headRef,
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    target.semanticAuthority.recordId,
    target.executionGrant.recordId,
    closeout.mode,
    closeout.headRef,
    ...closeout.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    'GENERIC ALLOWLIST: PROHIBITED',
    'WILDCARD OR PREFIX MATCH: PROHIBITED',
    'PHASE B CONTROL-PLANE MUTATION: PROHIBITED',
    'PRODUCTION SIGNATURE / KMS / RUNTIME / UYAP: PROHIBITED',
  ];
}

function validateNafakaTerminalStateControlPlaneBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01;
  const stage1 = binding.bindingPr;

  if (
    base !== stage1.baseSha ||
    headRef !== stage1.headRef ||
    taskId !== binding.taskId ||
    !hasExactChangeSet(changes, stage1.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'Nafaka terminal reconciliation binding requires its exact base, task, branch and M/M/M scope',
    );
  }
  if (
    sha256(binding.ownerRatificationEvidence.exactExcerpt) !==
    binding.ownerRatificationEvidence.excerptSha256
  ) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'Nafaka terminal reconciliation owner evidence checksum mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of nafakaTerminalBindingContractLiterals(binding)) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `Nafaka terminal reconciliation contract is missing ${expectedLiteral}`,
      );
    }
  }
  return { mode: stage1.mode, taskId: binding.taskId };
}

function validateNafakaTerminalStateReconciliationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;

  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'Nafaka terminal reconciliation requires its exact task, branch and docs-only scope',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of nafakaTerminalBindingContractLiterals(binding)) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical Nafaka binding ${expectedLiteral}`,
      );
    }
  }

  const semanticMarker = buildAuthorityMarker(target.semanticAuthority);
  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(semanticMarker) ||
    gitTreeEntry(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'NAFAKA_TERMINAL_EXECUTION_GRANT_REUSED',
      'Nafaka terminal reconciliation SA/EG tuple has already been materialized',
    );
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const exactSemanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        exactSemanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'Nafaka terminal reconciliation SA marker must identify one exact decision-log row',
    );
  }
  for (const evidenceLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    binding.knownGoodFloor,
    `capturedBaseSha : ${base}`,
  ]) {
    if (!decisionLog.includes(evidenceLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `Nafaka terminal reconciliation SA is missing ${evidenceLiteral}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    binding.targetTaskId,
    binding.knownGoodFloor,
    `capturedBaseSha : ${base}`,
    'GO-COMPLETE',
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `Nafaka terminal reconciliation EG is missing ${grantLiteral}`,
      );
    }
  }

  for (const { path: repoPath } of target.changedPaths.filter(
    ({ path: repoPath }) => repoPath !== target.executionGrant.path,
  )) {
    const content = gitShow(head, repoPath, cwd);
    for (const stateLiteral of target.requiredStateLiterals) {
      if (!content.includes(stateLiteral)) {
        reject(
          'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
          `${repoPath} is missing canonical Nafaka state ${stateLiteral}`,
        );
      }
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateOfficeCap09aConsumerControlPlaneBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01;
  const stage1 = binding.bindingPr;

  if (
    base !== stage1.baseSha ||
    headRef !== stage1.headRef ||
    taskId !== binding.taskId ||
    !hasExactChangeSet(changes, stage1.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE CAP-09A consumer governance materialization binding requires its exact base, task, branch and M/M/M scope',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.headRef,
    ...binding.bindingPr.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer binding contract is missing ${expectedLiteral}`,
      );
    }
  }
  return { mode: stage1.mode, taskId: binding.taskId };
}

function validateOfficeCap09aConsumerGovernanceMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01;
  const target = binding.targetPr;

  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE CAP-09A consumer governance materialization requires its exact task, branch and M/M/A scope',
    );
  }

  const semanticMarker = buildAuthorityMarker(target.semanticAuthority);
  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(semanticMarker) ||
    gitTreeEntry(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'OFFICE_CAP09A_CONSUMER_EXECUTION_GRANT_REUSED',
      'OFFICE CAP-09A consumer SA/EG tuple has already been materialized',
    );
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(decisionLog, target.semanticAuthority);
  for (const literal of target.decisionLogRequiredLiterals) {
    if (!decisionLog.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer decision-log is missing ${literal}`,
      );
    }
  }

  const ownerDecisionsPath = target.changedPaths.find(
    ({ path: p }) => p === 'project/docs/governance/OFFICE-OWNER-DECISIONS.md',
  ).path;
  const ownerDecisions = gitShow(head, ownerDecisionsPath, cwd);
  for (const literal of target.ownerDecisionsRequiredLiterals) {
    if (!ownerDecisions.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer OFFICE-OWNER-DECISIONS.md is missing ${literal}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  const normalizedExecutionGrant =
    normalizeOfficeCap09aExecutionGrantLiteralWhitespace(grant);
  for (const literal of target.executionGrantRequiredLiterals) {
    if (
      !normalizedExecutionGrant.includes(
        normalizeOfficeCap09aExecutionGrantLiteralWhitespace(literal),
      )
    ) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer EG is missing ${literal}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateOfficeCap09aConsumerTerminalCloseoutBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_CAP09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01;
  const bindingPr = binding.bindingPr;
  const target = binding.closeoutPr;

  if (
    taskId !== binding.taskId ||
    base !== bindingPr.baseSha ||
    headRef !== bindingPr.headRef ||
    !hasExactChangeSet(changes, bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE CAP-09A consumer terminal closeout control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    bindingPr.mode,
    bindingPr.baseSha,
    bindingPr.headRef,
    ...bindingPr.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    target.taskId,
    target.mode,
    target.originalBaseSha,
    target.headRef,
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    target.semanticAuthority.recordId,
    target.executionGrant.recordId,
    String(target.implementation.pullRequestNumber),
    target.implementation.squashSha,
    'CONSUMED / CLOSED',
    'FAIL-CLOSED',
    'PROHIBITED',
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer terminal closeout contract is missing ${expectedLiteral}`,
      );
    }
  }

  return { mode: bindingPr.mode, taskId: binding.taskId };
}

function validateOfficeCap09aConsumerTerminalCloseoutScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_CAP09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01;
  const target = binding.closeoutPr;

  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE CAP-09A consumer terminal closeout target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    target.headRef,
    target.semanticAuthority.recordId,
    target.executionGrant.recordId,
    String(target.implementation.pullRequestNumber),
    target.implementation.squashSha,
    'CONSUMED / CLOSED',
    'FAIL-CLOSED',
    'PROHIBITED',
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical OFFICE CAP-09A consumer terminal closeout binding ${expectedLiteral}`,
      );
    }
  }

  requireGitCommit(
    target.implementation.squashSha,
    'CONTROL_PLANE_BINDING_OBJECT_UNAVAILABLE',
    cwd,
  );
  if (!gitIsAncestor(target.implementation.squashSha, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE CAP-09A consumer implementation squash is not an ancestor of the closeout base',
    );
  }

  const implementationSubject = runGit(
    ['show', '-s', '--format=%s', target.implementation.squashSha],
    cwd,
  ).stdout.trim();
  if (
    !implementationSubject.endsWith(
      `(#${target.implementation.pullRequestNumber})`,
    )
  ) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE CAP-09A consumer implementation commit is not bound to PR #2405',
    );
  }

  const expectedImplementationChanges = [
    {
      status: 'M',
      path: 'project/apps/api/ci-manifests/pure/office-auth-user.txt',
    },
    {
      status: 'A',
      path:
        'project/apps/api/src/modules/staff/__tests__/staff-cap09a-consumer.spec.ts',
    },
    {
      status: 'M',
      path: 'project/apps/api/src/modules/staff/staff.controller.ts',
    },
    {
      status: 'M',
      path: 'project/apps/api/src/modules/staff/staff.service.ts',
    },
  ];
  const implementationChanges = parseGitChanges(
    `${target.implementation.squashSha}^`,
    target.implementation.squashSha,
    cwd,
  );
  if (!hasExactChangeSet(implementationChanges, expectedImplementationChanges)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE CAP-09A consumer implementation does not consume the exact M/A/M/M four-path scope',
    );
  }

  const staffServicePath =
    'project/apps/api/src/modules/staff/staff.service.ts';
  const staffServiceDiff = runGit(
    [
      'diff',
      '--unified=0',
      `${target.implementation.squashSha}^`,
      target.implementation.squashSha,
      '--',
      staffServicePath,
    ],
    cwd,
  ).stdout;
  for (const auditConsumerLiteral of [
    '+import { AuditService } from',
    'await auditConsumer.logInTransaction(',
    "policyRef: 'OFFICE-GOVERNANCE:OFF-INV-08'",
  ]) {
    if (!staffServiceDiff.includes(auditConsumerLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer implementation is missing AuditService evidence ${auditConsumerLiteral}`,
      );
    }
  }

  const baseDecisionBlob = gitBlobSha(
    base,
    target.semanticAuthority.path,
    'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
    cwd,
  );
  const headDecisionBlob = gitBlobSha(
    head,
    target.semanticAuthority.path,
    'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
    cwd,
  );
  if (baseDecisionBlob !== headDecisionBlob) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'decision-log.md cannot change in the OFFICE CAP-09A consumer terminal closeout PR',
    );
  }
  const semanticAuthority = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(semanticAuthority, target.semanticAuthority);

  const baseGrant = gitShow(base, target.executionGrant.path, cwd);
  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  const appendedReceipt = grant.slice(baseGrant.length);
  if (
    !grant.startsWith(baseGrant) ||
    !appendedReceipt.startsWith('\n## Terminal consumption receipt\n') ||
    countOccurrences(grant, '## Terminal consumption receipt') !== 1
  ) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE CAP-09A consumer terminal receipt must be one append-only section',
    );
  }

  for (const grantLiteral of [
    'TASK STATUS                : CLOSED',
    'CHANGE STATUS              : MERGED',
    'DELIVERY STATUS            : PASS',
    'SEMANTIC AUTHORITY         : CANONICAL',
    `SEMANTIC AUTHORITY RECORD  : ${target.semanticAuthority.recordId}`,
    'EXECUTION GRANT            : CONSUMED / CLOSED',
    `EXECUTION GRANT RECORD     : ${target.executionGrant.recordId}`,
    `IMPLEMENTATION PR          : #${target.implementation.pullRequestNumber}`,
    `IMPLEMENTATION SHA         : ${target.implementation.squashSha}`,
    'IMPLEMENTATION SCOPE       : 4 PATHS / VERIFIED',
    'AUDITSERVICE CONSUMER      : TRANSACTIONAL / VERIFIED',
    'REQUIRED CI                : 9/9 PASS',
    'PRODUCER                   : DORMANT_CANONICAL / NOT_AUTHORIZED / DO NOT OPEN',
    'PRODUCTION ACTIVATION      : PROHIBITED',
    'F03 / P8 SUCCESSOR         : NOT AUTO-STARTED',
    'SECOND USE                 : FAIL-CLOSED',
    'WAITING FOR OWNER          : NO FOR CLOSEOUT — RETURN TO PAGE-O0',
  ]) {
    if (!appendedReceipt.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer terminal receipt is missing ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function normalizeOfficeCap09aExecutionGrantLiteralWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function validateOfficeCap09aConsumerWhitespaceRepairBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01;
  const stage1 = binding.bindingPr;
  const target = binding.targetPr;

  if (
    base !== stage1.baseSha ||
    headRef !== stage1.headRef ||
    taskId !== binding.taskId ||
    !hasExactChangeSet(changes, stage1.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE CAP-09A consumer validator whitespace repair binding requires its exact base, task, branch and M/M/M scope',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    stage1.mode,
    stage1.baseSha,
    stage1.headRef,
    target.taskId,
    target.mode,
    target.headRef,
    ...stage1.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer validator whitespace repair contract is missing ${expectedLiteral}`,
      );
    }
  }
  return { mode: stage1.mode, taskId: binding.taskId };
}

function validateOfficeCap09aConsumerWhitespaceRepairScope(options) {
  const { base, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01;
  const target = binding.targetPr;

  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE CAP-09A consumer validator whitespace repair requires its exact task, branch and M/M scope',
    );
  }

  const contract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    target.taskId,
    target.mode,
    target.headRef,
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE CAP-09A consumer validator whitespace repair target contract is missing ${expectedLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function assertOfficeF03F04BindingContractAtRef(ref, target, cwd = REPO_ROOT) {
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  if (!gitTreeEntry(ref, binding.contractPath, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F03/F04 binding contract is absent from the execution base',
    );
  }
  const contract = gitShow(ref, binding.contractPath, cwd);
  const expectedLiterals = [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    target.taskId,
    target.mode,
    target.headRef,
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
  ];
  if (target.semanticAuthority) {
    expectedLiterals.push(target.semanticAuthority.recordId);
  }
  if (target.executionGrant) {
    expectedLiterals.push(target.executionGrant.recordId);
  }
  for (const literal of expectedLiterals) {
    if (!contract.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F03/F04 binding contract is missing ${literal}`,
      );
    }
  }
  return contract;
}

function assertOfficeF03AuthorityAtRef(ref, cwd = REPO_ROOT) {
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const authority = binding.f03AuthorityPr;
  if (
    !gitTreeEntry(ref, authority.semanticAuthority.path, cwd) ||
    !gitTreeEntry(ref, authority.executionGrant.path, cwd)
  ) {
    reject(
      'OFFICE_F03_AUTHORITY_REQUIRED',
      'F03 implementation requires canonical SA01 and EG01 on its base',
    );
  }

  const decisionLog = gitShow(ref, authority.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(decisionLog, authority.semanticAuthority);
  for (const literal of authority.decisionLogRequiredLiterals) {
    if (!decisionLog.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F03 decision-log is missing ${literal}`,
      );
    }
  }

  const grant = gitShow(ref, authority.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, authority.executionGrant);
  assertExactSemanticBinding(grant, authority.semanticAuthority);
  for (const literal of authority.executionGrantRequiredLiterals) {
    if (!grant.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F03 EG is missing ${literal}`,
      );
    }
  }
}

function officeF03ImplementationWasDelivered(ref, cwd = REPO_ROOT) {
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const grantPath = binding.f03AuthorityPr.executionGrant.path;
  const implementationPath = binding.f03ImplementationPr.changedPaths[0].path;
  const additions = runGit(
    ['log', '--format=%H', '--diff-filter=A', ref, '--', grantPath],
    cwd,
  ).stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (additions.length !== 1) {
    reject(
      'OFFICE_F03_EXECUTION_GRANT_HISTORY_INVALID',
      'F03 EG01 must have exactly one canonical addition commit',
    );
  }
  const changedAfterAuthority = runGit(
    ['diff', '--name-only', `${additions[0]}..${ref}`, '--', implementationPath],
    cwd,
  ).stdout.trim();
  return changedAfterAuthority === implementationPath;
}

function validateOfficeF03F04AuthorityBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const stage = binding.bindingPr;
  if (
    base !== stage.baseSha ||
    headRef !== stage.headRef ||
    taskId !== binding.taskId ||
    !hasExactChangeSet(changes, stage.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F03/F04 authority binding requires its exact base, task, branch and M/M/M scope',
    );
  }
  for (const target of [
    binding.f03AuthorityPr,
    binding.f03ImplementationPr,
    binding.f04ReconciliationPr,
  ]) {
    assertOfficeF03F04BindingContractAtRef(head, target, cwd);
  }
  return { mode: stage.mode, taskId: binding.taskId };
}

function validateOfficeF03AuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const target = binding.f03AuthorityPr;
  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F03 authority materialization requires its exact task, branch and M/A scope',
    );
  }
  assertOfficeF03F04BindingContractAtRef(base, target, cwd);

  const semanticMarker = buildAuthorityMarker(target.semanticAuthority);
  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(semanticMarker) ||
    gitTreeEntry(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'OFFICE_F03_EXECUTION_GRANT_REUSED',
      'OFFICE F03 SA/EG tuple has already been materialized',
    );
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(decisionLog, target.semanticAuthority);
  for (const literal of target.decisionLogRequiredLiterals) {
    if (!decisionLog.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F03 decision-log is missing ${literal}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const literal of target.executionGrantRequiredLiterals) {
    if (!grant.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F03 EG is missing ${literal}`,
      );
    }
  }
  return { mode: target.mode, taskId: target.taskId };
}

function validateOfficeF03ImplementationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const target = binding.f03ImplementationPr;
  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F03 implementation requires its exact task, branch and one-file M scope',
    );
  }
  assertOfficeF03F04BindingContractAtRef(base, target, cwd);
  assertOfficeF03AuthorityAtRef(base, cwd);
  if (officeF03ImplementationWasDelivered(base, cwd)) {
    reject(
      'OFFICE_F03_EXECUTION_GRANT_REUSED',
      'OFFICE F03 EG01 has already been consumed by an implementation delivery',
    );
  }

  const implementation = gitShow(head, target.changedPaths[0].path, cwd);
  for (const literal of target.requiredLiterals) {
    if (!implementation.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F03 implementation is missing required matrix literal ${literal}`,
      );
    }
  }
  return { mode: target.mode, taskId: target.taskId };
}

function validateOfficeF04StatusReconciliationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  const target = binding.f04ReconciliationPr;
  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F04 reconciliation requires its exact task, branch and M/A/M/M scope',
    );
  }
  assertOfficeF03F04BindingContractAtRef(base, target, cwd);
  assertOfficeF03AuthorityAtRef(base, cwd);
  if (!officeF03ImplementationWasDelivered(base, cwd)) {
    reject(
      'OFFICE_F03_TERMINAL_REQUIRED',
      'OFFICE F04 reconciliation requires the canonical F03 implementation delivery',
    );
  }

  const semanticMarker = buildAuthorityMarker(target.semanticAuthority);
  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(semanticMarker) ||
    gitTreeEntry(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'OFFICE_F04_EXECUTION_GRANT_REUSED',
      'OFFICE F04 SA/EG tuple has already been materialized or consumed',
    );
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(decisionLog, target.semanticAuthority);
  for (const literal of target.decisionLogRequiredLiterals) {
    if (!decisionLog.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F04 decision-log is missing ${literal}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const literal of target.executionGrantRequiredLiterals) {
    if (!grant.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F04 EG is missing ${literal}`,
      );
    }
  }

  const orderPath = target.changedPaths[2].path;
  const registerPath = target.changedPaths[3].path;
  const order = gitShow(head, orderPath, cwd);
  const register = gitShow(head, registerPath, cwd);
  try {
    JSON.parse(register);
  } catch {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F04 successor task register must remain valid JSON',
    );
  }
  const reconciliation = `${order}\n${register}`;
  for (const literal of target.reconciliationRequiredLiterals) {
    if (!reconciliation.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F04 reconciliation records are missing ${literal}`,
      );
    }
  }
  return { mode: target.mode, taskId: target.taskId };
}

function assertOfficeF07BindingContractAtRef(ref, target, cwd = REPO_ROOT) {
  const binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  if (!gitTreeEntry(ref, binding.contractPath, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F07 binding contract is absent from the execution base',
    );
  }
  const contract = gitShow(ref, binding.contractPath, cwd);
  const expectedLiterals = [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    target.taskId,
    target.mode,
    target.headRef,
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    ...binding.physicalTargets.flatMap(({ targetId, absolutePath }) => [
      targetId,
      absolutePath,
    ]),
  ];
  if (target.semanticAuthority) {
    expectedLiterals.push(target.semanticAuthority.recordId);
  }
  if (target.executionGrant) {
    expectedLiterals.push(target.executionGrant.recordId);
  }
  for (const literal of expectedLiterals) {
    if (!contract.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F07 binding contract is missing ${literal}`,
      );
    }
  }
  return contract;
}

function assertOfficeF07AuthorityAtRef(ref, cwd = REPO_ROOT) {
  const binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  const authority = binding.authorityPr;
  if (
    !gitTreeEntry(ref, authority.semanticAuthority.path, cwd) ||
    !gitTreeEntry(ref, authority.executionGrant.path, cwd)
  ) {
    reject(
      'OFFICE_F07_AUTHORITY_REQUIRED',
      'F07 execution/closure requires canonical SA01 and EG01 on its base',
    );
  }

  const decisionLog = gitShow(ref, authority.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(decisionLog, authority.semanticAuthority);
  for (const literal of [
    ...authority.decisionLogRequiredLiterals,
    ...binding.physicalTargets.flatMap(({ targetId, absolutePath }) => [
      targetId,
      absolutePath,
    ]),
  ]) {
    if (!decisionLog.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F07 decision-log is missing ${literal}`,
      );
    }
  }

  const grant = gitShow(ref, authority.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, authority.executionGrant);
  assertExactSemanticBinding(grant, authority.semanticAuthority);
  for (const literal of [
    ...authority.executionGrantRequiredLiterals,
    ...binding.physicalTargets.flatMap(({ targetId, absolutePath }) => [
      targetId,
      absolutePath,
    ]),
  ]) {
    if (!grant.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F07 EG is missing ${literal}`,
      );
    }
  }
}

function assertOfficeF07PhysicalTargetEvidence(content) {
  const binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  const targetIdLines = content.match(/^targetId[\t ]*:[\t ]*.+$/gm) || [];
  const absolutePathLines = content.match(/^absolutePath[\t ]*:[\t ]*.+$/gm) || [];
  if (
    targetIdLines.length !== binding.physicalTargets.length ||
    absolutePathLines.length !== binding.physicalTargets.length
  ) {
    reject(
      'OFFICE_F07_PHYSICAL_TARGET_SCOPE_FORBIDDEN',
      'F07 evidence must contain exactly two targetId and absolutePath records',
    );
  }

  const allowedClassifications = [
    'ACTIVE_OWNER_WIP',
    'RECOVERABLE_UNMERGED',
    'CLEAN_MERGED_RESIDUAL',
    'UNREGISTERED_EMPTY_SKELETON',
    'STALE_REPARSE_ENTRY',
    'UNKNOWN / OWNER_DECISION_REQUIRED',
  ];
  for (const { targetId, absolutePath } of binding.physicalTargets) {
    const targetRecord = new RegExp(
      `^targetId[\\t ]*:[\\t ]*${escapeRegExp(targetId)}[\\t ]*$` +
        `[\\s\\S]*?^absolutePath[\\t ]*:[\\t ]*${escapeRegExp(absolutePath)}[\\t ]*$` +
        `[\\s\\S]*?^classification[\\t ]*:[\\t ]*(?:${allowedClassifications.map(escapeRegExp).join('|')})[\\t ]*$` +
        `[\\s\\S]*?^disposition[\\t ]*:[\\t ]*\\S.*$` +
        `[\\s\\S]*?^physicalState[\\t ]*:[\\t ]*\\S.*$` +
        `[\\s\\S]*?^recoveryStatus[\\t ]*:[\\t ]*\\S.*$`,
      'm',
    );
    if (!targetRecord.test(content)) {
      reject(
        'OFFICE_F07_PHYSICAL_TARGET_SCOPE_FORBIDDEN',
        `F07 evidence is missing the exact bounded record for ${targetId}`,
      );
    }
  }
}

function validateOfficeF07OrphanDispositionBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  const stage = binding.bindingPr;
  if (
    base !== stage.baseSha ||
    headRef !== stage.headRef ||
    taskId !== binding.taskId ||
    !hasExactChangeSet(changes, stage.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F07 orphan disposition binding requires its exact base, task, branch and M/M/M scope',
    );
  }
  for (const target of [binding.authorityPr, binding.closurePr]) {
    assertOfficeF07BindingContractAtRef(head, target, cwd);
  }
  return { mode: stage.mode, taskId: binding.taskId };
}

function validateOfficeF07AuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  const target = binding.authorityPr;
  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F07 authority materialization requires its exact task, branch and M/A scope',
    );
  }
  assertOfficeF07BindingContractAtRef(base, target, cwd);

  const semanticMarker = buildAuthorityMarker(target.semanticAuthority);
  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(semanticMarker) ||
    gitTreeEntry(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'OFFICE_F07_EXECUTION_GRANT_REUSED',
      'OFFICE F07 SA/EG tuple has already been materialized',
    );
  }
  assertOfficeF07AuthorityAtRef(head, cwd);
  return { mode: target.mode, taskId: target.taskId };
}

function validateOfficeF07OrphanDispositionScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  const target = binding.closurePr;
  if (
    headRef !== target.headRef ||
    taskId !== target.taskId ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F07 execution/closure requires its exact task, branch and A/M/M scope',
    );
  }
  assertOfficeF07BindingContractAtRef(base, target, cwd);
  assertOfficeF07AuthorityAtRef(base, cwd);
  if (gitTreeEntry(base, target.changedPaths[0].path, cwd)) {
    reject(
      'OFFICE_F07_EXECUTION_GRANT_REUSED',
      'OFFICE F07 EG01 has already been consumed by a closure delivery',
    );
  }

  const evidence = gitShow(head, target.changedPaths[0].path, cwd);
  assertOfficeF07PhysicalTargetEvidence(evidence);
  const order = gitShow(head, target.changedPaths[1].path, cwd);
  const register = gitShow(head, target.changedPaths[2].path, cwd);
  try {
    JSON.parse(register);
  } catch {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F07 successor task register must remain valid JSON',
    );
  }
  const closure = `${evidence}\n${order}\n${register}`;
  for (const literal of target.requiredLiterals) {
    if (!closure.includes(literal)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `OFFICE F07 closure records are missing ${literal}`,
      );
    }
  }
  return { mode: target.mode, taskId: target.taskId };
}

function validateNafakaTerminalStateCloseoutScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  const closeout = binding.closeoutPr;

  if (
    headRef !== closeout.headRef ||
    taskId !== closeout.taskId ||
    !hasExactChangeSet(changes, closeout.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'Nafaka terminal reconciliation closeout requires its exact task, branch and EG-only scope',
    );
  }

  const decisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(decisionLog, target.semanticAuthority);
  const baseGrant = gitShow(base, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(baseGrant, target.executionGrant);
  assertExactSemanticBinding(baseGrant, target.semanticAuthority);
  if (
    baseGrant.includes('STATUS: CONSUMED / CLOSED') ||
    baseGrant.includes('TERMINAL RECEIPT')
  ) {
    reject(
      'NAFAKA_TERMINAL_EXECUTION_GRANT_REUSED',
      'Nafaka terminal reconciliation EG is already consumed',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const receiptLiteral of [
    'STATUS: CONSUMED / CLOSED',
    'SECOND USE: FAIL-CLOSED',
    'TERMINAL RECEIPT',
    'TASK RESULT: CLOSED / CANONICAL / PASS',
    'NAFAKA: CLOSED / CANONICAL / UYAP-CONSUMABLE',
    'PRODUCTION SIGNATURES: 0/3 / PENDING_NOT_EXECUTED',
    'RUNTIME: DORMANT / DEFAULT OFF',
    'UYAP: HOLD',
    `reconciliationMergeSha : ${base}`,
    `effectiveMainSha : ${base}`,
  ]) {
    if (!grant.includes(receiptLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `Nafaka terminal receipt is missing ${receiptLiteral}`,
      );
    }
  }
  return { mode: closeout.mode, taskId: closeout.taskId };
}

/**
 * Extract the terminal-bootstrap declaration block from a copy of this guard.
 * Used to compare the base and head copies byte-for-byte.
 */
function extractTransitionBootstrapDeclaration(source) {
  const marker = 'const MERGE_FLOW_TRANSITION_TERMINAL_BOOTSTRAP_R01 = Object.freeze({';
  const start = source.indexOf(marker);
  if (start === -1) return null;
  const end = source.indexOf('\n});', start);
  if (end === -1) return null;
  return source.slice(start, end + 4);
}

/**
 * Authorise the transition pull request.
 *
 * The authority is read from the BASE commit and must be byte-identical to the
 * head copy: a pull request that edits its own authorisation is rejected, so
 * the authority always predates the change it authorises. Beyond that the
 * branch and the exact M/M/M tuple must match the owner-pinned declaration —
 * no widening, no extra path, no status substitution.
 */
function validateTransitionBootstrapScope(options) {
  const { base, head, headRef, changes, cwd = REPO_ROOT } = options;
  const binding = MERGE_FLOW_TRANSITION_TERMINAL_BOOTSTRAP_R01;
  const guardPath = 'project/scripts/governance-coordination.cjs';

  if (headRef !== binding.headRef || !hasExactChangeSet(changes, binding.changedPaths)) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'transition bootstrap requires its exact branch and M/M/M scope',
    );
  }

  const baseDeclaration = extractTransitionBootstrapDeclaration(gitShow(base, guardPath, cwd));
  if (baseDeclaration === null) {
    reject(
      'TRANSITION_BOOTSTRAP_AUTHORITY_MISSING',
      'the terminal bootstrap declaration is absent from the base commit; '
        + 'authority must predate the change it authorises',
    );
  }
  const headDeclaration = extractTransitionBootstrapDeclaration(gitShow(head, guardPath, cwd));
  if (headDeclaration !== baseDeclaration) {
    reject(
      'TRANSITION_BOOTSTRAP_SELF_AUTHORIZATION',
      'the transition pull request modifies its own authorisation',
    );
  }
  if (binding.reusable !== false) {
    reject('TRANSITION_BOOTSTRAP_REUSE_FORBIDDEN', 'the terminal bootstrap is single-use');
  }
  return { mode: binding.mode, taskId: binding.taskId };
}

function officeF01Stage1ContractLiterals(binding) {
  const stage2 = binding.stage2;
  return [
    `bootstrapId : ${binding.bootstrapId}`,
    `programId : ${binding.programId}`,
    `wave : ${binding.wave}`,
    `taskId : ${binding.taskId}`,
    `mode : ${binding.mode}`,
    `baseSha : ${binding.baseSha}`,
    `headRef : ${binding.headRef}`,
    `executionMode : ${binding.executionMode}`,
    `workspace : ${binding.workspace}`,
    `priority : ${binding.priority}`,
    `ownerName : ${binding.ownerName}`,
    `ownerRole : ${binding.ownerRole}`,
    `ownerDecisions : ${binding.ownerDecisions}`,
    `reRatification : ${binding.reRatification}`,
    `targetSuccessorTaskId : ${binding.targetSuccessorTaskId}`,
    `finalImplementationTaskId : ${binding.finalImplementationTaskId}`,
    ...binding.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    `stage2TaskId : ${stage2.taskId}`,
    `stage2Mode : ${stage2.mode}`,
    `stage2HeadRef : ${stage2.contractHeadRef || stage2.headRef}`,
    `stage2StatusTuple : ${stage2.statusTuple}`,
    `stage2PathCount : ${stage2.pathCount}`,
    `stage2Eligibility : ${stage2.eligibility}`,
    `stage2Dispatchable : ${stage2.dispatchable}`,
    `stage2Mutation : ${stage2.mutation}`,
    `futureSemanticAuthorityId : ${stage2.semanticAuthorityId}`,
    `futureSemanticAuthorityPath : ${stage2.semanticAuthorityPath}`,
    `futureExecutionGrantId : ${stage2.executionGrantId}`,
    `futureExecutionGrantPath : ${stage2.executionGrantPath}`,
    ...stage2.changedPaths.map(
      ({ status, path: repoPath }) => `stage2Scope : ${status} ${repoPath}`,
    ),
    'stage2AuthorityMaterialization : NOT AUTHORIZED',
    'ownerDecisionMaterialization : NOT AUTHORIZED',
    'officeImplementation : NOT AUTHORIZED',
    'schemaMigration : NOT AUTHORIZED',
    'productionActivation : NOT AUTHORIZED',
    'stage1GrantReuseForStage2 : PROHIBITED',
    'distinctSemanticAndExecutionLocators : REQUIRED',
    'exactAllowlist : REQUIRED',
  ];
}

function validateOfficeF01Stage2Tuple(changes, context = {}) {
  const binding =
    OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01;
  const stage2 = binding.stage2;
  if (context.headRef !== undefined && context.headRef !== stage2.headRef) {
    reject(
      'OFFICE_F01_STAGE2_BRANCH_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires its deterministic successor branch',
    );
  }
  if (context.programId !== undefined && context.programId !== binding.programId) {
    reject(
      'OFFICE_F01_STAGE2_PROGRAM_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the owner-pinned program',
    );
  }
  if (context.taskId !== undefined && context.taskId !== stage2.taskId) {
    reject(
      'OFFICE_F01_STAGE2_TASK_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the owner-pinned successor task',
    );
  }
  if (context.bootstrapId !== undefined && context.bootstrapId !== binding.bootstrapId) {
    reject(
      'OFFICE_F01_BOOTSTRAP_ID_MISMATCH',
      'OFFICE F01 Stage 2 tuple cannot reuse another bootstrap identity',
    );
  }
  if (
    context.executionMode !== undefined &&
    context.executionMode !== binding.executionMode
  ) {
    reject(
      'OFFICE_F01_STAGE2_EXECUTION_MODE_MISMATCH',
      'OFFICE F01 Stage 2 tuple cannot reuse a different execution mode',
    );
  }
  if (context.ownerName !== undefined && context.ownerName !== binding.ownerName) {
    reject(
      'OFFICE_F01_STAGE2_OWNER_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the owner identity bound by Stage 1',
    );
  }
  if (
    context.ownerDecisions !== undefined &&
    context.ownerDecisions !== binding.ownerDecisions
  ) {
    reject(
      'OFFICE_F01_STAGE2_DECISION_COUNT_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the ratified 8/8 decision count',
    );
  }
  if (context.existingAuthority) {
    reject(
      'OFFICE_F01_EXISTING_AUTHORITY_CONFLICT',
      'an existing OFFICE F01 authority record blocks Stage 2 eligibility reuse',
    );
  }
  if (context.duplicateSemanticAuthority) {
    reject(
      'OFFICE_F01_DUPLICATE_SA_FORBIDDEN',
      'duplicate future semantic authority is forbidden',
    );
  }
  if (context.duplicateExecutionGrant) {
    reject(
      'OFFICE_F01_DUPLICATE_EG_FORBIDDEN',
      'duplicate future execution grant is forbidden',
    );
  }
  if (
    context.semanticAuthorityId !== undefined &&
    context.semanticAuthorityId !== stage2.semanticAuthorityId
  ) {
    reject(
      'OFFICE_F01_STAGE2_SA_ID_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the owner-pinned semantic authority ID',
    );
  }
  if (
    context.executionGrantId !== undefined &&
    context.executionGrantId !== stage2.executionGrantId
  ) {
    reject(
      'OFFICE_F01_STAGE2_EG_ID_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the owner-pinned execution grant ID',
    );
  }
  if (
    context.stage1GrantTaskId !== undefined &&
    context.stage1GrantTaskId === binding.taskId
  ) {
    reject(
      'OFFICE_F01_STAGE2_GRANT_REUSE_FORBIDDEN',
      'Stage 1 execution authority cannot be reused for Stage 2',
    );
  }
  if (
    context.stage1GrantTaskId !== undefined &&
    context.stage1GrantTaskId !== binding.taskId &&
    context.stage1GrantTaskId !== stage2.taskId
  ) {
    reject(
      'OFFICE_F01_STAGE2_EXECUTION_AUTHORITY_MISMATCH',
      'Stage 2 requires its own task-bound execution authority',
    );
  }
  if (
    context.semanticAuthorityPath !== undefined &&
    context.executionGrantPath !== undefined &&
    context.semanticAuthorityPath === context.executionGrantPath
  ) {
    reject(
      'OFFICE_F01_STAGE2_AUTHORITY_LOCATOR_COLLISION',
      'future semantic and execution authority locators must remain distinct',
    );
  }
  if (
    context.semanticAuthorityPath !== undefined &&
    context.semanticAuthorityPath !== stage2.semanticAuthorityPath
  ) {
    reject(
      'OFFICE_F01_STAGE2_SA_PATH_INVALID',
      'OFFICE F01 Stage 2 semantic authority path is fixed to decision-log.md',
    );
  }
  if (
    context.executionGrantPath !== undefined &&
    context.executionGrantPath !== stage2.executionGrantPath
  ) {
    reject(
      'OFFICE_F01_STAGE2_EG_PATH_INVALID',
      'OFFICE F01 Stage 2 execution grant path is fixed to the future EG file',
    );
  }
  if (!hasExactChangeSet(changes, stage2.changedPaths)) {
    reject(
      'OFFICE_F01_STAGE2_SCOPE_MISMATCH',
      'OFFICE F01 Stage 2 tuple requires the exact M/A/A/A four-file scope',
    );
  }
  return {
    mode: stage2.mode,
    taskId: stage2.taskId,
    eligibility: stage2.eligibility,
    dispatchable: stage2.dispatchable,
    mutation: stage2.mutation,
  };
}

function validateOfficeF01Stage1BindingScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01;
  const exactBase = rootStage1PublicationBaseIsValid(base, cwd, {
    bindingPr: binding,
  });
  if (
    taskId !== binding.taskId ||
    (mode && mode !== binding.mode) ||
    !exactBase ||
    headRef !== binding.headRef ||
    !hasExactChangeSet(changes, binding.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F01 Stage 1 binding base, branch, task, mode, or exact M/M/M scope mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of officeF01Stage1ContractLiterals(binding)) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact OFFICE F01 Stage 1 binding ${expectedLiteral}`,
      );
    }
  }
  return { mode: binding.mode, taskId: binding.taskId };
}

function validateOfficeF01Stage2ValidatorReconciliationBindingScope(options) {
  const {
    base,
    head,
    headRef,
    changes,
    taskId,
    mode,
    cwd = REPO_ROOT,
  } = options;
  const repair = OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  if (
    taskId !== repair.taskId ||
    (mode && mode !== repair.mode) ||
    !officeF01ValidatorRepairBaseIsValid(base, cwd) ||
    ![repair.headRef, repair.followupHeadRef].includes(headRef) ||
    !hasExactChangeSet(changes, repair.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE F01 Stage 2 validator reconciliation requires its exact base, branch, task and M/M/M scope',
    );
  }

  if (sha256(repair.ownerRatificationEvidence.exactExcerpt) !== repair.ownerRatificationEvidence.excerptSha256) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F01 validator reconciliation owner evidence hash is not self-consistent',
    );
  }

  const contract = gitShow(head, repair.contractPath, cwd);
  const requiredLiterals = [
    repair.taskId,
    repair.mode,
    repair.baseSha,
    repair.headRef,
    repair.followupHeadRef,
    repair.stage1MergeSha,
    repair.ownerName,
    repair.ownerRole,
    repair.ownerDecisions,
    repair.targetTaskId,
    repair.targetMode,
    repair.targetHeadRef,
    repair.ownerRatificationEvidence.excerptSha256,
    ...repair.changedPaths.map(({ status, path: repoPath }) => `${status} ${repoPath}`),
  ];
  for (const expectedLiteral of requiredLiterals) {
    if (countOccurrences(contract, expectedLiteral) < 1) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact OFFICE F01 validator reconciliation binding ${expectedLiteral}`,
      );
    }
  }
  if (countOccurrences(contract, repair.ownerRatificationEvidence.exactExcerpt) !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F01 validator reconciliation owner evidence excerpt must occur exactly once',
    );
  }
  if (countOccurrences(contract, repair.ownerRatificationEvidence.excerptSha256) !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'OFFICE F01 validator reconciliation owner evidence hash must occur exactly once',
    );
  }
  return { mode: repair.mode, taskId: repair.taskId };
}

function validateOfficeF01Stage2MaterializationScope(options) {
  const {
    base,
    head,
    headRef,
    changes,
    taskId,
    mode,
    cwd = REPO_ROOT,
  } = options;
  const binding =
    OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01;
  const stage2 = binding.stage2;
  const repair = OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  validateOfficeF01Stage2Tuple(changes, {
    headRef,
    programId: binding.programId,
    taskId,
    ownerName: binding.ownerName,
    ownerDecisions: binding.ownerDecisions,
    semanticAuthorityId: stage2.semanticAuthorityId,
    executionGrantId: stage2.executionGrantId,
    semanticAuthorityPath: stage2.semanticAuthorityPath,
    executionGrantPath: stage2.executionGrantPath,
  });
  if (mode && mode !== stage2.mode) {
    reject('OFFICE_F01_STAGE2_MODE_MISMATCH', 'OFFICE F01 Stage 2 mode is not canonical');
  }
  if (!gitIsAncestor(repair.stage1MergeSha, base, cwd)) {
    reject(
      'OFFICE_F01_STAGE1_ANCESTRY_MISMATCH',
      'Stage 1 merge SHA must be an ancestor of the Stage 2 materialization base',
    );
  }

  const protectedLiterals = officeF01Stage1ContractLiterals(binding);
  const baseContract = gitShow(base, binding.contractPath, cwd);
  const headContract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of protectedLiterals) {
    if (!baseContract.includes(expectedLiteral) || !headContract.includes(expectedLiteral)) {
      reject(
        'OFFICE_F01_STAGE1_BINDING_DRIFT',
        `protected Stage 1 binding literal is missing from the contract: ${expectedLiteral}`,
      );
    }
  }
  const headValidator = gitShow(head, 'project/scripts/governance-coordination.cjs', cwd);
  if (!headValidator.includes('function validateOfficeF01Stage1BindingScope')) {
    reject('OFFICE_F01_STAGE1_BINDING_DRIFT', 'protected Stage 1 validator function is missing');
  }

  const baseDecisionLog = gitShow(base, stage2.semanticAuthorityPath, cwd);
  const semanticMarker = buildAuthorityMarker({
    kind: 'SEMANTIC_AUTHORITY',
    recordId: stage2.semanticAuthorityId,
  });
  if (
    countOccurrences(baseDecisionLog, semanticMarker) !== 0 ||
    countOccurrences(baseDecisionLog, stage2.semanticAuthorityId) !== 0 ||
    gitTreeEntry(base, stage2.executionGrantPath, cwd)
  ) {
    reject(
      'OFFICE_F01_PREEXISTING_AUTHORITY_CONFLICT',
      'Stage 2 base already contains the F01 semantic authority or execution grant',
    );
  }

  const decisionLog = gitShow(head, stage2.semanticAuthorityPath, cwd);
  if (countOccurrences(decisionLog, semanticMarker) !== 1) {
    reject('OFFICE_F01_STAGE2_SA_MARKER_INVALID', 'F01 semantic authority marker must occur exactly once');
  }
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) => line.includes(semanticMarker));
  if (semanticRows.length !== 1) {
    reject('OFFICE_F01_STAGE2_SA_RECORD_INVALID', 'F01 semantic authority marker must identify one decision-log row');
  }
  for (const literal of [
    'Owner ratifies',
    'OFFICE / SHARED_CONTROL_PLANE',
    '109 unique field paths',
    'UserRole.ADMIN',
    'SUPER_ADMIN',
    'Stage 2 only',
    'production activation',
    'schema/migration',
  ]) {
    if (!semanticRows[0].includes(literal)) {
      reject('OFFICE_F01_STAGE2_SA_RECORD_INVALID', `F01 semantic authority row is missing ${literal}`);
    }
  }

  const grant = gitShow(head, stage2.executionGrantPath, cwd);
  const execution = { kind: 'EXECUTION_GRANT', path: stage2.executionGrantPath, recordId: stage2.executionGrantId };
  assertExactAuthorityMarker(grant, execution);
  assertExactSemanticBinding(grant, {
    kind: 'SEMANTIC_AUTHORITY',
    path: stage2.semanticAuthorityPath,
    recordId: stage2.semanticAuthorityId,
  });
  requireExactAuthorityTextRecord(
    grant,
    execution,
    [
      ['recordType', 'EXECUTION_GRANT'],
      ['recordId', stage2.executionGrantId],
      ['programId', binding.programId],
      ['wave', binding.wave],
      ['taskId', stage2.taskId],
      ['targetTaskId', binding.finalImplementationTaskId],
      ['ownerName', binding.ownerName],
      ['ownerRole', binding.ownerRole],
      ['executionMode', 'GO-COMPLETE — STAGE 2 ONLY'],
      ['workspaceModule', 'OFFICE / SHARED_CONTROL_PLANE'],
      ['issuedAt', '2026-08-01'],
      ['status', 'ACTIVE_AFTER_APPROVED_MERGE_SINGLE_TASK'],
      ['stage1PredecessorSha', repair.stage1MergeSha],
      ['stage2BaseSha', '9e55f0bf2b65fa3914087e6f5f21ad2c72eedd3e'],
      ['freshDerivedFieldCount', '109'],
      ['freshDerivedFieldCountSemantics', 'UNIQUE_CANONICAL_FIELDS; L1/OL LAWYER SURFACE REUSE NOT DOUBLE-COUNTED'],
      ['productionActivation', 'NOT_AUTHORIZED'],
      ['ciBypass', 'PROHIBITED'],
      ['ledgerBypass', 'PROHIBITED'],
      ['standingAuthority', 'PROHIBITED'],
      ['reusableAuthority', 'PROHIBITED'],
      ['globalAuthority', 'PROHIBITED'],
      ['semanticAuthorityRef.kind', 'SEMANTIC_AUTHORITY'],
      ['semanticAuthorityRef.path', stage2.semanticAuthorityPath],
      ['semanticAuthorityRef.recordId', stage2.semanticAuthorityId],
      ['singleUseConsumption', 'REQUIRED'],
      ['staleReuse', 'PROHIBITED'],
      ['wrongTaskReuse', 'PROHIBITED'],
    ],
    'OFFICE_F01_STAGE2_EG_RECORD_INVALID',
  );

  const contract = gitShow(head, repair.contractPath, cwd);
  if (countOccurrences(contract, repair.ownerRatificationEvidence.exactExcerpt) !== 1 ||
      sha256(repair.ownerRatificationEvidence.exactExcerpt) !== repair.ownerRatificationEvidence.excerptSha256) {
    reject('OFFICE_F01_OWNER_EVIDENCE_INVALID', 'F01 validator owner evidence must remain byte-exact and hash-bound');
  }
  return { mode: stage2.mode, taskId: stage2.taskId };
}

function officeAuthorityBootstrapContractLiterals(binding) {
  const target = binding.targetPr;
  return [
    binding.bootstrapId,
    binding.programId,
    binding.targetTaskId,
    binding.workspaceModule,
    binding.workspaceScope,
    binding.ownerName,
    binding.ownerRole,
    binding.ownerAuthorityRef,
    binding.issuedAt,
    binding.bindingPr.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    ...binding.bindingPr.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    String(binding.historicalAuthorityPr.pullRequestNumber),
    binding.historicalAuthorityPr.disposition,
    binding.historicalAuthorityPr.canonicalAuthoritySource,
    target.taskId,
    target.mode,
    target.materializationBasePolicy,
    target.headRef,
    ...target.changedPaths.map(
      ({ status, path: repoPath }) => `${status} ${repoPath}`,
    ),
    target.semanticAuthority.kind,
    target.semanticAuthority.path,
    target.semanticAuthority.recordId,
    target.executionGrant.kind,
    target.executionGrant.path,
    target.executionGrant.recordId,
    'exactPathStatusBinding : REQUIRED',
    'secondMaterialization : PROHIBITED',
    'ordinaryControlPlaneDiff : PROHIBITED',
    'requiredCiBypass : PROHIBITED',
    'publicationBasePolicy : OWNER_PINNED_START_OR_UNCHANGED_DESCENDANT',
  ];
}

function validateOfficeAuthorityBootstrapBindingScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01;
  const stage1 = binding.bindingPr;
  if (
    taskId !== stage1.taskId ||
    (mode && mode !== stage1.mode) ||
    !rootStage1PublicationBaseIsValid(base, cwd, binding) ||
    headRef !== stage1.headRef ||
    !hasExactChangeSet(changes, stage1.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE authority-bootstrap binding base, branch, task, mode, or M/M/M scope mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of officeAuthorityBootstrapContractLiterals(binding)) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact OFFICE authority-bootstrap binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: stage1.mode, taskId: stage1.taskId };
}

function parseAuthorityTextRecords(content, code) {
  const records = [];
  for (const match of content.matchAll(/```text\r?\n([\s\S]*?)\r?\n```/g)) {
    const fields = new Map();
    let invalid = false;
    for (const line of match[1].split(/\r?\n/)) {
      if (!line.trim()) continue;
      const fieldMatch = /^([A-Za-z0-9_.]+)[\t ]*:[\t ]*(.*?)[\t ]*$/.exec(line);
      if (!fieldMatch || fields.has(fieldMatch[1])) {
        invalid = true;
        break;
      }
      fields.set(fieldMatch[1], fieldMatch[2]);
    }
    if (fields.has('recordType') || fields.has('recordId')) {
      if (invalid || !fields.has('recordType') || !fields.has('recordId')) {
        reject(code, 'authority text record is partial, malformed, or duplicates a field');
      }
      records.push({ block: match[1], fields });
    }
  }
  return records;
}

function requireExactAuthorityTextRecord(content, authorityRef, expectedFields, code) {
  const records = parseAuthorityTextRecords(content, code);
  const matches = records.filter(
    ({ fields }) => fields.get('recordId') === authorityRef.recordId,
  );
  if (matches.length !== 1) {
    reject(code, `${authorityRef.recordId} structured record must occur exactly once`);
  }
  const record = matches[0];
  if (record.fields.size !== expectedFields.length) {
    reject(code, `${authorityRef.recordId} contains missing or unexpected fields`);
  }
  for (const [field, value] of expectedFields) {
    if (record.fields.get(field) !== value) {
      reject(code, `${authorityRef.recordId} field ${field} must equal ${value}`);
    }
  }
  return { record, records };
}

function countAuthorityMarkers(content) {
  const counts = new Map();
  const pattern = /<!-- GOV-COORD-AUTHORITY kind=[A-Z_]+ recordId=[A-Za-z0-9-]+ -->/g;
  for (const marker of content.match(pattern) || []) {
    counts.set(marker, (counts.get(marker) || 0) + 1);
  }
  return counts;
}

function assertOnlyExactAuthorityMarkerAdded(baseContent, headContent, authorityRef) {
  const expectedMarker = buildAuthorityMarker(authorityRef);
  const baseCounts = countAuthorityMarkers(baseContent);
  const headCounts = countAuthorityMarkers(headContent);
  const markers = new Set([...baseCounts.keys(), ...headCounts.keys()]);
  for (const marker of markers) {
    const expectedCount =
      (baseCounts.get(marker) || 0) + (marker === expectedMarker ? 1 : 0);
    if ((headCounts.get(marker) || 0) !== expectedCount) {
      reject(
        'OFFICE_BOOTSTRAP_AUTHORITY_CONFLICT',
        'decision-log authority marker delta must contain only the exact OFFICE SA record',
      );
    }
  }
}

function validateOfficeAuthorityMaterializationContent(
  baseDecisionLog,
  decisionLog,
  grant,
  materializationBaseSha,
  binding = OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01,
) {
  const target = binding.targetPr;
  const semantic = target.semanticAuthority;
  const execution = target.executionGrant;

  validateRootAuthorityReferencePair(semantic, execution, target);
  assertOnlyExactAuthorityMarkerAdded(baseDecisionLog, decisionLog, semantic);
  const semanticMarker = assertExactRootMarker(
    decisionLog,
    semantic,
    'OFFICE_BOOTSTRAP_SA_RECORD_INVALID',
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(line, semanticMarker, semantic.recordId),
    );
  if (semanticRows.length !== 1) {
    reject(
      'OFFICE_BOOTSTRAP_SA_RECORD_INVALID',
      'OFFICE semantic marker must identify exactly one decision-log row',
    );
  }

  const semanticResult = requireExactAuthorityTextRecord(
    decisionLog,
    semantic,
    [
      ['recordType', semantic.kind],
      ['recordId', semantic.recordId],
      ['programId', binding.programId],
      ['taskId', binding.targetTaskId],
      ['ownerName', binding.ownerName],
      ['ownerRole', binding.ownerRole],
      ['decision', 'RATIFIED'],
      ['issuedAt', binding.issuedAt],
      ['status', 'ACTIVE_AFTER_APPROVED_MERGE'],
      ['exactTaskBinding', 'REQUIRED'],
      ['exactPrBinding', 'REQUIRED'],
      ['exactHeadBinding', 'REQUIRED'],
      ['exactScopeBinding', 'REQUIRED'],
      ['requiredChecksBinding', 'REQUIRED'],
      ['singleUseConsumption', 'REQUIRED'],
      ['staleReuse', 'PROHIBITED'],
      ['wrongTaskReuse', 'PROHIBITED'],
      ['manualFallback', 'EMERGENCY_ONLY'],
      ['productionActivation', 'NOT_AUTHORIZED'],
      ['standingAuthority', 'PROHIBITED'],
      ['reusableAuthority', 'PROHIBITED'],
      ['globalAuthority', 'PROHIBITED'],
    ],
    'OFFICE_BOOTSTRAP_SA_RECORD_INVALID',
  );
  for (const { fields } of semanticResult.records) {
    if (
      fields.get('recordType') === semantic.kind &&
      fields.get('recordId') !== semantic.recordId &&
      (fields.get('programId') === binding.programId ||
        fields.get('taskId') === binding.targetTaskId)
    ) {
      reject(
        'OFFICE_BOOTSTRAP_AUTHORITY_CONFLICT',
        'conflicting OFFICE semantic authority record exists',
      );
    }
  }

  assertExactRootMarker(
    grant,
    execution,
    'OFFICE_BOOTSTRAP_EG_RECORD_INVALID',
  );
  const executionResult = requireExactAuthorityTextRecord(
    grant,
    execution,
    [
      ['recordType', execution.kind],
      ['recordId', execution.recordId],
      ['programId', binding.programId],
      ['taskId', binding.targetTaskId],
      ['ownerName', binding.ownerName],
      ['ownerRole', binding.ownerRole],
      ['ownerAuthorityRef', binding.ownerAuthorityRef],
      ['executionMode', 'GO-COMPLETE'],
      ['workspaceModule', binding.workspaceModule],
      ['workspaceScope', binding.workspaceScope],
      ['issuedAt', binding.issuedAt],
      ['status', 'ACTIVE_AFTER_APPROVED_MERGE_SINGLE_TASK'],
      ['materializationBaseSha', materializationBaseSha],
      ['productionActivation', 'NOT_AUTHORIZED'],
      ['ciBypass', 'PROHIBITED'],
      ['ledgerBypass', 'PROHIBITED'],
      ['standingAuthority', 'PROHIBITED'],
      ['reusableAuthority', 'PROHIBITED'],
      ['semanticAuthorityRef.kind', semantic.kind],
      ['semanticAuthorityRef.path', semantic.path],
      ['semanticAuthorityRef.recordId', semantic.recordId],
    ],
    'OFFICE_BOOTSTRAP_EG_RECORD_INVALID',
  );
  if (executionResult.records.length !== 1) {
    reject(
      'OFFICE_BOOTSTRAP_AUTHORITY_CONFLICT',
      'execution-grant file must contain only the exact OFFICE EG record',
    );
  }
}

function validateOfficeAuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const binding =
    OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    (mode && mode !== target.mode) ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'OFFICE authority materialization branch, task, mode, or exact M/A scope mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of officeAuthorityBootstrapContractLiterals(binding)) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current R02 base is missing canonical OFFICE binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalRootAuthorityBootstrapBindingCommit(base, cwd, binding);

  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(target.semanticAuthority.recordId) ||
    rootBootstrapGitBlobSha(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'ROOT_BOOTSTRAP_MODE_CONSUMED',
      'OFFICE authority records already exist at the materialization base',
    );
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const grant = gitShow(head, target.executionGrant.path, cwd);
  validateOfficeAuthorityMaterializationContent(
    baseDecisionLog,
    decisionLog,
    grant,
    base,
    binding,
  );
  return { mode: target.mode, taskId: target.taskId };
}

function validateRootStage2ValidatorReconciliationScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const reconciliation =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  if (
    taskId !== reconciliation.taskId ||
    (mode && mode !== reconciliation.mode) ||
    base !== reconciliation.baseSha ||
    headRef !== reconciliation.headRef ||
    !hasExactChangeSet(changes, reconciliation.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'Stage 2 validator reconciliation base, branch, task, mode, or M/M/M/A scope mismatch',
    );
  }
  const contract = gitShow(head, reconciliation.contractPath, cwd);
  for (const expectedLiteral of [
    reconciliation.taskId,
    reconciliation.mode,
    reconciliation.baseSha,
    reconciliation.headRef,
    reconciliation.reconciliationPath,
    reconciliation.recordType,
    reconciliation.recordId,
    reconciliation.sourceReconciliation.mergeSha,
    ...reconciliation.changedPaths.map(({ path: repoPath }) => repoPath),
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing Stage 2 validator reconciliation binding ${expectedLiteral}`,
      );
    }
  }
  validateRootStage2BaseReadiness({ base: head, cwd, writerGate: 'PASS' });
  return { mode: reconciliation.mode, taskId: reconciliation.taskId };
}

function validatePb01FormalClosureBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'PB01 formal-closure control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.targetPr.implementation.squashSha,
    binding.targetPr.implementation.contractId,
    binding.targetPr.implementation.nextTaskId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact PB01 formal-closure binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateKc01FormalClosureBindingScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.bindingPr.baseSha ||
    headRef !== binding.bindingPr.headRef ||
    !hasExactChangeSet(changes, binding.bindingPr.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01 formal-closure control-plane binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    binding.bindingPr.baseSha,
    binding.bindingPr.headRef,
    binding.targetPr.taskId,
    binding.targetPr.mode,
    String(binding.targetPr.pullRequestNumber),
    binding.targetPr.originalBaseSha,
    binding.targetPr.headRef,
    ...binding.targetPr.changedPaths.map(({ path: repoPath }) => repoPath),
    binding.targetPr.semanticAuthority.recordId,
    binding.targetPr.executionGrant.recordId,
    binding.targetPr.implementation.squashSha,
    binding.targetPr.implementation.provider,
    binding.targetPr.implementation.publicManifestChecksum,
    binding.targetPr.implementation.nextTaskId,
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact KC01 formal-closure binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: binding.bindingPr.mode, taskId: binding.taskId };
}

function validateRcvColLargeAuthorityReadRepairScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const repair = RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01;
  if (
    taskId !== repair.taskId ||
    base !== repair.baseSha ||
    headRef !== repair.headRef ||
    !hasExactChangeSet(changes, repair.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'RCV-COL large-authority read repair binding mismatch',
    );
  }

  const contract = gitShow(head, repair.contractPath, cwd);
  for (const expectedLiteral of [
    repair.taskId,
    repair.mode,
    repair.baseSha,
    repair.headRef,
    ...repair.changedPaths.map(({ path: repoPath }) => repoPath),
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact large-authority repair binding ${expectedLiteral}`,
      );
    }
  }

  return { mode: repair.mode, taskId: repair.taskId };
}

function validateOwnerWipMultiSourcePathOwnershipScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01;
  if (
    taskId !== binding.taskId ||
    base !== binding.baseSha ||
    headRef !== binding.headRef ||
    !hasExactChangeSet(changes, binding.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'owner-WIP source-attribution binding mismatch',
    );
  }

  const contract = gitShow(head, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.mode,
    binding.baseSha,
    binding.headRef,
    ...binding.changedPaths.map(({ path: repoPath }) => repoPath),
  ]) {
    if (!contract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `contract is missing exact owner-WIP binding ${expectedLiteral}`,
      );
    }
  }

  const policyPath = path.join(
    cwd,
    'project',
    'docs',
    'governance',
    'governance-writer-coordination-protected-paths.json',
  );
  deriveActiveOwnerWipExactPaths(JSON.parse(fs.readFileSync(policyPath, 'utf8')));
  return { mode: binding.mode, taskId: binding.taskId };
}

function assertExactAuthorityMarker(content, authorityRef) {
  const marker = buildAuthorityMarker(authorityRef);
  const count = countOccurrences(content, marker);
  if (count > 1) {
    reject(
      'AUTHORITY_RECORD_AMBIGUOUS',
      `authority marker ${authorityRef.recordId} occurs ${count} times`,
    );
  }
  if (count !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      `authority marker ${authorityRef.recordId} must occur exactly once`,
    );
  }
  return marker;
}

function assertExactSemanticBinding(grant, semanticAuthority) {
  const expected = [
    ['kind', semanticAuthority.kind],
    ['path', semanticAuthority.path],
    ['recordId', semanticAuthority.recordId],
  ];
  for (const [field, value] of expected) {
    const pattern = new RegExp(
      `^semanticAuthorityRef\\.${field}[\\t ]*:[\\t ]*${escapeRegExp(value)}[\\t ]*$`,
      'gm',
    );
    const count = [...grant.matchAll(pattern)].length;
    if (count !== 1) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `semanticAuthorityRef.${field} must bind exactly once to ${value}`,
      );
    }
  }
  const declaredFields = [...grant.matchAll(/^semanticAuthorityRef\.[A-Za-z]+[\t ]*:/gm)];
  if (declaredFields.length !== expected.length) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'grant contains an unexpected semantic authority binding field',
    );
  }
}

function findCanonicalRcvColBindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical RCV-COL binding',
    );
  }
  return candidate;
}

function findCanonicalHcr08BindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical HCR-08 binding',
    );
  }
  return candidate;
}

function findCanonicalPb01BindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical PB01 binding',
    );
  }
  return candidate;
}

function findCanonicalKc01AuthorityBindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical KC01 authority binding',
    );
  }
  return candidate;
}

function findCanonicalTr01AuthorityBindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical TR01 authority binding',
    );
  }
  return candidate;
}

function findCanonicalKc01Tr01OwnershipAuthorityBindingCommit(
  base,
  cwd = REPO_ROOT,
) {
  const binding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical KC01/TR01 ownership authority binding',
    );
  }
  return candidate;
}

function findCanonicalKc01Tr01OwnershipReconciliationBindingCommit(
  base,
  cwd = REPO_ROOT,
) {
  const binding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical KC01/TR01 ownership-reconciliation binding',
    );
  }
  return candidate;
}

function findCanonicalPb01FormalClosureBindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical PB01 formal-closure binding',
    );
  }
  return candidate;
}

function findCanonicalKc01FormalClosureBindingCommit(base, cwd = REPO_ROOT) {
  const binding =
    RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidate = result.status === 0 ? result.stdout.trim().split(/\r?\n/)[0] : '';
  if (!candidate || !gitIsAncestor(candidate, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'current target base does not descend from the canonical KC01 formal-closure binding',
    );
  }
  return candidate;
}

function findCanonicalRootAuthorityBootstrapBindingCommit(
  base,
  cwd = REPO_ROOT,
  binding = GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01,
) {
  const result = runGit(
    [
      'log',
      '--reverse',
      '--format=%H',
      '-S',
      binding.bindingPr.taskId,
      base,
      '--',
      binding.contractPath,
    ],
    cwd,
    { allowFailure: true },
  );
  const candidates =
    result.status === 0
      ? result.stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
      : [];
  if (candidates.length === 0) {
    reject(
      'ROOT_BOOTSTRAP_PREDECESSOR_MISSING',
      'canonical Stage 1 binding commit is not present at the Stage 2 base',
    );
  }
  if (candidates.length !== 1) {
    reject(
      'ROOT_BOOTSTRAP_DUPLICATE_ACTIVE_MODE',
      'the Stage 1 binding identity has more than one canonical introduction',
    );
  }
  const candidate = candidates[0];
  if (!gitIsAncestor(candidate, base, cwd)) {
    reject(
      'ROOT_BOOTSTRAP_PREDECESSOR_MISMATCH',
      'the discovered Stage 1 binding is not an ancestor of the Stage 2 base',
    );
  }
  return candidate;
}

function rootBootstrapGitBlobSha(ref, repoPath, cwd = REPO_ROOT) {
  const result = runGit(['rev-parse', `${ref}:${repoPath}`], cwd, {
    allowFailure: true,
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

function rootStage1PublicationBaseIsValid(
  base,
  cwd,
  binding = GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01,
) {
  const stage1 = binding.bindingPr;
  if (base === stage1.baseSha) return true;
  if (stage1.exactBaseOnly) return false;
  if (!cwd || !/^[0-9a-f]{40}$/.test(String(base || ''))) return false;
  const ancestry = runGit(
    ['merge-base', '--is-ancestor', stage1.baseSha, base],
    cwd,
    { allowFailure: true },
  );
  if (ancestry.status !== 0) return false;
  return stage1.changedPaths.every(({ path: repoPath }) => {
    const pinnedBlob = rootBootstrapGitBlobSha(stage1.baseSha, repoPath, cwd);
    const publicationBlob = rootBootstrapGitBlobSha(base, repoPath, cwd);
    return Boolean(pinnedBlob) && pinnedBlob === publicationBlob;
  });
}

function parseRootStage2ReconciliationJson(content) {
  try {
    const value = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('record must be a JSON object');
    }
    return value;
  } catch (error) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_INVALID',
      `canonical Stage 2 reconciliation JSON is invalid: ${error.message}`,
    );
  }
}

function listRootStage2ReconciliationRecords(base, cwd = REPO_ROOT) {
  const reconciliation =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  const tree = runGit(
    ['ls-tree', '-r', '--name-only', base, '--', 'project/docs/governance'],
    cwd,
    { allowFailure: true },
  );
  if (tree.status !== 0) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_INVALID',
      'canonical governance tree cannot be enumerated',
    );
  }
  const records = [];
  for (const repoPath of tree.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    if (!repoPath.endsWith('.json')) continue;
    const content = gitShow(base, repoPath, cwd);
    let candidate;
    try {
      candidate = JSON.parse(content);
    } catch {
      continue;
    }
    if (
      candidate?.recordType === reconciliation.recordType ||
      candidate?.recordId === reconciliation.recordId
    ) {
      records.push({ path: repoPath, record: candidate });
    }
  }
  return records;
}

function validateRootStage2ReconciliationRecord(options) {
  const { base, cwd = REPO_ROOT } = options;
  const binding =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const reconciliation =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01;
  const recordBlob = rootBootstrapGitBlobSha(base, reconciliation.reconciliationPath, cwd);
  if (!recordBlob) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_BASE_INVALIDATED',
      'Stage 1 protected blobs drifted and the exact canonical reconciliation record is absent',
    );
  }
  const record = parseRootStage2ReconciliationJson(
    gitShow(base, reconciliation.reconciliationPath, cwd),
  );
  const candidates = listRootStage2ReconciliationRecords(base, cwd);
  if (
    candidates.length !== 1 ||
    candidates[0].path !== reconciliation.reconciliationPath
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_CONFLICT',
      'exactly one canonical task-bound Stage 2 reconciliation record is required',
    );
  }

  for (const [field, value] of [
    ['schemaVersion', 1],
    ['recordType', reconciliation.recordType],
    ['recordId', reconciliation.recordId],
    ['documentRole', reconciliation.documentRole],
    ['materializationTaskId', reconciliation.taskId],
    ['programId', binding.programId],
    ['targetTaskId', binding.targetTaskId],
    ['bootstrapModeId', binding.protocolModeId],
    ['stage1MergeSha', '790d2a956dad05e39c8fde71cc3e19e1f2425cf3'],
    ['targetProgramTaskBinding', 'PASS'],
    ['contractCodeTestConsistency', 'PASS'],
    ['authorityRecordConflict', 'NONE'],
    ['resolverAmbiguity', 'NONE'],
    ['writerGateRequirement', 'PASS_AT_CURRENT_EXECUTION_PREFLIGHT'],
    ['readiness', 'ELIGIBLE_IF_CURRENT_EXECUTION_PREFLIGHT_PASSES'],
  ]) {
    if (record[field] !== value) {
      reject(
        'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_BINDING_MISMATCH',
        `${field} must bind exactly to ${value}`,
      );
    }
  }
  if (
    !reconciliation.allowedDriftClassifications.includes(record.driftClassification) ||
    record.securityInvariants !== 'PRESERVED' ||
    record.stage2Binding?.status !== 'PASS' ||
    record.stage2Binding?.taskId !== binding.targetPr.taskId ||
    record.stage2Binding?.headRef !== binding.targetPr.headRef ||
    !hasExactChangeSet(record.stage2Binding?.changedPaths || [], binding.targetPr.changedPaths)
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_SECURITY_REJECTED',
      'drift classification or protected Stage 2 security binding is not accepted',
    );
  }
  if (
    !Array.isArray(record.allowedDriftClassifications) ||
    record.allowedDriftClassifications.length !==
      reconciliation.allowedDriftClassifications.length ||
    !record.allowedDriftClassifications.every(
      (value, index) => value === reconciliation.allowedDriftClassifications[index],
    )
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_SECURITY_REJECTED',
      'allowed drift classifications do not match the owner-ratified closed set',
    );
  }

  const source = record.sourceReconciliation;
  if (
    source?.pullRequest !== reconciliation.sourceReconciliation.pullRequest ||
    source?.mergeSha !== reconciliation.sourceReconciliation.mergeSha ||
    source?.path !== reconciliation.sourceReconciliation.path ||
    source?.blobSha !== reconciliation.sourceReconciliation.blobSha ||
    !gitIsAncestor(source.mergeSha, base, cwd) ||
    rootBootstrapGitBlobSha(source.mergeSha, source.path, cwd) !== source.blobSha
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_PROVENANCE_INVALID',
      'canonical PR #1915 reconciliation provenance is missing, mismatched, or non-ancestor',
    );
  }
  const sourceRecord = parseRootStage2ReconciliationJson(
    gitShow(source.mergeSha, source.path, cwd),
  );
  if (
    sourceRecord.documentRole !== 'RECONCILIATION_EVIDENCE_NON_AUTHORITY' ||
    sourceRecord.programId !== binding.programId ||
    sourceRecord.stage1PredecessorSha !== record.stage1MergeSha ||
    sourceRecord.stage1DriftClassification !== record.driftClassification ||
    sourceRecord.securityInvariants !== record.securityInvariants ||
    sourceRecord.targetProgramTaskBinding !== record.targetProgramTaskBinding ||
    sourceRecord.stage2Binding !== record.stage2Binding.status ||
    sourceRecord.contractCodeTestConsistency !== record.contractCodeTestConsistency ||
    sourceRecord.authorityRecordConflict !== record.authorityRecordConflict ||
    sourceRecord.resolverAmbiguity !== record.resolverAmbiguity
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_PROVENANCE_INVALID',
      'successor record changes or contradicts the canonical PR #1915 reconciliation result',
    );
  }

  const protectedPaths = binding.bindingPr.changedPaths.map(({ path: repoPath }) => repoPath);
  const recordedProtectedPaths = Object.keys(record.protectedBlobShas || {}).sort();
  if (
    recordedProtectedPaths.length !== protectedPaths.length ||
    !protectedPaths
      .slice()
      .sort()
      .every((repoPath, index) => repoPath === recordedProtectedPaths[index])
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_STALE',
      'reconciliation protected-blob set is incomplete or expanded',
    );
  }
  for (const repoPath of protectedPaths) {
    const currentBlob = rootBootstrapGitBlobSha(base, repoPath, cwd);
    if (!currentBlob || record.protectedBlobShas[repoPath] !== currentBlob) {
      reject(
        'ROOT_BOOTSTRAP_STAGE2_RECONCILIATION_STALE',
        `protected binding changed after reconciliation: ${repoPath}`,
      );
    }
  }
  return {
    status: 'ROOT_BOOTSTRAP_STAGE2_BASE_RECONCILED',
    recordId: record.recordId,
    recordPath: reconciliation.reconciliationPath,
  };
}

function validateRootStage2BaseBinding(options) {
  const { base, cwd = REPO_ROOT } = options;
  const binding =
    options.binding ||
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const predecessor = findCanonicalRootAuthorityBootstrapBindingCommit(
    base,
    cwd,
    binding,
  );
  const exact = binding.bindingPr.changedPaths.every(({ path: repoPath }) => {
    const predecessorBlob = rootBootstrapGitBlobSha(predecessor, repoPath, cwd);
    const baseBlob = rootBootstrapGitBlobSha(base, repoPath, cwd);
    return Boolean(predecessorBlob) && predecessorBlob === baseBlob;
  });
  if (exact) {
    return {
      status: 'ROOT_BOOTSTRAP_STAGE2_BASE_EXACT',
      predecessor,
    };
  }
  if (
    binding !==
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01
  ) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_BASE_INVALIDATED',
      'task-specific Stage 1 binding blobs changed before Stage 2',
    );
  }
  return {
    ...validateRootStage2ReconciliationRecord({ base, cwd }),
    predecessor,
  };
}

function validateRootStage2BaseReadiness(options) {
  const result = validateRootStage2BaseBinding(options);
  if (options.writerGate !== 'PASS') {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_COMPETING_WRITER',
      'current execution writer gate must be explicitly PASS',
    );
  }
  return result;
}

function assertExactRootRecordField(content, field, value, code) {
  const pattern = new RegExp(
    `^${escapeRegExp(field)}[\\t ]*:[\\t ]*${escapeRegExp(value)}[\\t ]*$`,
    'gm',
  );
  if ([...content.matchAll(pattern)].length !== 1) {
    reject(code, `${field} must occur exactly once with value ${value}`);
  }
}

function assertExactRootMarker(content, authorityRef, code) {
  const marker = buildAuthorityMarker(authorityRef);
  if (countOccurrences(content, marker) !== 1) {
    reject(code, `${authorityRef.recordId} marker must occur exactly once`);
  }
  return marker;
}

function extractExactRootSemanticAuthorityRecord(content, authorityRef, code) {
  const marker = assertExactRootMarker(content, authorityRef, code);
  const semanticRows = content
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(line, marker, authorityRef.recordId),
    );
  if (semanticRows.length !== 1) {
    reject(code, 'semantic marker must identify exactly one decision-log row');
  }

  const recordIdPattern = new RegExp(
    `^recordId[\\t ]*:[\\t ]*${escapeRegExp(authorityRef.recordId)}[\\t ]*$`,
    'm',
  );
  const recordBlocks = [
    ...content.matchAll(/```text[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```/g),
  ]
    .map((match) => match[1])
    .filter((record) => recordIdPattern.test(record));
  if (recordBlocks.length !== 1) {
    reject(
      code,
      `${authorityRef.recordId} must identify exactly one fenced semantic authority record`,
    );
  }
  return recordBlocks[0];
}

function validateRootAuthorityReferencePair(
  semantic,
  execution,
  target =
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01.targetPr,
) {
  if (
    semantic.kind === execution.kind ||
    semantic.path === execution.path ||
    semantic.recordId === execution.recordId
  ) {
    reject(
      'AUTHORITY_REFERENCE_COLLISION',
      'semantic authority and execution grant references must be distinct',
    );
  }
  if (
    semantic.kind !== 'SEMANTIC_AUTHORITY' ||
    execution.kind !== 'EXECUTION_GRANT' ||
    semantic.path !== target.semanticAuthority.path ||
    execution.path !== target.executionGrant.path ||
    semantic.recordId !== target.semanticAuthority.recordId ||
    execution.recordId !== target.executionGrant.recordId
  ) {
    reject(
      'ROOT_BOOTSTRAP_AUTHORITY_PATH_INVALID',
      'root-authority records must use their two exact canonical references',
    );
  }
}

function validateRootAuthorityMaterializationContent(
  decisionLog,
  grant,
  base,
  predecessor,
  binding = GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01,
) {
  const target = binding.targetPr;
  const semantic = target.semanticAuthority;
  const execution = target.executionGrant;

  validateRootAuthorityReferencePair(semantic, execution, target);

  const semanticRecord = extractExactRootSemanticAuthorityRecord(
    decisionLog,
    semantic,
    'ROOT_BOOTSTRAP_SA_RECORD_INVALID',
  );
  for (const [field, value] of [
    ['recordType', 'SEMANTIC_AUTHORITY'],
    ['recordId', semantic.recordId],
    ['programId', binding.programId],
    ['taskId', binding.targetTaskId],
    ['ownerName', binding.ownerName],
    ['ownerRole', binding.ownerRole],
    ['decision', 'RATIFIED'],
    ['issuedAt', binding.issuedAt],
    ['status', 'ACTIVE_AFTER_APPROVED_MERGE'],
    ['exactTaskBinding', 'REQUIRED'],
    ['exactPrBinding', 'REQUIRED'],
    ['exactHeadBinding', 'REQUIRED'],
    ['exactScopeBinding', 'REQUIRED'],
    ['requiredChecksBinding', 'REQUIRED'],
    ['singleUseConsumption', 'REQUIRED'],
    ['staleReuse', 'PROHIBITED'],
    ['manualFallback', 'EMERGENCY_ONLY'],
    ['productionActivation', 'NOT_AUTHORIZED'],
    ['standingAuthority', 'PROHIBITED'],
  ]) {
    assertExactRootRecordField(
      semanticRecord,
      field,
      value,
      field === 'ownerName' || field === 'ownerRole'
        ? 'ROOT_BOOTSTRAP_OWNER_IDENTITY_MISMATCH'
        : field === 'programId' || field === 'taskId'
          ? 'ROOT_BOOTSTRAP_TARGET_MISMATCH'
          : 'ROOT_BOOTSTRAP_SA_RECORD_INVALID',
    );
  }

  if (binding.decisionPack) {
    for (const [field, value] of [
      ['decisionPackId', binding.decisionPack.id],
      ['decisionPackVersion', binding.decisionPack.version],
      ['decisionPackSha256', binding.decisionPack.sha256],
      ['ldoName', binding.legalDomainOfficer.name],
      ['ldoRole', binding.legalDomainOfficer.role],
      ['ldoRatifierCode', binding.legalDomainOfficer.ratifierCode],
      ['ldoDisposition', binding.legalDomainOfficer.disposition],
      ['finalRatifierName', binding.finalRatifier.name],
      ['finalRatifierRole', binding.finalRatifier.role],
      ['finalRatifierCode', binding.finalRatifier.ratifierCode],
      ['finalRatifierDisposition', binding.finalRatifier.disposition],
      ['ratificationEffectiveAtUtc', binding.ratificationEffectiveAtUtc],
      ['ratifiedModel', binding.model.id],
      ['ratifiedSubtypeCount', String(binding.model.subtypes.length)],
      ['runtime', 'DORMANT'],
      ['registryRelease', 'NOT_MATERIALIZED'],
      ['resolver', 'NOT_STARTED'],
    ]) {
      assertExactRootRecordField(
        semanticRecord,
        field,
        value,
        field.startsWith('ldo') || field.startsWith('finalRatifier')
          ? 'ROOT_BOOTSTRAP_OWNER_IDENTITY_MISMATCH'
          : 'ROOT_BOOTSTRAP_SA_RECORD_INVALID',
      );
    }
    for (const subtype of binding.model.subtypes) {
      assertExactRootRecordField(
        semanticRecord,
        'ratifiedSubtype',
        subtype,
        'ROOT_BOOTSTRAP_SA_RECORD_INVALID',
      );
    }
  }
  if (binding.authorityPolicy) {
    for (const [field, value] of [
      ['masterTaskId', binding.authorityPolicy.masterTaskId],
      ['authorityPolicy', binding.authorityPolicy.policy],
      [
        'legacyDecisionPackV1Status',
        binding.authorityPolicy.legacyDecisionPackV1Status,
      ],
      ['decisionPackV2Status', binding.authorityPolicy.decisionPackV2Status],
      [
        'contentRatificationStatus',
        binding.authorityPolicy.contentRatificationStatus,
      ],
      ['ldoName', binding.legalDomainOfficer.name],
      ['ldoRole', binding.legalDomainOfficer.role],
      ['ldoRatifierCode', binding.legalDomainOfficer.ratifierCode],
      ['finalRatifierName', binding.finalRatifier.name],
      ['finalRatifierRole', binding.finalRatifier.role],
      ['finalRatifierCode', binding.finalRatifier.ratifierCode],
      ['productionSignerIdentity', binding.productionSigner.identity],
      ['productionSignerRole', binding.productionSigner.role],
      ['productionSignatureStatus', binding.productionSigner.signatureStatus],
      ['runtime', 'DORMANT'],
      ['registryRelease', 'NOT_MATERIALIZED'],
    ]) {
      assertExactRootRecordField(
        semanticRecord,
        field,
        value,
        field.startsWith('ldo') ||
          field.startsWith('finalRatifier') ||
          field.startsWith('production')
          ? 'ROOT_BOOTSTRAP_OWNER_IDENTITY_MISMATCH'
          : 'ROOT_BOOTSTRAP_SA_RECORD_INVALID',
      );
    }
  }

  assertExactRootMarker(grant, execution, 'ROOT_BOOTSTRAP_EG_RECORD_INVALID');
  for (const [field, value] of [
    ['recordType', 'EXECUTION_GRANT'],
    ['recordId', execution.recordId],
    ['programId', binding.programId],
    ['taskId', binding.targetTaskId],
    ['ownerName', binding.ownerName],
    ['ownerRole', binding.ownerRole],
    ['executionMode', 'GO-COMPLETE'],
    ['workspaceModule', binding.workspaceModule],
    ['issuedAt', binding.issuedAt],
    ['status', 'ACTIVE_AFTER_APPROVED_MERGE_SINGLE_TASK'],
    ['stage1PredecessorSha', predecessor],
    ['stage2BaseSha', base],
    ['productionActivation', 'NOT_AUTHORIZED'],
    ['ciBypass', 'PROHIBITED'],
    ['ledgerBypass', 'PROHIBITED'],
    ['standingAuthority', 'PROHIBITED'],
    ['reusableAuthority', 'PROHIBITED'],
  ]) {
    assertExactRootRecordField(
      grant,
      field,
      value,
      field === 'ownerName' || field === 'ownerRole'
        ? 'ROOT_BOOTSTRAP_OWNER_IDENTITY_MISMATCH'
        : field === 'programId' || field === 'taskId'
          ? 'ROOT_BOOTSTRAP_TARGET_MISMATCH'
          : field === 'stage1PredecessorSha'
            ? 'ROOT_BOOTSTRAP_PREDECESSOR_MISMATCH'
            : field === 'stage2BaseSha'
              ? 'ROOT_BOOTSTRAP_STAGE2_BASE_INVALIDATED'
              : 'ROOT_BOOTSTRAP_EG_RECORD_INVALID',
    );
  }

  for (const [field, value] of [
    ['semanticAuthorityRef.kind', semantic.kind],
    ['semanticAuthorityRef.path', semantic.path],
    ['semanticAuthorityRef.recordId', semantic.recordId],
  ]) {
    assertExactRootRecordField(
      grant,
      field,
      value,
      'ROOT_BOOTSTRAP_EG_RECORD_INVALID',
    );
  }
  if (
    [...grant.matchAll(/^semanticAuthorityRef\.[A-Za-z]+[\t ]*:/gm)].length !== 3
  ) {
    reject(
      'ROOT_BOOTSTRAP_EG_RECORD_INVALID',
      'execution grant contains an unexpected semantic authority binding field',
    );
  }
}

function validateRootAuthorityBootstrapMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, mode, cwd = REPO_ROOT } = options;
  const binding =
    options.binding ||
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01;
  const target = binding.targetPr;

  validateRootBootstrapControlState({
    ...options,
    binding,
    bootstrapState: options.bootstrapState || 'STAGE1_MERGED',
  });
  if (headRef !== target.headRef) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_BRANCH_MISMATCH',
      'root-authority bootstrap Stage 2 branch mismatch',
    );
  }
  if (!hasExactChangeSet(changes, target.changedPaths)) {
    reject(
      'ROOT_BOOTSTRAP_STAGE2_SCOPE_MISMATCH',
      'root-authority bootstrap Stage 2 path/status mismatch',
    );
  }
  if (taskId !== target.taskId || (mode && mode !== target.mode)) {
    reject(
      'ROOT_BOOTSTRAP_TARGET_MISMATCH',
      'root-authority bootstrap Stage 2 task/mode mismatch',
    );
  }

  const baseBinding = validateRootStage2BaseBinding({ base, cwd, binding });
  const predecessor = baseBinding.predecessor;
  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of rootAuthorityBootstrapContractLiterals(binding)) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'ROOT_BOOTSTRAP_PREDECESSOR_MISMATCH',
        `Stage 2 base is missing Stage 1 binding ${expectedLiteral}`,
      );
    }
  }
  const baseDecisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  if (
    baseDecisionLog.includes(target.semanticAuthority.recordId) ||
    rootBootstrapGitBlobSha(base, target.executionGrant.path, cwd)
  ) {
    reject(
      'ROOT_BOOTSTRAP_MODE_CONSUMED',
      'root-authority records already exist at the Stage 2 base',
    );
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const grant = gitShow(head, target.executionGrant.path, cwd);
  validateRootAuthorityMaterializationContent(
    decisionLog,
    grant,
    base,
    predecessor,
    binding,
  );

  return { mode: target.mode, taskId: target.taskId };
}

function validateRcvColFullRemediationBootstrapScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'RCV-COL full-remediation bootstrap binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical RCV-COL binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalRcvColBindingCommit(base, cwd);

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'semantic authority marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);

  return { mode: target.mode, taskId: target.taskId };
}

function validateHcr08AuthorityBootstrapScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'HCR-08 authority-bootstrap target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical HCR-08 binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalHcr08BindingCommit(base, cwd);

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'HCR-08 semantic authority marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapM01AuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP-M01 authority materialization target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP-M01 binding ${expectedLiteral}`,
      );
    }
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'UYAP-M01 semantic authority marker must identify its exact decision-log row',
    );
  }

  for (const evidenceLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    target.originalBaseSha,
  ]) {
    if (!decisionLog.includes(evidenceLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP-M01 semantic authority is missing evidence ${evidenceLiteral}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    target.taskId.replace('-AUTHORITY-MATERIALIZATION-R01', ''),
    target.originalBaseSha,
    'GO-COMPLETE',
    'UYAP-M01 ONLY',
    'SECOND USE: FAIL-CLOSED',
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP-M01 execution grant is missing bound content ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapStructuredEmissionAuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP structured-emission authority materialization target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP structured-emission binding ${expectedLiteral}`,
      );
    }
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'UYAP structured-emission semantic authority marker must identify its exact decision-log row',
    );
  }

  for (const evidenceLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    target.originalBaseSha,
  ]) {
    if (!decisionLog.includes(evidenceLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP structured-emission semantic authority is missing evidence ${evidenceLiteral}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    target.taskId.replace('-AUTHORITY-MATERIALIZATION-R01', ''),
    target.originalBaseSha,
    'GO-COMPLETE',
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP structured-emission execution grant is missing bound content ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapSerializerBypassHardeningAuthorityMaterializationScope(
  options,
) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP serializer-bypass hardening authority materialization target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP serializer-bypass hardening binding ${expectedLiteral}`,
      );
    }
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'UYAP serializer-bypass hardening semantic authority marker must identify its exact decision-log row',
    );
  }

  for (const evidenceLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    binding.knownGoodFloor,
    target.originalBaseSha,
  ]) {
    if (!decisionLog.includes(evidenceLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP serializer-bypass hardening semantic authority is missing evidence ${evidenceLiteral}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    target.taskId.replace('-AUTHORITY-MATERIALIZATION-R01', ''),
    binding.knownGoodFloor,
    target.originalBaseSha,
    'GO-COMPLETE',
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP serializer-bypass hardening execution grant is missing bound content ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapFinalCiEligibilityAuthorityMaterializationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP final-CI eligibility authority materialization target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP final-CI eligibility binding ${expectedLiteral}`,
      );
    }
  }

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'UYAP final-CI eligibility semantic authority marker must identify its exact decision-log row',
    );
  }

  for (const evidenceLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    binding.knownGoodFloor,
    target.originalBaseSha,
  ]) {
    if (!decisionLog.includes(evidenceLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP final-CI eligibility semantic authority is missing evidence ${evidenceLiteral}`,
      );
    }
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    binding.ownerRatificationEvidence.exactExcerpt,
    binding.ownerRatificationEvidence.excerptSha256,
    binding.programId,
    target.taskId.replace('-AUTHORITY-MATERIALIZATION-R01', ''),
    binding.knownGoodFloor,
    target.originalBaseSha,
    'GO-COMPLETE',
    binding.grantScopeLiteral,
    binding.secondUseLiteral,
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP final-CI eligibility execution grant is missing bound content ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapM01TerminalCloseoutScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01;
  const target = binding.closeoutPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP-M01 terminal closeout target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.closeoutBindingPr.taskId,
    binding.closeoutBindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    target.headRef,
    String(target.implementation.pullRequestNumber),
    target.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP-M01 closeout binding ${expectedLiteral}`,
      );
    }
  }

  const semanticAuthority = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(semanticAuthority, target.semanticAuthority);

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    'TASK STATUS           : CLOSED',
    'CHANGE STATUS         : MERGED',
    'DELIVERY STATUS       : PASS',
    'EXECUTION GRANT       : CONSUMED / CLOSED',
    `IMPLEMENTATION PR     : #${target.implementation.pullRequestNumber}`,
    `IMPLEMENTATION SHA    : ${target.implementation.squashSha}`,
    'RESOLVER BINDING      : CANONICAL / CONSUMER-ONLY',
    'DEFAULT-OFF           : PASS',
    'PRODUCTION CALL-SITE  : NONE',
    'PRODUCTION REACHABILITY: 0',
    'REQUIRED CI           : 4/4 PASS',
    'SECOND USE        : FAIL-CLOSED',
    'WAITING FOR OWNER : NO FOR M01 — TASK COMPLETE',
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP-M01 terminal receipt is missing ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapStructuredEmissionTerminalCloseoutScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01;
  const target = binding.closeoutPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP structured-emission terminal closeout target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.closeoutBindingPr.taskId,
    binding.closeoutBindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    target.headRef,
    String(target.implementation.pullRequestNumber),
    target.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP structured-emission closeout binding ${expectedLiteral}`,
      );
    }
  }

  const semanticAuthority = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(semanticAuthority, target.semanticAuthority);

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    'TASK STATUS            : CLOSED',
    'CHANGE STATUS          : MERGED',
    'DELIVERY STATUS        : PASS',
    'SEMANTIC AUTHORITY     : CANONICAL',
    'EXECUTION GRANT        : CONSUMED / CLOSED',
    `IMPLEMENTATION PR      : #${target.implementation.pullRequestNumber}`,
    `IMPLEMENTATION SHA     : ${target.implementation.squashSha}`,
    'M01 QUALIFICATION      : REQUIRED / VERIFIED',
    'LEGAL-BASIS OWNER      : RECEIVABLE ONLY',
    'STRUCTURED EMISSION    : CANONICAL TECHNICAL IMPLEMENTATION',
    'FALLBACK               : NONE',
    'FAIZ                   : REJECTED IN THIS SLICE',
    'DEFAULT-OFF            : PROVEN',
    'PRODUCTION CALL-SITE   : NONE',
    'PRODUCTION REACHABILITY: 0',
    'STRICT DTD             : NOT CLAIMED',
    'REQUIRED CI            : PASS',
    'SECOND USE: FAIL-CLOSED',
    'WAITING FOR OWNER : NO FOR THIS TASK — TASK COMPLETE',
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP structured-emission terminal receipt is missing ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapSerializerBypassHardeningTerminalCloseoutScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01;
  const target = binding.closeoutPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP serializer-bypass hardening terminal closeout target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    binding.closeoutBindingPr.taskId,
    binding.closeoutBindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    target.headRef,
    String(target.implementation.pullRequestNumber),
    target.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP serializer-bypass hardening closeout binding ${expectedLiteral}`,
      );
    }
  }

  const semanticAuthority = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(semanticAuthority, target.semanticAuthority);

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    'TASK STATUS               : CLOSED',
    'CHANGE STATUS             : MERGED',
    'DELIVERY STATUS           : PASS',
    'SEMANTIC AUTHORITY        : CANONICAL',
    'EXECUTION GRANT           : CONSUMED / CLOSED',
    `IMPLEMENTATION PR         : #${target.implementation.pullRequestNumber}`,
    `IMPLEMENTATION SHA        : ${target.implementation.squashSha}`,
    'RESOLUTION PROVENANCE     : CANONICAL RESOLVER CAPABILITY ENFORCED',
    'CALLER-CREATED RESOLVED   : FAIL-CLOSED',
    'STRUCTURAL COPY           : FAIL-CLOSED',
    'REJECTED XML / BYTE       : 0 / 0',
    'OFFICIAL MAPPINGS         : UNCHANGED',
    'M01 / RECEIVABLE AUTHORITY: UNCHANGED',
    'DEFAULT-OFF               : PROVEN',
    'PRODUCTION ACTIVATION     : NONE',
    'SCHEMA / MIGRATION        : NONE',
    'STRICT DTD                : NOT CLAIMED',
    'REQUIRED CI               : PASS',
    'SECOND USE: FAIL-CLOSED',
    'WAITING FOR OWNER : NO FOR THIS TASK — TASK COMPLETE',
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP serializer-bypass hardening terminal receipt is missing ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateUyapFinalCiEligibilityTerminalCloseoutScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding = UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01;
  const target = binding.closeoutPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'UYAP final-CI eligibility terminal closeout target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.programId,
    binding.knownGoodFloor,
    binding.closeoutBindingPr.taskId,
    binding.closeoutBindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    target.headRef,
    String(target.implementation.pullRequestNumber),
    target.implementation.squashSha,
    binding.ownerRatificationEvidence.excerptSha256,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical UYAP final-CI eligibility closeout binding ${expectedLiteral}`,
      );
    }
  }

  const semanticAuthority = gitShow(head, target.semanticAuthority.path, cwd);
  assertExactAuthorityMarker(semanticAuthority, target.semanticAuthority);

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const grantLiteral of [
    'TASK STATUS               : CLOSED / CANONICAL / PASS',
    'CHANGE STATUS             : IMPLEMENTED / MERGED / CANONICAL',
    'DELIVERY STATUS           : PASS — TECHNICAL CI QUALIFICATION ONLY',
    'SEMANTIC AUTHORITY        : CANONICAL',
    'EXECUTION GRANT           : CONSUMED / CLOSED',
    `IMPLEMENTATION PR         : #${target.implementation.pullRequestNumber}`,
    `IMPLEMENTATION SHA        : ${target.implementation.squashSha}`,
    'FINAL CI MANIFEST         : 82 SUITES / 1397 TESTS PASS',
    'DEFAULT-OFF               : VERIFIED',
    'PRODUCTION REACHABILITY   : 0 / VERIFIED',
    'RESOLVER CAPABILITY       : FAIL-CLOSED / VERIFIED',
    'SERIALIZER BYPASS         : FAIL-CLOSED / VERIFIED',
    'STRICT DTD                : NOT CLAIMED / D1 BLOCKED',
    'PRODUCTION ACTIVATION     : NONE',
    'CANARY / TRANSPORT / CUTOVER: NONE',
    'SCHEMA / MIGRATION / LIVE DB: NONE',
    'REQUIRED CI               : 9/9 PASS',
    'SECOND USE: FAIL-CLOSED',
    'WAITING FOR OWNER : NO — TERMINAL',
  ]) {
    if (!grant.includes(grantLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `UYAP final-CI eligibility terminal receipt is missing ${grantLiteral}`,
      );
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validatePb01AuthorityBootstrapScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'PB01 authority-bootstrap target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical PB01 binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalPb01BindingCommit(base, cwd);

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'PB01 semantic authority marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);

  return { mode: target.mode, taskId: target.taskId };
}

function validateKc01AuthorityBootstrapScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01 authority-bootstrap target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical KC01 binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalKc01AuthorityBindingCommit(base, cwd);

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'KC01 semantic authority marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);

  return { mode: target.mode, taskId: target.taskId };
}

function validateTr01AuthorityBootstrapScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'TR01 authority-bootstrap target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical TR01 binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalTr01AuthorityBindingCommit(base, cwd);

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'TR01 semantic authority marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);

  return { mode: target.mode, taskId: target.taskId };
}

function validateKc01Tr01OwnershipAuthorityBootstrapScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01/TR01 ownership authority-bootstrap target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical KC01/TR01 ownership binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalKc01Tr01OwnershipAuthorityBindingCommit(base, cwd);

  const decisionLog = gitShow(head, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'KC01/TR01 ownership semantic authority marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(head, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);

  return { mode: target.mode, taskId: target.taskId };
}

function validateKc01Tr01OwnershipReconciliationScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01/TR01 ownership-reconciliation target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    String(target.pullRequestNumber),
    target.originalBaseSha,
    target.headRef,
    target.semanticAuthority.recordId,
    target.executionGrant.recordId,
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical KC01/TR01 ownership-reconciliation binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalKc01Tr01OwnershipReconciliationBindingCommit(base, cwd);
  for (const [label, sha] of [
    ['KC01 implementation', target.implementation.kc01SquashSha],
    ['TR01 implementation', target.implementation.tr01SquashSha],
    ['sequence authority', target.implementation.sequenceAuthoritySha],
  ]) {
    if (!gitIsAncestor(sha, base, cwd)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `${label} SHA is not an ancestor of the target base`,
      );
    }
  }

  const decisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'KC01/TR01 ownership-reconciliation semantic marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(base, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const { path: repoPath } of target.changedPaths) {
    if (countOccurrences(grant, `\`${repoPath}\``) !== 1) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `KC01/TR01 ownership-reconciliation grant must allow target path exactly once: ${repoPath}`,
      );
    }
  }

  const authorization = gitShow(
    head,
    'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
    cwd,
  );
  const canonicalization = gitShow(
    head,
    'project/docs/governance/canonicalization-register.md',
    cwd,
  );
  const backlog = gitShow(
    head,
    'project/docs/governance/product-backlog.md',
    cwd,
  );
  const index = gitShow(
    head,
    'project/docs/governance/GOVERNANCE-INDEX.md',
    cwd,
  );
  const sharedLiterals = [
    target.taskId,
    target.implementation.kc01SquashSha,
    target.implementation.tr01SquashSha,
    target.implementation.nextTaskId,
    'CROSS_MODULE / SHARED_CONTROL_PLANE',
    'OFFICE',
    'RECEIVABLE',
  ];
  const requiredByDocument = [
    [
      authorization,
      [
        ...sharedLiterals,
        target.implementation.sequenceAuthoritySha,
        'RUNTIME                            DORMANT',
        'SIGNING AUTHORITY                  NOT ACTIVE',
        'D02-LB01                           NOT CURRENT NEXT / NOT ELIGIBLE',
      ],
    ],
    [
      canonicalization,
      [
        ...sharedLiterals,
        'verification `ACTIVE`, runtime `DORMANT`, signing `NOT ACTIVE`',
        'RCV-CLAIM-FORM-P02-S08-D02-LB01` `NOT CURRENT NEXT / NOT ELIGIBLE',
      ],
    ],
    [
      backlog,
      [
        ...sharedLiterals,
        target.implementation.sequenceAuthoritySha,
        'SIGNING                            NOT ACTIVE',
        'D02-LB01                           NOT CURRENT NEXT / NOT ELIGIBLE',
      ],
    ],
    [
      index,
      [
        'project/docs/rcv-claim-legal-signer-*',
        'project/docs/rcv-claim-legal-public-key-trust-root-*',
        target.implementation.kc01SquashSha.slice(0, 8),
        target.implementation.tr01SquashSha.slice(0, 8),
        'CROSS_MODULE / SHARED_CONTROL_PLANE',
        'OFFICE',
        'RECEIVABLE',
      ],
    ],
  ];
  for (const [document, requiredLiterals] of requiredByDocument) {
    for (const requiredLiteral of requiredLiterals) {
      if (!document.includes(requiredLiteral)) {
        reject(
          'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
          `KC01/TR01 ownership reconciliation is missing required content: ${requiredLiteral}`,
        );
      }
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validatePb01FormalClosureScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'PB01 formal-closure target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    String(target.pullRequestNumber),
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical PB01 formal-closure binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalPb01FormalClosureBindingCommit(base, cwd);
  if (!gitIsAncestor(target.implementation.squashSha, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'PB01 implementation squash is not an ancestor of the target base',
    );
  }

  const decisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'PB01 formal-closure semantic marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(base, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const { path: repoPath } of target.changedPaths) {
    if (countOccurrences(grant, `\`${repoPath}\``) !== 1) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `PB01 execution grant must allow target path exactly once: ${repoPath}`,
      );
    }
  }

  const authorization = gitShow(
    head,
    'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
    cwd,
  );
  const canonicalization = gitShow(
    head,
    'project/docs/governance/canonicalization-register.md',
    cwd,
  );
  const backlog = gitShow(
    head,
    'project/docs/governance/product-backlog.md',
    cwd,
  );
  const index = gitShow(
    head,
    'project/docs/governance/GOVERNANCE-INDEX.md',
    cwd,
  );
  const requiredByDocument = [
    [
      authorization,
      [
        'RCV-CLAIM-FORM-P02-S08-D02-PB01 : CLOSED / CANONICAL / PASS',
        target.implementation.squashSha,
        target.implementation.contractId,
        `Next eligible task          : ${target.implementation.nextTaskId}`,
        'Claim Formation PB01 gate   : CONSUMED / COMPLETE',
      ],
    ],
    [
      canonicalization,
      [
        'RCV-CLAIM-FORM-P02-S08-D02-PB01 — exact Legal Basis projection binding formal closure',
        target.implementation.squashSha,
        target.implementation.contractId,
        `${target.implementation.nextTaskId} — OWNER GO REQUIRED / NOT STARTED`,
      ],
    ],
    [
      backlog,
      [
        'RCV-CLAIM-FORM-P02-S08-D02-PB01 — Exact Legal Basis Projection Binding Contract',
        target.implementation.squashSha,
        target.implementation.contractId,
        target.implementation.nextTaskId,
      ],
    ],
    [
      index,
      [
        'project/docs/rcv-claim-legal-basis-projection-binding-v1.md',
        target.implementation.squashSha.slice(0, 8),
        target.implementation.contractId,
        'next D02-KC01 owner-gated',
      ],
    ],
  ];
  for (const [document, requiredLiterals] of requiredByDocument) {
    for (const requiredLiteral of requiredLiterals) {
      if (!document.includes(requiredLiteral)) {
        reject(
          'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
          `PB01 formal closure is missing required content: ${requiredLiteral}`,
        );
      }
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function validateKc01FormalClosureScope(options) {
  const { base, head, headRef, changes, taskId, cwd = REPO_ROOT } = options;
  const binding =
    RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01;
  const target = binding.targetPr;
  if (
    taskId !== target.taskId ||
    headRef !== target.headRef ||
    !hasExactChangeSet(changes, target.changedPaths)
  ) {
    reject(
      'CONTROL_PLANE_SCOPE_FORBIDDEN',
      'KC01 formal-closure target binding mismatch',
    );
  }

  const baseContract = gitShow(base, binding.contractPath, cwd);
  for (const expectedLiteral of [
    binding.taskId,
    binding.bindingPr.mode,
    target.taskId,
    target.mode,
    target.originalBaseSha,
    String(target.pullRequestNumber),
  ]) {
    if (!baseContract.includes(expectedLiteral)) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `current target base is missing canonical KC01 formal-closure binding ${expectedLiteral}`,
      );
    }
  }
  findCanonicalKc01FormalClosureBindingCommit(base, cwd);
  if (!gitIsAncestor(target.implementation.squashSha, base, cwd)) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'KC01 implementation squash is not an ancestor of the target base',
    );
  }

  const decisionLog = gitShow(base, target.semanticAuthority.path, cwd);
  const semanticMarker = assertExactAuthorityMarker(
    decisionLog,
    target.semanticAuthority,
  );
  const semanticRows = decisionLog
    .split(/\r?\n/)
    .filter((line) =>
      authorityMarkerLocatesSemanticRow(
        line,
        semanticMarker,
        target.semanticAuthority.recordId,
      ),
    );
  if (semanticRows.length !== 1) {
    reject(
      'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
      'KC01 formal-closure semantic marker must identify its exact decision-log row',
    );
  }

  const grant = gitShow(base, target.executionGrant.path, cwd);
  assertExactAuthorityMarker(grant, target.executionGrant);
  assertExactSemanticBinding(grant, target.semanticAuthority);
  for (const { path: repoPath } of target.changedPaths) {
    if (countOccurrences(grant, `\`${repoPath}\``) !== 1) {
      reject(
        'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
        `KC01 execution grant must allow target path exactly once: ${repoPath}`,
      );
    }
  }

  const authorization = gitShow(
    head,
    'project/docs/governance/RCV-PHASE-1-AUTHORIZATION.md',
    cwd,
  );
  const canonicalization = gitShow(
    head,
    'project/docs/governance/canonicalization-register.md',
    cwd,
  );
  const backlog = gitShow(
    head,
    'project/docs/governance/product-backlog.md',
    cwd,
  );
  const index = gitShow(
    head,
    'project/docs/governance/GOVERNANCE-INDEX.md',
    cwd,
  );
  const requiredByDocument = [
    [
      authorization,
      [
        'RCV-CLAIM-FORM-P02-S08-D02-KC01 : CLOSED / CANONICAL / PASS',
        target.implementation.squashSha,
        target.implementation.publicManifestChecksum,
        `Next eligible task          : ${target.implementation.nextTaskId}`,
        'KC01 trust-root onboarding  : PENDING / NOT ACTIVE',
      ],
    ],
    [
      canonicalization,
      [
        'RCV-CLAIM-FORM-P02-S08-D02-KC01 — AWS KMS legal signer key ceremony formal closure',
        target.implementation.squashSha,
        target.implementation.publicManifestChecksum,
        `${target.implementation.nextTaskId} — OWNER GO REQUIRED / NOT STARTED`,
      ],
    ],
    [
      backlog,
      [
        'RCV-CLAIM-FORM-P02-S08-D02-KC01 — AWS KMS Legal Signer Key Ceremony',
        target.implementation.squashSha,
        target.implementation.publicManifestChecksum,
        target.implementation.nextTaskId,
      ],
    ],
    [
      index,
      [
        'project/docs/rcv-claim-legal-signer-*',
        target.implementation.squashSha.slice(0, 8),
        'trust root PENDING_ONBOARDING',
        'next D02-TR01 owner-gated',
      ],
    ],
  ];
  for (const [document, requiredLiterals] of requiredByDocument) {
    for (const requiredLiteral of requiredLiterals) {
      if (!document.includes(requiredLiteral)) {
        reject(
          'CONTROL_PLANE_BINDING_CONTENT_MISMATCH',
          `KC01 formal closure is missing required content: ${requiredLiteral}`,
        );
      }
    }
  }

  return { mode: target.mode, taskId: target.taskId };
}

function repoPathToAbsolute(repoPath, repoRoot = REPO_ROOT) {
  return path.join(repoRoot, ...normalizeRepoPath(repoPath).split('/'));
}

function validatePrScope(options) {
  const { base, head, headRef = '', cwd = REPO_ROOT } = options;
  assertSha(base, 'base');
  assertSha(head, 'head');
  const changes = parseGitChanges(base, head, cwd);
  const classification = classifyPrChangeSet(changes, { base, head, headRef, cwd });

  if (classification.mode === 'INDEPENDENTLY_APPROVED_ATOMIC_PUBLICATION') {
    return classification; // Exact scope, records and remote PR tuple verified above; no human approval is checked.
  }

  if (classification.mode === 'NON_COORDINATION_PR') {
    return classification;
  }

  const clientX1SemanticBootstrap =
    CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01;
  if (classification.mode === clientX1SemanticBootstrap.bindingPr.mode) {
    return validateClientX1SemanticAuthorityBootstrapControlPlaneScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }
  if (classification.mode === clientX1SemanticBootstrap.materializationPr.mode) {
    return validateClientX1SemanticAuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  const nafakaTerminalBinding =
    RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01;
  if (classification.mode === nafakaTerminalBinding.bindingPr.mode) {
    return validateNafakaTerminalStateControlPlaneBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === nafakaTerminalBinding.targetPr.mode) {
    return validateNafakaTerminalStateReconciliationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === nafakaTerminalBinding.closeoutPr.mode) {
    return validateNafakaTerminalStateCloseoutScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  const officeCap09aConsumerBinding =
    OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01;
  if (classification.mode === officeCap09aConsumerBinding.bindingPr.mode) {
    return validateOfficeCap09aConsumerControlPlaneBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeCap09aConsumerBinding.targetPr.mode) {
    return validateOfficeCap09aConsumerGovernanceMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  const officeCap09aConsumerTerminalCloseoutBinding =
    OFFICE_CAP09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01;
  if (
    classification.mode ===
    officeCap09aConsumerTerminalCloseoutBinding.bindingPr.mode
  ) {
    return validateOfficeCap09aConsumerTerminalCloseoutBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (
    classification.mode ===
    officeCap09aConsumerTerminalCloseoutBinding.closeoutPr.mode
  ) {
    return validateOfficeCap09aConsumerTerminalCloseoutScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  const officeCap09aWhitespaceRepairBinding =
    OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01;
  if (classification.mode === officeCap09aWhitespaceRepairBinding.bindingPr.mode) {
    return validateOfficeCap09aConsumerWhitespaceRepairBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeCap09aWhitespaceRepairBinding.targetPr.mode) {
    return validateOfficeCap09aConsumerWhitespaceRepairScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  const officeF03F04Binding = OFFICE_F03_F04_AUTHORITY_BINDING_R01;
  if (classification.mode === officeF03F04Binding.bindingPr.mode) {
    return validateOfficeF03F04AuthorityBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeF03F04Binding.f03AuthorityPr.mode) {
    return validateOfficeF03AuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeF03F04Binding.f03ImplementationPr.mode) {
    return validateOfficeF03ImplementationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeF03F04Binding.f04ReconciliationPr.mode) {
    return validateOfficeF04StatusReconciliationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  const officeF07Binding = OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01;
  if (classification.mode === officeF07Binding.bindingPr.mode) {
    return validateOfficeF07OrphanDispositionBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeF07Binding.authorityPr.mode) {
    return validateOfficeF07AuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }
  if (classification.mode === officeF07Binding.closurePr.mode) {
    return validateOfficeF07OrphanDispositionScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (classification.mode === MERGE_FLOW_TRANSITION_TERMINAL_BOOTSTRAP_R01.mode) {
    return validateTransitionBootstrapScope({ base, head, headRef, changes, cwd });
  }

  if (classification.mode === ORCHESTRA_EXECUTION_MODEL_REVISION_R01.mode) {
    return classification;
  }

  if (
    classification.mode ===
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01
      .closeoutBindingPr.mode
  ) {
    return validateUyapM01TerminalCloseoutBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01
      .closeoutBindingPr.mode
  ) {
    return validateUyapStructuredEmissionTerminalCloseoutBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01
      .closeoutBindingPr.mode
  ) {
    return validateUyapSerializerBypassHardeningTerminalCloseoutBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01.closeoutBindingPr
      .mode
  ) {
    return validateUyapFinalCiEligibilityTerminalCloseoutBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01.bindingPr.mode
  ) {
    return validateUyapFinalCiEligibilityAuthorityBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01.mode
  ) {
    return validateOfficeF01Stage2ValidatorReconciliationBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (
    classification.mode ===
    OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01.mode
  ) {
    return validateOfficeF01Stage1BindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (
    classification.mode ===
    OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01.stage2
      .mode
  ) {
    return validateOfficeF01Stage2MaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.bindingPr.mode
  ) {
    return validateRcvColFullRemediationBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01
      .closeoutPr.mode
  ) {
    return validateUyapM01TerminalCloseoutScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01
      .closeoutPr.mode
  ) {
    return validateUyapStructuredEmissionTerminalCloseoutScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01
      .closeoutPr.mode
  ) {
    return validateUyapSerializerBypassHardeningTerminalCloseoutScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01.closeoutPr.mode
  ) {
    return validateUyapFinalCiEligibilityTerminalCloseoutScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01.targetPr.mode
  ) {
    return validateUyapFinalCiEligibilityAuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.bindingPr
      .mode
  ) {
    return validateHcr08AuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01
      .bindingPr.mode
  ) {
    return validateUyapM01AuthorityBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01
      .bindingPr.mode
  ) {
    return validateUyapStructuredEmissionAuthorityBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01
      .bindingPr.mode
  ) {
    return validateUyapSerializerBypassHardeningAuthorityBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.bindingPr
      .mode
  ) {
    return validatePb01AuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01.bindingPr.mode
  ) {
    return validatePb01FormalClosureBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01
      .bindingPr.mode
  ) {
    return validateKc01AuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.bindingPr
      .mode
  ) {
    return validateTr01AuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01
      .bindingPr.mode
  ) {
    return validateKc01Tr01OwnershipAuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01
      .bindingPr.mode
  ) {
    return validateKc01Tr01OwnershipReconciliationBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01.bindingPr
      .mode
  ) {
    return validateKc01FormalClosureBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01.bindingPr
      .mode
  ) {
    return validateOfficeAuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (
    classification.mode ===
    RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02.bindingPr.mode
  ) {
    return validateRootAuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      binding:
        RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02,
      cwd,
    });
  }

  if (
    classification.mode ===
    RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01
      .bindingPr.mode
  ) {
    return validateRootAuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      binding:
        RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01,
      cwd,
    });
  }

  if (
    classification.mode ===
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01.bindingPr
      .mode
  ) {
    return validateRootAuthorityBootstrapBindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (
    classification.mode ===
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01.mode
  ) {
    return validateRootStage2ValidatorReconciliationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (
    classification.mode ===
    OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01.targetPr
      .mode
  ) {
    return validateOfficeAuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (classification.mode === RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01.mode) {
    return validateRcvColLargeAuthorityReadRepairScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (classification.mode === OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01.mode) {
    return validateOwnerWipMultiSourcePathOwnershipScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.targetPr.mode
  ) {
    return validateRcvColFullRemediationBootstrapScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }


  if (
    classification.mode ===
    RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.targetPr
      .mode
  ) {
    return validateHcr08AuthorityBootstrapScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01
      .targetPr.mode
  ) {
    return validateUyapM01AuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01
      .targetPr.mode
  ) {
    return validateUyapStructuredEmissionAuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01
      .targetPr.mode
  ) {
    return validateUyapSerializerBypassHardeningAuthorityMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.targetPr
      .mode
  ) {
    return validatePb01AuthorityBootstrapScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01.targetPr.mode
  ) {
    return validatePb01FormalClosureScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01
      .targetPr.mode
  ) {
    return validateKc01AuthorityBootstrapScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01.targetPr
      .mode
  ) {
    return validateTr01AuthorityBootstrapScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }


  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01
      .targetPr.mode
  ) {
    return validateKc01Tr01OwnershipAuthorityBootstrapScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01
      .targetPr.mode
  ) {
    return validateKc01Tr01OwnershipReconciliationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }


  if (
    classification.mode ===
    RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01.targetPr
      .mode
  ) {
    return validateKc01FormalClosureScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02
      .targetPr.mode
  ) {
    return validateRootAuthorityBootstrapMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      binding:
        RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02,
      cwd,
    });
  }

  if (
    classification.mode ===
    GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01.targetPr
      .mode
  ) {
    return validateRootAuthorityBootstrapMaterializationScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      mode: classification.mode,
      cwd,
    });
  }

  if (classification.mode === ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02.mode) {
    return validateAnalyzeFirstConditionalExecutionR02Scope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02.mode) {
    return validateGithubPlatformGh02RecoveryScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01.mode) {
    return validateGithubPlatformGh03BindingScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01.mode) {
    return validateGithubPlatformGh0506CutoverScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01.mode) {
    return validateGithubPlatformGh08SeparationScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === REGISTER_TEST_FIXTURE_REPAIR_I01.mode) {
    return validateRegisterTestFixtureRepairScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === AUTHORITY_LOCATOR_REPAIR_I01.mode) {
    return validateAuthorityLocatorRepairScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === EXECUTION_BASE_ANCESTRY_REPAIR_I01.mode) {
    return validateExecutionBaseAncestryRepairScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (classification.mode === NONCOORD_PR_CLASSIFIER_REPAIR_R01.mode) {
    return validateNoncoordPrClassifierRepairScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (
    classification.mode ===
    GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01.mode
  ) {
    return validateRootSaRecordScopingRepairScope({
      base,
      head,
      headRef,
      changes,
      cwd,
    });
  }

  if (
    classification.mode ===
    GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01.bindingPr.mode
  ) {
    return validateGithubPlatformGh02BindingScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (
    classification.mode ===
    GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01.workflowPr.mode
  ) {
    return validateGithubPlatformGh02WorkflowScope({
      base,
      head,
      headRef,
      changes,
      taskId: classification.taskId,
      cwd,
    });
  }

  if (classification.mode === 'BOOTSTRAP') {
    if (base !== EFFECTIVE_FROM_MAIN_SHA) {
      reject('BOOTSTRAP_BASE_INVALID', `bootstrap base must be ${EFFECTIVE_FROM_MAIN_SHA}`);
    }
    return classification;
  }

  if (classification.mode === 'REQUEST_ONLY') {
    assertGitFileNotSymlink(head, classification.instancePath, cwd);
    const request = parseRequestFile(repoPathToAbsolute(classification.instancePath, cwd));
    const folderRequestId = classification.instancePath.split('/').at(-2);
    if (folderRequestId !== request.requestId) {
      reject('REQUEST_PATH_ID_MISMATCH', `${folderRequestId} != ${request.requestId}`);
    }
    validateRequestAgainstGit(request, base, null, cwd);
    verifyRegister(path.join(cwd, REGISTER_REPO_PATH));
    return classification;
  }

  if (classification.mode === 'RESULT_ONLY') {
    assertGitFileNotSymlink(head, classification.instancePath, cwd);
    const result = parseResultFile(repoPathToAbsolute(classification.instancePath, cwd));
    const folderRequestId = classification.instancePath.split('/').at(-2);
    if (folderRequestId !== classification.requestId) {
      reject(
        'RESULT_BRANCH_REQUEST_MISMATCH',
        `${classification.requestId} != ${folderRequestId}`,
      );
    }
    if (folderRequestId !== result.requestId) {
      reject('RESULT_PATH_ID_MISMATCH', `${folderRequestId} != ${result.requestId}`);
    }
    const requestPath = path.join(
      cwd,
      'project',
      'docs',
      'governance',
      'coordination-requests',
      result.requestId,
      'request.md',
    );
    const request = parseRequestFile(requestPath);
    if (request.requestFingerprint !== result.requestFingerprint) {
      reject('RESULT_REQUEST_FINGERPRINT_MISMATCH', result.requestId);
    }
    if (result.effectiveMainSha !== base) {
      reject('RESULT_BASE_MISMATCH', `${result.effectiveMainSha} != ${base}`);
    }
    if (!gitIsAncestor(result.executionMergeSha, base, cwd)) {
      reject('EXECUTION_MERGE_NOT_IN_MAIN', result.executionMergeSha);
    }
    verifyRegister(path.join(cwd, REGISTER_REPO_PATH));
    return classification;
  }

  const requestId = classification.requestId;
  const request =
    classification.request ||
    validateCanonicalRequestAtExecutionBase(requestId, base, head, cwd);
  const changedPaths = changes.map((change) => change.path).sort();
  const allowedPaths = [...request.declaredTargetAllowlist].sort();
  if (
    changedPaths.length !== allowedPaths.length ||
    changedPaths.some((candidate, index) => candidate !== allowedPaths[index])
  ) {
    reject(
      'EXECUTION_TARGET_SCOPE_INVALID',
      `changed=[${changedPaths}] allowed=[${allowedPaths}]`,
    );
  }
  validateRequestAgainstGit(request, base, head, cwd, { changes });
  return classification;
}

function validateRepository() {
  const instances = loadRepositoryInstances();
  const head = runGit(['rev-parse', 'HEAD'], REPO_ROOT).stdout.trim();
  for (const { value: result } of instances.results) {
    if (!gitIsAncestor(result.executionMergeSha, head, REPO_ROOT)) {
      reject('EXECUTION_MERGE_NOT_IN_MAIN', result.executionMergeSha);
    }
    if (!gitIsAncestor(result.effectiveMainSha, head, REPO_ROOT)) {
      reject('RESULT_BASE_NOT_IN_MAIN', result.effectiveMainSha);
    }
  }
  verifyRegister(REGISTER_PATH, instances);
  return instances;
}

function validateBootstrapWorktree(cwd = REPO_ROOT) {
  const branch = runGit(['branch', '--show-current'], cwd).stdout.trim();
  const head = runGit(['rev-parse', 'HEAD'], cwd).stdout.trim();
  if (branch !== 'codex/gov-coord-v1-bootstrap-i01') {
    reject('BOOTSTRAP_BRANCH_INVALID', branch);
  }
  if (head !== EFFECTIVE_FROM_MAIN_SHA) {
    reject('BOOTSTRAP_BASE_INVALID', head);
  }
  const classification = classifyPrChangeSet(parseWorktreeChanges(cwd));
  if (classification.mode !== 'BOOTSTRAP') {
    reject('BOOTSTRAP_SCOPE_INVALID', classification.mode);
  }
  return classification;
}

function makeSelfTestRequest(policy = loadPolicy()) {
  const baseContent = 'record: GOV-SELF-TEST\nanchor: OLD\n';
  const operation = {
    type: 'EXACT_LITERAL_REPLACEMENT',
    changeClass: 'LEVEL_2_MECHANICAL',
    targetFile: 'project/docs/governance/GOVERNANCE-INDEX.md',
    recordIdentity: 'record: GOV-SELF-TEST',
    anchor: 'anchor: OLD',
    expectedOldValue: 'OLD',
    newValue: 'NEW',
    evidenceSha: EFFECTIVE_FROM_MAIN_SHA,
    expectedResultSha256: sha256('record: GOV-SELF-TEST\nanchor: NEW\n'),
  };
  const request = {
    schemaVersion: 1,
    requestId: 'GOV-REQ-20260724-SELF-TEST',
    requestFingerprint: '',
    requestedBy: 'CODEX_LOCAL',
    createdAt: '2026-07-24T00:00:00Z',
    baseMainSha: EFFECTIVE_FROM_MAIN_SHA,
    semanticAuthorityRef: {
      kind: 'SEMANTIC_AUTHORITY',
      path: 'project/docs/governance/decision-log.md',
      recordId: 'GOV-SELF-TEST-SEMANTIC',
      evidenceSha: EFFECTIVE_FROM_MAIN_SHA,
    },
    executionGrantRef: {
      kind: 'EXECUTION_GRANT',
      path: GRANT_REPO_PATH,
      recordId: 'GOV-COORD-V1-CODEX-LOCAL',
      evidenceSha: EFFECTIVE_FROM_MAIN_SHA,
    },
    operation,
    declaredTargetAllowlist: [operation.targetFile],
  };
  request.requestFingerprint = computeRequestFingerprint(request);
  validateRequestObject(request, { policy });
  return { request, baseContent };
}

function runSelfTest() {
  const policy = loadPolicy();
  const { request, baseContent } = makeSelfTestRequest(policy);
  const result = applyMechanicalOperation(baseContent, request.operation);
  if (result !== 'record: GOV-SELF-TEST\nanchor: NEW\n') {
    reject('SELF_TEST_FAILED', 'mechanical replacement failed');
  }
  const generatedA = generateRegisterContent({ requests: [], results: [] });
  const generatedB = generateRegisterContent({ requests: [], results: [] });
  if (generatedA !== generatedB) reject('SELF_TEST_FAILED', 'register is not byte-stable');

  const forbidden = JSON.parse(JSON.stringify(request));
  forbidden.operation.targetFile = '../outside.md';
  forbidden.declaredTargetAllowlist = ['../outside.md'];
  forbidden.requestFingerprint = computeRequestFingerprint(forbidden);
  let rejected = false;
  try {
    validateRequestObject(forbidden, { policy });
  } catch (error) {
    rejected = error instanceof CoordinationError;
  }
  if (!rejected) reject('SELF_TEST_FAILED', 'path traversal fixture was not rejected');
  return true;
}

function parseCliArgs(args) {
  const options = { positional: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = args[index + 1];
      if (!value || value.startsWith('--')) reject('CLI_INVALID', `missing value for ${arg}`);
      options[key] = value;
      index += 1;
    } else {
      options.positional.push(arg);
    }
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const args = parseCliArgs(rest);
  switch (command) {
    case 'self-test':
      runSelfTest();
      console.log('GOV_COORD_SELF_TEST_PASS');
      break;
    case 'validate-template': {
      const [kind, file] = args.positional;
      if (kind === 'request') parseRequestFile(path.resolve(file), { template: true });
      else if (kind === 'result') parseResultFile(path.resolve(file), { template: true });
      else reject('CLI_INVALID', 'validate-template requires request|result and a file');
      console.log(`GOV_COORD_TEMPLATE_VALID:${kind}`);
      break;
    }
    case 'validate-request':
      parseRequestFile(path.resolve(args.positional[0]));
      console.log('GOV_COORD_REQUEST_VALID');
      break;
    case 'validate-result':
      parseResultFile(path.resolve(args.positional[0]));
      console.log('GOV_COORD_RESULT_VALID');
      break;
    case 'generate-register':
      writeRegister();
      console.log('GOV_COORD_REGISTER_GENERATED');
      break;
    case 'verify-register':
      verifyRegister();
      console.log('GOV_COORD_REGISTER_CURRENT');
      break;
    case 'validate-repository':
      validateRepository();
      console.log('GOV_COORD_REPOSITORY_VALID');
      break;
    case 'validate-pr-scope':
      {
        const classification = validatePrScope({
          base: args.base,
          head: args.head,
          headRef: args['head-ref'] || '',
        });
        console.log(
          classification.mode === 'NON_COORDINATION_PR'
            ? 'GOV_COORD_NON_COORDINATION_PR'
            : 'GOV_COORD_PR_SCOPE_VALID',
        );
      }
      break;
    case 'validate-root-stage2-base': {
      const result = validateRootStage2BaseReadiness({
        base: args.base,
        writerGate: args['writer-gate'],
      });
      console.log(result.status);
      break;
    }
    case 'validate-bootstrap-worktree':
      validateBootstrapWorktree();
      console.log('GOV_COORD_BOOTSTRAP_WORKTREE_VALID');
      break;
    default:
      reject(
        'CLI_INVALID',
        'command must be self-test, validate-template, validate-request, validate-result, generate-register, verify-register, validate-repository, validate-pr-scope, validate-root-stage2-base or validate-bootstrap-worktree',
      );
  }
}

module.exports = {
  ANALYZE_FIRST_CONDITIONAL_EXECUTION_R02,
  ORCHESTRA_EXECUTION_MODEL_REVISION_R01,
  AUTHORITY_LOCATOR_REPAIR_I01,
  BOOTSTRAP_ADD,
  BOOTSTRAP_ALL,
  BOOTSTRAP_MODIFY,
  CLIENT_X1_SEMANTIC_AUTHORITY_BOOTSTRAP_R01,
  CoordinationError,
  EFFECTIVE_FROM_MAIN_SHA,
  EXECUTION_BASE_ANCESTRY_REPAIR_I01,
  GITHUB_PLATFORM_GH02_CONTROL_PLANE_BINDING_R01,
  GITHUB_PLATFORM_GH02_CONTROL_PLANE_RECOVERY_R02,
  GITHUB_PLATFORM_GH03_CONTROL_PLANE_BINDING_R01,
  GITHUB_PLATFORM_GH05_GH06_CI_CUTOVER_R01,
  GITHUB_PLATFORM_GH08_GATE_JEST_SEPARATION_R01,
  GIT_DEFAULT_PROCESS_MAX_BUFFER_BYTES,
  GIT_CANONICAL_TEXT_BLOB_LIMIT_BYTES,
  GIT_CANONICAL_TEXT_BLOB_PROCESS_MAX_BUFFER_BYTES,
  GIT_DIAGNOSTIC_EXCERPT_MAX_CHARS,
  GENERIC_REGISTERED_OPERATION,
  GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_ROOT_AUTHORITY_BOOTSTRAP_R01,
  GOVERNANCE_CLOSEOUT_LIVE_LEDGER_GAP_R01_STAGE2_VALIDATOR_RECONCILIATION_R01,
  GOVERNANCE_COORDINATION_ROOT_SA_RECORD_SCOPING_REPAIR_R01,
  RCV_CLAIM_FORM_HCR_08_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01,
  UYAP_M01_LEGAL_BASIS_RESOLVER_BINDING_AUTHORITY_CONTROL_PLANE_BINDING_R01,
  UYAP_OFFICIAL_ALACAKKALEMI_STRUCTURED_EMISSION_I01_CONTROL_PLANE_BINDING_R01,
  UYAP_OFFICIAL_SERIALIZER_BYPASS_HARDENING_I01_CONTROL_PLANE_BINDING_R01,
  UYAP_FINAL_CI_ELIGIBILITY_I01_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_D02_KC01_AWS_KMS_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_D02_KC01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_D02_KC01_TR01_OWNERSHIP_RECONCILIATION_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_D02_TR01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_PB01_AUTHORITY_BOOTSTRAP_CONTROL_PLANE_BINDING_R01,
  RCV_CLAIM_FORM_PB01_FORMAL_CLOSURE_CONTROL_PLANE_BINDING_R01,
  RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_FRESH_REBINDING_R02,
  RECEIVABLE_LEGAL_BASIS_CONTENT_RATIFICATION_ROOT_AUTHORITY_BOOTSTRAP_R01,
  RECEIVABLE_NAFAKA_TERMINAL_STATE_RECONCILIATION_R01_CONTROL_PLANE_BINDING_R01,
  RCV_COL_FULL_REMEDIATION_BOOTSTRAP_CONTROL_PLANE_BINDING_R01,
  RCV_COL_LARGE_AUTHORITY_READ_REPAIR_R01,
  GRANT_REPO_PATH,
  LEVEL_2_OPERATIONS,
  NONCOORD_PR_CLASSIFIER_REPAIR_R01,
  OFFICE_SC_F01_AUTHORIZATION_AND_SENSITIVE_PROJECTION_AUTHORITY_BOOTSTRAP_STAGE1_BINDING_R01,
  MERGE_FLOW_TRANSITION_TERMINAL_BOOTSTRAP_R01,
  FILE_CREATION_INVARIANTS,
  GIT_REGULAR_FILE_MODES,
  assertCreatablePath,
  validateExactFileCreation,
  extractTransitionBootstrapDeclaration,
  validateTransitionBootstrapScope,
  OFFICE_F01_STAGE2_VALIDATOR_RECONCILIATION_R01,
  OFFICE_CAP09A_CONSUMER_01_R01_GOVERNANCE_MATERIALIZATION_BINDING_R01,
  OFFICE_CAP09A_CONSUMER_01_R01_TERMINAL_CLOSEOUT_CONTROL_PLANE_BINDING_R01,
  OFFICE_CAP09A_CONSUMER_01_R01_VALIDATOR_WHITESPACE_REPAIR_BINDING_R01,
  OFFICE_F03_F04_AUTHORITY_BINDING_R01,
  OFFICE_F07_CAP02_ORPHAN_DISPOSITION_BINDING_R01,
  OFFICE_SPRING_CLEANING_RECONCILIATION_R01_AUTHORITY_BOOTSTRAP_R01,
  OWNER_WIP_MULTI_SOURCE_PATH_OWNERSHIP_R01,
  REGISTER_REPO_PATH,
  REGISTER_TEST_FIXTURE_REPAIR_I01,
  applyMechanicalOperation,
  assertNotSymlink,
  authorityMarkerLocatesSemanticRow,
  buildAuthorityMarker,
  buildClientX1SemanticAuthorityBootstrapContent,
  canonicalize,
  clientX1SemanticAuthorityPayload,
  classifyPrChangeSet,
  computeRegisteredChangesetSha256,
  computeRequestFingerprint,
  countOccurrences,
  deriveActiveOwnerWipExactPaths,
  extractStructuredJson,
  generateRegisterContent,
  loadRepositoryInstances,
  loadRepositoryInstancesAtGitRef,
  makeSelfTestRequest,
  normalizeRepoPath,
  parseRequestFile,
  parseRequestMarkdown,
  parseResultFile,
  parseResultMarkdown,
  assertCanonicalGitBlobSize,
  boundedGitDiagnostic,
  parseGitBlobSize,
  runGit,
  gitShow,
  runSelfTest,
  sha256,
  parseGenericExecutionGrantMarkdown,
  validateGenericExecutionGrantRegistration,
  validateRequestObject,
  validateRequestAgainstGit,
  validateBootstrapWorktree,
  validateClientX1SemanticAuthorityBootstrapContent,
  validateClientX1SemanticAuthorityBootstrapControlPlaneScope,
  validateClientX1SemanticAuthorityMaterializationScope,
  validateAuthorityRecordAtRef,
  validateCanonicalRequestAtExecutionBase,
  validateExecutionModelState,
  validateGithubPlatformGh02WorkflowScope,
  validateGithubPlatformGh03BindingScope,
  validateGithubPlatformGh0506CutoverScope,
  validateGithubPlatformGh08SeparationScope,
  validateHcr08AuthorityBootstrapBindingScope,
  validateHcr08AuthorityBootstrapScope,
  validateUyapM01AuthorityBindingScope,
  validateUyapM01AuthorityMaterializationScope,
  validateUyapStructuredEmissionAuthorityBindingScope,
  validateUyapStructuredEmissionAuthorityMaterializationScope,
  validateUyapSerializerBypassHardeningAuthorityBindingScope,
  validateUyapSerializerBypassHardeningAuthorityMaterializationScope,
  validateUyapFinalCiEligibilityAuthorityBindingScope,
  validateUyapFinalCiEligibilityAuthorityMaterializationScope,
  validateUyapFinalCiEligibilityTerminalCloseoutBindingScope,
  validateUyapFinalCiEligibilityTerminalCloseoutScope,
  validateUyapStructuredEmissionTerminalCloseoutBindingScope,
  validateUyapStructuredEmissionTerminalCloseoutScope,
  validateUyapSerializerBypassHardeningTerminalCloseoutBindingScope,
  validateUyapSerializerBypassHardeningTerminalCloseoutScope,
  validateUyapM01TerminalCloseoutBindingScope,
  validateUyapM01TerminalCloseoutScope,
  validateKc01AuthorityBootstrapBindingScope,
  validateKc01AuthorityBootstrapScope,
  validateKc01FormalClosureBindingScope,
  validateKc01FormalClosureScope,
  validateKc01Tr01OwnershipAuthorityBootstrapBindingScope,
  validateKc01Tr01OwnershipAuthorityBootstrapScope,
  validateKc01Tr01OwnershipReconciliationBindingScope,
  validateKc01Tr01OwnershipReconciliationScope,
  validateNafakaTerminalStateCloseoutScope,
  validateOfficeCap09aConsumerControlPlaneBindingScope,
  validateOfficeCap09aConsumerGovernanceMaterializationScope,
  validateOfficeCap09aConsumerTerminalCloseoutBindingScope,
  validateOfficeCap09aConsumerTerminalCloseoutScope,
  validateOfficeCap09aConsumerWhitespaceRepairBindingScope,
  validateOfficeCap09aConsumerWhitespaceRepairScope,
  validateOfficeF03F04AuthorityBindingScope,
  validateOfficeF03AuthorityMaterializationScope,
  validateOfficeF03ImplementationScope,
  validateOfficeF04StatusReconciliationScope,
  validateOfficeF07OrphanDispositionBindingScope,
  validateOfficeF07AuthorityMaterializationScope,
  validateOfficeF07OrphanDispositionScope,
  validateNafakaTerminalStateControlPlaneBindingScope,
  validateNafakaTerminalStateReconciliationScope,
  validateTr01AuthorityBootstrapBindingScope,
  validateTr01AuthorityBootstrapScope,
  validatePb01AuthorityBootstrapBindingScope,
  validatePb01AuthorityBootstrapScope,
  validatePb01FormalClosureBindingScope,
  validatePb01FormalClosureScope,
  validateRootAuthorityBootstrapBindingScope,
  validateRootAuthorityBootstrapMaterializationScope,
  validateRootAuthorityReferencePair,
  validateRootStage2BaseBinding,
  validateRootStage2BaseReadiness,
  validateRootStage2ReconciliationRecord,
  validateRootStage2ValidatorReconciliationScope,
  validateRcvColFullRemediationBindingScope,
  validateRcvColFullRemediationBootstrapScope,
  validateRcvColLargeAuthorityReadRepairScope,
  validateOwnerWipMultiSourcePathOwnershipScope,
  validateOfficeF01Stage1BindingScope,
  validateOfficeF01Stage2MaterializationScope,
  validateOfficeF01Stage2ValidatorReconciliationBindingScope,
  validateOfficeF01Stage2Tuple,
  validateOfficeAuthorityBootstrapBindingScope,
  validateOfficeAuthorityMaterializationContent,
  validateOfficeAuthorityMaterializationScope,
  validatePrScope,
  validateRequestAgainstGit,
  assertRequestBaseAncestor,
  validateResultObject,
  validateTargetPolicy,
  verifyRegister,
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    if (error instanceof CoordinationError) {
      console.error(error.message);
      process.exit(1);
    }
    console.error(error);
    process.exit(1);
  }
}
