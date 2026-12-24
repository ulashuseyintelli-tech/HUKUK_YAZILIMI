/**
 * Karar 5 — dosya satırını yazan ya da kilitleyen HER uygulama yolu ortak kilidi satırdan ÖNCE alır (`common/case-task-order.ts`).
 *
 * Tersi sırada görev ekleyen kısıtlı profil ile dosyayı yazan işlem birbirini bekler (40P01). Yarışın kendisi gerçek kilitle
 * `task-case-order-f03-restricted-role` testinde ölçülür; burada kaynak taranır ki yeni bir yazma yolu sessizce eklenemesin.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as ts from 'typescript';

const SRC = join(__dirname, '..', '..');
const WRITES = new Set(['update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany']);
const LOCKS = /\b(lockCaseOrderForChange|lockCaseStatus|lockCaseClientVisibilityActor)\(/g;
const RAW = /UPDATE\s+"Case"|DELETE\s+FROM\s+"Case"|FROM\s+"Case"[\s\S]*FOR\s+(UPDATE|SHARE|NO\s+KEY\s+UPDATE)/i;

/** Kilidi kendisi almayan yollar ve nedeni. Yeni giriş, yarışın neden oluşamayacağını yazmadan eklenmez. */
const EXEMPT: Readonly<Record<string, string>> = {
  'modules/case/case.service.ts#create': 'satır aynı işlemde oluşturuldu; başka işlem göremez ve ona görev ekleyemez',
  'modules/automation/workflow-engine.service.ts#applyStageChangeInTx': 'tek çağıranı applyEventRule kilidi işlemin başında alır (aşağıda sınanır)',
  'modules/task/task-assignment.service.ts#lockCasesInTx': 'sıranın öteki tarafı: görev yazımı kilidi dışlayıcı alır ya da tam profilde satırı kilitler',
  'modules/interest-engine/scenario-materializer/scenario-materializer.ts#cleanupMaterializedScenario': 'yalnız kendi sentetik bürosunu temizler',
  'scripts/client-timeline-smoke-seed.ts#seedClientTimelineSmokeFixture': 'yalnız kendi sentetik dosyasını yazar',
  'scripts/client-workspace-live-smoke-seed.ts#cleanupClientWorkspaceLiveSmokeFixture': 'yalnız kendi sentetik dosyasını siler',
  'scripts/client-workspace-live-smoke-seed.ts#seedClientWorkspaceLiveSmokeFixture': 'yalnız kendi sentetik dosyasını yazar',
  'scripts/tm47d-happy-path-seed.ts#cleanupTm47dHappyPathFixture': 'yalnız kendi sentetik bürosunu temizler',
};

type Writer = { at: string; line: number; ordered: boolean };

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(path, out); }
    else if (/\.ts$/.test(entry.name) && !/\.(spec|test|d)\.ts$/.test(entry.name)) out.push(path);
  }
  return out;
}

/** Yazımı içeren en dıştaki adlı işlev ya da yöntem. */
function owner(node: ts.Node): { name: string; node: ts.Node } {
  let found: { name: string; node: ts.Node } | undefined;
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) && current.name) found = { name: current.name.getText(), node: current };
    else if (ts.isVariableDeclaration(current) && current.initializer && ts.isArrowFunction(current.initializer) && !found) found = { name: current.name.getText(), node: current };
  }
  return found ?? { name: '<dosya>', node: node.getSourceFile() };
}

function scan(file: string, text: string): Writer[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: Writer[] = [];
  const visit = (node: ts.Node): void => {
    const prisma = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITES.has(node.expression.name.text)
      && ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === 'case';
    const raw = (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) && RAW.test(node.getText());
    if (prisma || raw) {
      const { name, node: scope } = owner(node);
      let wrapped = false;
      for (let parent = node.parent; parent && parent !== scope; parent = parent.parent) {
        if (ts.isCallExpression(parent) && parent.expression.getText() === 'writeCaseInOrder') wrapped = true;
      }
      const before = text.slice(scope.getStart(), node.getStart());
      out.push({ at: `${file}#${name}`, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, ordered: wrapped || before.search(LOCKS) >= 0 });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const files = walk(SRC).map((path) => ({ file: relative(SRC, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));
const writers = files.flatMap(({ file, text }) => (/\bcase\b|"Case"/.test(text) ? scan(file, text) : []));

describe('dosya satırını yazan yollar ortak kilidi önce alır', () => {
  it('tarayıcı kilitsiz, geç kilitli ve sarılmış yazımı ayırır', () => {
    const of = (body: string) => scan('x.ts', `class X { async y(tx) { ${body} } }`).map((writer) => writer.ordered);
    expect(of('await tx.case.update({});')).toEqual([false]);
    expect(of('await tx.case.update({}); await lockCaseOrderForChange(tx, []);')).toEqual([false]);
    expect(of('await lockCaseOrderForChange(tx, []); await tx.case.delete({});')).toEqual([true]);
    expect(of('await writeCaseInOrder(tx, [], tx.case.updateMany({}));')).toEqual([true]);
    expect(of('await (this.prisma as any).case.update({});')).toEqual([false]);
    expect(of('await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "id" = ${id} FOR UPDATE`;')).toEqual([false]);
    expect(of('await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "id" = ${id} FOR KEY SHARE`;')).toEqual([]);
    expect(of('await tx.$queryRaw`SELECT "id" FROM "CaseLawyer" WHERE "id" = ${id} FOR UPDATE`;')).toEqual([]);
  });

  it('kilitsiz yazan yol yalnız gerekçeli istisnalardır; istisna listesi de güncel kalır', () => {
    expect(writers.length).toBeGreaterThan(35);
    expect([...new Set(writers.filter((writer) => !writer.ordered).map((writer) => writer.at))].sort()).toEqual(Object.keys(EXEMPT).sort());
  });

  it('applyStageChangeInTx yalnız kilidi önceden alan applyEventRule içinden çağrılır', () => {
    const text = files.find(({ file }) => file === 'modules/automation/workflow-engine.service.ts')!.text;
    const calls = [...text.matchAll(/this\.applyStageChangeInTx\(/g)];
    expect(calls).toHaveLength(1);
    const method = text.lastIndexOf('private async applyEventRule(', calls[0].index);
    expect(method).toBeGreaterThan(0);
    expect(text.slice(method, calls[0].index)).toContain('await lockCaseOrderForChange(tx, [caseId]);');
  });

  it('dosya satırı başka modelin iç içe yazımıyla değiştirilmez (tarayıcı bunu göremezdi)', () => {
    const nested = files.filter(({ text }) => /\b(case|cases)\s*:\s*\{\s*(update|updateMany|upsert|delete|deleteMany|set|disconnect)\s*:/.test(text));
    expect(nested.map(({ file }) => file)).toEqual([]);
  });

  it('kilit anahtarı tetikleyicidekiyle aynıdır', () => {
    const trigger = readFileSync(join(SRC, '..', 'prisma', 'migrations', '20261224230000_case_order_with_task_write', 'migration.sql'), 'utf8');
    const code = files.find(({ file }) => file === 'common/case-task-order.ts')!.text;
    expect(trigger).toContain('pg_advisory_xact_lock_shared(20261224, hashtext(OLD."id") & 1023)');
    expect(code.match(/pg_advisory_xact_lock(_shared)?\(20261224, k\)/g)).toHaveLength(2);
    expect(code.match(/hashtext\(id\) & 1023 AS k/g)).toHaveLength(2);
  });
});
