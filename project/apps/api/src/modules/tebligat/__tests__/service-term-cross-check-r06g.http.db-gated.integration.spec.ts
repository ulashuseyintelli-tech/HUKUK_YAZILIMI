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
import { WorkflowEngine } from "../../automation/workflow-engine.service";
import { RecipeService } from "../../icrabot/recipe.service";
import { LegalPeriodCalculationService } from "../../legal-deadline/legal-period-calculation.service";
import { TebligatModule } from "../tebligat.module";

/**
 * Owner kararı 27.12.2026, soru 27, 57 ve 71 — kesin son gün yalnız çelişkisiz evraktan çıkar; çelişkide, terekede ve dayanağı doğrulanmamış
 * yolda sonuç kaydedilir, süre avukat incelemesine düşer. Evrak, kart, kayıtlı süre ve görev birlikte ölçülür. Gerçek HTTP + tek kullanımlık
 * PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service term cross-check (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06g — tebliğ günü ve süre: bağımsız doğrulama", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "dogr06g");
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


  it("posta sonucu günü yapıştırmadan önce (TK 21/1, 21/2, TK 20)", async () => {
    for (const mernis of [false, true]) {
      const t = await world();
      const id = await t.send(mernis ? t.toMernis : {});
      const { body } = await t.result(id, { ...LEFT, ilanDate: "2026-11-08" });
      expect(body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
      await expectReview(t, id, /08\.11\.2026/);
    }
    const t = await world();
    const id = await t.send();
    const { body } = await t.result(id, { pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-11-02", muhtarlikDate: "2026-09-01", pttResultDate: "2026-09-04" });
    expect(body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
  });
  it("dijital ikiz çelişkili günü tebliğ tarihi diye vermez", async () => {
    const t = await world();
    const id = await t.send({ sentAt: utcDay("2026-09-01") });
    await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-01-05" });
    const twin = await new RecipeService(db as never).buildDigitalTwin(t.caseId, w.tA);
    expect((twin.evidence as unknown as { tebligTarihi?: Date }).tebligTarihi).toBeUndefined();
  });
  it("yalnız bankaya tebliğ edilen 89 ihbarnamesi dosyanın işlem gününü belirlemez (LEGAL_TIME_CUTOVER)", async () => {
    process.env.LEGAL_TIME_CUTOVER = "true";
    try {
      const t = await world();
      const bank = await t.send({ tebligatType: "HACIZ_IHBARNAMESI_89_1", recipientName: "Sentetik Banka" });
      await t.result(bank, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-15" });
      const engine = new WorkflowEngine(db as never, {} as never, {} as never, undefined, app.get(LegalPeriodCalculationService, { strict: false }));
      expect(await engine.calculateNextActionTime(t.caseId, w.tA)).toBeNull();
    } finally { delete process.env.LEGAL_TIME_CUTOVER; }
  });
  it("TK 21/2'den imtinaya (21/1) geçişte eski yapıştırma günü geçmez", async () => {
    const t = await world();
    const id = await t.send(t.toMernis);
    await t.result(id, LEFT);
    const { status, body } = await t.result(id, { pttResult: "IMTINA", muhtarlikDate: "2026-09-10", pttResultDate: "2026-09-14", pttResultNote: "Mazbata yeniden okundu" });
    expect([status, body.reviewRequired]).toEqual([201, true]);
    expect((await t.row(id)).ilanDate).toBeNull();
    expect(await t.deadline(id)).toBeNull();
    await t.result(id, { ...LEFT, pttResult: "IMTINA" });
    await t.consume();
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-15");
  });
  it("ilan süresi: usulsüz işareti konup kalkınca korunur; kararsız kısaltma reddedilir; terekede son gün yok", async () => {
    const t = await world();
    const id = await t.send({ channel: "ILANEN" });
    await t.correct(id, { ilanDate: "2026-09-01", publicationDays: 15, evidence });
    expect((await t.correct(id, { irregular: true, reason })).body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
    expect(await t.deadline(id)).toBeNull();
    expect((await t.correct(id, { irregular: false, reason })).body.serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-16" });
    expect(isoDay((await t.deadline(id))?.legalServiceDate)).toBe("2026-09-16");
    expect((await t.correct(id, { publicationDays: 10, reason })).status).toBe(400);
    expect((await t.correct(id, { publicationDays: 10, reason, evidence: "K2" })).body.serviceTerm.serviceDay).toBe("2026-09-11");
    expect((await t.occurrences(id)).at(-1)?.evidenceReference).toBe("K2");
    await db.debtor.update({ where: { id: t.debtorId }, data: { type: "ESTATE" } });
    expect((await t.listed(id)).serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: "2026-09-11", lastDay: null });
  });
  it("gönderim günü PUT ile düzelince evrak, kart, süre ve görev birlikte döner", async () => {
    const t = await world();
    const id = await t.send({ sentAt: utcDay("2026-09-20") });
    await t.result(id, LEFT);
    const put = await http().put(`/tebligat/${id}`).set("x-test-user-id", w.u.link).send({ sentAt: "2026-09-01" });
    expect(put.status).toBe(200);
    expect((await t.listed(id)).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-08" });
    expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
    expect((await t.tasks()).map((x) => [x.status, /borçlu kartında yazılı değil/.test(x.description ?? "")])).toEqual([["PENDING", true]]);
    const fix = await t.correct(id, { ilanDate: "2026-09-08", reason });
    expect([fix.status, fix.body.serviceTerm?.status]).toEqual([201, "OK"]);
    expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-08" });
    expect((await t.tasks()).map((x) => x.status)).toEqual(["COMPLETED"]);
  });
  it("düzeltmeyle çelişki giderilince kart da güne döner", async () => {
    const t = await world();
    const id = await t.send({ sentAt: utcDay("2026-09-20") });
    await t.result(id, LEFT);
    await t.correct(id, { sentDate: "2026-09-01", reason });
    expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-08" });
  });
  it("KEP: ulaşmadı, sonra ulaştı; düzeltme ve büro dışı kişi", async () => {
    const t = await world(true);
    const id = await t.send({ channel: "KEP", sentAt: utcDay("2026-09-05") });
    expect((await t.correct(id, { notDeliveredDate: "2026-09-06", evidence, reason })).status).toBe(201);
    expect((await t.correct(id, { deliveredDate: "2026-09-01", evidence, reason })).body.serviceTerm.text).toMatch(/gönderim günü 05\.09\.2026/);
    const r = await t.correct(id, { deliveredDate: "2026-09-07", evidence, reason });
    expect([r.status, r.body.serviceTerm.text]).toEqual([201, expect.stringContaining("KEP adresine 07.09.2026")]);
    expect((await t.correct(id, { irregular: true, reason })).body.serviceTerm).toMatchObject({ status: "REVIEW" });
    await t.consume();
    expect(await t.deadline(id)).toBeNull();
  });
  it("kıymet takdirinin kartı ilerletmesi ödeme emrinin süresini bozmaz; 89 ihbarnamesinin aynı günü çelişkiyi kapatmaz", async () => {
    for (const [tebligatType, status] of [["KIYMET_TAKDIRI", "OK"], ["HACIZ_IHBARNAMESI_89_1", "REVIEW"]]) {
      const t = await world();
      await t.result(await t.send(), { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-09-04" });
      const later = await t.send({ tebligatType });
      await t.result(later, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-10-05" });
      if (status === "REVIEW") await db.caseDebtor.update({ where: { id: (await t.stored()).id }, data: { deliveredAt: utcDay("2026-10-05") } });
      expect([tebligatType, (await t.card()).serviceTerm.status]).toEqual([tebligatType, status]);
    }
  });
  it("borçlu türü ile tebliğ günü aynı anda değişse de kayıtlı süre ve görev ekranla aynı kalır", async () => {
    for (let turn = 0; turn < 4; turn++) {
      const t = await world();
      const id = await t.send();
      await t.result(id, LEFT);
      await t.consume();
      expect(await t.deadline(id)).not.toBeNull();
      const estate = { confirmSimilarNameUpdate: true, type: "ESTATE", deceasedName: `Sentetik Muris ${id}`, deathDate: "2026-09-10", estateHeirs: [{ name: "Sentetik Mirasçı", address: "Sentetik Sk. 1" }] };
      const answers = await Promise.all([http().put(`/debtors/${t.debtorId}`).set("x-test-user-id", w.u.link).send(estate), t.correct(id, { ilanDate: "2026-09-09", reason })]);
      expect(answers[0].status).toBe(200);
      expect([201, 409]).toContain(answers[1].status); // düzeltme beklerken borçlu türü değiştiyse eski dayanakla yazılmaz
      expect((await t.listed(id)).serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: answers[1].status === 201 ? "2026-09-09" : "2026-09-08", lastDay: null });
      expect(await t.deadline(id)).toBeNull();
      expect((await t.tasks()).map((task) => task.status)).toEqual(["PENDING"]);
    }
  });
});
