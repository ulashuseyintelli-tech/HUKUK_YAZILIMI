import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** FINAL-R04: muhasebe ekranlarında yazılımcı terimi (proceeds, immutable snapshot, tablo adı) gösterilmez. */
const root = resolve(__dirname, '../../..');
const files = [
  'app/(dashboard)/clients/[clientId]/accounting/page.tsx',
  ...['ClientCariView', 'ClientLevelStatementSection', 'FinancialStatementPanel', 'StatementSection'].map((n) => `components/client-accounting/${n}.tsx`),
];

describe('muhasebe ekranı metinleri', () => {
  it.each(files)('%s', (file) => {
    const code = readFileSync(resolve(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const text = [...code.matchAll(/>([^<>{}]+)</g), ...code.matchAll(/(?:=|[=?:] )["']([^"'\n]*)["']/g)].map((m) => m[1].trim()).filter((t) => /[ (]/.test(t) && !/===/.test(t));
    expect(text.filter((t) => /proceeds|immutable|snapshot|supersede|BalanceLedger|CaseBalance|AccountingJournal|Payout/i.test(t))).toEqual([]);
  });
});
