/**
 * K-EK-09 (owner 23.12.2026) — v28 kapsam nesnesinin görünür dosya boyutu (saf birim; DB / HTTP yok).
 *
 * `OutboxScope.visibleCaseIds` yalnız dosya görünüm kapsamı bayrağı açıkken ve kullanıcı büro geneli izinli değilken taşınır.
 * Ölçülen: Prisma koşulu çağıranın `caseId` / `OR` koşuluyla ezilmez, boş küme hiçbir satır vermez (fail-closed), kiracı denetimi
 * kümeden bağımsız sürer, platform süreçleri etkilenmez, bayrak kapalıyken aday kimlik sorgusu dahi yapılmaz.
 * HTTP + PostgreSQL ölçümü: `v28-case-write-scope.http.db-gated.integration.spec.ts`.
 *
 * @jest-environment node
 */
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }), { virtual: true });

import { ForbiddenException } from '@nestjs/common';
import { ActionHandlerService } from '../action-handler.service';
import { filterCaseIdsInScope, isCaseInScope } from '../case-scope';
import { caseVisibility } from '../case-visibility';
import { isCaseVisibleInScope, outboxRowInScope, outboxScopeWhere, OutboxScope } from '../outbox-scope';

const TENANT: OutboxScope = { kind: 'tenant', tenantId: 't1' };
const VISIBLE: OutboxScope = { kind: 'tenant', tenantId: 't1', visibleCaseIds: new Set(['c1', 'c2']) };
const NONE: OutboxScope = { kind: 'tenant', tenantId: 't1', visibleCaseIds: new Set<string>() };
const PLATFORM: OutboxScope = { kind: 'platform' };

describe('K-EK-09 — görünür dosya kümesi', () => {
  it('Prisma koşulu: küme yoksa bugünkü koşul birebir; küme varsa AND altında, çağıranın caseId koşuluyla birlikte geçerli', () => {
    expect(outboxScopeWhere(TENANT)).toEqual({ tenantId: 't1' });
    expect(outboxScopeWhere(PLATFORM)).toEqual({});
    expect(outboxScopeWhere(VISIBLE)).toEqual({ tenantId: 't1', AND: [{ caseId: { in: ['c1', 'c2'] } }] });
    // `getActionsByCaseId` ve senaryo temizliği aynı nesneye `caseId` ekler; süzgeç yerinde kalmalı.
    expect({ ...outboxScopeWhere(VISIBLE), caseId: 'gizli' }).toEqual({ tenantId: 't1', caseId: 'gizli', AND: [{ caseId: { in: ['c1', 'c2'] } }] });
  });

  it('boş küme hiçbir satır vermez (süzme yok sayılmaz)', () => {
    expect(outboxScopeWhere(NONE)).toEqual({ tenantId: 't1', AND: [{ caseId: { in: [] } }] });
    expect(isCaseVisibleInScope('c1', NONE)).toBe(false);
    expect(outboxRowInScope({ tenantId: 't1', caseId: 'c1' }, NONE)).toBe(false);
  });

  it('satır denetimi: kiracı ve küme birlikte aranır; dosyasız satır kümeyle görünmez', () => {
    expect(outboxRowInScope({ tenantId: 't1', caseId: 'c1' }, VISIBLE)).toBe(true);
    expect(outboxRowInScope({ tenantId: 't1', caseId: 'c9' }, VISIBLE)).toBe(false);
    expect(outboxRowInScope({ tenantId: 't2', caseId: 'c1' }, VISIBLE)).toBe(false);
    expect(outboxRowInScope({ tenantId: 't1', caseId: null }, VISIBLE)).toBe(false);
    expect(outboxRowInScope({ tenantId: 't1' }, VISIBLE)).toBe(false);
    expect(outboxRowInScope({ tenantId: 't1' }, TENANT)).toBe(true); // bayrak kapalı: bugünkü davranış
    expect(outboxRowInScope({ tenantId: null }, PLATFORM)).toBe(true);
  });

  it('dosya sahipliği: görünmeyen dosya için kapsam dışı döner ve DB sorgusu yapılmaz; görünen dosyada kiracı sorgusu sürer', async () => {
    const reader = {
      case: {
        findFirst: jest.fn(async ({ where }: any) => (where.tenantId === 't1' ? { id: where.id } : null)),
        findMany: jest.fn(async ({ where }: any) => where.id.in.filter((id: string) => id !== 'yabanci').map((id: string) => ({ id }))),
      },
    };
    expect(await isCaseInScope(reader as any, 'c9', VISIBLE)).toBe(false);
    expect(reader.case.findFirst).not.toHaveBeenCalled();
    expect(await isCaseInScope(reader as any, 'c1', VISIBLE)).toBe(true);
    expect(await isCaseInScope(reader as any, 'c1', { ...VISIBLE, tenantId: 't2' })).toBe(false);
    expect(await isCaseInScope(reader as any, 'c9', TENANT)).toBe(true);
    expect(await filterCaseIdsInScope(reader as any, ['c1', 'c9', 'yabanci'], VISIBLE)).toEqual(['c1']);
    expect(await filterCaseIdsInScope(reader as any, ['c1', 'c9', 'yabanci'], TENANT)).toEqual(['c1', 'c9']);
    expect(await filterCaseIdsInScope(reader as any, ['c1'], NONE)).toEqual([]);
  });

  it('kilit listesi: anahtarındaki dosya görünmüyorsa kilit listelenmez; platform hepsini görür', () => {
    const handler = new ActionHandlerService({} as any, {} as any, {} as any, {} as any);
    const expiresAt = new Date(Date.now() + 60_000);
    const locks = (handler as any).locks as Map<string, unknown>;
    for (const [key, tenantId] of [['c1:a:b', 't1'], ['c9:a', 't1'], ['c1:x', 't2']]) locks.set(`${tenantId}/${key}`, { key, tenantId, expiresAt, owner: 'o' });
    const keys = (scope: OutboxScope) => handler.getActiveLocks(scope).map((lock) => lock.key);
    expect(keys(VISIBLE)).toEqual(['c1:a:b']);
    expect(keys(NONE)).toEqual([]);
    expect(keys(TENANT)).toEqual(['c1:a:b', 'c9:a']);
    expect(keys(PLATFORM)).toEqual(['c1:a:b', 'c9:a', 'c1:x']);
  });
});

describe('K-EK-09 — kullanıcı kapsamının çözülmesi', () => {
  const FLAG = 'OFFICE_CASE_VIEW_SCOPE_ENABLED';
  const before = process.env[FLAG];
  afterEach(() => {
    if (before === undefined) delete process.env[FLAG];
    else process.env[FLAG] = before;
  });
  const user = { id: 'u1', tenantId: 't1' }; // kapsam kişiyi de taşır: tahsilat bilgisi mali izne bağlı (soru 61-A)

  it('bayrak kapalı: kapsam yalnız kiracı; aday kimlik ve görünürlük sorgusu yapılmaz', async () => {
    delete process.env[FLAG];
    const visibleCaseIds = jest.fn();
    const candidates = jest.fn();
    expect(await caseVisibility({ visibleCaseIds } as any, user, candidates)).toEqual({ kind: 'tenant', tenantId: 't1', actorUserId: 'u1' });
    expect(await caseVisibility(undefined, user, candidates)).toEqual({ kind: 'tenant', tenantId: 't1', actorUserId: 'u1' });
    expect([visibleCaseIds.mock.calls.length, candidates.mock.calls.length]).toEqual([0, 0]);
  });

  it('bayrak açık: aday kimlikler kiracı kapsamıyla okunur, görünen küme kapsama eklenir; büro geneli izinde küme taşınmaz', async () => {
    process.env[FLAG] = 'true';
    const visibleCaseIds = jest.fn(async () => new Set(['c1']) as Set<string> | null);
    const candidates = jest.fn(async () => ['c1', 'c9', null]);
    expect(await caseVisibility({ visibleCaseIds } as any, user, candidates)).toEqual({ kind: 'tenant', tenantId: 't1', actorUserId: 'u1', visibleCaseIds: new Set(['c1']) });
    expect(candidates).toHaveBeenCalledWith({ kind: 'tenant', tenantId: 't1', actorUserId: 'u1' });
    expect(visibleCaseIds).toHaveBeenCalledWith('t1', 'u1', ['c1', 'c9', null]);
    visibleCaseIds.mockResolvedValueOnce(null);
    expect(await caseVisibility({ visibleCaseIds } as any, user, candidates)).toEqual({ kind: 'tenant', tenantId: 't1', actorUserId: 'u1' });
  });

  it('bayrak açık + kapsam servisi yok → 403; kiracısız kullanıcı kapsam üretemez', async () => {
    process.env[FLAG] = 'true';
    await expect(caseVisibility(undefined, user, async () => [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(caseVisibility(undefined, { id: 'u1' }, async () => [])).rejects.toThrow('outbox_scope_missing_tenant');
  });
});
