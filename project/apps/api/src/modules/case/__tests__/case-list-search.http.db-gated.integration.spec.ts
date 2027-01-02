// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({ convert: async () => { throw new Error("pdf-poppler is stubbed in tests"); } }));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, CaseKey, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ClientModule } from "../../client/client.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { CaseModule } from "../case.module";

/**
 * Üst arama kutusu ile dosya seçme pencereleri `GET /cases?search=` çağırır; sunucu bu alanı okumadığı için her aramada son dosyalar
 * dönüyordu. Arama büro numarası, icra dosya numarası, müvekkil ve borçlu adında yapılır; görünüm kapsamını genişletmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error("Case list search requires TEST_DATABASE_URL in CI.");

(url ? describe : describe.skip)("GET /cases?search= (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const list = (actor: string, query: string) => http.get(actor, `/cases?${query}`);
  const search = async (text: string, actor = w.u.allow, extra = "") => {
    const res = await list(actor, `search=${encodeURIComponent(text)}${extra}`);
    expect([text, res.status]).toEqual([text, 200]);
    const keys = res.body.data.map((row: { id: string }) => (Object.keys(w.c) as CaseKey[]).find((key) => w.c[key] === row.id)).sort();
    expect([text, res.body.meta.total]).toEqual([text, keys.length]);
    return keys;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, ClientModule, DebtorModule]);
    w = await createScopeWorld(db, "arama");
    flag.on();
    const client = await db.client.create({ data: { tenantId: w.tA, type: "COMPANY", name: "IŞIKLI İNŞAAT LTD", displayName: "Işıklı Yapı" } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, executionFileNumber: "2026/77743" } });
    for (const [key, role, name] of [["c3", "ORTAK_ALACAKLI", "Ortakgil Sentetik"], ["c4", "BORCLU", "Ortakgil Başka Rol"]] as const) {
      const co = await db.client.create({ data: { tenantId: w.tA, type: "COMPANY", name, displayName: `${name} İşletmesi` } as never });
      await db.caseClient.create({ data: { caseId: w.c[key], clientId: co.id, role } as never });
    }
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: "Çiğdem Örnekgil", identityNo: "10000000146" } as never });
    await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: debtor.id, role: "ASIL_BORCLU" } });
    await db.case.update({ where: { id: w.c.c5 }, data: { executionFileNumber: "2026_50%" } });
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup();
    await db?.$disconnect();
  });

  it("numara, müvekkil ve borçlu adıyla yalnız eşleşen dosyalar döner; Türkçe harflerde büyük / küçük ayrımı yoktur", async () => {
    for (const [text, expected] of [
      [w.fileNo("c3"), ["c3"]], [w.fileNo("c3").toLowerCase(), ["c3"]], [`  ${w.fileNo("c3")}  `, ["c3"]],
      ["2026/777", ["c1"]], ["ışıklı inşaat", ["c1"]], ["IŞIKLI", ["c1"]], ["ışıklı yapı", ["c1"]], ["işaat yok", []],
      ["çiğdem örnek", ["c4"]], ["ÇİĞDEM", ["c4"]], ["10000000146", []], ["eşleşmeyen sentetik", []],
      ["_50%", ["c5"]], ["2026_777", []], ["%", ["c5"]], ["\\", []],
    ] as Array<[string, string[]]>) {
      expect([text, await search(text)]).toEqual([text, expected]);
    }
  });

  it("ortak alacaklının adıyla da bulunur; alacaklı rolü dışındaki bağ dosyayı getirmez", async () => {
    for (const text of ["Ortakgil", "ORTAKGİL SENTETİK", "sentetik işletmesi"]) expect([text, await search(text)]).toEqual([text, ["c3"]]);
  });

  it("boş arama süzgeç değildir; arama başka süzgeç ve sayfalamayla birlikte çalışır", async () => {
    expect(await search("")).toEqual(["c1", "c3", "c4", "c5", "c6"]);
    expect(await search("   ")).toEqual(["c1", "c3", "c4", "c5", "c6"]);
    expect(await search(w.suffix, w.u.allow, "&status=CLOSED")).toEqual([]);
    const page = await list(w.u.allow, `search=${w.suffix}&limit=2`);
    expect(page.body.data).toHaveLength(2);
  });

  it("arama görünüm kapsamını genişletmez: görünmeyen ve başka büronun dosyası bulunmaz", async () => {
    expect(await search(w.suffix, w.u.creator)).toEqual(["c3"]);
    expect(await search("ışıklı", w.u.creator)).toEqual([]);
    expect(await search(w.suffix, w.v.allow)).toEqual(["b1"]);
    expect(await search(w.fileNo("b1"))).toEqual([]);
  });

  it("müvekkil ve borçlu araması aynı yazılış kuralını uygular: Türkçe harf, % ve _", async () => {
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tA, userId: w.u.admin, name: "Sentetik", surname: "Arayan", lawyerRank: "LAWYER" } as never });
    await db.caseLawyer.create({ data: { caseId: w.c.c6, lawyerId: lawyer.id } as never });
    for (const name of ["Çiğdem Işıklı", "Yüzde 50% Sentetik", "Alt_Çizgi Sentetik"]) {
      const client = await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name, displayName: name } as never });
      await db.caseClient.create({ data: { caseId: w.c.c6, clientId: client.id, role: "ORTAK_ALACAKLI" } as never });
      await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name, displayName: name } as never }); // dosya bağı yok: kapsam dışı
      const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name } as never });
      await db.caseDebtor.create({ data: { caseId: w.c.c6, debtorId: debtor.id, role: "ASIL_BORCLU" } });
      await db.client.create({ data: { tenantId: w.tB, type: "INDIVIDUAL", name, displayName: name } as never });
      await db.debtor.create({ data: { tenantId: w.tB, type: "INDIVIDUAL", name } as never });
    }
    const bulunan: unknown[] = [];
    const beklenen: unknown[] = [];
    for (const path of ["/clients", "/debtors"]) {
      for (const [text, expected] of [
        ["çiğdem ışıklı", ["Çiğdem Işıklı"]], ["ÇİĞDEM IŞIKLI", ["Çiğdem Işıklı"]], ["  Çiğdem Işıklı ", ["Çiğdem Işıklı"]],
        ["50%", ["Yüzde 50% Sentetik"]], ["%", ["Yüzde 50% Sentetik"]], ["_", ["Alt_Çizgi Sentetik"]], ["Alt_", ["Alt_Çizgi Sentetik"]], ["\\", []],
      ] as Array<[string, string[]]>) {
        const res = await http.get(w.u.admin, `${path}?search=${encodeURIComponent(text)}`);
        bulunan.push([path, text, res.status, res.body.data?.map((row: { name?: string; displayName?: string }) => row.displayName ?? row.name)]);
        beklenen.push([path, text, 200, expected]);
      }
    }
    expect(bulunan).toEqual(beklenen);
  });

  it("metin olmayan arama 400 ve açık ileti döner", async () => {
    for (const query of ["search=a&search=b", "search[not]=a"]) {
      const res = await list(w.u.allow, query);
      expect([query, res.status, res.body.message]).toEqual([query, 400, "Arama metni tek bir metin olmalıdır."]);
    }
  });
});
