import { createHash, webcrypto } from 'node:crypto';
import { beforeEach, afterEach, vi } from 'vitest';

// Single-tab fixture only. Multi-tab exclusion requires the real browser scenario.
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_key: string, options: unknown, run?: (lock: object) => unknown) =>
      typeof options === 'function' ? options({}) : run?.({}),
  } });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
  localStorage.clear();
});
export function createdTask(data: { manualAttempt?: unknown; caseId?: unknown }, tenant = 't1', actor = 'u1') {
  const key = ['manual-task-v1', tenant, actor, data.caseId ?? null, data.manualAttempt];
  return { id: 'm' + createHash('sha256').update(JSON.stringify(key)).digest('hex') };
}
