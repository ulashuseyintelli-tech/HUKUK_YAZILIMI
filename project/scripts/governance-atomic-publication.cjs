'use strict';

const childProcess = require('node:child_process');

// Historical identifier. Human approval evidence is no longer checked (CI2-DB-PARALLEL-R01-SA01).
const MODE = 'INDEPENDENTLY_APPROVED_ATOMIC_PUBLICATION';
const BRANCH = /^codex\/gov-atomic-([a-z0-9][a-z0-9-]*)$/;
const DECLARATION = 'atomic_publication';
const GRANTS = 'project/docs/governance/coordination-execution-grants/';
const DECISIONS = 'project/docs/governance/decision-log.md';
const ALLOWED = new Set([
  '.github/workflows/ci.yml',
  'project/scripts/governance-coordination.cjs',
  'project/scripts/governance-coordination.test.cjs',
  'project/scripts/governance-atomic-publication.cjs',
  'project/scripts/orchestration-v2/orchestrator/orchestrator.cjs',
  'project/docs/governance/governance-writer-coordination-contract.md',
  'project/docs/governance/governance-writer-coordination-protected-paths.json',
  DECISIONS,
]);

function fail(code) {
  const { CoordinationError } = require('./governance-coordination.cjs');
  throw new CoordinationError(code, 'atomic publication rejected');
}

function exactKeys(value, keys) {
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).sort().join('|') !== [...keys].sort().join('|')) {
    fail('ATOMIC_SCHEMA_INVALID');
  }
}

function readPublication({ base, head, headRef, changes, cwd }) {
  const g = require('./governance-coordination.cjs');
  const taskId = BRANCH.exec(headRef || '')?.[1].toUpperCase();
  if (!taskId || !/^[a-f0-9]{40}$/.test(base || '') || !/^[a-f0-9]{40}$/.test(head || '')) {
    fail('ATOMIC_CONTEXT_INVALID');
  }
  // The declaration binds an exact base, not merely a common ancestor.
  g.assertRequestBaseAncestor(base, head, cwd);
  const grantPath = `${GRANTS}${taskId}-ATOMIC-EG01.md`;
  const hasAtBase = (p) => g.runGit(['ls-tree', base, '--', p], cwd).stdout.trim() !== '';
  if (hasAtBase(grantPath)) fail('ATOMIC_GRANT_ALREADY_PUBLISHED');
  if (!changes.some((c) => c.path === grantPath && c.status === 'A') ||
      !changes.some((c) => c.path === DECISIONS && c.status === 'M') ||
      changes.some((c) => c.oldPath || !['A', 'M'].includes(c.status) ||
        (!ALLOWED.has(c.path) && c.path !== grantPath))) {
    fail('ATOMIC_SCOPE_FORBIDDEN');
  }
  const text = g.gitShow(head, grantPath, cwd);
  const declaration = g.extractStructuredJson(text, DECLARATION);
  exactKeys(declaration, ['schemaVersion', 'taskId', 'baseSha', 'targetBranch',
    'semanticAuthorityId', 'executionGrantId', 'grantNonce', 'expiresAt', 'paths']);
  if (declaration.schemaVersion !== 1 || declaration.taskId !== taskId ||
      declaration.baseSha !== base || declaration.targetBranch !== 'main' ||
      declaration.semanticAuthorityId !== `${taskId}-SA01` ||
      declaration.executionGrantId !== `${taskId}-ATOMIC-EG01` ||
      !/^[a-f0-9]{64}$/.test(declaration.grantNonce) ||
      !Number.isFinite(Date.parse(declaration.expiresAt)) ||
      !Array.isArray(declaration.paths)) fail('ATOMIC_DECLARATION_INVALID');
  const sortedChanges = [...changes].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const paths = sortedChanges.map(({ status, path }) => ({ status, path }));
  if (g.canonicalize(paths) !== g.canonicalize(declaration.paths)) fail('ATOMIC_PATHS_MISMATCH');
  const semanticMarker = g.buildAuthorityMarker({kind: 'SEMANTIC_AUTHORITY', recordId: declaration.semanticAuthorityId});
  const grantMarker = g.buildAuthorityMarker({kind: 'EXECUTION_GRANT', recordId: declaration.executionGrantId});
  const oldDecisions = g.gitShow(base, DECISIONS, cwd);
  const newDecisions = g.gitShow(head, DECISIONS, cwd);
  if (oldDecisions.includes(semanticMarker) || g.countOccurrences(newDecisions, semanticMarker) !== 1 ||
      g.countOccurrences(text, grantMarker) !== 1) fail('ATOMIC_AUTHORITY_IDENTITY_INVALID');
  // A publication may append an owner record, never rewrite past decisions.
  if (!newDecisions.startsWith(oldDecisions)) fail('ATOMIC_DECISION_HISTORY_MODIFIED');
  const publishedGrants = g.runGit(['ls-tree', '-r', '--name-only', base, '--', GRANTS], cwd).stdout.trim().split('\n').filter(Boolean);
  for (const p of publishedGrants) {
    if (g.gitShow(base, p, cwd).includes(declaration.grantNonce)) fail('ATOMIC_NONCE_REUSED');
  }
  const tuple = sortedChanges.map(({ status, path }) => {
    const entry = g.runGit(['ls-tree', head, '--', path], cwd).stdout.trim();
    const mode = entry.split(/\s+/)[0];
    if (!['100644', '100755'].includes(mode)) fail('ATOMIC_FILE_MODE_FORBIDDEN');
    if (status === 'M') {
      const baseMode = g.runGit(['ls-tree', base, '--', path], cwd).stdout.trim().split(/\s+/)[0];
      if (baseMode !== mode) fail('ATOMIC_FILE_MODE_CHANGED');
    }
    return { status, path, mode, sha256: g.sha256(g.gitShow(head, path, cwd)) };
  });
  return { taskId, declaration, base, head, headRef, scopeDigest: g.sha256(g.canonicalize(tuple)), tuple };
}

// Fixed host, GET only, bounded output; no shell, token output or local evidence fallback.
function githubGet(endpoint, paginate = false) {
  const args = ['api', '--hostname', 'github.com', '--method', 'GET', endpoint];
  if (paginate) args.push('--paginate', '--slurp');
  const result = childProcess.spawnSync('gh', args, { encoding: 'utf8', windowsHide: true,
    timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) fail('ATOMIC_GITHUB_EVIDENCE_UNAVAILABLE');
  let value;
  try { value = JSON.parse(result.stdout); } catch { fail('ATOMIC_GITHUB_RESPONSE_INVALID'); }
  return paginate ? value.flat() : value;
}

function verifyEvidence(publication, evidence, now = Date.now()) {
  const { repository, pr, reviews } = evidence;
  const expires = Date.parse(publication.declaration.expiresAt);
  if (!Number.isFinite(now) || expires <= now || expires - now > 7 * 86400000) fail('ATOMIC_GRANT_EXPIRED');
  if (repository.owner?.type !== 'User' || !Number.isSafeInteger(repository.owner.id) ||
      pr.state !== 'open' || pr.draft || pr.merged || pr.base?.sha !== publication.base ||
      pr.head?.sha !== publication.head || pr.head?.ref !== publication.headRef ||
      pr.base?.ref !== 'main' || pr.base?.repo?.id !== repository.id ||
      pr.head?.repo?.id !== repository.id) fail('ATOMIC_REMOTE_TUPLE_MISMATCH');
  const latest = new Map();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latest.set(review.user.id, review);
  }
  if ([...latest.values()].some((r) => r.state === 'CHANGES_REQUESTED')) fail('ATOMIC_CHANGES_REQUESTED');
  return { mode: MODE, taskId: publication.taskId, scopeDigest: publication.scopeDigest };
}

function remoteContext(publication, cwd) {
  const g = require('./governance-coordination.cjs');
  const origin = g.runGit(['remote', 'get-url', 'origin'], cwd).stdout.trim();
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(origin);
  if (!match) fail('ATOMIC_REPOSITORY_IDENTITY_INVALID');
  const repo = match[1];
  const repository = githubGet(`repos/${repo}`);
  if (githubGet(`repos/${repo}/branches/main`).commit?.sha !== publication.base) {
    fail('ATOMIC_MAIN_BASE_CHANGED');
  }
  const candidates = githubGet(`repos/${repo}/pulls?state=open&base=main&head=${encodeURIComponent(`${repository.owner.login}:${publication.headRef}`)}&per_page=100`, true);
  if (candidates.length !== 1) fail('ATOMIC_PR_NOT_UNIQUE');
  const pr = githubGet(`repos/${repo}/pulls/${candidates[0].number}`);
  return { repo, repository, pr };
}

function validateAtomicPublication(options) {
  const publication = readPublication(options);
  const { repo, repository, pr } = remoteContext(publication, options.cwd);
  const reviews = githubGet(`repos/${repo}/pulls/${pr.number}/reviews?per_page=100`, true);
  const result = verifyEvidence(publication, { repository, pr, reviews });
  // Re-read mutable remote state after collecting evidence; merge still pins this exact head.
  const current = githubGet(`repos/${repo}/pulls/${pr.number}`);
  if (current.head?.sha !== publication.head || current.base?.sha !== publication.base ||
      current.state !== 'open' || current.draft || current.merged ||
      githubGet(`repos/${repo}/branches/main`).commit?.sha !== publication.base) {
    fail('ATOMIC_REMOTE_TUPLE_CHANGED');
  }
  return result;
}

module.exports = { MODE, BRANCH, readPublication, verifyEvidence, validateAtomicPublication };
