import type { Prisma } from '@prisma/client';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CaseViewScopeService } from '../../case/case-view-scope.service';
import {
  APPROVAL_CASE_SOURCES,
  ApprovalTarget,
  CASELESS_APPROVAL_TARGET_TYPES,
  readApprovalCaseAccess,
  resolveApprovalCases,
} from '../office-approval-case-scope';

/** FINAL R03 / Y-8 — talebin dosyasını bulan TEK çözücü. Davranış HTTP + PostgreSQL spec'inde ölçülür. */
const SRC = resolve(__dirname, '../../..');
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.endsWith('.d.ts') && !f.includes('__tests__'))
  .map((f) => ({ name: f.replace(/\\/g, '/'), text: readFileSync(join(SRC, f), 'utf8') }));

describe('onay talebi üreticileri — hedef türü çözücüde yazılıdır', () => {
  it('createPendingRequest çağıran ya da onay satırı oluşturan her dosyanın hedef türü tanınır', () => {
    const constants = new Map<string, string>();
    for (const { text } of files) {
      for (const m of text.matchAll(/const (\w+)(?:: [^=]+)?\s*=\s*['"](\w+)['"]/g)) constants.set(m[1], m[2]);
    }
    const found: Record<string, string[]> = {};
    for (const { name, text } of files) {
      if (!/\.createPendingRequest\w*\(|officeApprovalRequest\.create\(|this\.officeApprovalShadow\.evaluate\(/.test(text)) continue;
      const types = [...text.matchAll(/targetType:\s*([^,;}\n]+)/g)].flatMap(([, expression]) => {
        if (/^(string|true|\w+\.targetType)\s*$/.test(expression)) return []; // tür bildirimi, seçim ya da var olan satırın aktarımı
        const names = expression.match(/'\w+'|\b[A-Z][A-Z0-9_]+\b/g) ?? [];
        return names.length ? names.map((n) => (n.startsWith("'") ? n.slice(1, -1) : constants.get(n) ?? `ÇÖZÜLEMEDİ:${n}`)) : [`ÇÖZÜLEMEDİ:${expression}`];
      });
      found[name] = [...new Set(types)].sort();
    }
    // Gölge servis türü `evaluate` çağıranından alır (o çağıran da taranır); tür yazmayan başka üretici dosyası olamaz.
    const silent = Object.keys(found).filter((name) => !found[name].length);
    expect(silent).toEqual(['modules/office-approval/office-approval-shadow.service.ts']);
    const types = [...new Set(Object.values(found).flat())];
    expect(types.filter((t) => !(t in APPROVAL_CASE_SOURCES) && !CASELESS_APPROVAL_TARGET_TYPES.has(t))).toEqual([]);
    expect(types.length).toBeGreaterThanOrEqual(Object.keys(APPROVAL_CASE_SOURCES).length - 1);
  });
});

describe('dosya çözücü', () => {
  const req = (id: string, targetType: string, targetRef: string, savedIntent: unknown = {}): ApprovalTarget => ({ id, targetType, targetRef, savedIntent });
  const findMany = jest.fn();
  const db = { collection: { findMany }, case: { findMany } } as unknown as Prisma.TransactionClient;
  beforeEach(() => findMany.mockReset());

  it('dosyasız tür kapsam aramaz; tanınmayan tür, bulunamayan satır ve dosyası yazılmamış niyet çözülmez', async () => {
    findMany.mockResolvedValue([{ id: 'c1', caseId: 'd1' }]);
    const cases = await resolveApprovalCases(db, 't', [
      req('a', 'BURO_ISLEMI', 'x'), req('b', 'BILINMEYEN', 'x', { caseId: 'd9' }), req('c', 'COLLECTION', 'c1'), req('d', 'COLLECTION', 'silinmis', { caseId: 'd1' }),
      req('e', 'CLIENT_PAYOUT_REQUEST', 'k', { caseId: 'd2' }), req('f', 'CLIENT_PAYOUT_REQUEST', 'k', null), req('g', 'LegalCase', 'd3'), req('h', 'toString', 'x'),
    ], new Set(['BURO_ISLEMI']));
    expect(Object.fromEntries(cases)).toEqual({ a: null, c: 'd1', e: 'd2', g: 'd3' });
    expect(findMany).toHaveBeenCalledTimes(1); // aynı türün talepleri tek sorguda, kiracı koşuluyla
    expect(findMany.mock.calls[0][0].where).toEqual({ tenantId: 't', id: { in: ['c1', 'silinmis'] } });
  });

  it('kişi başına bir izin ve bir dosya sorgusu; çözülemeyen talep büro geneli izinliye de kapalıdır', async () => {
    findMany.mockResolvedValue([{ id: 'd3' }]);
    const scopeWhere = jest.fn().mockResolvedValue(null);
    const access = await readApprovalCaseAccess(db, 't', [req('a', 'LegalCase', 'd3'), req('b', 'LegalCase', 'd4'), req('c', 'BILINMEYEN', 'd3')], { scopeWhere } as unknown as CaseViewScopeService);
    expect(await Promise.all([access.isCaseVisible('u', 'c')])).toEqual([false]);
    expect(scopeWhere).not.toHaveBeenCalled();
    expect([await access.isCaseVisible('u', 'a'), await access.isCaseVisible('u', 'b')]).toEqual([true, false]);
    expect([scopeWhere.mock.calls, findMany.mock.calls.length]).toEqual([[['t', 'u', db]], 1]);
    // Var olan ama görünmeyen dosya "bulunamadı" sayılmaz; çözülemeyen ve büroda olmayan sayılır (tek ek sorgu).
    findMany.mockResolvedValue([{ id: 'd4' }]);
    expect([await access.isCaseMissing('b'), await access.isCaseMissing('a'), await access.isCaseMissing('c')]).toEqual([false, true, true]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
