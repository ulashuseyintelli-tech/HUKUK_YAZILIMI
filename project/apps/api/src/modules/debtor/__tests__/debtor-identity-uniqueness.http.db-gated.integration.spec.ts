// Modül grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { ClientInfoRequestService } from "../../address-discovery/client-info-request.service";
import { CaseModule } from "../../case/case.module";
import { DebtorModule } from "../debtor.module";

/**
 * FINAL R04 8-A — aynı büroda aynı kimlik numarasıyla ikinci borçlu doğmaz: tereke (muris TCKN'si) dahil, eşzamanlı istekte de.
 * Mevcut verideki mükerrer kayıtlar bozulmaz (veritabanına benzersiz kısıt eklenmedi). Görünmeyen kaydın ret yanıtı id / ad / dosya
 * taşımaz; kullanıcı kimlik numarasıyla başvurarak kayıtlı borçluya bağlanır. Gerçek HTTP + tek kullanımlık PostgreSQL; veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Debtor identity uniqueness requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

/** Sağlaması tutan sentetik TCKN (ilk dokuz hane verilir). */
function tckn(seed: number): string {
  const d = String(900000000 + (seed % 99999999)).split("").map(Number);
  const ten = ((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7]) + 100) % 10;
  return [...d, ten, (d.reduce((a, b) => a + b, 0) + ten) % 10].join("");
}
/** Sağlaması tutan sentetik VKN. */
function vkn(seed: number): string {
  const d = String(900000000 + (seed % 99999999)).split("").map(Number);
  const sum = d.reduce((total, digit, i) => {
    const x = (digit + 9 - i) % 10;
    return (total + (x === 9 ? 9 : (x * 2 ** (9 - i)) % 9)) % 10;
  }, 0);
  return [...d, (10 - sum) % 10].join("");
}

describeDb("FINAL R04 8-A — borçlu kimliği büroda tektir (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId = "";
  let seq = 0;
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const nextSeed = () => (parseInt(w.suffix, 16) % 90_000_000) + ++seq;
  const add = (actor: string, body: object) => http.post(actor, "/debtors", body);
  const person = (no: string, lastName = "Kişi") => ({ type: "INDIVIDUAL", firstName: "Sentetik", lastName, tckn: no });
  const estate = (no: string | undefined, name: string, extra: object = {}) => ({
    type: "ESTATE", deceasedName: name, ...(no ? { deceasedTckn: no } : {}), estateHeirs: [{ name: "Sentetik Mirasçı" }], ...extra,
  });
  const link = (debtorId: string, k: "c4" | "c6") => db.caseDebtor.create({ data: { caseId: w.c[k], debtorId } as never });
  const opening = (tag: string, extra: object) => ({
    fileNumber: `R04T2-${tag}-${w.suffix}`, type: "GENERAL_EXECUTION",
    creditors: [{ id: clientId, type: "INDIVIDUAL", name: "Sentetik Müvekkil" }],
    lawyers: [{ id: w.lawyer.link, name: "Av", surname: "P3" }],
    ...extra,
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, DebtorModule]);
    jest.spyOn(app.get(ClientInfoRequestService, { strict: false }), "sendAutoRequestOnCaseCreate").mockResolvedValue(undefined as never);
    w = await createScopeWorld(db, "duniq");
    clientId = (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: "Sentetik Müvekkil", displayName: "Sentetik Müvekkil" } as never })).id;
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    if (db && w) {
      await w.cleanup(async (tenants) => {
        const tenantId = { in: tenants };
        await db.caseDebtor.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.task.deleteMany({ where: { tenantId } }).catch(() => undefined);
      });
    }
    await db?.$disconnect();
  });
  beforeEach(() => flag.on());
  afterEach(() => flag.off());

  describe("tereke: muris TCKN'si kesin kimliktir", () => {
    const count = (no: string) => db.debtor.count({ where: { tenantId: w.tA, deceasedTckn: no } });

    it("görünmeyen tereke için ikinci kayıt açılmaz (zorlanınca da); yanıt id, ad ve dosya taşımaz", async () => {
      const no = tckn(nextSeed());
      const first = await add(w.u.allow, estate(no, `Muris ${w.suffix}`));
      expect(first.status).toBe(201);
      await link(first.body.id, "c6");
      for (const extra of [{}, { forceCreate: true }]) {
        const res = await add(w.u.link, estate(no, `Muris ${w.suffix}`, extra));
        expect([res.status, res.body.code, res.body.outsideViewScope]).toEqual([409, "DUPLICATE_IDENTITY", true]);
        for (const leak of [first.body.id, `Muris ${w.suffix}`, no, w.c.c6, w.fileNo("c6")]) expect(JSON.stringify(res.body)).not.toContain(leak);
      }
      const check = await http.post(w.u.link, "/debtors/check-duplicate", { type: "ESTATE", deceasedTckn: no });
      expect(check.body).toEqual({ isDuplicate: true, existingDebtor: null, outsideViewScope: true });
      expect(await count(no)).toBe(1);
    });

    it("görünen terekede ve bayrak kapalıyken mevcut kaydın bilgisiyle 409 döner", async () => {
      const no = tckn(nextSeed());
      const first = await add(w.u.allow, estate(no, `Acik ${w.suffix}`));
      await link(first.body.id, "c4");
      const shown = await add(w.u.link, estate(no, "Başka yazım"));
      flag.off();
      const off = await add(w.u.nobody, estate(no, "Başka yazım"));
      for (const res of [shown, off]) expect([res.status, res.body.code, res.body.existingDebtor?.id]).toEqual([409, "DUPLICATE_IDENTITY", first.body.id]);
      expect(await count(no)).toBe(1);
    });

    it("düzenlemede başka terekenin muris TCKN'si yazılamaz", async () => {
      const no = tckn(nextSeed());
      const hidden = await add(w.u.allow, estate(no, `Gizli ${w.suffix}`));
      await link(hidden.body.id, "c6");
      const own = await add(w.u.link, estate(tckn(nextSeed()), `Kendi ${w.suffix}`));
      const res = await put(w.u.link, `/debtors/${own.body.id}`, { deceasedTckn: no });
      expect([res.status, res.body.code]).toEqual([409, "DUPLICATE_IDENTITY"]);
      expect(JSON.stringify(res.body)).not.toContain(hidden.body.id);
      expect(await count(no)).toBe(1);
    });

    it("mevcut verideki mükerrer terekeler bozulmaz: numarası değişmeyen düzenleme kaydedilir", async () => {
      const no = tckn(nextSeed());
      const old = (name: string) => db.debtor.create({ data: { tenantId: w.tA, type: "ESTATE", name: `${name} Mirasçıları`, deceasedName: name, deceasedTckn: no, identityNo: no } as never });
      const [a] = [await old(`Eski Bir ${w.suffix}`), await old(`Eski İki ${w.suffix}`)];
      const res = await put(w.u.link, `/debtors/${a.id}`, { deceasedTckn: no, phone: "03120000000" });
      expect([res.status, res.body.phone]).toEqual([200, "03120000000"]);
      expect(await count(no)).toBe(2);
    });

    it("gerçek kişi kaydı, aynı numaralı muris için tereke açılmasını engellemez (bugünkü davranış)", async () => {
      const no = tckn(nextSeed());
      expect((await add(w.u.link, person(no))).status).toBe(201);
      expect((await add(w.u.link, estate(no, `Vefat ${w.suffix}`))).status).toBe(201);
    });
  });

  describe("eşzamanlı ekleme", () => {
    const both = async (bodies: Array<[string, object]>) => (await Promise.all(bodies.map(([actor, body]) => add(actor, body).then((r) => r.status)))).sort();

    it.each([
      ["TCKN", () => person(tckn(nextSeed()))],
      ["VKN", () => ({ type: "COMPANY", companyName: "Sentetik A.Ş.", vkn: vkn(nextSeed()) })],
      ["DETSİS", () => ({ type: "PUBLIC_INSTITUTION", institutionName: "Sentetik Kurum", detsisNo: String(nextSeed()) })],
      ["muris TCKN", () => { const no = tckn(nextSeed()); return estate(no, `Sentetik Muris ${no}`); }],
    ])("%s: iki avukatın aynı anda eklediği kimlik tek kayıt olur", async (_label, make) => {
      for (let round = 0; round < 8; round++) {
        const body = make();
        expect(await both([[w.u.link, body], [w.u.resp, body], [w.u.allow, body]])).toEqual([201, 409, 409]);
      }
    });

    it("DETSİS yazım farkı (boşluk / ayraç) aynı kimliktir; eski ayraçlı kayıt da bulunur", async () => {
      const no = String(nextSeed()).padStart(8, "1");
      const spaced = `${no.slice(0, 3)} ${no.slice(3)}`;
      const make = (detsisNo: string) => ({ type: "PUBLIC_INSTITUTION", institutionName: "Sentetik Kurum", detsisNo });
      expect(await both([[w.u.link, make(no)], [w.u.resp, make(spaced)]])).toEqual([201, 409]);
      expect(await db.debtor.count({ where: { tenantId: w.tA, detsisNo: no } })).toBe(1);
      const legacy = String(nextSeed()).padStart(8, "2");
      await db.debtor.create({ data: { tenantId: w.tA, type: "PUBLIC_INSTITUTION", name: "Eski", institutionName: "Eski", detsisNo: `${legacy.slice(0, 2)}-${legacy.slice(2)}` } as never });
      expect((await add(w.u.link, make(legacy))).status).toBe(409);
    });

    it("ekleme ile düzenleme yarışında da tek kayıt kalır", async () => {
      for (let round = 0; round < 8; round++) {
        const no = tckn(nextSeed());
        const own = (await add(w.u.link, person(tckn(nextSeed()), `Duzen${round}`))).body.id;
        const [edit, created] = await Promise.all([put(w.u.link, `/debtors/${own}`, { tckn: no }), add(w.u.resp, person(no))]);
        expect([edit.status === 200, created.status === 201].filter(Boolean)).toHaveLength(1);
        expect([edit.status, created.status]).toContain(409);
        expect(await db.debtor.count({ where: { tenantId: w.tA, tckn: no } })).toBe(1);
      }
    });

    it("dosya açılışının satır içi borçluları: iki dosya ters sırayla aynı iki kimliği taşısa da kilitlenmez, mükerrer doğmaz", async () => {
      for (let round = 0; round < 5; round++) {
        const nos = [tckn(nextSeed()), tckn(nextSeed())];
        const rows = nos.map((identityNo, i) => ({ type: "INDIVIDUAL", name: `Sentetik Satir${i}`, identityNo }));
        const res = await Promise.all([
          http.post(w.u.link, "/cases", opening(`A${round}`, { debtors: rows })),
          http.post(w.u.link, "/cases", opening(`B${round}`, { debtors: [...rows].reverse() })),
        ]);
        expect(res.map((r) => r.status)).toEqual([201, 201]);
        for (const no of nos) expect(await db.debtor.count({ where: { tenantId: w.tA, tckn: no } })).toBe(1);
      }
    });

    it("farklı büroların aynı kimliği birbirini engellemez", async () => {
      const body = person(tckn(nextSeed()));
      expect(await both([[w.u.link, body], [w.v.allow, body]])).toEqual([201, 201]);
    });
  });

  describe("eşzamanlı ekleme — kimlik numarası yok (R05 karar 47)", () => {
    const nameless = (lastName: string, extra: object = {}) => ({ type: "INDIVIDUAL", firstName: "Sentetik", lastName, ...extra });
    const letters = (n: number) => String(n).replace(/\d/g, (d) => "abcdefghij"[+d]);
    const both = (calls: Array<[string, object]>) => Promise.all(calls.map(([actor, body]) => add(actor, body)));
    const rows = (lastName: string) => db.debtor.count({ where: { tenantId: w.tA, lastName } });
    const total = () => db.debtor.count({ where: { tenantId: w.tA } });

    it("aynı ad (yazım farkıyla da) tek kayıt olur; ötekiler mevcut adayla 409 SIMILAR_NAME_REVIEW alır", async () => {
      for (let round = 0; round < 8; round++) {
        const [lastName, before] = [`Adsiz${letters(nextSeed())}`, await total()];
        const res = await both([[w.u.allow, nameless(lastName)], [w.u.allow, nameless(lastName)], [w.u.allow, nameless(` ${lastName.toUpperCase().replace(/I/g, "İ")} `)]]);
        const made = res.filter((r) => r.status === 201);
        const review = res.filter((r) => r.status === 409);
        expect([made.length, review.length]).toEqual([1, 2]);
        for (const r of review) expect([r.body.code, r.body.candidates.map((c: { id: string }) => c.id)]).toEqual(["SIMILAR_NAME_REVIEW", [made[0].body.id]]);
        expect((await total()) - before).toBe(1);
      }
    });

    it("onaylı 'yine de ekle' (forceCreate) ikinci kaydı açar; eşzamanlı onaylı istekler de engellenmez", async () => {
      const lastName = `Onayli${letters(nextSeed())}`;
      expect((await add(w.u.allow, nameless(lastName))).status).toBe(201);
      expect((await add(w.u.allow, nameless(lastName))).body.code).toBe("SIMILAR_NAME_REVIEW");
      const forced = nameless(lastName, { forceCreate: true });
      expect((await both([[w.u.allow, forced], [w.u.allow, forced]])).map((r) => r.status)).toEqual([201, 201]);
      expect(await rows(lastName)).toBe(3);
    });

    it("farklı adlar ve farklı bürolardaki aynı ad birbirini engellemez", async () => {
      const [a, b] = [`Birinci${letters(nextSeed())}`, `Ikinci${letters(nextSeed())}`];
      expect((await both([[w.u.allow, nameless(a)], [w.u.allow, nameless(b)], [w.v.allow, nameless(a)]])).map((r) => r.status)).toEqual([201, 201, 201]);
    });

    it("dosya açılışının satır içi borçlusu inceleme beklemez: ters sıralı aynı iki adla eşzamanlı iki dosya da açılır", async () => {
      for (let round = 0; round < 3; round++) {
        const inline = [`Acilis${letters(nextSeed())}`, `Acilis${letters(nextSeed())}`].map((lastName) => ({ type: "INDIVIDUAL", name: `Sentetik ${lastName}` }));
        const res = await Promise.all([
          http.post(w.u.link, "/cases", opening(`N${round}`, { debtors: inline })),
          http.post(w.u.link, "/cases", opening(`M${round}`, { debtors: [...inline].reverse() })),
        ]);
        expect(res.map((r) => r.status)).toEqual([201, 201]);
      }
    });
  });

  describe("aynı borçluyu aynı dosyaya eşzamanlı ekleme (R05 karar 47)", () => {
    const bind = (actor: string, body: object) => http.post(actor, `/cases/${w.c.c4}/debtors`, body);

    it("biri 201, öteki ardışık istekteki aynı 409; tek satır oluşur", async () => {
      for (let round = 0; round < 8; round++) {
        const debtorId = (await add(w.u.allow, person(tckn(nextSeed()), `Bag${round}`))).body.id as string;
        const res = (await Promise.all([bind(w.u.allow, { debtorId }), bind(w.u.allow, { debtorId })])).sort((a, b) => a.status - b.status);
        const next = await bind(w.u.allow, { debtorId });
        expect([next.status, next.body.message]).toEqual([409, "Bu borçlu zaten bu takipte aynı rolle mevcut"]);
        expect([res[0].status, res[1].status, res[1].body]).toEqual([201, 409, next.body]);
        expect(await db.caseDebtor.count({ where: { caseId: w.c.c4, debtorId } })).toBe(1);
      }
    });

    it("kapsam dışı borçluyu kimlik numarasıyla bağlarken de aynıdır; denetim kaydı yalnız başarılı isteğe yazılır", async () => {
      const no = tckn(nextSeed());
      const id = (await add(w.u.allow, person(no, "GizliBag"))).body.id as string;
      await link(id, "c6");
      const body = { debtorId: "kimlik-ref:1", identityNo: no, debtorType: "INDIVIDUAL" };
      const audits = () => db.auditLog.count({ where: { tenantId: w.tA, action: "CASE_DEBTOR_BOUND_OUTSIDE_VIEW_SCOPE", entityId: w.c.c4 } });
      const before = await audits();
      const res = (await Promise.all([bind(w.u.link, body), bind(w.u.link, body)])).map((r) => r.status).sort();
      expect(res).toEqual([201, 409]);
      expect(await audits()).toBe(before + 1);
    });

    it("aynı borçlu farklı rolle eşzamanlı eklenebilir", async () => {
      const debtorId = (await add(w.u.allow, person(tckn(nextSeed()), "IkiRol"))).body.id as string;
      expect((await Promise.all([bind(w.u.allow, { debtorId }), bind(w.u.allow, { debtorId, role: "ADI_KEFIL" })])).map((r) => r.status)).toEqual([201, 201]);
    });
  });

  describe("kimlik numarasıyla başvuru (kaydın id'si bilinmeden bağlama)", () => {
    const ref = (n: number) => `kimlik-ref:${n}`;
    async function hidden(body: object): Promise<string> {
      const id = (await add(w.u.allow, body)).body.id as string;
      await link(id, "c6");
      return id;
    }

    it("dosya açılışı: başvuru kayıtlı borçluya çözülür, 'lehine aval' başvurusu da; bağlama denetim izine yazılır", async () => {
      const [no, eno] = [tckn(nextSeed()), tckn(nextSeed())];
      // Aynı numaralı gerçek kişi kaydı da var: tür, başvurunun hangi kayda gideceğini belirler.
      await hidden(person(eno, "AyniNumara"));
      const [p, e] = [await hidden(person(no)), await hidden(estate(eno, `Bas ${w.suffix}`))];
      const res = await http.post(w.u.link, "/cases", opening("BASVURU", { caseDebtors: [
        { debtorId: ref(1), identityNo: no, debtorType: "INDIVIDUAL", role: "KESIDECI" },
        { debtorId: ref(2), identityNo: eno, debtorType: "ESTATE", role: "AVAL", avalForDebtorId: ref(1) },
      ] }));
      expect([res.status, res.body.message]).toEqual([201, undefined]);
      const rows = await db.caseDebtor.findMany({ where: { caseId: res.body.id }, select: { debtorId: true, role: true, avalForDebtorId: true }, orderBy: { role: "asc" } });
      expect(rows.sort((a, b) => a.role.localeCompare(b.role))).toEqual([{ debtorId: e, role: "AVAL", avalForDebtorId: p }, { debtorId: p, role: "KESIDECI", avalForDebtorId: null }]);
      const audit = await db.auditLog.findFirstOrThrow({ where: { tenantId: w.tA, action: "CASE_DEBTOR_BOUND_OUTSIDE_VIEW_SCOPE", entityId: res.body.id } });
      expect((audit.metadata as { debtorIds: string[] }).debtorIds.sort()).toEqual([e, p].sort());
    });

    it("eşleşmeyen, numarasız, türü eksik ya da başka büronun numarası: var olmayan borçluyla aynı 404, dosya açılmaz", async () => {
      const no = tckn(nextSeed());
      await hidden(person(no));
      const foreign = tckn(nextSeed());
      expect((await add(w.v.allow, person(foreign))).status).toBe(201);
      const before = await db.case.count({ where: { tenantId: w.tA } });
      const missing = await http.post(w.u.link, "/cases", opening("YOK2", { caseDebtors: [{ debtorId: w.missing }] }));
      for (const row of [
        { identityNo: tckn(nextSeed()), debtorType: "INDIVIDUAL" }, { debtorType: "INDIVIDUAL" }, { identityNo: no },
        { identityNo: no, debtorType: "ESTATE" }, { identityNo: foreign, debtorType: "INDIVIDUAL" },
      ]) {
        const res = await http.post(w.u.link, "/cases", opening("YOK3", { caseDebtors: [{ debtorId: ref(1), ...row }] }));
        expect([res.status, res.body]).toEqual([404, missing.body]);
        const single = await http.post(w.u.link, `/cases/${w.c.c4}/debtors`, { debtorId: ref(1), ...row });
        expect([single.status, single.body.message]).toEqual([404, "Borçlu bulunamadı"]);
      }
      expect(await db.case.count({ where: { tenantId: w.tA } })).toBe(before);
    });

    it("var olan dosyaya ekleme aynı başvuruyu kabul eder", async () => {
      const no = vkn(nextSeed());
      const id = await hidden({ type: "COMPANY", companyName: "Sentetik Gizli A.Ş.", vkn: no });
      const res = await http.post(w.u.link, `/cases/${w.c.c4}/debtors`, { debtorId: ref(1), identityNo: no, debtorType: "COMPANY" });
      expect([res.status, res.body.debtorId]).toEqual([201, id]);
    });
  });

  describe("ölüm ve doğum tarihi", () => {
    it("yalnız gün taşıyan tarih eklemede ve düzenlemede kaydedilir", async () => {
      const made = await add(w.u.link, estate(tckn(nextSeed()), `Tarih ${w.suffix}`, { deathDate: "2026-01-05" }));
      expect([made.status, made.body.deathDate]).toEqual([201, "2026-01-05T00:00:00.000Z"]);
      const edited = await put(w.u.link, `/debtors/${made.body.id}`, { deathDate: "2026-02-06" });
      expect([edited.status, edited.body.deathDate]).toEqual([200, "2026-02-06T00:00:00.000Z"]);
      const born = await add(w.u.link, { ...person(tckn(nextSeed())), birthDate: "1980-03-07" });
      expect([born.status, born.body.birthDate]).toEqual([201, "1980-03-07T00:00:00.000Z"]);
      const bornEdit = await put(w.u.link, `/debtors/${born.body.id}`, { birthDate: "1981-04-08" });
      expect([bornEdit.status, bornEdit.body.birthDate]).toEqual([200, "1981-04-08T00:00:00.000Z"]);
    });

    it("takvimde olmayan tarih 400 alır, kayıt oluşmaz", async () => {
      for (const deathDate of ["2026-02-30", "2026-W05", "05.01.2026"]) {
        const no = tckn(nextSeed());
        expect([deathDate, (await add(w.u.link, estate(no, `Hatali ${w.suffix}`, { deathDate }))).status]).toEqual([deathDate, 400]);
        expect(await db.debtor.count({ where: { tenantId: w.tA, deceasedTckn: no } })).toBe(0);
      }
    });
  });
});
