/**
 * Owner kararı 27.12.2026, soru 68 (B) + "Mali hareket bulunan dosyalarda kalıcı silme olmayacak".
 * Dosyayı, tarafını ya da mali kaydını KALICI silen her uygulama yolu burada nedeniyle yazılıdır; yeni bir silme yolu eklenirse test düşer.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { CLIENT_FINANCE_SCOPE_DENIED } from '../../work-scope-permission/client-finance-scope';
import { CASE_EXPENSE_TOTALS_HIDDEN_NOTICE } from '../../client-settlement/expense-visibility';
import { PERMANENT_DELETE_SCOPE_DENIED } from '../case-permanent-delete';

const SRC = join(__dirname, '..', '..', '..');
const MODELS = [
  'case', 'client', 'debtor', 'caseClient', 'caseDebtor', 'caseDocument', 'portalDocument', 'due', 'claimItem', 'caseInstrument', 'caseJudgment', 'caseLease',
  'caseCollateral', 'caseSecurityDeposit', 'precautionaryOrder', 'precautionaryCost', 'expenseRequest', 'expenseRequestItem', 'expensePayment', 'expensePaymentReversal', 'collection',
  'collectionDisposition', 'collectionDispositionLine', 'ledgerEntry', 'ledgerAllocation', 'caseBalance', 'balanceLedger', 'balanceLedgerOwner', 'clientOffset',
  'clientPayout', 'clientPayoutManualReversal', 'accountingJournalEntry', 'accountingJournalLine', 'bankTransaction', 'clientStatement', 'clientStatementLine',
  'caseFeeAgreement', 'officeApprovalRequest', 'clientFinancialDisclosure', 'unownedExpense', 'unownedExpenseTransfer', 'officeLoss', 'advanceOffsetSplit', 'externalCase',
];
const DELETE = new RegExp(`\\.(${MODELS.join('|')})\\s*\\.\\s*(delete|deleteMany)\\s*\\(`, 'g');
const RAW = /DELETE\s+FROM\s+(?:public\.)?"(\w+)"/gi;

/** dosya#model → neden güvenli. */
const KNOWN: Readonly<Record<string, string>> = {
  'modules/case/case.service.ts#case': 'delete(): izin + iz + hareket denetimi, dosya kilidi altında yeniden',
  'modules/case/case.service.ts#due': 'deleteDue / onaylanan silme: assertCaseRecordRemovable',
  'modules/case/backfill/due-to-claimitem-backfill.core.ts#claimItem': 'aktarımı geri alma: hareketli dosyada kalem silinmez',
  'modules/debtor/third-party.service.ts#externalCase': 'deleteExternalCase: tahsilatı (iptal edilmiş dahil) olan haricî dosya silinmez; satır kilidi ve denetim izi; uç müvekkil mali izni ister',
  'modules/debtor/debtor.service.ts#debtor': 'dosya bağı olan borçlu silinmez; mali hareket ancak dosyada olur',
  'modules/precautionary-order/precautionary-order.service.ts#precautionaryCost': 'assertCaseRecordRemovable',
  'modules/precautionary-order/precautionary-order.service.ts#precautionaryOrder': 'assertCaseRecordRemovable',
  'modules/portal/portal.service.ts#portalDocument': 'müvekkilin kendi yüklediği, büroca henüz ele alınmamış (PENDING) belge; mali işlemde kullanılamaz',
  'modules/client-settlement/disposition-posting.service.ts#collectionDispositionLine': 'onay öncesi dağıtım TASLAĞININ satırları; dağıtılmış tahsilatta çalışmaz',
  'modules/interest-engine/scenario-materializer/scenario-materializer.ts': 'yalnız kendi sentetik bürosunu temizler',
  'scripts/client-workspace-live-smoke-seed.ts': 'yalnız kendi sentetik kaydını temizler',
  'scripts/tm47d-happy-path-seed.ts': 'yalnız kendi sentetik bürosunu temizler',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(path, out); }
    else if (/\.ts$/.test(entry.name) && !/\.(spec|test|d|fixture)\.ts$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe('soru 68 — kalıcı silme yolları', () => {
  const found = new Set<string>();
  for (const path of walk(SRC)) {
    const text = readFileSync(path, 'utf8');
    const file = relative(SRC, path).split(sep).join('/');
    for (const [, model] of text.matchAll(DELETE)) found.add(`${file}#${model}`);
    for (const [, table] of text.matchAll(RAW)) {
      const model = table[0].toLowerCase() + table.slice(1);
      if (MODELS.includes(model)) found.add(`${file}#${model}`);
    }
  }

  it('soru 51 (B): ret iletisi mali iznin sahibini doğru gösterir (yönetici değil, mali yetki sahibi)', () => {
    for (const { message } of [PERMANENT_DELETE_SCOPE_DENIED, CLIENT_FINANCE_SCOPE_DENIED]) {
      expect(message).toMatch(/büronun mali yetki sahibi kişi kartından müvekkil bazında verir/);
      expect(message).not.toMatch(/büro yöneticisi/);
    }
    // Gizlenen dosya toplamı iki ayrı izne bağlıdır: masraf görüntülemeyi yönetici, müvekkil mali bilgisini mali yetki sahibi verir.
    expect(CASE_EXPENSE_TOTALS_HIDDEN_NOTICE).toMatch(/müvekkil mali bilgisi iznini büronun mali yetki sahibinden isteyin/);
  });

  it('dosyayı ve mali kaydı silen her yol bilinir', () => {
    expect([...found].filter((key) => !KNOWN[key] && !KNOWN[key.split('#')[0]])).toEqual([]);
    expect(Object.keys(KNOWN).filter((key) => ![...found].some((hit) => hit === key || hit.startsWith(`${key}#`)))).toEqual([]);
  });

  it.each([
    ['modules/case-instrument/case-instrument.service.ts', 'caseInstrument'], ['modules/case-judgment/case-judgment.service.ts', 'caseJudgment'],
    ['modules/case-lease/case-lease.service.ts', 'caseLease'], ['modules/case-collateral/case-collateral.service.ts', 'caseCollateral'],
  ])('%s kaydı yalnız ortak kapıdan siler', (file, model) => {
    expect(readFileSync(join(SRC, file), 'utf8')).toContain(`removeCaseRecord(this.prisma, '${model}'`);
  });
});
