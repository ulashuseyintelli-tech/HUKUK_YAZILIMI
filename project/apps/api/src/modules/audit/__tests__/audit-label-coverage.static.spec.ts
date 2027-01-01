import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/**
 * Denetim kaydına yazılan her eylem ve varlık kodunun denetim ekranında Türkçe adı vardır; adı olmayan kod "Diğer işlem" görünür.
 * Kodlar elle listelenmez, sunucu kaynağından türleriyle okunur: yazan yardımcıya parametreyle gelen kod, çağıranlarından çözülür.
 */
const API = path.resolve(__dirname, '../../../..');
const LABELS = path.resolve(API, '../web/src/lib/audit-labels.ts');
/** Denetim hizmetinin kendisi kodu başkasından alır; icrabot kendi değişiklik günlüğüne yazar. */
const SKIPPED = /[\\/](__tests__|scripts|icrabot|audit)$/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED.test(full) ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|d)\.ts$/.test(entry.name) ? [full] : [];
  });
}

function writtenCodes() {
  const files = sources(path.join(API, 'src')).filter((file) => /entityType|auditAction/.test(fs.readFileSync(file, 'utf8')));
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(API, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, API);
  const program = ts.createProgram(files, { ...config.options, noEmit: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const trees = files.map((file) => program.getSourceFile(file)!);
  const calls: ts.CallExpression[] = [];
  const written: Array<{ kind: 'action' | 'entity'; value: ts.Expression }> = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isObjectLiteralExpression(node)) {
      const own = new Map<string, ts.Expression>();
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) own.set(property.name.getText(), property.initializer);
        else if (ts.isShorthandPropertyAssignment(property)) own.set(property.name.text, property.name);
      }
      const [action, entity, delegated] = ['action', 'entityType', 'auditAction'].map((name) => own.get(name));
      if (delegated) written.push({ kind: 'action', value: delegated });
      // Sorgu süzgeci ({ in: [...] }) ve alan seçimi (true) kayıt yazmaz
      if (action && entity && ![action, entity].some((value) => ts.isObjectLiteralExpression(value) || value.kind === ts.SyntaxKind.TrueKeyword)) {
        written.push({ kind: 'action', value: action }, { kind: 'entity', value: entity });
      }
    }
    ts.forEachChild(node, visit);
  };
  trees.forEach(visit);

  /** Türün bütün sabit metinleri; herhangi bir metin olabiliyorsa null. */
  const literals = (type: ts.Type): string[] | null => {
    if (type.isUnion()) {
      const parts = type.types.map(literals);
      return parts.some((part) => part === null) ? null : parts.flat() as string[];
    }
    if (type.isStringLiteral()) return [type.value];
    return type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null) ? [] : null;
  };
  const symbolOf = (node: ts.Identifier) =>
    ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
  const joined = (parts: Array<string[] | null>): string[] | null =>
    parts.reduce<string[] | null>((all, part) => (all && part ? all.flatMap((head) => part.map((tail) => head + tail)) : null), ['']);

  const resolve = (node: ts.Expression, depth = 0): string[] | null => {
    if (depth > 5) return null;
    if (ts.isTemplateExpression(node)) {
      return joined([[node.head.text], ...node.templateSpans.flatMap((span) => [resolve(span.expression, depth + 1), [span.literal.text]])]);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return joined([resolve(node.left, depth + 1), resolve(node.right, depth + 1)]);
    if (ts.isConditionalExpression(node)) {
      const [yes, no] = [resolve(node.whenTrue, depth + 1), resolve(node.whenFalse, depth + 1)];
      return yes && no ? [...yes, ...no] : null;
    }
    // Sabit tablodan seçilen kod (tablo[işlem]): tablodaki her değer yazılabilir
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const table = symbolOf(node.expression)?.valueDeclaration;
      if (table && ts.isVariableDeclaration(table) && table.initializer && ts.isObjectLiteralExpression(table.initializer)) {
        const parts = table.initializer.properties.map((property) => (ts.isPropertyAssignment(property) ? resolve(property.initializer, depth + 1) : null));
        return parts.every(Boolean) ? (parts.flat() as string[]) : null;
      }
    }
    const symbol = ts.isIdentifier(node) ? symbolOf(node) : ts.isPropertyAccessExpression(node) ? checker.getSymbolAtLocation(node) : undefined;
    const own = literals(symbol && ts.isIdentifier(node) ? checker.getTypeOfSymbolAtLocation(symbol, node) : checker.getTypeAtLocation(node));
    if (own) return own;
    const declaration = symbol?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) return resolve(declaration.initializer, depth + 1);
    if (declaration && ts.isPropertyAssignment(declaration)) return resolve(declaration.initializer, depth + 1);
    if (!declaration || !ts.isParameter(declaration)) return null;
    const index = declaration.parent.parameters.indexOf(declaration);
    const found = calls
      .filter((call) => call.arguments.length > index && checker.getResolvedSignature(call)?.declaration === declaration.parent)
      .map((call) => resolve(call.arguments[index], depth + 1));
    return found.length > 0 && found.every(Boolean) ? (found.flat() as string[]) : null;
  };

  const codes = { action: new Set<string>(), entity: new Set<string>() };
  const open: string[] = [];
  for (const { kind, value } of written) {
    const found = resolve(value);
    found?.forEach((code) => codes[kind].add(kind === 'entity' ? code.toUpperCase() : code));
    if (!found) open.push(`${path.relative(API, value.getSourceFile().fileName).replace(/\\/g, '/')}: ${value.getText()}`);
  }
  return { codes, open: [...new Set(open)].sort() };
}

/** Ekran sözlüğünün anahtarları (kaynak dosya okunur, çalıştırılmaz). */
function labelledCodes(table: string): string[] {
  const tree = ts.createSourceFile(LABELS, fs.readFileSync(LABELS, 'utf8'), ts.ScriptTarget.Latest, true);
  const keys: string[] = [];
  tree.forEachChild((statement) => {
    if (!ts.isVariableStatement(statement)) return;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (name.getText() === table && initializer && ts.isObjectLiteralExpression(initializer)) {
        keys.push(...initializer.properties.map((property) => (property.name as ts.Identifier).text));
      }
    }
  });
  return keys;
}

describe('denetim kodlarının Türkçe adı', () => {
  jest.setTimeout(180_000);
  let found: ReturnType<typeof writtenCodes>;
  beforeAll(() => { found = writtenCodes(); });

  it('sunucunun yazdığı her eylem kodunun adı var (tarife işlemleri dahil)', () => {
    expect([...found.codes.action]).toEqual(expect.arrayContaining(['TARIFF_CREATE', 'TARIFF_UPDATE', 'TARIFF_IMPORT', 'TARIFF_RETIRE', 'CLAIM_ITEM_METADATA_UPDATED', 'USER_INVITE_ISSUED']));
    const labelled = new Set(labelledCodes('ACTIONS'));
    expect([...found.codes.action].filter((code) => !labelled.has(code)).sort()).toEqual([]);
  });

  it('sunucunun yazdığı her varlık kodunun adı var', () => {
    expect([...found.codes.entity]).toEqual(expect.arrayContaining(['CASE', 'TARIFF']));
    const labelled = new Set(labelledCodes('ENTITIES'));
    expect([...found.codes.entity].filter((code) => !labelled.has(code)).sort()).toEqual([]);
  });

  it('kodu kaynaktan çözülemeyen yazım yeri yok; yenisi sessizce denetim dışı kalmaz', () => {
    expect(found.open).toEqual([
      // Kodlar aynı dosyadaki RECORD_TRACE tablosunda action + entityType çiftleri olarak durur; yukarıda tek tek okunur
      'src/modules/case/case-permanent-delete.ts: action',
      'src/modules/case/case-permanent-delete.ts: entityType',
      // Bütün çağıranlar kodu auditAction alanıyla verir; yukarıda tek tek okunur
      'src/modules/claim-item/claim-item-lifecycle-contract.ts: input.auditAction',
      // Kayıt yazmaz: okunan denetim satırını yanıta çevirir
      'src/modules/client-settlement/client-payout-manual-reversal-read.service.ts: log.action',
      'src/modules/client-settlement/client-payout-manual-reversal-read.service.ts: log.entityType',
    ]);
  });
});
