import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { RequestMethod } from '@nestjs/common';
import { caseReceiptMetadata, readCaseReceipt } from '../case-receipt';
import { CaseReceiptController } from '../case-receipt.controller';

/** Dekontun değiştirilemezliği ve portala kapalılığı (owner kararı 27.12.2026, soru 8-A). */
const SRC = join(__dirname, '../../..');
const sources = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((file) => file.endsWith('.ts') && !file.includes('__tests__') && !file.endsWith('.spec.ts'))
  .map((file) => ({ file: relative(SRC, join(SRC, file)).replace(/\\/g, '/'), text: readFileSync(join(SRC, file), 'utf8') }));
const filesWith = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

describe('dekont kaydı', () => {
  it('dosya evrakını yazan tek yer dekont servisidir; tek değişiklik geçersiz işaretidir (63-A), hiçbir yol silmez', () => {
    expect(sources.length).toBeGreaterThan(500);
    expect(filesWith(/\bcaseDocument\s*\.\s*create/)).toEqual(['modules/case-balance/case-receipt.service.ts']);
    expect(filesWith(/\bcaseDocument\s*\.\s*(updateMany|upsert|delete)/)).toEqual([]);
    expect(filesWith(/\bcaseDocument\s*\.\s*update/)).toEqual(['modules/case-balance/case-receipt.service.ts']);
    const service = sources.find(({ file }) => file === 'modules/case-balance/case-receipt.service.ts')!.text;
    expect(service.match(/caseDocument\.update\([^\n]+/g)).toEqual([expect.stringMatching(/data: \{ metadata: \{ \.\.\.\(row!\.metadata as Prisma\.JsonObject\), invalid: \{ reason, byId: userId, at \} \} \}/)]);
    expect(filesWith(/(UPDATE|DELETE\s+FROM|INSERT\s+INTO|TRUNCATE)\s+"?CaseDocument\b/i)).toEqual([]);
    // Aynı adlı tek ilişki yazımı ekstre belgelerinindir (ClientStatement.documents); dosyanın evrak ilişkisi hiçbir yerden yazılmaz.
    expect(filesWith(/\bdocuments:\s*\{\s*(create|connect|update|upsert|delete|set|disconnect)/)).toEqual(['modules/client-statement/client-statement-native.service.ts']);
  });

  it('dekontun saklandığı yeri yalnız dekont servisi bilir; portal kodu dosya evrakına hiç bakmaz', () => {
    expect(filesWith(/['"]CASE_DOCUMENTS['"]/)).toEqual(['common/storage/runtime-storage-paths.ts', 'modules/case-balance/case-receipt.service.ts']);
    expect(filesWith(/caseDocument|CaseDocument|CaseReceipt/).filter((file) => /portal/i.test(file))).toEqual([]);
  });

  it('denetleyicide yalnız okuma, yükleme ve geçersiz işaretleme vardır', () => {
    const methods = Object.getOwnPropertyNames(CaseReceiptController.prototype).filter((name) => name !== 'constructor')
      .map((name) => [name, RequestMethod[Reflect.getMetadata('method', (CaseReceiptController.prototype as never)[name])]]);
    expect(methods).toEqual([['list', 'GET'], ['upload', 'POST'], ['invalidate', 'POST'], ['content', 'GET']]);
  });

  it('müvekkili okunamayan dekont dekont sayılır ama hiçbir müvekkille eşleşmez', () => {
    const data = { clientId: 'a', uploadedById: 'u', fileName: 'x.pdf', sha256: 'h' };
    expect(readCaseReceipt(caseReceiptMetadata(data))).toEqual(data);
    expect(readCaseReceipt({ ...caseReceiptMetadata(data), clientId: 5 })?.clientId).toBe('');
    expect(readCaseReceipt({ ...caseReceiptMetadata(data), invalid: 'bozuk' })?.invalid).toBeDefined(); // okunamayan işaret de işarettir
    for (const other of [null, undefined, 'x', [], {}, { kind: 'BASKA', clientId: 'a' }]) expect(readCaseReceipt(other)).toBeNull();
  });
});
