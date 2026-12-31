import * as path from "path";

/**
 * S37: iki eski içe aktarma betiği tabloyu silip yeniden yazar. Dosya okunamadığında ya da içinden
 * yazılacak kayıt çıkmadığında hiçbir kayıt silinmemelidir. Silme ile yazma tek işlemdir: yazma yarıda
 * kalırsa silme de geri alınır, tablo eksik kalmaz.
 */
const calls: string[] = [];
/** Tek `$transaction` içinde yapılan çağrılar. */
const transactions: string[][] = [];
const readExcelFile = jest.fn();

jest.mock("@prisma/client", () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        // Prisma çağrısı gibi tembeldir: beklenene ya da işleme verilene kadar çalışmaz
        get: (_target, method: string) => () => ({
          call: `${name}.${method}`,
          then(resolve: (value: unknown) => void) {
            calls.push(`${name}.${method}`);
            resolve(["deleteMany", "createMany"].includes(method) ? { count: 3 } : method === "findFirst" ? { id: "t1" } : method === "count" ? 0 : []);
          },
        }),
      },
    );
  const models = { court: model("court"), executionOffice: model("executionOffice"), tenant: model("tenant") };
  return {
    PrismaClient: jest.fn(() => ({
      ...models,
      $transaction: async (operations: Array<PromiseLike<unknown> & { call: string }>) => {
        transactions.push(operations.map((operation) => operation.call));
        const results: unknown[] = [];
        for (const operation of operations) results.push(await operation);
        return results;
      },
      $disconnect: async () => void calls.push("disconnect"),
    })),
  };
});
jest.mock("../../../scripts/lib/excel-reader", () => ({ readExcelFile: (file: string) => readExcelFile(file) }));

const run = async (script: string) => {
  jest.isolateModules(() => require(path.join(__dirname, "../../../scripts", script)));
  for (let i = 0; i < 200 && !calls.includes("disconnect"); i++) await new Promise((resolve) => setImmediate(resolve));
  expect(calls).toContain("disconnect");
};
const book = (rows: unknown[][]) => ({ sheetNames: ["batman"], sheets: [{ name: "batman", rows: () => rows }] });
const HEADER = ["Birim ID", "Birim Adı", "Organizasyon Kodu"];

describe.each([
  ["import-courts.ts", "court", [1, "Batman 1. Asliye Hukuk Mahkemesi", "1.04"], "court.createMany"],
  ["reset-and-import.ts", "executionOffice", [2, "Batman İcra Dairesi", "1.04"], "executionOffice.createMany"],
])("%s", (script, model, row, write) => {
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    calls.length = 0;
    transactions.length = 0;
    readExcelFile.mockReset();
    exitCode = process.exitCode;
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.exitCode = exitCode;
    jest.restoreAllMocks();
  });

  it("dosya okunamazsa silmez ve hata koduyla biter", async () => {
    readExcelFile.mockRejectedValue(new Error("dosya yok"));
    await run(script);
    expect(calls).not.toContain(`${model}.deleteMany`);
    expect(process.exitCode).toBe(1);
  });

  it("dosyadan kayıt çıkmazsa silmez ve hata koduyla biter", async () => {
    readExcelFile.mockResolvedValue(book([HEADER, [3, "Belediye", "x"]]));
    await run(script);
    expect(calls).not.toContain(`${model}.deleteMany`);
    expect(process.exitCode).toBe(1);
  });

  it("silme ile bütün yazmalar tek işlemdedir; işlem dışında silen ya da yazan çağrı yoktur", async () => {
    readExcelFile.mockResolvedValue(book([HEADER, ...Array.from({ length: 250 }, () => row)]));
    await run(script);
    expect(transactions).toHaveLength(1);
    const [first, ...rest] = transactions[0];
    expect(first).toBe(`${model}.deleteMany`);
    expect(rest.length).toBeGreaterThan(0);
    expect(new Set(rest)).toEqual(new Set([write]));
    expect(calls.filter((call) => call === `${model}.deleteMany` || call === write)).toHaveLength(transactions[0].length);
  });

  it("kayıt varsa önce siler, sonra yazar", async () => {
    readExcelFile.mockResolvedValue(book([HEADER, row]));
    await run(script);
    expect(calls.indexOf(`${model}.deleteMany`)).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf(write)).toBeGreaterThan(calls.indexOf(`${model}.deleteMany`));
  });
});
