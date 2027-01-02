import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { ClientFinanceScopeGuard } from '../client-finance-scope.guard';
import { financeClientIds, financeVisibleCaseIds, isClientFinanceHidden } from '../client-finance-scope';
import { assertFinanceDecisionInTx, financeApprovers } from '../second-finance-approver';

/**
 * Owner kararı 27.12.2026 (6. başlık): eski ve yeni bütün ilgili testler mali izin kuralı AÇIKKEN koşar; testte kapatma anahtarı (satır 89)
 * onaylanmadı. Bu test, kuralı kapatabilen bir yolun ürün koduna ya da ortak test kurulumuna geri gelmesini engeller.
 */
const API = join(__dirname, '..', '..', '..', '..');
// Aranan adlar parçalı yazılır: bu dosya kendi taramasına takılmasın.
const SWITCH = ['OFFICE', 'CLIENT', 'FINANCE', 'SCOPE'].join('_');
const GONE = [SWITCH, ['isClientFinance', 'ScopeEnabled'].join(''), ['isExpense', 'ReadScoped'].join('')];
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? files(path) : /\.(ts|js|cjs|mjs)$/.test(entry.name) ? [path] : [];
});
const text = (path: string) => readFileSync(join(API, path), 'utf8');

describe('müvekkil mali izin kuralı kapatılamaz', () => {
  it('kapatma anahtarı ve "kural açık mı" sorusu hiçbir üründe, testte, fikstürde ve betikte yoktur', () => {
    const scanned = ['src', 'test', 'scripts'].flatMap((dir) => files(join(API, dir)));
    expect(scanned.length).toBeGreaterThan(1000);
    const found = scanned.filter((path) => { const source = readFileSync(path, 'utf8'); return GONE.some((name) => source.includes(name)); });
    expect(found.map((path) => relative(API, path))).toEqual([]);
  });

  it('kuralın dosyaları ortam değişkeni okumaz ve "kural kapalı" anlamına gelen null dönmez', () => {
    const dir = 'src/modules/work-scope-permission/';
    for (const name of ['client-finance-scope.ts', 'client-finance-scope.guard.ts', 'notification-finance-scope.ts', 'second-finance-approver.ts', 'case-recovery-scope.ts']) {
      expect([name, /process\s*\.\s*env|NODE_ENV|JEST_WORKER_ID/.test(text(dir + name))]).toEqual([name, false]);
    }
    const scope = text(`${dir}client-finance-scope.ts`);
    for (const [fn, type] of [['financeClientIds', 'string[]'], ['financeVisibleCaseIds', 'Set<string>'], ['financeCaseFilter', 'Prisma.CaseWhereInput'], ['withFinanceCases', 'Prisma.CaseWhereInput']]) {
      expect(scope.split(`export async function ${fn}(`)[1]?.split('): ')[1]?.split(' {')[0]).toBe(`Promise<${type}>`);
    }
    expect(text(`${dir}second-finance-approver.ts`)).toContain('financeApprovers(db: Db, tenantId: string): Promise<ReadonlySet<string>> {');
  });

  it('ortak test kurulumu kimseye izin yazmaz; yardımcılar yalnız adı verilen kişiye ve müvekkile yazar', () => {
    for (const path of ['test/jest-db-setup.ts', 'jest.setup.ts', 'jest.config.js', 'test/ci-db-global-setup.ts', 'test/test-db-env.ts', 'test/describe-db.ts']) {
      expect([path, /permissionGrant|finance-access|office\.(client_)?finance/i.test(text(path))]).toEqual([path, false]);
    }
    const helpers = text('test/finance-access.ts');
    expect(helpers).not.toMatch(/\.(user|client)\.find|beforeEach|beforeAll/);
  });

  it('eski anahtar ortama yazılsa da sonuç değişmez: izin yoksa liste, dosya, uç ve onay kapalıdır', async () => {
    const saved = process.env[SWITCH];
    process.env[SWITCH] = 'off';
    try {
      expect(process.env.NODE_ENV).toBe('test');
      const db = {
        permissionGrant: { findMany: jest.fn().mockResolvedValue([]) }, case: { findMany: jest.fn().mockResolvedValue([]) },
      } as never;
      expect(await financeClientIds(db, 't1', 'u1')).toEqual([]);
      expect(await isClientFinanceHidden(db, 't1', 'u1', { clientIds: ['c1'] })).toBe(true);
      expect([...(await financeVisibleCaseIds(db, 't1', 'u1', ['k1']))]).toEqual([]);
      expect((await financeApprovers(db, 't1')).size).toBe(0);
      await expect(assertFinanceDecisionInTx(db, 't1', 'u1')).rejects.toMatchObject({ response: { code: 'SECOND_FINANCE_APPROVER_MISSING' } });
      const context = { getHandler: () => () => undefined, switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1', tenantId: 't1' }, params: {} }) }) } as never;
      await expect(new ClientFinanceScopeGuard(db, { get: () => undefined } as never).canActivate(context)).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved;
    }
  });
});
