import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODULES_DIR, parsed, serviceMethodBody, walk } from '../../case/__tests__/controller-route-parser';
import { APPROVAL_CASE_SOURCES, APPROVAL_CLIENT_FINANCE } from '../../office-approval/office-approval-case-scope';
import { CLIENT_FINANCE_ROUTES, NON_CLIENT_FINANCE_ROUTES } from './client-finance-route-inventory.data';

/**
 * Owner kararı 27.12.2026, soru 17 (B) — bütün rotaların mali sınıflaması (kaynak taraması, fail-closed):
 *  1. Bütün denetleyicilerin her okuma ucu (GET) ve mali ucu olan denetleyicinin her yazma ucu tek bir yerde sınıflıdır. Yeni uç → kırmızı.
 *  2. MALİ denen ucun yazılan yerinde müvekkil mali izni gerçekten aranır.
 *  3. Kural tek dosyadadır: izin anahtarı başka yerde kurulmaz; portal ve zamanlanmış işler büro iznini hiç okumaz.
 * Davranışı `client-finance-scope.http.db-gated.integration.spec.ts` ölçer (bütün GET uçlarını gerçek HTTP ile tarar).
 */
const GATE = new RegExp([
  'assertClientFinanceVisible', 'isClientFinanceHidden', 'financeClientIds', 'financeCaseFilter', 'financeVisibleCaseIds', 'withFinanceCases', 'auditFinanceWhere',
  'readApprovalCaseAccess', 'this\\.readAccess', 'getForDecision', 'getForReader', 'this\\.assertCaseVisible', 'officeApproval\\.assertCaseVisible', 'assertJournalFinanceVisible',
  // Masraf süzgeçleri iki kuralı birlikte uygular (expense-view-scope.ts, expense-visibility.ts).
  'readScopeWhere', 'viewScopeWhere', 'requestWriteScopeWhere', 'expenseScopeWhere', 'embeddedExpenseScope', 'assertRequestVisible', 'reversalParentForActor', 'caseExpenseTotalsHidden', 'assert\\w*ExpensesVisible',
  // Kendi kapısını çağıran ortak okumalar.
  'caseRecoveryHidden', 'recoveryReportScope', 'recoveryTotalHidden', 'this\\.recoveryHidden', 'outboxActorWhere', 'isRecoveryActionHidden', 'timelineRecoveryWhere', 'hiddenFactKey', // soru 61
  'projectTaskCards', 'visibleKeys', 'assertStatementVisible', 'findOneForActor',
  'assertClientFinanceVisibleInTx', // aynı denetim, işlem içinde mali yetki kilidiyle (second-finance-approver.ts)
  'this\\.assertOfficeFinanceVisible', // bütün müvekkillere izin: isOfficeFinanceHidden (bank.controller.ts)
  'assertPermanentDeleteAllowedFor', // soru 68: kalıcı silme dosyadaki bütün müvekkillere mali izin arar (case-permanent-delete.ts)
].map((name) => `${name}\\(`).join('|'));
const source = (file: string) => readFileSync(join(MODULES_DIR, file), 'utf8');

type Finance = Readonly<Record<string, Readonly<Record<string, string>>>>;
type Other = Readonly<Record<string, readonly string[]>>;
function problems(routes: typeof parsed, finance: Finance, other: Other): string[] {
  const found: string[] = [];
  for (const file of new Set([...Object.keys(routes), ...Object.keys(finance), ...Object.keys(other)])) {
    const listed = [...Object.keys(finance[file] ?? {}), ...(other[file] ?? []).slice(1)];
    const keys = (routes[file] ?? []).filter((route) => finance[file] || route.verb === 'GET').map((route) => route.key);
    for (const key of new Set(keys)) if (!listed.includes(key)) found.push(`${file}: SINIFLANMAMIŞ UÇ ${key}`);
    for (const key of listed) if (!keys.includes(key)) found.push(`${file}: kaynakta olmayan uç ${key}`);
    if (new Set(listed).size !== listed.length) found.push(`${file}: iki kez yazılmış uç`);
    if (other[file] && !other[file][0].trim()) found.push(`${file}: neden yazılmamış`);
  }
  return found;
}

describe('Soru 17 — müvekkil mali bilgisi rota envanteri', () => {
  it('bütün okuma uçları sınıflı', () => {
    expect(problems(parsed, CLIENT_FINANCE_ROUTES, NON_CLIENT_FINANCE_ROUTES)).toEqual([]);
    expect(Object.values(parsed).flat().filter((route) => route.verb === 'GET').length).toBeGreaterThan(590);
  });

  it('koruma yakalar: yeni uç, yeni denetleyici ve mali denetleyiciye eklenen yazma ucu', () => {
    const route = (verb: string, path: string) => ({ key: `${verb} ${path}`, verb, path, decorators: '', segment: '' });
    const file = 'client-settlement/client-payout.controller.ts';
    const grown = { ...parsed, [file]: [...parsed[file], route('POST', '/client-payouts/yeni')], 'yeni/yeni.controller.ts': [route('GET', '/yeni')] };
    expect(problems(grown, CLIENT_FINANCE_ROUTES, NON_CLIENT_FINANCE_ROUTES)).toEqual([
      `${file}: SINIFLANMAMIŞ UÇ POST /client-payouts/yeni`, 'yeni/yeni.controller.ts: SINIFLANMAMIŞ UÇ GET /yeni',
    ]);
  });

  it('mali ucun yazılan yerinde izin gerçekten aranır; mali olmayan uç dekoratör taşımaz', () => {
    const missing: string[] = [];
    for (const [file, entries] of Object.entries(CLIENT_FINANCE_ROUTES)) for (const [key, gate] of Object.entries(entries)) {
      const route = parsed[file]?.find((candidate) => candidate.key === key);
      if (!route) continue;
      const [service, method] = gate.split('::');
      const gated = gate === 'DEKORATOR' ? /ClientFinanceScoped\(/.test(route.decorators)
        : gate === 'YAZIM_KAPISI' ? route.verb !== 'GET' && /@UseGuards\([^)]*\)[^)]*\)?[\s\S]*?ExpenseWriteScopeGuard/.test(source(file))
        : gate === 'ICERDE' ? GATE.test(route.segment)
        : !!method && GATE.test(serviceMethodBody(service, method));
      if (!gated) missing.push(`${file} ${key}: ${gate} yerinde mali izin aranmıyor`);
    }
    for (const [file, [, ...keys]] of Object.entries(NON_CLIENT_FINANCE_ROUTES)) for (const key of keys) {
      if (/ClientFinanceScoped\(/.test(parsed[file]?.find((route) => route.key === key)?.decorators ?? '')) missing.push(`${file} ${key}: kapılı uç mali değil yazılmış`);
    }
    expect(missing).toEqual([]);
  });

  it('izin anahtarı tek yerde; portal ve zamanlanmış iş büro iznini okumaz; her onay türü sınıflı', () => {
    const files = walk(MODULES_DIR).map((file) => ({ file: file.replace(/\\/g, '/').slice(MODULES_DIR.length + 1), text: readFileSync(file, 'utf8') }));
    const holding = (key: RegExp) => files.filter(({ text }) => key.test(text)).map(({ file }) => file);
    expect(holding(/['"`]office\.client_finance(?!\.manage['"`])/)).toEqual(['work-scope-permission/client-finance-scope.ts']);
    // Soru 51 (B): mali yetki hakkı ve ikinci mali yetkili de tek yerde.
    expect(holding(/['"`]office\.(client_finance\.manage|finance\.second_approver)/)).toEqual(['work-scope-permission/second-finance-approver.ts']);
    expect(files.filter(({ file, text }) => /^(portal|scheduler)\//.test(file) && /client-finance-scope/.test(text)).map(({ file }) => file)).toEqual([]);
    expect(Object.keys(APPROVAL_CLIENT_FINANCE).sort()).toEqual(Object.keys(APPROVAL_CASE_SOURCES).sort());
  });
});
