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
 * Owner kararı 27.12.2026, soru 27, 57 ve 71 — kesin son gün yalnız çelişkisiz evraktan çıkar; çelişkide, terekede ve dayanağı doğrulanmamış
 * yolda sonuç kaydedilir, süre avukat incelemesine düşer. Evrak, kart, kayıtlı süre ve görev birlikte ölçülür. Gerçek HTTP + tek kullanımlık
 * PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service term safety (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06g — çelişkili ya da dayanağı belirsiz evrakta kesin son gün verilmez", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "termr06g");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });
  const http = () => request(app.getHttpServer());
  type World = Awaited<ReturnType<typeof createServiceDayWorld>>;
  const world = async (assigned = false, over: Parameters<typeof createServiceDayWorld>[3] = {}): Promise<World> => {
    const t = await createServiceDayWorld(db, app, w, over);
    if (assigned) await t.assignLawyer();
    return t;
  };
  const reason = "Mazbata yeniden incelendi; sentetik gerekçe";
  const evidence = "SENTETIK-BELGE-1";
  const LEFT = { pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-09-08", ilanDate: "2026-09-08", pttResultDate: "2026-09-14" };
  /** Sonuç kaydedildi, son gün hiçbir yerde yok, tek acil görev açık. */
  const expectReview = async (t: World, id: string, text: string | RegExp) => {
    await t.consume().catch((error) => { if (!/NonRetryable/.test((error as Error).name)) throw error; });
    const { serviceTerm } = await t.listed(id);
    expect(serviceTerm).toMatchObject({ status: "REVIEW", firstDay: null, lastDay: null, text: expect.stringMatching(text) });
    expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
    expect(await t.deadline(id)).toBeNull();
    expect((await t.tasks()).map((task) => [task.status, task.priority])).toEqual([["PENDING", "URGENT"]]);
  };

  describe("günlerin sırası bozuksa sonuç kaydedilir, son gün verilmez", () => {
    it.each<[string, Record<string, unknown>, object, RegExp]>([
      ["yapıştırma yılı yanlış", { sentAt: utcDay("2026-09-01") }, { ...LEFT, ilanDate: "2025-09-08" }, /gönderim günü 01\.09\.2026.*yapıştırma günü 08\.09\.2025/],
      ["muhtara bırakma gönderimden önce", { sentAt: utcDay("2026-09-08") }, { ...LEFT, muhtarlikDate: "2026-09-01" }, /muhtara bırakılma günü 01\.09\.2026/],
      ["gönderim günü yok, yapıştırma muhtara bırakmadan önce", {}, { ...LEFT, ilanDate: "2025-09-08" }, /muhtara bırakılma günü 08\.09\.2026.*yapıştırma günü 08\.09\.2025/],
      ["teslim gönderimden önce", { sentAt: utcDay("2026-09-01") }, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-01-05" }, /teslim günü 05\.01\.2026/],
    ])("%s", async (_ad, fields, body, text) => {
      const t = await world();
      const id = await t.send(fields);
      const response = await t.result(id, body);
      expect([response.status, response.body.serviceTerm]).toEqual([201, expect.objectContaining({ status: "REVIEW", lastDay: null })]);
      expect(response.body.message).toMatch(text);
      expect((await t.row(id)).pttResult).toBe((body as { pttResult: string }).pttResult);
      await expectReview(t, id, text);
    });

    it("aynı gün gönderilip tebliğ edilen evrakta çelişki yoktur; saat değil Türkiye takvimi günü karşılaştırılır", async () => {
      const t = await world();
      const id = await t.send({ sentAt: new Date("2026-09-08T20:30:00.000Z") });
      expect((await t.result(id, LEFT)).body.serviceTerm).toMatchObject({ status: "OK", lastDay: "2026-09-15" });
      await t.consume();
      expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
    });

    it("düzeltmede yıl hatası kayıtlı süreyi geri çeker; doğru gün yazılınca süre döner, görev kapanır", async () => {
      const t = await world();
      const id = await t.send({ sentAt: utcDay("2026-09-01") });
      await t.result(id, LEFT);
      await t.consume();
      expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
      expect((await t.correct(id, { ilanDate: "2025-09-08", reason })).body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
      await expectReview(t, id, /yapıştırma günü 08\.09\.2025/);
      expect((await t.correct(id, { ilanDate: "2026-09-08", reason })).body.serviceTerm).toMatchObject({ status: "OK", lastDay: "2026-09-15" });
      expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
      expect((await t.tasks()).map((task) => task.status)).toEqual(["COMPLETED"]);
    });

    it("yanlış olan gönderim günüyse aynı pencereden gerekçeyle düzeltilir ve inceleme kapanır", async () => {
      const t = await world();
      const id = await t.send({ sentAt: utcDay("2026-09-20") });
      await t.result(id, LEFT);
      await expectReview(t, id, /gönderim günü 20\.09\.2026/);
      expect((await t.correct(id, { sentDate: "2026-09-01" })).status).toBe(400);
      const res = await t.correct(id, { sentDate: "2026-09-01", reason });
      expect([res.status, res.body.serviceTerm]).toEqual([201, expect.objectContaining({ status: "OK", lastDay: "2026-09-15" })]);
      expect(isoDay((await t.row(id)).sentAt)).toBe("2026-09-01");
      expect((await t.listed(id)).serviceDateCorrections.at(-1)).toMatchObject({ reason, from: { gonderim: "2026-09-20" }, to: { gonderim: "2026-09-01" } });
      expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
      expect((await t.tasks()).map((task) => task.status)).toEqual(["COMPLETED"]);
    });

    it("TK 32 beyan günü ve elektronik ulaşma günü gönderimden önce olamaz", async () => {
      const t = await world(true);
      const id = await t.send({ sentAt: utcDay("2026-09-01") });
      await t.result(id, LEFT);
      expect((await t.correct(id, { irregular: true, declaredDate: "2026-08-31", reason })).body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
      await expectReview(t, id, /öğrenme günü 31\.08\.2026/);
      const u = await world(true);
      const uets = await u.send({ channel: "UETS", sentAt: utcDay("2026-09-01") });
      expect((await u.correct(uets, { deliveredDate: "2026-08-20", evidence, reason })).body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
      await expectReview(u, uets, /ulaştığı gün 20\.08\.2026/);
    });

    it("eski kayıt okunurken de denetlenir; gönderim günü sonradan değişince kayıtlı süre geri çekilir", async () => {
      const t = await world();
      const id = await t.send({ sentAt: utcDay("2026-09-01") });
      await t.result(id, LEFT);
      await t.consume();
      const res = await http().put(`/tebligat/${id}`).set("x-test-user-id", w.u.link).send({ sentAt: "2026-09-20" });
      expect(res.status).toBe(200);
      await expectReview(t, id, /gönderim günü 20\.09\.2026/);
    });
  });

  describe("önceki girişin yapıştırma günü başka rejimin sonucuna geçmez", () => {
    const again = { pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-09-10", pttResultDate: "2026-09-14", pttResultNote: "Mazbata yeniden okundu" };
    it.each<[string, object]>([
      ["iadeden sonra", { pttResult: "TASINMIS", pttResultDate: "2026-09-05", pttResultNote: "Yanlış okundu" }],
      ["TK 20'den sonra", { pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-09-02", pttResultNote: "TK 20 imiş" }],
    ])("%s yeniden sorulur; eski gün evrakta kalmaz, geçmişte kalır", async (_ad, between) => {
      const t = await world();
      const id = await t.send();
      await t.result(id, { ...LEFT, muhtarlikDate: "2026-09-01", ilanDate: "2026-09-01", pttResultDate: "2026-09-02" });
      expect((await t.result(id, between)).status).toBe(201);
      const { status, body } = await t.result(id, again);
      expect([status, body.reviewRequired]).toEqual([201, true]);
      expect(body.message).toContain("yapıştırıldığı gün girilmemiş");
      const row = await t.row(id);
      expect([row.ilanDate, row.tebligSayilmaDate, row.tk21Type]).toEqual([null, null, null]);
      expect(JSON.stringify((await t.listed(id)).serviceDateCorrections)).toContain('"yapistirma":"2026-09-01"');
      expect(await t.deadline(id)).toBeNull();
    });

    it("aynı rejimde boş bırakılan gün kalır", async () => {
      const t = await world();
      const id = await t.send();
      await t.result(id, LEFT);
      expect((await t.result(id, { ...LEFT, ilanDate: undefined })).status).toBe(201);
      expect(isoDay((await t.row(id)).ilanDate)).toBe("2026-09-08");
    });
  });

  describe("MERNİS adresinde almaktan imtina (TK 21/1; Yönetmelik m.31/1-b, m.32)", () => {
    it("iade değildir: yapıştırma günü tebliğ günüdür, TK 21/2 kararına bakılmaz", async () => {
      const t = await world();
      await db.debtorAddress.updateMany({ where: { debtorId: t.debtorId }, data: { tk21_2Eligibility: null } });
      const id = await t.send(t.toMernis);
      const { status, body } = await t.result(id, { ...LEFT, pttResult: "IMTINA" });
      expect([status, body.serviceTerm]).toEqual([201, expect.objectContaining({ status: "OK", serviceDay: "2026-09-08", lastDay: "2026-09-15" })]);
      expect(await t.row(id)).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_1", returnedAt: null });
      expect(await t.stored()).toMatchObject({ serviceStatus: "MUHTAR", deliveredAt: utcDay("2026-09-08") });
      expect((await t.occurrences(id)).at(-1)).toMatchObject({ serviceRegimeCode: "TK_21_1", serviceDateRole: "MUHTAR_DELIVERY" });
      await t.consume();
      expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
    });

    it("yapıştırma günü boşsa süre başlamaz; açıklama eksik günü söyler, TK 21/2 kararını istemez", async () => {
      const t = await world();
      const id = await t.send(t.toMernis);
      const { body } = await t.result(id, { ...LEFT, pttResult: "IMTINA", ilanDate: undefined });
      expect(body).toMatchObject({ reviewRequired: true, message: expect.stringContaining("yapıştırıldığı gün girilmemiş") });
      expect(body.message).not.toContain("21/2");
      expect((await t.listed(id)).tk21_2Review.text).not.toContain("21/2");
      expect(await t.row(id)).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: null, tebligSayilmaDate: null });
      expect((await t.stored()).serviceStatus).toBe("NOT_STARTED");
    });
  });

  describe("tereke evrakında son gün verilmez (İİK m.53, m.56; TMK m.606)", () => {
    const estate = async (metadata?: object) => {
      const t = await world(true);
      await db.debtor.update({ where: { id: t.debtorId }, data: { type: "ESTATE" } });
      return { t, id: await t.send(metadata ? { metadata } : {}) };
    };
    const oneHeir = { recipientDecision: { kind: "ESTATE", heirId: "h", recipientName: "Sentetik Mirasçı", reason, electronicNotPossibleReason: null, decidedById: "u", decidedAt: "2026-09-01T00:00:00.000Z" } };
    it.each<[string, object | undefined, string]>([["mirasçıya çıkan evrak", oneHeir, "NOT_STARTED"], ["muhatap kararı olmayan eski evrak", undefined, "DELIVERED"]])("%s: tebliğ günü görünür, son gün, kayıtlı süre yok", async (_ad, metadata, cardStatus) => {
      const { t, id } = await estate(metadata);
      const { status, body } = await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-10" });
      expect([status, body.serviceTerm]).toEqual([201, expect.objectContaining({ status: "REVIEW", serviceDay: "2026-07-10", lastDay: null })]);
      await t.consume();
      const { serviceTerm } = await t.listed(id);
      expect(serviceTerm.text).toContain("Tebliğ günü 10.07.2026");
      expect(serviceTerm.text).toContain("ölüm günü ve mirası ret süresi");
      expect(serviceTerm).toMatchObject({ status: "REVIEW", firstDay: null, lastDay: null });
      expect([await t.deadline(id), (await t.stored()).serviceStatus]).toEqual([null, cardStatus]);
      const card = (await t.card()).serviceTerm;
      if (metadata) expect(card).toMatchObject({ status: "REVIEW", serviceDay: null, lastDay: null, text: expect.stringContaining("yalnız muhatap mirasçı") });
      else expect(card).toMatchObject({ status: "REVIEW", serviceDay: "2026-07-10", lastDay: null });
      expect((await t.tasks()).map((task) => task.status)).toEqual(["PENDING"]);
      expect((await t.correct(id, { deliveredDate: "2026-07-13", reason })).body.serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: "2026-07-13", lastDay: null });
      expect(await t.deadline(id)).toBeNull();
    });
  });

  it("TK 21/2 kararı 'uygulanamaz' olunca kayıtlı süre geri çekilir ve görev açılır; karar dönünce süre yeniden yazılır", async () => {
    const t = await world(true);
    const id = await t.send(t.toMernis);
    const other = await t.send({ createdAt: utcDay("2026-01-01"), status: "IPTAL" });
    await t.result(id, LEFT);
    await t.consume();
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
    const decide = async (tk21_2Eligibility: string) => {
      const address = await db.debtorAddress.findFirstOrThrow({ where: { debtorId: t.debtorId, type: "MERNIS" } });
      const res = await http().put(`/addresses/${address.id}/eligibility`).set("x-test-user-id", w.u.link).send({ expectedUpdatedAt: address.updatedAt.toISOString(), basis: "Sentetik karar", tk21_2Eligibility });
      expect(res.status).toBe(200);
    };
    await decide("NOT_APPLICABLE");
    expect(await t.deadline(id)).toBeNull();
    const [task, ...rest] = await t.tasks();
    expect([rest, task.status, task.priority, task.dedupeKey]).toEqual([[], "PENDING", "URGENT", `TK21_2_REVIEW:${id}`]);
    expect(task.description).toContain("TK 21/2 uygulanamaz kararı kayıtlı");
    await t.consume(); // geciken olay geri çekilen süreyi canlandırmaz
    expect(await t.deadline(id)).toBeNull();
    await decide("APPLICABLE");
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
    expect((await t.tasks()).map((row) => row.status)).toEqual(["COMPLETED"]);
    expect(await t.deadlines(other)).toEqual([]);
  });

  it("borçlu türü terekeye çevrilince kayıtlı süre geri çekilir ve görev açılır; yanlış çevrim geri alınınca süre döner", async () => {
    const t = await world(true);
    const id = await t.send();
    await t.result(id, LEFT);
    await t.consume();
    const change = async (body: object) => expect((await http().put(`/debtors/${t.debtorId}`).set("x-test-user-id", w.u.link).send({ confirmSimilarNameUpdate: true, ...body })).status).toBe(200);
    await change({ type: "ESTATE", deceasedName: `Sentetik Muris ${id}`, deathDate: "2026-09-10", estateHeirs: [{ name: "Sentetik Mirasçı", address: "Sentetik Sk. 1" }] });
    expect(await t.deadline(id)).toBeNull();
    expect((await t.tasks()).map((task) => [task.status, task.priority])).toEqual([["PENDING", "URGENT"]]);
    await change({ type: "INDIVIDUAL", firstName: "Sentetik", lastName: `Borçlu ${id}` });
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
    expect((await t.tasks()).map((task) => task.status)).toEqual(["COMPLETED"]);
  });

  describe("89 ihbarnamesinin tebliği borçlunun kartına ve süresine karışmaz", () => {
    const BANK = { tebligatType: "HACIZ_IHBARNAMESI_89_1", recipientName: "Sentetik Banka" };
    const DELIVERED = (pttResultDate: string) => ({ pttResult: "TESLIM_EDILDI", pttResultDate });

    it("posta, elektronik ve düzeltme yollarında kart değişmez; borçlunun kendi geçmişi bozulmaz", async () => {
      const t = await world(true);
      const order = await t.send();
      await t.result(order, { pttResult: "TASINMIS", pttResultDate: "2026-07-08" });
      const before = await t.stored();
      expect(before.serviceStatus).toBe("RETURNED");
      const bank = await t.send(BANK);
      const { status, body } = await t.result(bank, DELIVERED("2026-07-15"));
      expect([status, body.message]).toEqual([201, expect.stringContaining("borçlu kartındaki tebliğ durumu değişmedi")]);
      expect((await t.correct(bank, { deliveredDate: "2026-07-16", reason })).status).toBe(201);
      const [uets, lost] = [await t.send({ ...BANK, channel: "UETS" }), await t.send({ ...BANK, channel: "UETS" })];
      expect((await t.correct(uets, { deliveredDate: "2026-07-16", evidence, reason })).status).toBe(201);
      expect((await t.correct(lost, { notDeliveredDate: "2026-07-16", evidence, reason })).status).toBe(201);
      expect(await t.stored()).toEqual(before);
      expect(await t.history()).toHaveLength(1);
      expect(await t.deadlines(bank)).toEqual([]);
      // Ödeme emri sonradan muhtara bırakılınca kartı kendi günüyle yazar; ihbarnamenin olgusu onun satırını üstlenmez.
      await t.result(order, { ...LEFT, pttResultNote: "Yeniden okundu" });
      await t.result(bank, { pttResult: "TASINMIS", pttResultDate: "2026-07-17", pttResultNote: "Yanlış satır" });
      expect(await t.stored()).toMatchObject({ serviceStatus: "MUHTAR", deliveredAt: utcDay("2026-09-08") });
    });

    it("kartta duran ihbarname günü ne süreyi başlatır ne de ödeme emriyle çelişkiyi kapatır", async () => {
      const t = await world(false, { card: { serviceStatus: "DELIVERED", deliveredAt: utcDay("2026-07-15") } });
      const bank = await t.send({ ...BANK, status: "TESLIM_EDILDI", pttResult: "TESLIM_EDILDI", deliveredAt: utcDay("2026-07-15") });
      expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: null, text: expect.stringContaining("hiçbir evraka dayanmıyor") });
      await t.send({ status: "TESLIM_EDILDI", pttResult: "TESLIM_EDILDI", deliveredAt: utcDay("2026-07-10") });
      const card = await t.card();
      expect(card.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null, text: expect.stringContaining("Borçlu kartında 15.07.2026, evrakta 10.07.2026") });
      expect(card.serviceDateConflict).toMatchObject({ cardDay: "2026-07-15", tebligatDay: "2026-07-10" });
      expect((await t.listed(bank)).serviceDateConflict).toBeUndefined();
    });
  });

  it("itiraz süresinin son günü 'itiraz için son gün' diye söylenir; itirazı olmayan takipte itiraz denmez", async () => {
    for (const [file, objection, text, last] of [
      [{}, true, "itiraz için kanuni son gün 15.09.2026", "2026-09-15"],
      [{ proceedingType: "CAMBIO" }, true, "itiraz için kanuni son gün 14.09.2026", "2026-09-14"],
      [{ proceedingType: "JUDGMENT_ENFORCEMENT", judgmentExecutionType: "MONEY_OR_SECURITY" }, false, ", kanuni son gün 15.09.2026", "2026-09-15"],
    ] as const) {
      const t = await world(false, { file });
      const id = await t.send();
      const { serviceTerm } = (await t.result(id, LEFT)).body;
      expect(serviceTerm).toMatchObject({ status: "OK", objection, lastDay: last, text: expect.stringContaining(text) });
      expect((await t.card()).serviceTerm.objection).toBe(objection);
    }
  });

  it("KEP: ulaşma günü kaydedilir, beş gün eklenmez; tebliğ günü ve süre avukat incelemesindedir", async () => {
    const t = await world(true);
    const id = await t.send({ channel: "KEP" });
    const res = await t.correct(id, { deliveredDate: "2026-09-07", evidence, reason });
    expect([res.status, res.body.serviceTerm]).toEqual([201, expect.objectContaining({ status: "REVIEW", serviceDay: null, lastDay: null })]);
    const row = await t.row(id);
    expect([row.status, isoDay(row.deliveredAt), row.tebligSayilmaDate]).toEqual(["TESLIM_EDILDI", "2026-09-07", null]);
    expect(await t.stored()).toMatchObject({ serviceStatus: "DELIVERED", deliveredAt: null });
    expect(await t.occurrences(id)).toEqual([expect.objectContaining({ occurrenceType: "ELECTRONIC_DELIVERY_RESULT", serviceRegimeCode: null, serviceDateRole: null, occurredOn: utcDay("2026-09-07") })]);
    await expectReview(t, id, /KEP adresine 07\.09\.2026/);
    // Muhatabın öğrenme beyanı varsa yol TK 32'dir; o gün KEP'e bağlı değildir.
    expect((await t.correct(id, { irregular: true, declaredDate: "2026-09-10", reason })).body.serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-10" });
  });

  it("görevli avukatı olmayan dosyada elektronik sonuç reddi ne yapılacağını söyler; avukat varken yalnız kimin yazacağını", async () => {
    const t = await world();
    const id = await t.send({ channel: "UETS" });
    const body = { deliveredDate: "2026-09-01", evidence, reason };
    const refused = await t.correct(id, body);
    expect([refused.status, refused.body.message]).toEqual([403, "Bu kararı yalnız dosyada görevli avukat kaydedebilir. Dosyada görevli avukat yok; önce dosyaya avukat atayın."]);
    await t.assignLawyer();
    expect((await t.correct(id, body, w.u.staff)).body.message).toBe("Bu kararı yalnız dosyada görevli avukat kaydedebilir.");
    expect((await t.correct(id, body)).status).toBe(201);
  });

  describe("ilanen tebliğ (TK 31, Yönetmelik m.52)", () => {
    it("son ilan günü esas alınır ve adıyla sorulur", async () => {
      const t = await world();
      const id = await t.send({ channel: "ILANEN" });
      expect((await t.correct(id, { pttResultDate: undefined })).body.message).toBe("Son ilan gününü yazın.");
      expect((await t.correct(id, { ilanDate: "2126-09-01" })).body.message).toContain("Son ilan günü ileri bir gün olamaz");
    });

    it("merciin belirlediği uzun süre kararıyla yazılır; evrak, kart, olgu ve kayıtlı süre aynı günü taşır", async () => {
      const t = await world();
      const id = await t.send({ channel: "ILANEN" });
      const res = await t.correct(id, { ilanDate: "2026-09-01", publicationDays: 15, evidence });
      expect([res.status, res.body.serviceTerm]).toEqual([201, expect.objectContaining({ status: "OK", serviceDay: "2026-09-16", lastDay: "2026-09-23" })]);
      expect(isoDay((await t.row(id)).tebligSayilmaDate)).toBe("2026-09-16");
      expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-16");
      expect((await t.occurrences(id)).at(-1)).toMatchObject({ serviceRegimeCode: "PUBLICATION", occurredOn: utcDay("2026-09-01"), evidenceReference: evidence });
      await t.consume();
      expect((await t.deadlines(id)).map((row) => [isoDay(row.legalServiceDate), isoDay(row.dueDate), row.calculationRule, row.status])).toEqual([["2026-09-16", "2026-09-23", "PUBLICATION_PLUS_15_DAYS", "ACTIVE"]]);
      expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-16" });
      // Süre evrakta kalır; yalnız ilan günü düzeltilince de uygulanır, 7 yazılınca kanundaki süreye döner.
      expect((await t.correct(id, { ilanDate: "2026-09-02", reason })).body.serviceTerm.serviceDay).toBe("2026-09-17");
      expect((await t.correct(id, { publicationDays: 7, reason })).body.serviceTerm.serviceDay).toBe("2026-09-09");
      expect((await t.listed(id)).serviceDateCorrections.at(-1)).toMatchObject({ from: { ilanSuresi: "15" }, to: {} });
      expect(isoDay((await t.deadline(id))?.legalServiceDate)).toBe("2026-09-09");
    });

    it.each<[string, object, string]>([
      ["yediden az", { publicationDays: 6 }, ""], ["on beşten çok", { publicationDays: 16 }, ""], ["kesirli", { publicationDays: 8.5 }, ""],
      ["kararı yazılmamış", { publicationDays: 10 }, "kararı yazın"],
    ])("%s süre kabul edilmez, hiçbir şey yazılmaz", async (_ad, body, text) => {
      const t = await world();
      const id = await t.send({ channel: "ILANEN" });
      const res = await t.correct(id, { ilanDate: "2026-09-01", ...(text ? {} : { evidence }), ...body });
      expect([res.status, JSON.stringify(res.body.message)]).toEqual([400, expect.stringContaining(text)]);
      expect((await t.row(id)).status).toBe("GONDERILDI");
      const post = await world();
      const letter = await post.send();
      await post.result(letter, LEFT);
      expect((await post.correct(letter, { publicationDays: 10, evidence, reason })).status).toBe(400);
    });
  });
});
