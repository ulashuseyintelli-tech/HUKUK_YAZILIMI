// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { CaseKey, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { AddressDiscoveryModule } from "../address-discovery.module";

/**
 * FINAL-R03 K-EK-09 (3) — adres araştırmasında yazma, okuma ile aynı dosya görünüm kapsamındadır.
 *
 * Kapsanan 13 yazma: araştırma başlat / tamamla / tükendi, UYAP adres sorgusu ekle / sonucu yaz / adresleri işle, kurum yazısı
 * ekle / gönderildi / yanıtlandı / yanıtsız / sil, çapraz dosya adres kopyala, borçlu güven skorlarını güncelle.
 * (Müvekkil bilgi talebinin dört yazması müvekkil nesne kapsamındadır; ayrı spec.)
 * Ölçütler: (1) kapsam ayarı açıkken dosyayı görmeyen kişi 404 alır, hiçbir satır yazılmaz; (2) kapsam dışı = var olmayan =
 * başka büronun kaydı (aynı yanıt); (3) dosyayı gören ve büro geneli görünüm izni olan kişi işlemi yapar; (4) salt okuma
 * rolü 403 alır; (5) ayar kapalıyken davranış değişmez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Address discovery write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Target = Record<"caseDebtorId" | "debtorId" | "addressId" | "queryId" | "answeredId" | "draftId" | "sentId", string>;
type Command = { name: string; notFound: string; ok: 200 | 201; call: (actor: string, target: Target) => request.Test };

describeDb("FINAL-R03 K-EK-09 — adres araştırması yazma kapsamı (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let serial = 0;

  const send = (method: "post" | "put" | "delete", actor: string, path: string, body: object = {}) =>
    request(app.getHttpServer())[method](`/address-discovery/${path}`).set("x-test-user-id", actor).send(body);
  const street = (n: number) => `GIZLI-SOKAK-${n}-${w.suffix}`;

  const newDebtor = async (tenantId: string) => {
    const n = ++serial;
    const debtorId = (await db.debtor.create({ data: { tenantId, type: "COMPANY", name: `GIZLI-BORCLU-${n}-${w.suffix}` } })).id;
    const addressId = (await db.debtorAddress.create({ data: { debtorId, street: street(n), city: "Ankara", fullText: `${street(n)} Ankara` } })).id;
    return { debtorId, addressId };
  };
  /** Verilen dosyada yeni borçlu + adres + bekleyen sorgu + taslak ve gönderilmiş kurum yazısı. */
  const target = async (k: CaseKey): Promise<Target> => {
    const tenantId = k === "b1" ? w.tB : w.tA;
    const debtor = await newDebtor(tenantId);
    const caseDebtorId = (await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor.debtorId } })).id;
    const letter = async (status: "DRAFT" | "SENT") =>
      (await db.institutionLetter.create({ data: { tenantId, caseDebtorId, institution: "SGK", letterType: "ADRES_SORGU", subject: "Sentetik", body: "Sentetik", status } })).id;
    return {
      ...debtor,
      caseDebtorId,
      queryId: (await db.uyapQuery.create({ data: { tenantId, caseDebtorId, queryType: "GSM", queryCode: "AR", requestedBy: k === "b1" ? w.v.allow : w.u.admin } })).id,
      // Adres yalnız yanıtı COMPLETED kaydedilmiş sorgudan işlenir (2-C, Y-30).
      answeredId: (await db.uyapQuery.create({ data: { tenantId, caseDebtorId, queryType: "VERGI_DAIRESI", queryCode: "AJ", status: "COMPLETED", requestedBy: k === "b1" ? w.v.allow : w.u.admin } })).id,
      draftId: await letter("DRAFT"),
      sentId: await letter("SENT"),
    };
  };
  const missing = (): Target => ({ caseDebtorId: w.missing, debtorId: w.missing, addressId: w.missing, queryId: w.missing, answeredId: w.missing, draftId: w.missing, sentId: w.missing });

  /** Yazımın dokunabileceği her satır. */
  async function state() {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    const orderBy = { id: "asc" as const };
    return {
      research: await db.addressResearch.findMany({ where, orderBy }),
      queries: await db.uyapQuery.findMany({ where, orderBy }),
      letters: await db.institutionLetter.findMany({ where, orderBy }),
      addresses: await db.debtorAddress.findMany({ where: { debtor: where }, orderBy }),
      audits: await db.auditLog.findMany({ where, orderBy }),
    };
  }

  const CASE = "Dosya bulunamadı", QUERY = "Sorgu bulunamadı", LETTER = "Yazı bulunamadı", DEBTOR = "Borçlu bulunamadı";
  const FOUND = [{ fullAddress: "Sentetik Mahallesi 1. Sokak No 2", city: "Ankara" }];
  const COMMANDS: Command[] = [
    { name: "araştırmayı başlat", notFound: CASE, ok: 201, call: (a, t) => send("post", a, `research/${t.caseDebtorId}/start`) },
    { name: "araştırmayı tamamla", notFound: CASE, ok: 200, call: (a, t) => send("put", a, `research/${t.caseDebtorId}/complete`) },
    { name: "araştırmayı tükendi işaretle", notFound: CASE, ok: 200, call: (a, t) => send("put", a, `research/${t.caseDebtorId}/exhausted`) },
    { name: "UYAP sorgusu ekle", notFound: CASE, ok: 201, call: (a, t) => send("post", a, "uyap-query", { caseDebtorId: t.caseDebtorId, queryType: "SGK" }) },
    { name: "UYAP sorgu sonucunu yaz", notFound: QUERY, ok: 200, call: (a, t) => send("put", a, `uyap-query/${t.queryId}/response`, { status: "COMPLETED", addresses: FOUND }) },
    { name: "UYAP sorgusunun adreslerini işle", notFound: QUERY, ok: 201, call: (a, t) => send("post", a, `uyap-query/${t.answeredId}/process-addresses`, { addresses: FOUND }) },
    { name: "kurum yazısı ekle", notFound: CASE, ok: 201, call: (a, t) => send("post", a, "institution-letter", { caseDebtorId: t.caseDebtorId, institution: "SGK", letterType: "ADRES_SORGU" }) },
    { name: "kurum yazısını gönderildi işaretle", notFound: LETTER, ok: 200, call: (a, t) => send("put", a, `institution-letter/${t.draftId}/sent`, { sentMethod: "POSTA" }) },
    { name: "kurum yazısını yanıtlandı işaretle", notFound: LETTER, ok: 200, call: (a, t) => send("put", a, `institution-letter/${t.sentId}/responded`, { responseNotes: "Sentetik", addresses: FOUND }) },
    { name: "kurum yazısını yanıtsız işaretle", notFound: LETTER, ok: 200, call: (a, t) => send("put", a, `institution-letter/${t.sentId}/no-response`) },
    { name: "taslak kurum yazısını sil", notFound: LETTER, ok: 200, call: (a, t) => send("delete", a, `institution-letter/${t.draftId}`) },
    { name: "borçlunun güven skorlarını güncelle", notFound: DEBTOR, ok: 201, call: (a, t) => send("post", a, `confidence/debtor/${t.debtorId}/update-all`) },
  ];
  const ALL = COMMANDS.map((command) => [command.name, command] as const);
  const hidden = (message: string) => ({ statusCode: 404, message, error: "Not Found" });
  const copy = (actor: string, sourceAddressId: string, targetDebtorId: string) => send("post", actor, "cross-file/copy-address", { sourceAddressId, targetDebtorId });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, AddressDiscoveryModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "adres-yazim");
  });

  afterEach(() => flag.off());

  afterAll(async () => {
    flag.restore();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.institutionLetter.deleteMany({ where });
      await db.uyapQuery.deleteMany({ where });
      await db.addressResearch.deleteMany({ where });
      await db.caseDebtor.deleteMany({ where: { case: where } });
      await db.debtorAddress.deleteMany({ where: { debtor: where } });
      await db.debtor.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  describe("kapsam ayarı açık", () => {
    beforeEach(() => flag.on());

    it.each(ALL)("%s: dosyayı görmeyen kişi 404 alır; kapsam dışı = var olmayan = başka büronun kaydı; yazım 0", async (_name, command) => {
      const outside = await target("c6");
      const foreign = await target("b1");
      const before = await state();
      const leaks = [w.fileNo("c6"), w.suffix, outside.debtorId, outside.caseDebtorId, outside.queryId];
      for (const [actor, at] of [
        [w.u.nobody, outside],
        [w.u.admin, outside], // yönetici rolü tek başına dosya kapsamı vermez
        [w.u.resp, outside], // başka dosyanın sorumlusu
        [w.u.noView, outside], // görüntüleme izni kapalı dosya personeli
        [w.u.nobody, missing()],
        [w.u.allow, foreign], // büro geneli görünüm başka büroya geçmez
        [w.u.link, foreign], // başka büronun dosyasındaki yetim avukat satırı kapsam üretmez
        [w.v.allow, outside],
      ] as Array<[string, Target]>) {
        expectHiddenResponse(await command.call(actor, at), hidden(command.notFound), leaks);
      }
      expect(await state()).toEqual(before);
    });

    it.each(ALL)("%s: dosyayı gören ve büro geneli görünüm izni olan kişi işlemi yapar", async (_name, command) => {
      for (const [actor, k] of [[w.u.link, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const inside = await target(k);
        const before = await state();
        expect([command.name, (await command.call(actor, inside)).status]).toEqual([command.name, command.ok]);
        expect(await state()).not.toEqual(before);
      }
    });

    it.each(ALL)("%s: salt okuma rolü dosyayı görse de 403 alır; var olan = var olmayan; yazım 0", async (_name, command) => {
      const inside = await target("c4");
      const before = await state();
      const answers = [await command.call(w.u.viewer, inside), await command.call(w.u.viewer, missing())];
      expect(answers.map((res) => res.status)).toEqual([403, 403]);
      expect(answers[0].body).toEqual(answers[1].body);
      expect(await state()).toEqual(before);
    });

    it("dosya görünürlüğünün her dalı yazmada da okumayla aynıdır (sorumlu, oluşturan, avukat, personel, büro geneli)", async () => {
      for (const [branch, actor, visible] of w.visibility) {
        for (const k of ["c1", "c3", "c4", "c5", "c6"] as const) {
          const res = await COMMANDS[0].call(actor, await target(k));
          expect([branch, k, res.status]).toEqual([branch, k, visible.includes(k) ? 201 : 404]);
        }
      }
    });

    it("sorgu satırı başka büronun dosya borçlusunu gösteriyorsa adres o büroya yazılmaz (404)", async () => {
      const foreign = await target("b1");
      const queryId = (await db.uyapQuery.create({ data: { tenantId: w.tA, caseDebtorId: foreign.caseDebtorId, queryType: "GSM", queryCode: "AR", status: "COMPLETED", requestedBy: w.u.admin } })).id;
      const before = await state();
      const res = await send("post", w.u.allow, `uyap-query/${queryId}/process-addresses`, { addresses: FOUND });
      expectHiddenResponse(res, hidden(QUERY), [foreign.debtorId, foreign.caseDebtorId]);
      expect(await state()).toEqual(before);
    });

    it("adres kopyalama: kaynak borçlu görünen bir dosyada değilse 404 (var olmayan kaynakla aynı); yazım 0", async () => {
      const own = await target("c4");
      const outside = await target("c6");
      const foreign = await target("b1");
      const before = await state();
      for (const source of [outside.addressId, w.missing, foreign.addressId]) {
        expectHiddenResponse(await copy(w.u.link, source, own.debtorId), hidden("Kaynak adres bulunamadı"), [outside.debtorId, w.suffix]);
      }
      expect(await state()).toEqual(before);
    });

    it("adres kopyalama: hedef borçlu görünen bir dosyada değilse 404 (var olmayan hedefle aynı); yazım 0", async () => {
      const own = await target("c4");
      const outside = await target("c6");
      const foreign = await target("b1");
      const before = await state();
      for (const to of [outside.debtorId, w.missing, foreign.debtorId]) {
        expectHiddenResponse(await copy(w.u.link, own.addressId, to), hidden("Hedef borçlu bulunamadı"), [outside.debtorId, w.suffix]);
      }
      expect(await state()).toEqual(before);
    });

    it("adres kopyalama: iki borçlu da görünen dosyadaysa kopyalanır; salt okuma rolü 403", async () => {
      const [source, to] = [await target("c4"), await target("c4")];
      expect((await copy(w.u.viewer, source.addressId, to.debtorId)).status).toBe(403);
      const res = await copy(w.u.link, source.addressId, to.debtorId);
      expect([res.status, res.body.success]).toEqual([201, true]);
      expect(await db.debtorAddress.count({ where: { debtorId: to.debtorId, source: "CROSS_FILE" } })).toBe(1);
    });

    it("adres kopyalama: eksik ya da nesne biçimli kimlik süzgeç olarak yorumlanmaz; yazım 0", async () => {
      const own = await target("c4");
      const before = await state();
      const any = { contains: "" };
      for (const body of [{ targetDebtorId: own.debtorId }, { sourceAddressId: any, targetDebtorId: own.debtorId }, { sourceAddressId: own.addressId }, { sourceAddressId: own.addressId, targetDebtorId: any }]) {
        const res = await send("post", w.u.link, "cross-file/copy-address", body);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(res.body)).not.toContain(w.suffix);
      }
      expect(await state()).toEqual(before);
    });

    it("borçlu birden çok dosyadaysa görünen tek dosya yeter; görünen dosya yoksa 404", async () => {
      const both = await target("c6");
      await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: both.debtorId } });
      const path = `confidence/debtor/${both.debtorId}/update-all`;
      expect((await send("post", w.u.link, path)).status).toBe(201);
      expectHiddenResponse(await send("post", w.u.staff, path), hidden(DEBTOR), [both.debtorId]);
    });

    it("hiçbir dosyaya bağlı olmayan borçluda kapsam kanıtlanamaz: skor güncelleme ve kopyalama 404, yazım 0", async () => {
      const unlinked = await newDebtor(w.tA);
      const own = await target("c4");
      const before = await state();
      for (const actor of [w.u.link, w.u.allow]) {
        expectHiddenResponse(await send("post", actor, `confidence/debtor/${unlinked.debtorId}/update-all`), hidden(DEBTOR), [unlinked.debtorId]);
        expectHiddenResponse(await copy(actor, unlinked.addressId, own.debtorId), hidden("Kaynak adres bulunamadı"), [unlinked.debtorId]);
        expectHiddenResponse(await copy(actor, own.addressId, unlinked.debtorId), hidden("Hedef borçlu bulunamadı"), [unlinked.debtorId]);
      }
      expect(await state()).toEqual(before);
    });
  });

  describe("kapsam ayarı kapalı — bugünkü davranış", () => {
    it.each(ALL)("%s: dosyayla ilişkisi olmayan büro kullanıcısı işlemi yapar; başka büronun ve var olmayan kayıt 404", async (_name, command) => {
      flag.off();
      expect([command.name, (await command.call(w.u.nobody, await target("c6"))).status]).toEqual([command.name, command.ok]);
      const foreign = await target("b1");
      const before = await state();
      for (const at of [foreign, missing()]) expect([command.name, (await command.call(w.u.nobody, at)).status]).toEqual([command.name, 404]);
      expect(await state()).toEqual(before);
    });

    it("adres kopyalama: ilişkisiz büro kullanıcısı ve dosyasız borçlu için bugünkü gibi çalışır", async () => {
      flag.off();
      const source = await target("c6");
      const unlinked = await newDebtor(w.tA);
      const res = await copy(w.u.nobody, source.addressId, unlinked.debtorId);
      expect([res.status, res.body.success]).toEqual([201, true]);
      expect((await send("post", w.u.nobody, `confidence/debtor/${unlinked.debtorId}/update-all`)).status).toBe(201);
    });
  });
});
