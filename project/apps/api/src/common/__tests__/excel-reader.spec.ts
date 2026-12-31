import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ExcelJS from "exceljs";
import { readExcelFile, requireSheet } from "../../../scripts/lib/excel-reader";

/** S37: bakım betiklerinin ortak Excel okuyucusu eski `xlsx` paketinin ham değerlerini verir. */
describe("ortak Excel okuyucusu", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "excel-reader-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = async (name: string, build: (workbook: ExcelJS.Workbook) => void) => {
    const workbook = new ExcelJS.Workbook();
    build(workbook);
    const file = path.join(dir, name);
    await workbook.xlsx.writeFile(file);
    return file;
  };

  it("depodaki icra daireleri dosyasını eski paketle aynı okur", async () => {
    const book = await readExcelFile(path.join(__dirname, "../../../prisma/icra-daireleri.xlsx"));
    expect(book.sheets).toHaveLength(1);
    const [sheet] = book.sheets;
    expect(sheet.range).toBe("A1:S844");
    expect(sheet.cells()).toHaveLength(4068);
    // Özet, paket kaldırılmadan önce xlsx 0.18.5'in sheet_to_json({ header: 1, defval: '' }) sonucundan alındı.
    const digest = crypto
      .createHash("sha256")
      .update(JSON.stringify([sheet.rows({ emptyValue: "" })]))
      .digest("hex");
    expect(digest).toBe("20fefd5b9125862d0b91effe8fd45d286e55d8691cca435709c137507682b4a5");
  });

  it("formül, zengin metin, bağlantı, tarih, hata ve birleşik hücreyi düz değere çevirir", async () => {
    const file = await write("karma.xlsx", (workbook) => {
      const sheet = workbook.addWorksheet("karma");
      sheet.addRow([
        { formula: "1+1", result: 2 },
        { richText: [{ text: "zen" }, { text: "gin" }] },
        { text: "bağ", hyperlink: "https://example.test/" },
        new Date(Date.UTC(2026, 0, 2, 12)),
        { error: "#N/A" },
        false,
        0,
      ]);
      sheet.addRow([]);
      sheet.mergeCells("A3:C4");
      sheet.getCell("A3").value = "birleşik";
      sheet.getCell("G4").value = "son";
    });
    const rows = requireSheet(await readExcelFile(file), "karma").rows();
    expect(rows[0]).toEqual([2, "zengin", "bağ", 46024.5, undefined, false, 0]);
    expect(rows[1]).toEqual([]);
    expect(rows[2]).toEqual(["birleşik"]);
    expect(rows[3].filter((value) => value !== undefined)).toEqual(["son"]);
  });

  it("1904 takvimli dosyada tarihi dosyadaki gün sayısıyla verir", async () => {
    const file = await write("takvim-1904.xlsx", (workbook) => {
      workbook.properties.date1904 = true;
      workbook.addWorksheet("s").addRow([new Date(Date.UTC(2026, 0, 2, 12))]);
    });
    expect((await readExcelFile(file)).sheets[0].cell(0, 0)).toBe(44562.5);
  });

  it("başlık adı ortak nesne atasını değiştiremez; yinelenen ve boş başlık ayrı adla okunur", async () => {
    const file = await write("baslik.xlsx", (workbook) => {
      const sheet = workbook.addWorksheet("s");
      sheet.addRow(["__proto__", "constructor", "Ad", "Ad", null, "Son"]);
      sheet.addRow(["kirli", "kirli", "bir", "iki", "adsız", 777.43]);
      sheet.addRow([]);
    });
    const records = (await readExcelFile(file)).sheets[0].records();
    expect(records).toHaveLength(1);
    expect(Object.keys(records[0])).toEqual(["__proto__", "constructor", "Ad", "Ad_1", "__EMPTY", "Son"]);
    expect(records[0].Son).toBe(777.43);
    expect(Object.getPrototypeOf(records[0])).toBeNull();
    expect(({} as Record<string, unknown>).kirli).toBeUndefined();
    expect({}.constructor).toBe(Object);
  });

  it("boş sayfa satır vermez; olmayan sayfa ve olmayan dosya hata verir", async () => {
    const book = await readExcelFile(await write("bos.xlsx", (workbook) => void workbook.addWorksheet("boş")));
    expect(book.sheets[0].rows()).toEqual([]);
    expect(book.sheets[0].records()).toEqual([]);
    expect(book.sheets[0].range).toBeUndefined();
    expect(() => requireSheet(book, "batman")).toThrow('"batman" sayfası yok');
    await expect(readExcelFile(path.join(dir, "yok.xlsx"))).rejects.toThrow();
  });
});
