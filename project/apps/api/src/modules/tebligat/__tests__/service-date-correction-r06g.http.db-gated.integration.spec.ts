// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { createServiceDayWorld, isoDay, utcDay } from "../../../../test/service-day-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { TebligatModule } from "../tebligat.module";

/**
 * Owner kararı 27.12.2026, soru 71 — tebliğ tarihi evrakta, gerekçeyle düzeltilir; eski gün geçmişte kalır, borçlu kartı, geri sayım, görev ve
 * kayıtlı süre aynı işlemde evrakı izler. Karttan elle tarih yazılmaz. Gerçek HTTP + tek kullanımlık PostgreSQL.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service date correction (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06g — evrakta tebliğ tarihi düzeltmesi (soru 71)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "tebc06g");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });
  const world = (over = {}) => createServiceDayWorld(db, app, w, over);
  type W = Awaited<ReturnType<typeof world>>;
  const NOW = "Hesaplanamadı, mazbatayı hemen inceleyin.";
  const reason = "Mazbatada 14.12 yazıyor";
  /** Posta memurunun 15.12.2026 gününe yazdığı teslim; süresi işlenmiş. */
  const delivered = async (t: W, day = "2026-12-15") => {
    const id = await t.send();
    expect((await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: day })).status).toBe(201);
    await t.consume();
    return id;
  };
  const audits = (id: string) => db.auditLog.findMany({ where: { tenantId: w.tA, entityId: id, action: "TEBLIGAT_SERVICE_DATE_CORRECTED" } });

  it("15.12 → 14.12: evrak, kart, geri sayım ve kayıtlı süre birlikte değişir, eski gün ve gerekçe geçmişte kalır", async () => {
    const t = await world();
    const id = await delivered(t);
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-12-22");
    const { status, body } = await t.correct(id, { deliveredDate: "2026-12-14", reason });
    expect([status, body.message]).toEqual([201, expect.stringContaining("Tebliğ günü 14.12.2026, ilk hesap günü 15.12.2026, itiraz için kanuni son gün 21.12.2026.")]);
    expect(body).toMatchObject({ cardFollowed: true, serviceTerm: { status: "OK", serviceDay: "2026-12-14", lastDay: "2026-12-21" } });
    expect(isoDay((await t.row(id)).deliveredAt)).toBe("2026-12-14");
    expect(await t.stored()).toMatchObject({ serviceStatus: "DELIVERED", deliveredAt: utcDay("2026-12-14") });
    expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-12-14", lastDay: "2026-12-21" });
    expect((await t.debtorRow()).serviceDateConflict).toBeUndefined();
    // Süre aynı işlemde yenilenir; olay kuyruğu beklenmez ve sonradan işleyince değişmez.
    expect((await t.deadlines(id)).map((row) => [row.status, isoDay(row.dueDate)])).toEqual([["SUPERSEDED", "2026-12-22"], ["ACTIVE", "2026-12-21"]]);
    await t.consume();
    expect(await t.deadlines(id)).toHaveLength(2);
    expect((await t.occurrences(id)).map((o) => [o.status, isoDay(o.occurredOn)])).toEqual([["SUPERSEDED", "2026-12-15"], ["ACTIVE", "2026-12-14"]]);
    const listed = await t.listed(id);
    expect(listed.serviceDateCorrections).toEqual([expect.objectContaining({ reason, by: w.u.link, from: expect.objectContaining({ teblig: "2026-12-15" }), to: expect.objectContaining({ teblig: "2026-12-14" }) })]);
    expect((await t.history()).map((row) => [row.toStatus, isoDay(row.actionDate)])).toEqual([["DELIVERED", "2026-12-15"], ["DELIVERED", "2026-12-14"]]);
    expect((await t.history())[1].note).toContain("15.12.2026");
    expect(await audits(id)).toEqual([expect.objectContaining({ userId: w.u.link, oldValues: expect.objectContaining({ teblig: "2026-12-15" }), newValues: expect.objectContaining({ teblig: "2026-12-14" }) })]);
  });

  it("gerekçesiz, değişiklik içermeyen, ileri tarihli ve rejime uymayan düzeltme reddedilir; hiçbir kayıt değişmez", async () => {
    const t = await world();
    const id = await delivered(t);
    const before = [await t.row(id), await t.stored(), await t.deadlines(id)];
    for (const [body, text] of [
      [{ deliveredDate: "2026-12-14" }, "gerekçe"],
      [{ deliveredDate: "2026-12-14", reason: "   " }, "gerekçe"],
      [{ deliveredDate: "2026-12-15", reason }, "aynı"],
      [{ deliveredDate: "2099-01-01", reason }, "ileri bir gün"],
      [{ ilanDate: "2026-12-14", reason }, "yapıştırma"],
      [{ declaredDate: "2026-12-14", reason }, "usulsüz"],
    ] as const) {
      const res = await t.correct(id, body);
      expect([body, res.status, res.body.message]).toEqual([body, 400, expect.stringMatching(new RegExp(text, "i"))]);
    }
    expect([await t.row(id), await t.stored(), await t.deadlines(id)]).toEqual(before);
    expect(await audits(id)).toEqual([]);
  });

  it("tüzel kişiye eskiden yazılmış TK 21/2 sonucunun tarihi düzeltilmez, süresi gösterilmez; kayıt değişmez (soru 25)", async () => {
    const t = await world({ card: { serviceStatus: "MUHTAR", deliveredAt: utcDay("2026-09-08") } });
    await db.debtor.update({ where: { id: t.debtorId }, data: { type: "COMPANY" } });
    const days = { ilanDate: utcDay("2026-09-08"), muhtarlikDate: utcDay("2026-09-08"), tebligSayilmaDate: utcDay("2026-09-08") };
    const id = await t.send({ ...t.toMernis, status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_2", ...days });
    const before = [await t.row(id), await t.stored()];
    const res = await t.correct(id, { ilanDate: "2026-09-07", reason });
    expect([res.status, res.body.message]).toEqual([409, expect.stringContaining("tüzel kişisine TK 21/2 uygulanmaz")]);
    expect([await t.row(id), await t.stored()]).toEqual(before);
    expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: null, lastDay: null });
  });

  it("TK 21/1: yapıştırma günü düzeltilince süre yenilenir; muhtar ve posta sonucu günü olduğu gibi kalır", async () => {
    const t = await world();
    const id = await t.send();
    await t.result(id, { pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-09-07", ilanDate: "2026-09-08", pttResultDate: "2026-09-14" });
    await t.consume();
    const { body } = await t.correct(id, { ilanDate: "2026-09-09", reason });
    expect(body.serviceTerm).toMatchObject({ serviceDay: "2026-09-09", firstDay: "2026-09-10", lastDay: "2026-09-16" });
    const row = await t.row(id);
    expect([row.muhtarlikDate, row.ilanDate, row.pttResultDate, row.tebligSayilmaDate].map(isoDay)).toEqual(["2026-09-07", "2026-09-09", "2026-09-14", "2026-09-09"]);
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-16");
    // Yalnız muhtar günü düzeltilir: tebliğ günü ve süre değişmez, değişiklik yine geçmişe yazılır.
    expect((await t.correct(id, { muhtarlikDate: "2026-09-08", reason })).body.serviceTerm).toMatchObject({ serviceDay: "2026-09-09" });
    expect((await t.listed(id)).serviceDateCorrections).toHaveLength(2);
    expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-09");
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-16");
    // "Aynı gün" yalnız açık işaretle.
    expect((await t.correct(id, { noticeSameDay: true, reason })).body.serviceTerm).toMatchObject({ serviceDay: "2026-09-08" });
  });

  it("TK 20: tamamlanma biçimi ve günü birlikte düzeltilir", async () => {
    const t = await world();
    const id = await t.send();
    await t.result(id, { pttResult: "ADRES_KAPALI", tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-09-01" });
    await t.consume();
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-23");
    expect((await t.correct(id, { tk20CompletionMode: "DELIVERED_TO_AUTHORIZED_PERSON", tk20CompletionDate: "2026-09-02", reason })).status).toBe(400); // teslim alanın sıfatı yok
    const { body } = await t.correct(id, { tk20CompletionMode: "DELIVERED_TO_AUTHORIZED_PERSON", substituteRecipientBasis: "ARTICLE_16", tk20CompletionDate: "2026-09-02", reason });
    expect(body.serviceTerm).toMatchObject({ serviceDay: "2026-09-02", lastDay: "2026-09-09" });
    expect((await t.occurrences(id)).pop()).toMatchObject({ serviceRegimeCode: "TK_20_TEMPORARY_ABSENCE", serviceCompletionMode: "DELIVERED_TO_AUTHORIZED_PERSON", substituteRecipientBasis: "ARTICLE_16" });
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-09");
  });

  it("TK 32: usulsüz tebliğde beyan edilen gün esas alınır; beyan yoksa süre başlamaz, kart boşalır, görev açılır; işaret kaldırılınca eski gün döner", async () => {
    const t = await world();
    const id = await delivered(t, "2026-09-01");
    const undeclared = await t.correct(id, { irregular: true, reason: "Başkasına teslim edilmiş" });
    expect(undeclared.body.message).toContain(NOW);
    expect(undeclared.body.serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: null, lastDay: null });
    expect(await t.stored()).toMatchObject({ serviceStatus: "DELIVERED", deliveredAt: null });
    expect(await t.deadline(id)).toBeNull();
    await t.consume();
    expect(await t.deadline(id)).toBeNull();
    expect((await t.tasks()).map((task) => [task.status, task.priority])).toEqual([["PENDING", "URGENT"]]);
    expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", text: expect.stringContaining("beyan ettiği") });

    const declared = await t.correct(id, { irregular: true, declaredDate: "2026-09-10", reason: "Borçlu dilekçesinde bildirdi" });
    expect(declared.body.serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-10", lastDay: "2026-09-17" });
    expect([isoDay((await t.stored()).deliveredAt), isoDay((await t.deadline(id))?.dueDate)]).toEqual(["2026-09-10", "2026-09-17"]);
    expect((await t.tasks()).map((task) => task.status)).toEqual(["COMPLETED"]);

    expect((await t.correct(id, { irregular: false, reason: "Tebliğ usulüne uygunmuş" })).body.serviceTerm).toMatchObject({ serviceDay: "2026-09-01", lastDay: "2026-09-08" });
    expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-01");
  });

  it("elektronik tebligat: ulaşma günü evrakta girilir, sonra düzeltilir; tebliğ günü beşinci günün sonudur", async () => {
    const t = await world();
    await t.assignLawyer();
    const evidence = "UETS teslim kaydı SENTETIK-1"; // elektronik sonuç belge ve gerekçeyle yazılır (soru 26/A)
    const id = await t.send({ channel: "UETS" });
    const first = await t.correct(id, { deliveredDate: "2026-09-01", evidence, reason });
    expect([first.status, first.body.serviceTerm]).toEqual([201, expect.objectContaining({ serviceDay: "2026-09-06", firstDay: "2026-09-07", lastDay: "2026-09-14", holidayNote: expect.stringContaining("resmî tatile")  })]);
    expect(await t.row(id)).toMatchObject({ status: "TESLIM_EDILDI", deliveredAt: utcDay("2026-09-01") });
    expect(await t.stored()).toMatchObject({ serviceStatus: "DELIVERED", deliveredAt: utcDay("2026-09-06") });
    expect((await t.correct(id, { deliveredDate: "2026-09-02", evidence })).status).toBe(400);
    expect((await t.correct(id, { deliveredDate: "2026-09-02", evidence, reason })).body.serviceTerm).toMatchObject({ serviceDay: "2026-09-07" });
    expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-07");
  });

  it("ilanen tebligat: ilan günü evrakta girilir; posta tebligatında sonuç girilmeden gün yazılmaz", async () => {
    const t = await world();
    const id = await t.send({ channel: "ILANEN" });
    expect((await t.correct(id, { ilanDate: "2026-09-01" })).body.serviceTerm).toMatchObject({ serviceDay: "2026-09-08" });
    expect(await t.row(id)).toMatchObject({ status: "TEBLIG_EDILMIS_SAYILDI" });
    const post = await t.send();
    const res = await t.correct(post, { deliveredDate: "2026-09-01", reason });
    expect([res.status, res.body.message]).toEqual([409, expect.stringContaining("posta sonucu")]);
  });

  it("karttaki gün başka evraka aitse o kart değişmez ve söylenir; farklı günler avukat incelemesidir", async () => {
    const t = await world();
    const first = await delivered(t, "2026-09-01");
    const second = await delivered(t, "2026-09-10");
    const { body } = await t.correct(first, { deliveredDate: "2026-09-02", reason });
    expect(body).toMatchObject({ cardFollowed: false, message: expect.stringContaining("Borçlu kartındaki tebliğ günü (10.09.2026) başka bir evraka ait; değişmedi.") });
    expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-10");
    expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
    expect([isoDay((await t.deadline(first))?.dueDate), isoDay((await t.deadline(second))?.dueDate)]).toEqual(["2026-09-09", "2026-09-17"]);
    // Karta yazmayan düzeltme öteki evrakın geçmiş satırını sahiplenmez: ikincisi geri alınınca kart onu bırakır.
    await t.result(second, { pttResult: "TASINMIS", pttResultDate: "2026-09-11", pttResultNote: "Sentetik gerekçe" });
    expect(isoDay((await t.stored()).deliveredAt)).not.toBe("2026-09-10");
  });

  it("ödeme emrinden sonra tebliğ edilen başka evrak kartın gününü değiştirse de ödeme emrinin süresi kendi gününden okunur", async () => {
    const t = await world();
    await delivered(t, "2026-09-01");
    const other = await t.send({ tebligatType: "KIYMET_TAKDIRI" });
    await t.result(other, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-11-02" });
    expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-01", lastDay: "2026-09-08" });
  });

  it("eski kayıt: kart evraktan farklıysa evraktaki gün onaylanınca kart ona alınır", async () => {
    const t = await world();
    const id = await delivered(t);
    await db.caseDebtor.update({ where: { id: t.caseDebtorId }, data: { deliveredAt: utcDay("2026-12-14") } });
    const { body } = await t.correct(id, { deliveredDate: "2026-12-15", reason: "Mazbata incelendi, evraktaki gün doğru" });
    expect(body).toMatchObject({ cardFollowed: true, serviceTerm: { status: "OK", lastDay: "2026-12-22" } });
    expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-12-15" });
  });

  it("aynı anda gelen iki düzeltmeden yalnız biri yazılır", async () => {
    const t = await world();
    const id = await delivered(t);
    const results = await Promise.all(["2026-12-14", "2026-12-11"].map((deliveredDate) => t.correct(id, { deliveredDate, reason })));
    const statuses = results.map((res) => res.status).sort();
    expect([[201, 409], [201, 201]]).toContainEqual(statuses); // sıraya girmiş olabilir; ikisi de yazdıysa geçmişte ikisi de vardır
    expect((await t.listed(id)).serviceDateCorrections).toHaveLength(statuses.filter((status) => status === 201).length);
    expect(isoDay((await t.row(id)).deliveredAt)).toBe(isoDay((await t.stored()).deliveredAt));
    expect((await t.deadlines(id)).filter((row) => row.status === "ACTIVE").map((row) => isoDay(row.legalServiceDate))).toEqual([isoDay((await t.row(id)).deliveredAt)]);
  });

  it("dosyayı görmeyen kullanıcı var olmayan evrakla aynı yanıtı alır; izleyici yazamaz", async () => {
    const t = await world();
    const id = await delivered(t);
    flag.on();
    try {
      const missing = await t.correct("yok", { deliveredDate: "2026-12-14", reason }, w.u.nobody);
      const unseen = await t.correct(id, { deliveredDate: "2026-12-14", reason }, w.u.nobody);
      expect([missing.status, unseen.status, unseen.body.message]).toEqual([404, 404, missing.body.message]);
    } finally {
      flag.off();
    }
    expect((await t.correct(id, { deliveredDate: "2026-12-14", reason }, w.u.viewer)).status).toBe(403);
    expect(isoDay((await t.row(id)).deliveredAt)).toBe("2026-12-15");
  });

  describe("karttan elle tarih yazma yolu (soru 71)", () => {
    it.each([
      ["teslim", { status: "DELIVERED", deliveredAt: "2026-12-14" }],
      ["muhtar", { status: "MUHTAR", deliveredAt: "2026-12-14" }],
      ["tarihsiz teslim", { status: "DELIVERED" }],
    ])("%s kartta yazılmaz, evraka yönlendirilir", async (_name, body) => {
      const undelivered = await world();
      await undelivered.send();
      expect((await http(undelivered, body)).status).toBe(409);
      const t = await world();
      const id = await delivered(t);
      const res = await http(t, { ...body, deliveredAt: "2026-12-14" });
      expect([res.status, res.body.code ?? res.body.error, res.body.message]).toEqual([409, expect.anything(), expect.stringContaining('"Tebliğ tarihini düzelt"')]);
      expect([isoDay((await t.stored()).deliveredAt), isoDay((await t.row(id)).deliveredAt)]).toEqual(["2026-12-15", "2026-12-15"]);
    });

    it("geçersiz iade nedeni ve günsüz iade anlaşılır iletiyle reddedilir; geçerli iade yazılır", async () => {
      const t = await world();
      const bad = await http(t, { status: "RETURNED", returnedAt: "2026-09-01", returnReason: "UYDURMA" });
      expect([bad.status, bad.body.message]).toEqual([400, "İade nedeni geçerli değil. Listedeki nedenlerden birini seçin."]);
      const undated = await http(t, { status: "RETURNED", returnReason: "MOVED" });
      expect([undated.status, undated.body.message]).toEqual([400, expect.stringMatching(/iade/i)]);
      expect((await http(t, { status: "RETURNED", returnedAt: "2026-09-01", returnReason: "MOVED" })).status).toBe(200);
    });
  });
  const http = (t: W, body: object) =>
    request(app.getHttpServer()).put(`${t.cardPath}/service`).set("x-test-user-id", w.u.link).send({ directEntry: true, ...body });
});
