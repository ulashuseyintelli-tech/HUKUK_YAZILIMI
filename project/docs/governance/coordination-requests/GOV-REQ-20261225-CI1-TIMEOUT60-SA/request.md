# CI-1 Test Suite timeout 60 minutes — owner decision request

<!-- GOV_COORD_REQUEST_JSON_BEGIN -->
```json
{
  "schemaVersion": 1,
  "requestId": "GOV-REQ-20261225-CI1-TIMEOUT60-SA",
  "requestFingerprint": "f006d8bccefb701dcd73867291bd4ca19c3dcee47d0a72f9d8ea33abf4e2fc5a",
  "requestedBy": "CODEX_LOCAL",
  "createdAt": "2026-12-25T23:31:52Z",
  "baseMainSha": "a4cfe8bf339b54c1aab301540441e711b806ef7e",
  "semanticAuthorityRef": {
    "kind": "SEMANTIC_AUTHORITY",
    "path": "project/docs/governance/decision-log.md",
    "recordId": "GOV-COORD-V2-T1-RATIFICATION",
    "evidenceSha": "a4cfe8bf339b54c1aab301540441e711b806ef7e"
  },
  "executionGrantRef": {
    "kind": "EXECUTION_GRANT",
    "path": "project/docs/governance/coordination-execution-grants/GOV-COORD-V1-CODEX-LOCAL.md",
    "recordId": "GOV-COORD-V1-CODEX-LOCAL",
    "evidenceSha": "a4cfe8bf339b54c1aab301540441e711b806ef7e"
  },
  "operation": {
    "type": "EXACT_APPEND_AT_DECLARED_ANCHOR",
    "changeClass": "LEVEL_2_MECHANICAL",
    "targetFile": "project/docs/governance/decision-log.md",
    "recordIdentity": "| Date | Decision | Scope | Source | Follow-up |",
    "anchor": "|---|---|---|---|---|",
    "expectedOldValue": "|---|---|---|---|---|",
    "newValue": "\n| 2026-12-25 | <!-- GOV-COORD-AUTHORITY kind=SEMANTIC_AUTHORITY recordId=CI1-TIMEOUT60-SA01 --> **CI1-TIMEOUT60-SA01 — OWNER CI-1 TIMEOUT AMENDMENT**: The project owner replaces the prior 45-minute decision with 60 minutes and authorizes changing only jobs.test-suite.timeout-minutes from 30 to 60 with its adjacent explanation comments. This supersedes the prior timeout value in OFFICE-CI-TIMEOUT30-SA01 for this job only; historical evidence remains preserved. | CROSS_MODULE / SHARED, GitHub CI control plane. Implementation target: .github/workflows/ci.yml. Test scope, security checks, worker counts, commands and all other timeout values remain unchanged. R05 and live systems are excluded. | Explicit owner message in the CODEX_LOCAL session: GO-COMPLETE — CI-1 SÜRE SINIRI DÜZELTMESİ; previous 45-minute decision amended to 60 minutes. Owner authorizes required governance records, isolated worktree, validation, commit, push, PR and conditional merge. This mechanically records the supplied decision; it creates no agent authority. | Separate exact hash-bound execution grant and existing governance request/execution/result chain required. Merge only after mandatory checks and authority conditions pass; no guard bypass. Verify 60 minutes on main and report implementation PR number. No new approval for routine authorized operations. |",
    "evidenceSha": "a4cfe8bf339b54c1aab301540441e711b806ef7e",
    "expectedResultSha256": "ac0888f8bc69f9e234ea534487eab24de0a31f1ad3663ac6daa164a9e09c1b6a"
  },
  "declaredTargetAllowlist": [
    "project/docs/governance/decision-log.md"
  ]
}
```
<!-- GOV_COORD_REQUEST_JSON_END -->
