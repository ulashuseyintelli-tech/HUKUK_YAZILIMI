// Modül grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as ExcelJS from "exceljs";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { ClientInfoRequestService } from "../../address-discovery/client-info-request.service";
import { AddressTaskModule } from "../../address-task/address-task.module";
import { CaseModule } from "../../case/case.module";
import { ClientIntelStatementModule } from "../../client-intel-statement/client-intel-statement.module";
import { ExportImportModule } from "../../export-import/export-import.module";
import { DebtorModule } from "../debtor.module";

/**
 * FINAL R04 8-A (owner kararı 24.12.2026) — borçlu listesi, sayaçları, araması, kartı ve dışa aktarması dosya görünümü kapsamına uyar.
 * Borçlu, dosyalarından en az biri aktöre görünüyorsa görünür. Owner kararı 27.12.2026, soru 34 (A):
 * dosyasız borçluyu yalnız kaydı açan ile yetkili yönetici (ADMIN rolü VE ortak / yönetici konumu) görür. Yalnız görünmeyen dosyalara bağlı borçlu = var olmayan borçlu. Bayrak kapalıyken davranış değişmez; büro geneli görme izni
 * olan (`allow`) süzülmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL. Veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Debtor office list case view scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

/** Sağlaması tutan sentetik TCKN (ilk dokuz hane verilir). */
function tckn(seed: number): string {
  const d = String(900000000 + (seed % 99999999)).split("").map(Number);
  const ten = ((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7]) + 100) % 10;
  const eleven = (d.reduce((a, b) => a + b, 0) + ten) % 10;
  return [...d, ten, eleven].join("");
}

const DEBTOR_404 = { statusCode: 404, message: "Borçlu bulunamadı", error: "Not Found" };
const ADDRESS_404 = { statusCode: 404, message: "Adres bulunamadı", error: "Not Found" };

describeDb("FINAL R04 8-A — borçlu listesi / kartı / dışa aktarması dosya görünümü kapsamında (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const CASES = ["c1", "c4", "c6"] as const;
  type Key = (typeof CASES)[number] | "shared" | "orphan";
  const d = {} as Record<Key, string>;
  const addr = {} as Record<Key, string>;
  const id = {} as Record<Key, string>;
  let clientId = "";
  let foreign = "";
  const managers = {} as Record<"manager" | "partner" | "disabled" | "managerRank" | "lawyerRank", string>;
  const mark = (k: string) => `BRC-${k}-${w.suffix}`;
  const names = (res: request.Response) => (res.body.data as Array<{ name: string }>).map((x) => x.name).filter((n) => n.startsWith("BRC-")).sort();
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const del = (actor: string, path: string) => request(app.getHttpServer()).delete(path).set("x-test-user-id", actor);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, DebtorModule, ExportImportModule, AddressDiscoveryModule, AddressTaskModule, ClientIntelStatementModule]);
    jest.spyOn(app.get(ClientInfoRequestService, { strict: false }), "sendAutoRequestOnCaseCreate").mockResolvedValue(undefined as never);
    w = await createScopeWorld(db, "dlist");
    const seed = parseInt(w.suffix, 16) % 90_000_000;
    const mk = async (k: Key, index: number, cases: readonly (typeof CASES)[number][]) => {
      id[k] = tckn(seed + index);
      d[k] = (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", firstName: "BRC", lastName: k, name: mark(k), tckn: id[k], identityNo: id[k], riskLevel: "YUKSEK" } as never })).id;
      addr[k] = (await db.debtorAddress.create({ data: { debtorId: d[k], street: `SOKAK-${k}-${w.suffix}`, city: "Ankara", isPrimary: true } as never })).id;
      for (const c of cases) await db.caseDebtor.create({ data: { caseId: w.c[c], debtorId: d[k] } as never });
    };
    await mk("c1", 1, ["c1"]);
    await mk("c4", 2, ["c4"]);
    await mk("c6", 3, ["c6"]);
    await mk("shared", 4, CASES);
    await mk("orphan", 5, []);
    // Dosyasız borçluyu `link` açtı; `resp` yalnız düzenledi.
    await db.auditLog.createMany({ data: [["DEBTOR_CREATE", w.u.link], ["DEBTOR_UPDATE", w.u.resp]].map(([action, userId]) => ({ tenantId: w.tA, action, userId, entityType: "DEBTOR", entityId: d.orphan })) });
    const mkManager = async (key: keyof typeof managers, role: "ADMIN" | "USER", isActive = true, lawyerRank = "PARTNER") => {
      managers[key] = (await db.user.create({ data: { tenantId: w.tA, email: `dlist-${key}-${w.suffix}@example.test`, name: key, surname: "P3", role } })).id;
      await db.lawyer.create({ data: { tenantId: w.tA, userId: managers[key], name: "Av", surname: key, lawyerRank, isActive } as never });
    };
    await mkManager("manager", "ADMIN");
    await mkManager("partner", "USER");
    await mkManager("disabled", "ADMIN", false);
    await mkManager("managerRank", "ADMIN", true, "MANAGER");
    await mkManager("lawyerRank", "ADMIN", true, "LAWYER");
    foreign = (await db.debtor.create({ data: { tenantId: w.tB, type: "COMPANY", name: `BRC-b1-${w.suffix}` } as never })).id;
    clientId = (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: "Sentetik Müvekkil", displayName: "Sentetik Müvekkil" } as never })).id;
    await db.caseClient.create({ data: { caseId: w.c.c4, clientId, role: "ALACAKLI" } as never });
    // Ortak borçlunun kimlik bilgisi görünmeyen c6 dosyasından güncellendi (çapraz dosya uyarısının tetikleyicisi).
    await db.auditLog.create({ data: { tenantId: w.tA, action: "DEBTOR_ADDRESS_UPDATE", entityType: "DEBTOR", entityId: d.shared, metadata: { sourceCaseId: w.c.c6 } } });
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    if (db && w) {
      await w.cleanup(async (tenants) => {
        const tenantId = { in: tenants };
        await db.clientIntelStatement.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseDebtor.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.task.deleteMany({ where: { tenantId } }).catch(() => undefined);
      });
    }
    await db?.$disconnect();
  });
  afterEach(() => flag.off());

  /** link yalnız c4'ü, resp yalnız c1'i görür; nobody hiçbir dosyayı; allow büro geneli. Dosyasız borçluyu `link` açmıştır. */
  const SEEN: Array<[string, () => string, Key[]]> = [
    ["CaseLawyer (c4)", () => w.u.link, ["c4", "shared", "orphan"]],
    ["Dosya Sorumlusu (c1)", () => w.u.resp, ["c1", "shared"]],
    ["ilişkisiz", () => w.u.nobody, []],
    ["ADMIN rolü, konum yok", () => w.u.admin, []],
    ["yetkili yönetici (ADMIN + ortak)", () => managers.manager, ["orphan"]],
    ["ortak, ADMIN rolü yok", () => managers.partner, []],
    ["yetkili yönetici (ADMIN + yönetici konumu)", () => managers.managerRank, ["orphan"]],
    ["ADMIN + avukat konumu", () => managers.lawyerRank, []],
    ["ADMIN + pasif ortak kartı", () => managers.disabled, []],
    ["büro geneli dosya görme izni", () => w.u.allow, ["c1", "c4", "c6", "shared"]],
  ];
  const ALL: Key[] = ["c1", "c4", "c6", "shared", "orphan"];

  it("bayrak kapalı: ilişkisiz kullanıcı bugünkü gibi bürodaki bütün borçluları listeler, sayar, açar ve dışa aktarır", async () => {
    flag.off();
    const list = await http.get(w.u.nobody, "/debtors?limit=100");
    expect([list.status, names(list), list.body.meta.total]).toEqual([200, ALL.map(mark).sort(), 5]);
    expect((list.body.data as Array<{ id: string; _count: { caseDebtors: number } }>).find((x) => x.id === d.shared)?._count.caseDebtors).toBe(3);
    expect((await http.get(w.u.nobody, "/debtors/statistics")).body.total).toBe(5);
    expect((await http.get(w.u.nobody, `/debtors/${d.c6}`)).status).toBe(200);
    const dup = await http.post(w.u.nobody, "/debtors/check-duplicate", { type: "INDIVIDUAL", tckn: id.c6 });
    expect(dup.body).toEqual({ isDuplicate: true, existingDebtor: { id: d.c6, name: mark("c6"), type: "INDIVIDUAL", identityNo: id.c6 } });
  });

  it.each(SEEN)("liste, toplam, arama ve sayaçlar — %s", async (_label, actor, seen) => {
    flag.on();
    const list = await http.get(actor(), "/debtors?limit=100");
    expect([list.status, names(list), list.body.meta.total]).toEqual([200, seen.map(mark).sort(), seen.length]);
    for (const k of ALL) {
      // Ad, kimlik no ve şehir süzgeci: görünmeyen borçlu aramada da bulunmaz ve toplamı değiştirmez.
      for (const q of [`search=${mark(k)}`, `search=${id[k]}`, `search=${id[k]}&city=Ankara&type=INDIVIDUAL&riskLevel=YUKSEK`]) {
        const res = await http.get(actor(), `/debtors?${q}`);
        expect([k, q.length > 0, res.body.meta.total]).toEqual([k, true, seen.includes(k) ? 1 : 0]);
      }
    }
    const stats = (await http.get(actor(), "/debtors/statistics")).body;
    const groups = (key: string) => (seen.length ? { [key]: seen.length } : {});
    expect(stats).toEqual({ total: seen.length, byType: groups("INDIVIDUAL"), byRisk: groups("YUKSEK"), recentlyAdded: seen.length });
  });

  it("listede dosya sayısı yalnız görünen dosyaları sayar; görünmeyen dosya olduğu söylenmez", async () => {
    flag.on();
    const count = async (actor: string) =>
      ((await http.get(actor, `/debtors?search=${id.shared}`)).body.data as Array<{ _count: { caseDebtors: number } }>)[0]._count.caseDebtors;
    expect([await count(w.u.link), await count(w.u.allow)]).toEqual([1, 3]);
  });

  it("görünmeyen borçlunun kimliğiyle doğrudan istek, var olmayan borçluyla aynı 404'ü alır (bütün borçlu / adres okuma uçları)", async () => {
    flag.on();
    const byDebtor = (x: string) => [
      `/debtors/${x}`, `/debtors/${x}/cross-file-alerts`, `/debtors/${x}/addresses`, `/debtors/${x}/addresses/sorted`,
      `/debtors/${x}/notification-chain`, `/debtors/${x}/communications`, `/address-discovery/cross-file/${x}`,
      `/address-discovery/cross-file/${x}/addresses?currentCaseId=${w.c.c4}`, `/address-discovery/cross-file/${x}/count?currentCaseId=${w.c.c4}`,
      `/address-tasks/debtor/${x}`, `/address-tasks/debtor/${x}/has-useful-addresses`, `/client-intel-statements/debtor/${x}`,
    ];
    const byAddress = (x: string) => [`/addresses/${x}/history`, `/addresses/${x}/stats`];
    for (const actor of [w.u.link, w.u.nobody, w.u.admin]) {
      for (const x of [d.c6, foreign, w.missing]) for (const path of byDebtor(x)) expectHiddenResponse(await http.get(actor, path), DEBTOR_404, [mark("c6"), id.c6]);
      for (const x of [addr.c6, w.missing]) for (const path of byAddress(x)) expectHiddenResponse(await http.get(actor, path), ADDRESS_404, [mark("c6")]);
    }
    for (const k of ["c4", "shared", "orphan"] as const) {
      for (const path of [...byDebtor(d[k]), ...byAddress(addr[k])]) expect([k, path, (await http.get(w.u.link, path)).status]).toEqual([k, path, 200]);
    }
    // R06b S25: başkasının açtığı dosyasız borçlu, var olmayan borçludur; yetkili yöneticiye açıktır.
    for (const actor of [w.u.resp, w.u.nobody, w.u.admin, w.u.allow, managers.partner]) {
      for (const path of byDebtor(d.orphan)) expectHiddenResponse(await http.get(actor, path), DEBTOR_404, [mark("orphan"), id.orphan]);
      for (const path of byAddress(addr.orphan)) expectHiddenResponse(await http.get(actor, path), ADDRESS_404, [mark("orphan")]);
      expectHiddenResponse(await put(actor, `/debtors/${d.orphan}`, { phone: "03120000001" }), DEBTOR_404, [mark("orphan")]);
    }
    for (const path of [...byDebtor(d.orphan), ...byAddress(addr.orphan)]) expect([path, (await http.get(managers.manager, path)).status]).toEqual([path, 200]);
    for (const path of [...byDebtor(d.c6), ...byAddress(addr.c6)]) expect([path, (await http.get(w.u.allow, path)).status]).toEqual([path, 200]);
  });

  it("çapraz dosya uyarısı görünmeyen dosyaların varlığını, sayısını ve değişikliğini söylemez", async () => {
    flag.on();
    const link = await http.get(w.u.link, `/debtors/${d.shared}/cross-file-alerts?excludeCaseId=${w.c.c4}`); // c1 ve c6 gizli
    expect([link.status, link.body]).toEqual([200, { hasAlert: false, lastChangedAt: null, categories: [], sourceCaseId: null, otherActiveCases: [] }]);
    const allow = await http.get(w.u.allow, `/debtors/${d.shared}/cross-file-alerts?excludeCaseId=${w.c.c4}`);
    expect([allow.body.hasAlert, allow.body.sourceCaseId, allow.body.otherActiveCases.length]).toEqual([true, w.c.c6, 2]);
  });

  it("dosya borçlusu listesindeki 'başka dosyada farklı adres' işareti görünmeyen dosyadaki eş kayıttan türemez", async () => {
    // Aynı kimlik no'lu eski kopya kayıt yalnız c6'da ve adresi farklı.
    await db.debtorAddress.update({ where: { id: addr.c4 }, data: { fullText: "Bir" } });
    const copy = (await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `KOPYA-${w.suffix}`, identityNo: id.c4 } as never })).id;
    await db.caseDebtor.create({ data: { caseId: w.c.c6, debtorId: copy } as never });
    await db.debtorAddress.create({ data: { debtorId: copy, street: "İki", city: "Bursa", fullText: "İki" } as never });
    const flagged = async (actor: string) =>
      ((await http.get(actor, `/debtors/case/${w.c.c4}`)).body.items as Array<{ id: string; flags?: object }>).find((x) => x.id === d.c4);
    flag.on();
    const [link, allow] = [JSON.stringify(await flagged(w.u.link)), JSON.stringify(await flagged(w.u.allow))];
    await db.debtorAddress.deleteMany({ where: { debtorId: copy } });
    await db.caseDebtor.deleteMany({ where: { debtorId: copy } });
    await db.debtor.delete({ where: { id: copy } });
    expect(allow).toContain('"hasDifferentAddressInOtherCase":true');
    expect(link).toContain('"hasDifferentAddressInOtherCase":false');
  });

  describe("dışa aktarma", () => {
    const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
      const chunks: Buffer[] = [];
      (res as unknown as NodeJS.ReadableStream).on("data", (c: Buffer) => chunks.push(c)).on("end", () => cb(null, Buffer.concat(chunks)));
    };
    const download = (actor: string, path: string) => http.get(actor, path).buffer(true).parse(binary as never);
    const audits = (userId: string) => db.auditLog.findMany({ where: { tenantId: w.tA, action: "DEBTOR_EXPORT", userId }, orderBy: { createdAt: "asc" } });

    it("Excel ve PDF yalnız görünen borçluları taşır; her aktarma aktörü, biçimi ve satır sayısıyla denetim izine yazılır, arama metni yazılmaz", async () => {
      flag.on();
      for (const [label, actor, seen] of SEEN) {
        const res = await download(actor(), "/export-import/debtors/excel");
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(res.body as never);
        const rows: string[] = [];
        book.worksheets[0].eachRow((row, n) => n > 1 && rows.push(String(row.getCell(1).value)));
        expect([label, res.status, rows.sort()]).toEqual([label, 200, seen.map(mark).sort()]);
        const pdf = await download(actor(), `/export-import/debtors/pdf?search=${id.c6}`);
        expect([label, pdf.status, (pdf.body as Buffer).subarray(0, 4).toString()]).toEqual([label, 200, "%PDF"]);
        const log = await audits(actor());
        expect([label, log.map((x) => [x.entityType, x.metadata])]).toEqual([
          label,
          [
            ["DEBTOR", { format: "XLSX", rowCount: seen.length, filters: [], caseViewScoped: true }],
            ["DEBTOR", { format: "PDF", rowCount: seen.includes("c6") ? 1 : 0, filters: ["search"], caseViewScoped: true }],
          ],
        ]);
        expect(JSON.stringify(log)).not.toContain(id.c6);
      }
    });

    it("bayrak kapalıyken aktarma bugünkü gibi bütün satırları verir; denetim izi yine yazılır", async () => {
      flag.off();
      await download(w.u.creator, "/export-import/debtors/excel");
      expect((await audits(w.u.creator)).map((x) => x.metadata)).toEqual([{ format: "XLSX", rowCount: 5, filters: [], caseViewScoped: false }]);
    });
  });

  describe("mükerrer kimlik", () => {
    const person = (k: Key, extra: object = {}) => ({ type: "INDIVIDUAL", firstName: "Yeni", lastName: "Kişi", tckn: id[k], ...extra });
    const REVIEW = { statusCode: undefined, code: "DEBTOR_REVIEW_REQUIRED", message: "Bu işlem için yetkili incelemesi gerekiyor. Kayıt yapılmadı; büro yöneticinize başvurun." };
    const review = (res: request.Response) => ({ ...res.body, statusCode: undefined });
    const countOf = (k: Key) => db.debtor.count({ where: { tenantId: w.tA, tckn: id[k] } });
    const leaks = () => [d.c6, mark("c6"), "existingDebtor\":{", id.c6, w.c.c6, w.fileNo("c6")];

    it("görünen borçluda bugünkü 409 (mevcut kayıt bilgisiyle); görünmeyende kayıt açılmaz, kaydın varlığı da söylenmez; çakışan kayıt denetim izine yazılır", async () => {
      flag.on();
      const shown = await http.post(w.u.link, "/debtors", person("c4"));
      expect([shown.status, shown.body.code, shown.body.existingDebtor]).toEqual([409, "DUPLICATE_IDENTITY", { id: d.c4, name: mark("c4"), type: "INDIVIDUAL", identityNo: id.c4 }]);
      const hidden = await http.post(w.u.link, "/debtors", person("c6"));
      expect([hidden.status, review(hidden)]).toEqual([409, REVIEW]);
      for (const leak of leaks()) expect(JSON.stringify(hidden.body)).not.toContain(leak);
      const check = (tckn: string) => http.post(w.u.link, "/debtors/check-duplicate", { type: "INDIVIDUAL", tckn }).then((res) => [res.status, res.body]);
      expect(await check(id.c6)).toEqual(await check(tckn(parseInt(w.suffix, 16) % 90_000_000 + 77))); // görünmeyen = var olmayan
      const edit = await put(w.u.link, `/debtors/${d.c4}`, { tckn: id.c6 });
      expect([edit.status, review(edit)]).toEqual([409, REVIEW]);
      for (const leak of leaks()) expect(JSON.stringify(edit.body)).not.toContain(leak);
      expect([await countOf("c4"), await countOf("c6")]).toEqual([1, 1]);
      const trail = await db.auditLog.findMany({ where: { tenantId: w.tA, action: "DEBTOR_REVIEW_REQUIRED" }, orderBy: { createdAt: "asc" } });
      expect(trail.map((a) => [a.entityId, a.userId, a.metadata])).toEqual([[d.c6, w.u.link, { operation: "CREATE" }], [d.c6, w.u.link, { operation: "UPDATE" }]]);
      expect(JSON.stringify(trail)).not.toContain(id.c6);
      // Başkasının açtığı dosyasız borçlu da aynı yanıtı alır.
      const orphan = await http.post(w.u.resp, "/debtors", person("orphan"));
      expect([orphan.status, review(orphan), await countOf("orphan")]).toEqual([409, REVIEW, 1]);
    });

    it("kimliksiz benzer ad: adaylar yalnız görünen borçlulardır; yalnız görünmeyen aday varsa kayıt açılır ve denetim izine işaretlenir", async () => {
      flag.on();
      const make = async (name: string, k?: "c4" | "c6") => {
        const row = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", firstName: "Sentetik", lastName: name, name: `Sentetik ${name}` } as never });
        if (k) await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: row.id } as never });
        return row.id;
      };
      const both = [await make(`Ikiz${w.suffix}`, "c4"), await make(`Ikiz${w.suffix}`, "c6")];
      await make(`Gizli${w.suffix}`, "c6");
      const open = (lastName: string, actor = w.u.link) => http.post(actor, "/debtors", { type: "INDIVIDUAL", firstName: "Sentetik", lastName });
      const review = await open(`Ikiz${w.suffix}`);
      expect([review.status, review.body.code, review.body.candidates.map((c: { id: string }) => c.id)]).toEqual([409, "SIMILAR_NAME_REVIEW", [both[0]]]);
      const created = await open(`Gizli${w.suffix}`);
      expect(created.status).toBe(201);
      const audit = await db.auditLog.findFirstOrThrow({ where: { tenantId: w.tA, action: "DEBTOR_CREATE", entityId: created.body.id } });
      expect(audit.metadata).toMatchObject({ similarNameOutsideScope: true });
      expect((await open(`Gizli${w.suffix}`, w.u.allow)).body.code).toBe("SIMILAR_NAME_REVIEW");
    });

    describe("dosyaya bağlama", () => {
      const opening = (tag: string, caseDebtors: object[]) => ({
        fileNumber: `R04-${tag}-${w.suffix}`, type: "GENERAL_EXECUTION",
        creditors: [{ id: clientId, type: "INDIVIDUAL", name: "Sentetik Müvekkil" }],
        lawyers: [{ id: w.lawyer.link, name: "Av", surname: "P3" }],
        caseDebtors,
      });
      const linksOf = (k: Key) => db.caseDebtor.count({ where: { debtorId: d[k] } });

      it("dosya açılışı: görünmeyen borçlu kimlik numarası bilinse de bağlanamaz (var olmayan borçluyla aynı 404)", async () => {
        flag.on();
        const before = await db.case.count({ where: { tenantId: w.tA } });
        const missing = await http.post(w.u.link, "/cases", opening("YOK", [{ debtorId: w.missing }]));
        expect([missing.status, missing.body.message]).toEqual([404, "Borçlu bulunamadı"]);
        for (const extra of [{}, { identityNo: "" }, { identityNo: id.c1 }, { identityNo: id.c6 }]) {
          const res = await http.post(w.u.link, "/cases", opening("GIZLI", [{ debtorId: d.c6, ...extra }]));
          expect([res.status, res.body]).toEqual([404, missing.body]);
        }
        expect([await db.case.count({ where: { tenantId: w.tA } }), await linksOf("c6")]).toEqual([before, 1]);
      });

      it("dosya açılışı: satır içi borçlunun numarası görünmeyen kayda aitse dosya açılmaz, kaydın varlığı söylenmez; görünen kayıt yeniden kullanılır", async () => {
        flag.on();
        const inline = (k: Key) => ({ ...opening(`SATIR-${k}`, []), caseDebtors: undefined, debtors: [{ type: "INDIVIDUAL", name: "Yazılan Ad", identityNo: id[k] }] });
        const before = await db.case.count({ where: { tenantId: w.tA } });
        const res = await http.post(w.u.link, "/cases", inline("c6"));
        expect([res.status, review(res)]).toEqual([409, REVIEW]);
        for (const leak of leaks()) expect(JSON.stringify(res.body)).not.toContain(leak);
        expect([await db.case.count({ where: { tenantId: w.tA } }), await linksOf("c6"), await countOf("c6")]).toEqual([before, 1, 1]);
        expect(await db.auditLog.count({ where: { tenantId: w.tA, action: "DEBTOR_REVIEW_REQUIRED", entityId: d.c6, metadata: { path: ["operation"], equals: "CASE_OPENING" } } })).toBe(1);
        const shown = await http.post(w.u.link, "/cases", inline("c4"));
        expect([shown.status, await countOf("c4")]).toEqual([201, 1]);
        expect(await db.caseDebtor.count({ where: { caseId: shown.body.id, debtorId: d.c4 } })).toBe(1);
        await db.caseDebtor.deleteMany({ where: { caseId: shown.body.id } });
      });

      it.each([["açık", true], ["kapalı", false]] as const)("dosya açılışı (bayrak %s): aynı borçlu iki kez yazılmışsa neden budur; dosya, borçlu ve inceleme kaydı yazılmaz", async (_label, scoped) => {
        if (scoped) flag.on(); else flag.off();
        const fresh = tckn((parseInt(w.suffix, 16) % 90_000_000) + 91);
        const reviews = () => db.auditLog.count({ where: { tenantId: w.tA, action: "DEBTOR_REVIEW_REQUIRED" } });
        const before = [await db.case.count({ where: { tenantId: w.tA } }), await reviews(), await linksOf("c4")];
        for (const [tag, identityNo] of [["YENI", fresh], ["KAYITLI", id.c4]]) {
          const row = { type: "INDIVIDUAL", name: "Yazılan Ad", identityNo };
          const res = await http.post(w.u.link, "/cases", { ...opening(`IKI-${tag}-${scoped}`, []), caseDebtors: undefined, debtors: [row, { ...row }] });
          expect([tag, res.status, res.body.message]).toEqual([tag, 409, "Aynı borçlu listede birden çok kez yer alıyor; dosya açılmadı."]);
        }
        expect([await db.case.count({ where: { tenantId: w.tA } }), await reviews(), await linksOf("c4")]).toEqual(before);
        expect(await db.debtor.count({ where: { tenantId: w.tA, tckn: fresh } })).toBe(0);
      });

      it("var olan dosyaya ekleme (tekil ve toplu) aynı kuraldadır", async () => {
        flag.on();
        const add = (body: object | object[], bulk = false) => http.post(w.u.link, `/cases/${w.c.c4}/debtors${bulk ? "/bulk" : ""}`, body);
        for (const body of [{ debtorId: w.missing }, { debtorId: d.c1 }, { debtorId: d.c1, identityNo: id.c1 }]) expectHiddenResponse(await add(body), DEBTOR_404, [mark("c1"), id.c1]);
        const bulk = await add([{ debtorId: d.c1 }, { debtorId: w.missing }], true);
        expect(bulk.body).toEqual({ success: [], errors: [{ debtorId: d.c1, error: "Borçlu bulunamadı" }, { debtorId: w.missing, error: "Borçlu bulunamadı" }] });
        expect((await add({ debtorId: d.orphan })).status).toBe(201);
        await db.caseDebtor.deleteMany({ where: { debtorId: d.orphan } });
      });

      it("bayrak kapalıyken bağlama bugünkü gibi kimlik numarası istemez", async () => {
        flag.off();
        const res = await http.post(w.u.link, `/cases/${w.c.c4}/debtors`, { debtorId: d.c1 });
        expect(res.status).toBe(201);
        await db.caseDebtor.deleteMany({ where: { debtorId: d.c1, caseId: w.c.c4 } });
      });
    });
  });

  it("müvekkil beyanı görünmeyen borçluya yazılamaz (var olmayan borçluyla aynı 404)", async () => {
    flag.on();
    const send = (debtorId: string) => http.post(w.u.link, `/client-intel-statements/case/${w.c.c4}`, { debtorId, category: "INCOME_SOURCE", value: "Sentetik beyan" });
    for (const x of [d.c6, w.missing]) expectHiddenResponse(await send(x), DEBTOR_404, []);
    expect(await db.clientIntelStatement.count({ where: { tenantId: w.tA } })).toBe(0);
  });

  it("borçluya bağlı dosyasız görev kartı görünmeyen borçlunun adını taşımaz", async () => {
    const task = async (k: Key) => (await db.task.create({ data: { tenantId: w.tA, title: `Görev ${mark(k)}`, debtorId: d[k], assigneeId: w.u.link, createdById: w.u.link } as never })).id;
    const [hidden, shown] = [await task("c6"), await task("c4")];
    flag.on();
    const card = async (x: string) => (await http.get(w.u.link, `/tasks/${x}`)).body;
    expect((await card(shown)).debtor).toEqual({ id: d.c4, name: mark("c4") });
    const masked = await card(hidden);
    expect([masked.debtor, masked.debtorId, masked.scopeRestricted]).toEqual([null, null, true]);
    expect(JSON.stringify(masked)).not.toContain(mark("c6"));
  });

  it("silme reddi yalnız görünen dosya sayısını söyler", async () => {
    flag.on();
    await db.lawyer.updateMany({ where: { id: w.lawyer.link }, data: { canApproveOfficeActions: true } as never });
    const res = await del(w.u.link, `/debtors/${d.shared}`);
    expect([res.status, res.body.message]).toEqual([400, expect.stringContaining("Bu borçlu 1 dosya")]);
    expect(await db.debtor.count({ where: { id: d.shared } })).toBe(1);
  });
});
