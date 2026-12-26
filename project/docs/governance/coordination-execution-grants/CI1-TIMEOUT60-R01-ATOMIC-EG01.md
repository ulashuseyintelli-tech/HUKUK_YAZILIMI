# CI-1 timeout 60 — proposed atomic execution grant

<!-- GOV-COORD-AUTHORITY kind=EXECUTION_GRANT recordId=CI1-TIMEOUT60-R01-ATOMIC-EG01 -->

This file mechanically records the owner's task-specific GO-COMPLETE and atomic-publication instruction. It is a proposal, not self-authorizing evidence. It becomes admissible only after the external owner envelope and independent exact-head review required by the coordination contract. Single-use; no live or R05 authority.

Semantic authority: CI1-TIMEOUT60-R01-SA01 in decision-log.md. Scope: the exact nine paths below; preserve test coverage, security checks, workers and all other timeout values. GH_TOKEN grants only read access for external approval verification.

<!-- GOV_COORD_ATOMIC_PUBLICATION_JSON_BEGIN -->
```json
{
  "schemaVersion": 1,
  "taskId": "CI1-TIMEOUT60-R01",
  "baseSha": "80144d5fe855309df781c43a9868a0e7787cfcc6",
  "targetBranch": "main",
  "semanticAuthorityId": "CI1-TIMEOUT60-R01-SA01",
  "executionGrantId": "CI1-TIMEOUT60-R01-ATOMIC-EG01",
  "grantNonce": "7b3a1927c8b575ec521c967d314cc729120fdce69d034d1c655145a0ff8cb238",
  "expiresAt": "2026-12-30T00:00:00Z",
  "paths": [
    {
      "status": "M",
      "path": ".github/workflows/ci.yml"
    },
    {
      "status": "A",
      "path": "project/docs/governance/coordination-execution-grants/CI1-TIMEOUT60-R01-ATOMIC-EG01.md"
    },
    {
      "status": "M",
      "path": "project/docs/governance/decision-log.md"
    },
    {
      "status": "M",
      "path": "project/docs/governance/governance-writer-coordination-contract.md"
    },
    {
      "status": "M",
      "path": "project/docs/governance/governance-writer-coordination-protected-paths.json"
    },
    {
      "status": "A",
      "path": "project/scripts/governance-atomic-publication.cjs"
    },
    {
      "status": "M",
      "path": "project/scripts/governance-coordination.cjs"
    },
    {
      "status": "M",
      "path": "project/scripts/governance-coordination.test.cjs"
    },
    {
      "status": "M",
      "path": "project/scripts/orchestration-v2/orchestrator/orchestrator.cjs"
    }
  ]
}
```
<!-- GOV_COORD_ATOMIC_PUBLICATION_JSON_END -->
