// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { A_CASE_KEYS, ACaseKey, ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CASE_VIEW_ALL_KEY } from "../../case/case-view-scope";
import { BankModule } from "../bank.module";

/**
 * F02 P3 K1 (owner kararı 11.11.2026) — banka HAREKET okumaları mevcut ADMIN rolüyle sınırlıdır:
 *   GET /bank/accounts/:id/transactions · GET /bank/transactions/unmatched · GET /bank/stats (hareket sayıları + gelen / giden toplamı).
 * Yeni muhasebe izni YOK. Kiracı sınırı (servis) ve P3 maskelemesi (hesap hareketleri: bayrak açıkken ham yük dönmez; eşleşen dosya /
 * tahsilat kimliği, karşı taraf adı ve öteki kişi alanları yalnız dosya görünüyorsa döner — K-EK-09) aynen korunur. Hesap listesi ve bakiye okumaları DEĞİŞMEZ.
 * K-EK-09 (owner 23.12.2026) + S7 ("gereksiz dosya / kişi alanları döndürülmez"): görünmeyen dosyayla eşleşmiş satırın açıklaması,
 * referansı, karşı taraf IBAN / bankası ve eşleştiren kişisi de boş döner; satır, tutar ve öteki muhasebe alanları aynen kalır.
 * Ham banka yükü eşleşmemiş listede de dönmez. Sahibi müvekkil olan ESKİ hesap (H-13/A öncesi) büro hesabı değildir: aktör o müvekkilin
 * bir dosyasını görmüyorsa hesap ve hareketleri yoktur.
 * Rol her istekte DB'den okunan GÜNCEL roldür (kimlik kapısı DB kullanıcısını yükler; AdminGuard `req.user.role` okur).
 * Hiçbir dosyayla eşleşmemiş hareket ve büro toplamları hangi müvekkilin parası olduğu bilinmeyen tutardır: yönetici olmak yetmez, büronun
 * bütün müvekkillerine mali izin aranır (owner kararı 27.12.2026, soru 51-B ve 58-A).
 * Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Bank movement reads ADMIN gate requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const ADMIN_REQUIRED = { statusCode: 403, message: "Bu işlem için ADMIN yetkisi gerekir", error: "Forbidden" };
const FINANCE_DENIED = { code: "CLIENT_FINANCE_SCOPE_DENIED", message: expect.stringContaining("mali bilgilerinin tamamını görme izniniz yok") };
const ACCOUNT_NOT_FOUND = { statusCode: 404, message: "Hesap bulunamadı", error: "Not Found" };

describeDb("F02 P3 K1 — banka hareket okumaları yalnız ADMIN (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(600_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const mark = (kind: string, k: string) => `${kind}-${k}-${w.suffix}`;
  const text = (res: request.Response) => JSON.stringify(res.body ?? {});
  /** Hareketin dosyayı / kişiyi ele verebilen serbest alanları (açıklama dosya numarası taşıyabilir). */
  const identifying = (k: string) => ({ description: mark("ACIKLAMA", k), referenceNo: mark("REF", k), counterpartyIban: mark("IBAN", k), counterpartyBank: mark("BANKA", k) });
  const tx = {} as Record<string, string>;
  const admin = { link: "", allow: "", b: "" };
  let accountA = "";
  let accountB = "";
  const past = new Date(Date.now() - 24 * 3600 * 1000);

  type Tx = { id: string; matchedCaseId: string | null; matchedCollectionId: string | null; rawData?: unknown; counterpartyName?: string };
  const rows = (res: request.Response) => res.body as Tx[];
  const MOVEMENT_READS = () => [
    ["GET bank/accounts/:id/transactions", `/bank/accounts/${accountA}/transactions`],
    ["GET bank/transactions/unmatched", `/bank/transactions/unmatched`],
    ["GET bank/stats", `/bank/stats`],
  ] as const;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [BankModule]);
    w = await createScopeWorld(db, "bank-admin");

    // Ek ADMIN aktörleri (yalnız bu spec): c4'e CaseLawyer ilişkili ADMIN · büro geneli izinli (ALLOW) ADMIN · büro B ADMIN'i.
    const mkAdmin = async (tenantId: string, key: string) =>
      (await db.user.create({ data: { tenantId, email: `k1-ek-admin-${key}-${w.suffix}@example.test`, name: key, surname: "K1", role: "ADMIN" } })).id;
    admin.link = await mkAdmin(w.tA, "link");
    admin.allow = await mkAdmin(w.tA, "allow");
    admin.b = await mkAdmin(w.tB, "b");
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tA, userId: admin.link, name: "Av", surname: "K1", isActive: true } });
    await db.caseLawyer.create({ data: { caseId: w.c.c4, lawyerId: lawyer.id } });
    await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: admin.allow, permissionKey: CASE_VIEW_ALL_KEY, effect: "ALLOW", scope: "GLOBAL" } });

    // Eşleşen hareket borçludan tahsilatı gösterir (soru 61-A): dosyaların müvekkili vardır, yöneticiler onun mali iznini taşır; maskeyi yalnız dosya kapsamı belirler.
    const party = (await db.client.create({ data: { tenantId: w.tA, type: "PERSON", name: `MUVEKKIL-ortak-${w.suffix}` } as never })).id;
    for (const k of A_CASE_KEYS) await db.caseClient.create({ data: { caseId: w.c[k], clientId: party, role: "ALACAKLI" } });
    for (const actor of [w.u.admin, admin.link, admin.allow]) await grantClientFinance(db, w.tA, actor, party);
    // Eşleşmemiş hareketi ve toplamları okuyan büro B yöneticisi de kendi bürosunun müvekkiline izinlidir.
    const partyB = (await db.client.create({ data: { tenantId: w.tB, type: "PERSON", name: `MUVEKKIL-b-${w.suffix}` } as never })).id;
    await grantClientFinance(db, w.tB, admin.b, partyB);

    accountA = (await db.bankAccount.create({ data: { tenantId: w.tA, bankCode: "0001", bankName: "Test Bankası", iban: `TRA${w.suffix}`, ownerType: "OFFICE", ownerName: "Büro A" } as never })).id;
    accountB = (await db.bankAccount.create({ data: { tenantId: w.tB, bankCode: "0001", bankName: "Test Bankası", iban: `TRB${w.suffix}`, ownerType: "OFFICE", ownerName: "Büro B" } as never })).id;
    for (const k of A_CASE_KEYS) {
      tx[k] = (
        await db.bankTransaction.create({
          data: { tenantId: w.tA, bankAccountId: accountA, transactionDate: past, amount: 100, currency: "TRY", transactionType: "INCOMING", isMatched: true, matchedCaseId: w.c[k], matchedCollectionId: mark("TAHSILAT", k), rawData: { ham: mark("HAM", k) }, counterpartyName: mark("KARSI", k), ...identifying(k), matchedById: w.u.resp, bankReferenceId: mark("BANKAREF", k) } as never,
        })
      ).id;
    }
    tx.unmatched = (await db.bankTransaction.create({ data: { tenantId: w.tA, bankAccountId: accountA, transactionDate: past, amount: 50, currency: "TRY", transactionType: "INCOMING", rawData: { ham: mark("HAM", "eslesmemis") }, counterpartyName: mark("KARSI", "eslesmemis"), ...identifying("eslesmemis") } as never })).id;
    tx.b = (await db.bankTransaction.create({ data: { tenantId: w.tB, bankAccountId: accountB, transactionDate: past, amount: 7, currency: "TRY", transactionType: "INCOMING", rawData: { ham: mark("HAM", "b") }, counterpartyName: mark("KARSI", "b") } as never })).id;
  });

  afterAll(async () => {
    flag.restore();
    await w.cleanup(async (tenantIds) => {
      for (const tenantId of tenantIds) {
        await db.bankTransaction.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.bankAccount.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await app?.close();
    await db.$disconnect();
  });

  it("ADMIN olmayan her rol (USER, VIEWER, büro geneli izinli USER, iki büro) üç hareket okumasında 403 alır; bayraktan bağımsız; veri sızmaz", async () => {
    const nonAdmins: Array<[string, string]> = [
      ...w.visibility.filter(([, actor]) => actor !== w.u.admin).map(([label, actor]) => [label, actor] as [string, string]),
      ["VIEWER", w.u.viewer],
      ["büro B ALLOW", w.v.allow],
      ["büro B ilişkisiz", w.v.nobody],
    ];
    for (const on of [false, true]) {
      on ? flag.on() : flag.off();
      for (const [label, actor] of nonAdmins) {
        for (const [route, path] of MOVEMENT_READS()) {
          const res = await http.get(actor, path);
          expect([on, label, route, res.status, res.body]).toEqual([on, label, route, 403, ADMIN_REQUIRED]);
          expect([on, label, route, text(res).includes("HAM-"), text(res).includes("KARSI-")]).toEqual([on, label, route, false, false]);
        }
      }
    }
  });

  it("kimliksiz istek 401", async () => {
    for (const [route, path] of MOVEMENT_READS()) expect([route, (await http.anonymous(path)).status]).toEqual([route, 401]);
  });

  it("hesap listesi ve bakiye okumaları DEĞİŞMEDİ: ADMIN olmayan kullanıcı rol kapısına takılmaz", async () => {
    flag.off();
    const list = await http.get(w.u.nobody, `/bank/accounts`);
    expect(list.status).toBe(200);
    expect((list.body as Array<{ id: string }>).map((a) => a.id)).toEqual([accountA]);
    const balance = await http.get(w.u.nobody, `/bank/accounts/${accountA}/balance`);
    expect(balance.status).toBe(503); // entegrasyonsuz hesap: bugünkü yanıt (rol reddi DEĞİL)
  });

  it("bayrak kapalı: mali izinli ADMIN bugünkü yanıtları alır (eşleşen dosya kimliği, eşleşmemiş hareket, istatistik); ham yük dosya bayrağından bağımsız dönmez", async () => {
    flag.off();
    const res = await http.get(w.u.admin, `/bank/accounts/${accountA}/transactions`);
    expect([res.status, rows(res).length]).toEqual([200, A_CASE_KEYS.length + 1]);
    const c6 = rows(res).find((x) => x.id === tx.c6)!;
    expect([c6.matchedCaseId, c6.matchedCollectionId]).toEqual([w.c.c6, mark("TAHSILAT", "c6")]);
    // Owner kararı 27.12.2026, soru 61-A: hareket mali izin süzgecinden geçer; ham banka yükü hiçbir satırda dönmez.
    expect([text(res).includes("HAM-"), rows(res).some((x) => "rawData" in x)]).toEqual([false, false]);
    const unmatched = await http.get(w.u.admin, `/bank/transactions/unmatched`);
    expect([unmatched.status, (unmatched.body as Tx[]).map((x) => x.id)]).toEqual([200, [tx.unmatched]]);
    const stats = await http.get(w.u.admin, `/bank/stats`);
    expect([stats.status, stats.body]).toEqual([200, { totalAccounts: 1, integratedAccounts: 0, totalTransactions: A_CASE_KEYS.length + 1, unmatchedTransactions: 1, totalIncoming: 100 * A_CASE_KEYS.length + 50, totalOutgoing: 0 }]);
  });

  it("bayrak açık: ADMIN için P3 maskelemesi aynen — satırlar süzülmez, ham yük dönmez, dosya / tahsilat kimliği yalnız görünen dosyada", async () => {
    flag.on();
    const cases: Array<[string, string, ACaseKey[]]> = [
      ["ADMIN (ilişki / izin yok)", w.u.admin, []],
      ["ADMIN + c4 CaseLawyer", admin.link, ["c4"]],
      ["ADMIN + büro geneli ALLOW", admin.allow, [...A_CASE_KEYS]],
    ];
    for (const [label, actor, visible] of cases) {
      const res = await http.get(actor, `/bank/accounts/${accountA}/transactions`);
      expect([label, res.status, rows(res).length]).toEqual([label, 200, A_CASE_KEYS.length + 1]);
      expect([label, text(res).includes("HAM-"), rows(res).some((x) => "rawData" in x)]).toEqual([label, false, false]);
      for (const k of A_CASE_KEYS) {
        const row = rows(res).find((x) => x.id === tx[k])!;
        const sees = visible.includes(k);
        expect([label, k, row.matchedCaseId, row.matchedCollectionId]).toEqual([label, k, sees ? w.c[k] : null, sees ? mark("TAHSILAT", k) : null]);
        expect([label, k, row.counterpartyName]).toEqual([label, k, sees ? mark("KARSI", k) : null]); // K-EK-09: kişi adı da kapalı
        if (!sees) for (const leak of [w.c[k], mark("KARSI", k)]) expect([label, k, text(res).includes(leak)]).toEqual([label, k, false]);
      }
      // istatistik bugünkü gibi; eşleşmemiş listenin kapsamı (gizli müvekkil hesabı, ham yük) K-EK-09 bloğunda sınanır
      expect([label, (await http.get(actor, `/bank/transactions/unmatched`)).status]).toEqual([label, 200]);
      expect([label, (await http.get(actor, `/bank/stats`)).status]).toEqual([label, 200]);
    }
  });

  it("bayrak açık (K-EK-09): görünmeyen dosyayla eşleşmiş satırın dosyayı / kişiyi ele veren alanları boş; satır, tutar ve öteki alanlar aynen; görünen dosyada ve büro geneli izinde dolu", async () => {
    flag.off();
    const today = rows(await http.get(w.u.admin, `/bank/accounts/${accountA}/transactions`)) as Array<Tx & Record<string, unknown>>;
    const HIDDEN = { matchedCaseId: null, matchedCollectionId: null, matchedById: null, description: null, referenceNo: null, counterpartyName: null, counterpartyIban: null, counterpartyBank: null };
    flag.on();
    const cases: Array<[string, string, ACaseKey[]]> = [
      ["ADMIN (ilişki / izin yok)", w.u.admin, []],
      ["ADMIN + c4 CaseLawyer", admin.link, ["c4"]],
      ["ADMIN + büro geneli ALLOW", admin.allow, [...A_CASE_KEYS]],
    ];
    for (const [label, actor, visible] of cases) {
      const hiddenIds = A_CASE_KEYS.filter((k) => !visible.includes(k)).map((k) => tx[k]);
      const expected = today.map(({ rawData: _rawData, ...row }) => (hiddenIds.includes(row.id as string) ? { ...row, ...HIDDEN } : row));
      const res = await http.get(actor, `/bank/accounts/${accountA}/transactions`);
      const byId = (list: Array<{ id?: unknown }>) => [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      expect([label, byId(res.body)]).toEqual([label, byId(expected)]);
    }
  });

  it("kiracı sınırı bayraktan bağımsız: başka büronun ADMIN'i A hesabını göremez; eşleşmemiş ve istatistik yalnız kendi bürosu", async () => {
    for (const on of [false, true]) {
      on ? flag.on() : flag.off();
      expect([on, (await http.get(admin.b, `/bank/accounts/${accountA}/transactions`)).body]).toEqual([on, ACCOUNT_NOT_FOUND]);
      expect([on, (await http.get(w.u.admin, `/bank/accounts/${accountB}/transactions`)).body]).toEqual([on, ACCOUNT_NOT_FOUND]);
      expect([on, (await http.get(w.u.admin, `/bank/accounts/${w.missing}/transactions`)).body]).toEqual([on, ACCOUNT_NOT_FOUND]);
      const unmatchedB = await http.get(admin.b, `/bank/transactions/unmatched`);
      expect([on, unmatchedB.status, (unmatchedB.body as Tx[]).map((x) => x.id)]).toEqual([on, 200, [tx.b]]);
      expect([on, text(unmatchedB).includes(`HAM-eslesmemis-${w.suffix}`)]).toEqual([on, false]);
      const statsB = await http.get(admin.b, `/bank/stats`);
      expect([on, statsB.status, (statsB.body as { totalTransactions: number }).totalTransactions, (statsB.body as { totalIncoming: number }).totalIncoming]).toEqual([on, 200, 1, 7]);
    }
  });

  it("rol GÜNCEL DB rolüdür: ADMIN rolü düşürülen kullanıcı bir sonraki istekte 403 alır", async () => {
    flag.off();
    expect((await http.get(admin.link, `/bank/stats`)).status).toBe(200);
    await db.user.update({ where: { id: admin.link }, data: { role: "USER" } });
    try {
      expect((await http.get(admin.link, `/bank/stats`)).body).toEqual(ADMIN_REQUIRED);
    } finally {
      await db.user.update({ where: { id: admin.link }, data: { role: "ADMIN" } });
    }
  });

  it.each([false, true])("mali izin (dosya kapsamı bayrağı %s): eşleşmemiş hareket ve toplamlar bütün müvekkillere izinli olmayan yöneticiye kapalı; ret, kayıt olup olmadığını söylemez", async (on) => {
    on ? flag.on() : flag.off();
    const NEW_READS = MOVEMENT_READS().slice(1);
    const unpermitted = (await db.user.create({ data: { tenantId: w.tA, email: `k1-izinsiz-${on}-${w.suffix}@example.test`, name: "izinsiz", surname: "K1", role: "ADMIN" } })).id;
    const partial = (await db.user.create({ data: { tenantId: w.tA, email: `k1-kismi-${on}-${w.suffix}@example.test`, name: "kismi", surname: "K1", role: "ADMIN" } })).id;
    const [first] = await db.caseClient.findMany({ where: { caseId: w.c.c4 }, select: { clientId: true } });
    await grantClientFinance(db, w.tA, partial, first.clientId);
    const other = await db.client.create({ data: { tenantId: w.tA, type: "PERSON", name: mark("MUVEKKIL", `ek-${on}`) } as never });
    const link = await db.caseClient.create({ data: { caseId: w.c.c6, clientId: other.id, role: "ALACAKLI" } });
    try {
      const answers: unknown[] = [];
      for (const actor of [unpermitted, partial]) {
        for (const [route, path] of NEW_READS) {
          const res = await http.get(actor, path);
          expect([route, res.status, res.body]).toEqual([route, 403, FINANCE_DENIED]);
          answers.push(res.body);
        }
      }
      const rowsBefore = await db.bankTransaction.findMany({ where: { tenantId: w.tA, isMatched: false }, select: { id: true } });
      await db.bankTransaction.updateMany({ where: { id: { in: rowsBefore.map((x) => x.id) } }, data: { isMatched: true } });
      try {
        for (const [i, [, path]] of NEW_READS.entries()) expect((await http.get(unpermitted, path)).body).toEqual(answers[i]);
      } finally {
        await db.bankTransaction.updateMany({ where: { id: { in: rowsBefore.map((x) => x.id) } }, data: { isMatched: false } });
      }
      await grantClientFinance(db, w.tA, partial, other.id);
      for (const [route, path] of NEW_READS) expect([route, (await http.get(partial, path)).status]).toEqual([route, 200]);
    } finally {
      await db.caseClient.delete({ where: { id: link.id } });
      await db.client.delete({ where: { id: other.id } });
    }
  });

  describe("K-EK-09 — sahibi müvekkil olan eski hesabın hareketleri ve eşleşmemiş listenin ham yükü", () => {
    const owned = {} as Record<"c4" | "c6", { account: string; movement: string }>;
    const iban = (k: string) => `TRM${k}${w.suffix}`.toUpperCase();
    const unmatched = async (actor: string) => {
      const res = await http.get(actor, `/bank/transactions/unmatched`);
      return { status: res.status, ids: rows(res).map((x) => x.id).sort(), raw: rows(res).some((x) => "rawData" in x), text: text(res) };
    };

    beforeAll(async () => {
      for (const k of ["c4", "c6"] as const) {
        const client = await db.client.create({ data: { tenantId: w.tA, type: "PERSON", name: mark("MUVEKKIL", k) } as never });
        await db.caseClient.create({ data: { caseId: w.c[k], clientId: client.id, role: "ALACAKLI" } });
        // Listeyi yalnız mali izni tam olan okur; hangi hesabın görüneceğini burada yalnız dosya kapsamı belirler.
        for (const actor of [w.u.admin, admin.link, admin.allow]) await grantClientFinance(db, w.tA, actor, client.id);
        const account = await db.bankAccount.create({ data: { tenantId: w.tA, bankCode: "0001", bankName: "Test Bankası", iban: iban(k), ownerType: "CLIENT", ownerId: client.id, ownerName: mark("MUVEKKIL", k) } });
        const movement = await db.bankTransaction.create({ data: { tenantId: w.tA, bankAccountId: account.id, transactionDate: past, amount: 30, currency: "TRY", transactionType: "INCOMING", rawData: { ham: mark("HAM", `muvekkil-${k}`) }, counterpartyName: mark("KARSI", `muvekkil-${k}`) } });
        owned[k] = { account: account.id, movement: movement.id };
      }
    });

    it("bayrak kapalı: ADMIN bugünkü gibi iki müvekkil hesabının hareketlerini, IBAN'ını ve ham yükünü alır (karakterizasyon)", async () => {
      flag.off();
      for (const k of ["c4", "c6"] as const) {
        const res = await http.get(w.u.admin, `/bank/accounts/${owned[k].account}/transactions`);
        expect([k, res.status, rows(res).map((x) => x.id)]).toEqual([k, 200, [owned[k].movement]]);
      }
      const list = await unmatched(w.u.admin);
      expect([list.status, list.ids]).toEqual([200, [tx.unmatched, owned.c4.movement, owned.c6.movement].sort()]);
      expect([list.raw, list.text.includes(iban("c6"))]).toEqual([true, true]);
    });

    it("bayrak açık: görünmeyen müvekkilin hesabı var olmayan hesapla aynı 404; eşleşmemiş listede satırı ve IBAN'ı yok; ham yük kimseye dönmez", async () => {
      flag.on();
      const cases: Array<[string, string, ReadonlyArray<"c4" | "c6">]> = [
        ["ADMIN (ilişki / izin yok)", w.u.admin, []],
        ["ADMIN + c4 CaseLawyer", admin.link, ["c4"]],
        ["ADMIN + büro geneli ALLOW", admin.allow, ["c4", "c6"]],
      ];
      for (const [label, actor, visible] of cases) {
        for (const k of ["c4", "c6"] as const) {
          const res = await http.get(actor, `/bank/accounts/${owned[k].account}/transactions`);
          if (visible.includes(k)) expect([label, k, res.status, rows(res).map((x) => x.id)]).toEqual([label, k, 200, [owned[k].movement]]);
          else expect([label, k, res.body]).toEqual([label, k, ACCOUNT_NOT_FOUND]);
        }
        const list = await unmatched(actor);
        expect([label, list.status, list.ids, list.raw]).toEqual([label, 200, [tx.unmatched, ...visible.map((k) => owned[k].movement)].sort(), false]);
        for (const k of ["c4", "c6"] as const) {
          const sees = visible.includes(k);
          expect([label, k, list.text.includes(iban(k)), list.text.includes(mark("KARSI", `muvekkil-${k}`))]).toEqual([label, k, sees, sees]);
        }
        // Büro hesabının dosyaya bağlanamayan satırı büro yönetimi yetkisinde kalır: karşı taraf ve hesap alanları dolu.
        expect([label, list.text.includes(`TRA${w.suffix}`)]).toEqual([label, true]);
      }
    });
  });
});
