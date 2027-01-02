import * as ExcelJS from 'exceljs';

/**
 * Elle çalıştırılan bakım betiklerinin ortak Excel (.xlsx) okuyucusu.
 *
 * Betikler eskiden `xlsx` (SheetJS 0.18.5) paketini kullanıyordu; npm'deki son sürümünde iki yüksek
 * güvenlik uyarısı açık kaldığı için paket kaldırıldı (S37). Uygulamanın zaten kullandığı `exceljs`
 * okur; değerler eski paketin ham (`raw`) sonucuyla aynı biçimde verilir:
 * - satır ve sütun numaraları 0'dan başlar,
 * - formül hücresinde kayıtlı sonuç, zengin metinde düz metin, tarihte Excel gün sayısı döner,
 * - birleştirilmiş alanda değer yalnız sol üst hücrededir,
 * - hatalı ve boş hücre `undefined` döner.
 */
export type ExcelValue = string | number | boolean | undefined;

const MS_PER_DAY = 86_400_000;
/** 1970-01-01'in Excel gün sayısı (1900 takvimi) ve 1904 takvimiyle farkı. */
const UNIX_EPOCH_SERIAL = 25_569;
const DATE_1904_OFFSET = 1_462;

/** @remarks Çağrıldığı yerler: ExcelSheet.cell */
function toPlainValue(value: unknown, date1904: boolean): ExcelValue {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) {
    const serial = value.getTime() / MS_PER_DAY + UNIX_EPOCH_SERIAL;
    return date1904 ? serial - DATE_1904_OFFSET : serial;
  }
  if (typeof value !== 'object') return undefined;
  if ('error' in value) return undefined;
  if ('richText' in value) {
    return (value as ExcelJS.CellRichTextValue).richText.map((part) => part.text).join('');
  }
  if ('hyperlink' in value) return toPlainValue((value as ExcelJS.CellHyperlinkValue).text, date1904);
  if ('formula' in value || 'sharedFormula' in value) {
    return toPlainValue((value as ExcelJS.CellFormulaValue).result, date1904);
  }
  return undefined;
}

/** 0 tabanlı yeriyle birlikte dolu hücre. */
export interface ExcelFilledCell {
  address: string;
  row: number;
  column: number;
  value: Exclude<ExcelValue, undefined>;
}

/** Tek sayfa. Aralık ilk dolu hücreden son satır ve sütuna kadardır. */
export class ExcelSheet {
  readonly name: string;
  /** 0 tabanlı sınırlar; sayfa boşsa `lastRow` ve `lastColumn` -1'dir. */
  readonly firstRow: number;
  readonly firstColumn: number;
  readonly lastRow: number;
  readonly lastColumn: number;

  constructor(
    private readonly worksheet: ExcelJS.Worksheet,
    private readonly date1904: boolean,
  ) {
    this.name = worksheet.name;
    const { top, left } = worksheet.dimensions;
    this.firstRow = top ? top - 1 : 0;
    this.firstColumn = left ? left - 1 : 0;
    this.lastRow = worksheet.rowCount - 1;
    this.lastColumn = worksheet.columnCount - 1;
  }

  /** "A1:S844" biçiminde aralık. @remarks Çağrıldığı yerler: scripts/inspect-*.ts */
  get range(): string | undefined {
    if (this.lastRow < 0 || this.lastColumn < 0) return undefined;
    const first = this.address(this.firstRow, this.firstColumn);
    const last = this.address(this.lastRow, this.lastColumn);
    return first === last ? first : `${first}:${last}`;
  }

  /** @remarks Çağrıldığı yerler: scripts/update-icra-bank-info*.ts, scripts/inspect-excel.ts ve bu sınıf */
  cell(row: number, column: number): ExcelValue {
    const cell = this.worksheet.findCell(row + 1, column + 1);
    // Birleştirilmiş alanın öteki hücreleri exceljs'te ana hücrenin değerini verir; satırda yinelenmesin.
    if (!cell || (cell.isMerged && cell.master !== cell)) return undefined;
    return toPlainValue(cell.value, this.date1904);
  }

  /** @remarks Çağrıldığı yerler: range, cells */
  private address(row: number, column: number): string {
    return `${this.worksheet.getColumn(column + 1).letter}${row + 1}`;
  }

  /** Dolu hücreler, satır satır. @remarks Çağrıldığı yerler: scripts/inspect-excel.ts */
  cells(): ExcelFilledCell[] {
    const filled: ExcelFilledCell[] = [];
    for (let r = this.firstRow; r <= this.lastRow; r++) {
      for (let c = this.firstColumn; c <= this.lastColumn; c++) {
        const value = this.cell(r, c);
        if (value !== undefined) filled.push({ address: this.address(r, c), row: r, column: c, value });
      }
    }
    return filled;
  }

  /**
   * Satırlar dizi olarak; boş satır boş dizidir. `emptyValue` verilirse her satır son sütuna kadar doldurulur.
   * @remarks Çağrıldığı yerler: prisma/import-excel-offices.ts, prisma/read-excel.ts, scripts/check-*.ts,
   * scripts/fix-uyap-codes.ts, scripts/import-*.ts, scripts/inspect-*.ts, scripts/reset-and-import.ts, records
   */
  rows(options: { emptyValue?: string } = {}): any[][] {
    const rows: any[][] = [];
    for (let r = this.firstRow; r <= this.lastRow; r++) {
      const row: any[] = [];
      for (let c = this.firstColumn; c <= this.lastColumn; c++) {
        const value = this.cell(r, c) ?? options.emptyValue;
        if (value !== undefined) row[c - this.firstColumn] = value;
      }
      rows.push(row);
    }
    return rows;
  }

  /**
   * İlk satır başlık sayılır; her dolu satır başlık adıyla okunur. Aynı başlık yinelenirse "_1", "_2" eklenir,
   * boş başlık "__EMPTY" olur. Başlık adı dosyadan geldiği için nesnenin ortak atası yoktur.
   * @remarks Çağrıldığı yerler: scripts/check-excel-coverage.ts
   */
  records(): Array<Record<string, ExcelValue>> {
    const [headerRow = [], ...body] = this.rows();
    const used = new Set<string>();
    const headers: string[] = [];
    for (let c = 0; c <= this.lastColumn - this.firstColumn; c++) {
      const base = headerRow[c] === undefined ? '__EMPTY' : String(headerRow[c]);
      let header = base;
      for (let n = 1; used.has(header); n++) header = `${base}_${n}`;
      used.add(header);
      headers.push(header);
    }
    return body
      .filter((row) => row.length > 0)
      .map((row) => {
        const record: Record<string, ExcelValue> = Object.create(null);
        row.forEach((value, c) => {
          record[headers[c]] = value;
        });
        return record;
      });
  }
}

export interface ExcelBook {
  sheetNames: string[];
  sheets: ExcelSheet[];
  /** Adı birebir eşleşen sayfa; yoksa `undefined`. */
  sheet(name: string): ExcelSheet | undefined;
}

/**
 * Dosya yoksa ya da .xlsx değilse hata verir; yarım sonuç dönmez.
 * @remarks Çağrıldığı yerler: prisma/import-excel-offices.ts, prisma/read-excel.ts ve scripts/ altındaki 13 Excel betiği
 */
export async function readExcelFile(filePath: string): Promise<ExcelBook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const date1904 = workbook.properties?.date1904 === true;
  const sheets = workbook.worksheets.map((worksheet) => new ExcelSheet(worksheet, date1904));
  return {
    sheetNames: sheets.map((sheet) => sheet.name),
    sheets,
    sheet: (name) => sheets.find((sheet) => sheet.name === name),
  };
}

/** Adı verilen sayfa yoksa durur. @remarks Çağrıldığı yerler: scripts/check-excel.ts, scripts/check-icra-uyap.ts */
export function requireSheet(book: ExcelBook, name: string): ExcelSheet {
  const sheet = book.sheet(name);
  if (!sheet) throw new Error(`Excel dosyasında "${name}" sayfası yok.`);
  return sheet;
}
