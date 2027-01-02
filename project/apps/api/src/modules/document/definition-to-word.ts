/**
 * PDF belge tanımından Word. İki biçim aynı tanımı okur: metin ayrıca yazılmaz, bu yüzden Word ile PDF birbirinden ayrılamaz.
 * Tanınmayan öğe sessizce atlanmaz, belge üretimi durur.
 */
import { AlignmentType, BorderStyle, Document, Packer, Paragraph, Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType } from 'docx';
import type { TDocumentDefinitions } from 'pdfmake/interfaces';
import { previewWordHeader, withWordWatermark } from '../template-engine/approval-preview';
import { withPrintableText } from '../template-engine/structured-output';

const WORD_FONT = 'Arial';
const PAGE = { width: 11906, height: 16838 }; // A4
/** PDF'in sayfa kenarı; tanım kendi kenarını yazmadıysa (bkz. DocumentService.generatePdf). */
export const DEFAULT_PAGE_MARGINS: [number, number, number, number] = [40, 60, 40, 60];
/** Taslağın üst bilgisi sayfa kenarının içinde kalır; gövdeye değmez ve gövdeyi aşağı itmez. */
const PREVIEW_HEADER_TOP = 200;
const twips = (points: number): number => Math.round(points * 20);

interface TextStyle { fontSize?: number; bold?: boolean; italics?: boolean; color?: string; alignment?: string; margin?: number[] }
type Node = string | (TextStyle & { text?: unknown; style?: string; stack?: Node[]; columns?: Node[]; ul?: Node[]; table?: { widths?: string[]; body: Node[][] }; layout?: unknown; unbreakable?: boolean });
interface Context { styles: Record<string, TextStyle>; base: TextStyle; width: number; /** Bölünmeyen blok: satırlar sonrakiyle aynı sayfada kalır. */ keep: boolean }

const ALIGNMENTS = { center: AlignmentType.CENTER, right: AlignmentType.RIGHT, justify: AlignmentType.JUSTIFIED, left: AlignmentType.LEFT } as const;

const styleOf = (node: Exclude<Node, string>, { styles, base }: Context): TextStyle => {
  const own = Object.fromEntries(Object.entries({ fontSize: node.fontSize, bold: node.bold, italics: node.italics, color: node.color, alignment: node.alignment, margin: node.margin }).filter(([, value]) => value !== undefined));
  return { ...base, ...(node.style ? styles[node.style] : {}), ...own };
};

const runOf = (text: string, style: TextStyle): TextRun[] =>
  text.split('\n').map((line, index) => new TextRun({
    text: line, font: WORD_FONT, size: Math.round((style.fontSize ?? 10) * 2), bold: style.bold, italics: style.italics,
    ...(style.color ? { color: style.color.replace('#', '') } : {}), ...(index > 0 ? { break: 1 } : {}),
  }));

const textOf = (node: unknown): string =>
  typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' && 'text' in node ? textOf(node.text) : unknownNode(node);

function unknownNode(node: unknown): never {
  throw new Error(`Word çıktısında karşılığı olmayan belge öğesi: ${node && typeof node === 'object' ? Object.keys(node).join(', ') : typeof node}`);
}

function runsOf(node: unknown, style: TextStyle, context: Context): TextRun[] {
  if (typeof node === 'string') return runOf(node, style);
  if (Array.isArray(node)) return node.flatMap((part) => runsOf(part, style, context));
  if (node && typeof node === 'object' && 'text' in node) return runsOf(node.text, styleOf(node as Exclude<Node, string>, { ...context, base: style }), context);
  return unknownNode(node);
}

function paragraphsOf(node: Node, context: Context, bullet = false): Paragraph[] {
  const text = textOf(node);
  const style = typeof node === 'string' ? context.base : styleOf(node, context);
  // Başlık (label) ardından gelen bilgiden ayrılmaz
  const keepNext = context.keep || (typeof node !== 'string' && node.style === 'label');
  const shared = { keepNext, keepLines: context.keep, alignment: ALIGNMENTS[(style.alignment ?? 'left') as keyof typeof ALIGNMENTS] };
  // Yalnız satır sonu taşıyan öğe boşluktur: her satır sonu bir boş satır
  if (/^\n+$/.test(text)) return [...text].map(() => new Paragraph({ ...shared, children: runOf('', style) }));
  const [, top = 0, , bottom = 0] = style.margin ?? [];
  return [new Paragraph({ ...shared, spacing: { before: twips(top), after: twips(bottom) }, ...(bullet ? { bullet: { level: 0 } } : {}), children: runsOf(typeof node === 'string' ? node : node.text, style, context) })];
}

const NO_BORDER = { style: BorderStyle.NONE, size: 0, color: 'auto' };
const LINE = { style: BorderStyle.SINGLE, size: 4, color: '000000' };

function tableOf(rows: Node[][], shares: number[], bordered: boolean, context: Context): Table {
  const widths = shares.map((share) => Math.floor(context.width * share));
  const border = bordered ? LINE : NO_BORDER;
  return new Table({
    width: { size: widths.reduce((sum, width) => sum + width, 0), type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
    rows: rows.map((cells) => new TableRow({
      cantSplit: true,
      children: cells.map((cell, index) => new TableCell({
        width: { size: widths[index], type: WidthType.DXA },
        margins: { top: 40, bottom: 40, left: 80, right: 80 },
        children: blocksOf(cell, { ...context, width: widths[index] - 160 }),
      })),
    })),
  });
}

function blocksOf(node: Node, context: Context): Array<Paragraph | Table> {
  if (typeof node === 'string' || node.text !== undefined) return paragraphsOf(node, context);
  const inner = { ...context, keep: context.keep || node.unbreakable === true };
  if (node.stack) return node.stack.flatMap((item) => blocksOf(item, inner));
  if (node.ul) return node.ul.flatMap((item) => paragraphsOf(item, inner, true));
  if (node.table) {
    const { body, widths } = node.table;
    return [tableOf(body, (widths ?? body[0].map(() => `${100 / body[0].length}%`)).map((width) => parseFloat(width) / 100), node.layout !== 'noBorders', inner)];
  }
  if (node.columns) return [tableOf([node.columns], node.columns.map(() => 1 / node.columns!.length), false, inner)];
  return unknownNode(node);
}

/** `preview`: her sayfada "ONAY BEKLEYEN TASLAK" üst bilgisi ve filigranı. */
/// <remarks>Çağrıldığı yerler: DocumentService.generateLetter() → haciz müzekkeresi, satış talebi, 89/1-2-3 ve alacak haczi talebi Word çıktısı.</remarks>
export async function definitionToWord(definition: TDocumentDefinitions, preview = false): Promise<Buffer> {
  const { content, styles, defaultStyle, pageMargins = DEFAULT_PAGE_MARGINS } = withPrintableText(definition);
  const [left, top, right, bottom] = pageMargins as [number, number, number, number];
  const context: Context = { styles: (styles ?? {}) as Record<string, TextStyle>, base: (defaultStyle ?? {}) as TextStyle, width: PAGE.width - twips(left + right), keep: false };
  const children = (Array.isArray(content) ? content : [content]).flatMap((node) => blocksOf(node as Node, context));
  // Word gövdesi tabloyla bitemez; kapanış satırı yeni sayfa açmayacak kadar küçüktür
  if (children[children.length - 1] instanceof Table) children.push(new Paragraph({ spacing: { before: 0, after: 0, line: 20, lineRule: 'exact' }, children: [] }));
  const file = await Packer.toBuffer(new Document({
    sections: [{
      properties: { page: { size: PAGE, margin: { top: twips(top), right: twips(right), bottom: twips(bottom), left: twips(left), ...(preview ? { header: PREVIEW_HEADER_TOP } : {}) } } },
      ...(preview ? { headers: previewWordHeader() } : {}),
      children,
    }],
  }));
  return preview ? withWordWatermark(file) : file;
}
