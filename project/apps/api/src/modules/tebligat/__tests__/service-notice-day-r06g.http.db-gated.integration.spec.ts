// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, createScopeWorld, scopeFlag, ScopeWorld } from "../../../../test/p3-scope-world";
import { createServiceDayWorld, isoDay, utcDay } from "../../../../test/service-day-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { TebligatModule } from "../tebligat.module";

/**
 * Owner kararı 27.12.2026, soru 57 ve 27 — muhtara bırakma, kapıya yapıştırma, posta sonucu ve hukuki tebliğ günü ayrı tutulur; biri
 * ötekinden türetilmez, eksikse süre başlamaz. Gerçek HTTP + tek kullanımlık PostgreSQL; olgu kayıtları silinemediği için adlar tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service notice day (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06g — kapıya yapıştırma günü ve sonuç tarihleri", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "tebr06g");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });
  const world = (over = {}) => createServiceDayWorld(db, app, w, over);
  const LEFT = { pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: "2026-09-07", ilanDate: "2026-09-08", pttResultDate: "2026-09-14" };
  const NOW = "Hesaplanamadı, mazbatayı hemen inceleyin.";

  describe("soru 57 — TK 21/1 ve 21/2", () => {
    it.each([["TK 21/1, bilinen adres", false, "TK_21_1"], ["TK 21/2, MERNİS adresi", true, "TK_21_2"]])(
      "%s: muhtara 07.09, kapıya 08.09, posta sonucu 14.09 → son gün 15.09",
      async (_name, mernis, regime) => {
        const t = await world();
        const id = await t.send(mernis ? t.toMernis : {});
        const response = await t.result(id, LEFT);
        expect(response.status).toBe(201);
        expect(response.body.message).toContain("Tebliğ günü 08.09.2026, ilk hesap günü 09.09.2026, itiraz için kanuni son gün 15.09.2026.");
        const row = await t.row(id);
        expect([row.tk21Type, ...[row.muhtarlikDate, row.ilanDate, row.pttResultDate, row.tebligSayilmaDate].map(isoDay)]).toEqual([regime, "2026-09-07", "2026-09-08", "2026-09-14", "2026-09-08"]);
        expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-08");
        expect((await t.occurrences(id)).map((o) => isoDay(o.occurredOn))).toEqual(["2026-09-08"]);
        await t.consume();
        const deadline = await t.deadline(id);
        expect([isoDay(deadline?.legalServiceDate), isoDay(deadline?.dueDate)]).toEqual(["2026-09-08", "2026-09-15"]);
      },
    );

    it.each([["MUHTARLIGA_BIRAKILDI", false], ["IMTINA", false], ["MUHTARLIGA_BIRAKILDI", true]])("%s (MERNİS: %s): yapıştırma günü boşsa başka tarih onun yerine geçmez, süre başlamaz", async (pttResult, mernis) => {
      const t = await world();
      const id = await t.send(mernis ? t.toMernis : {});
      const { body } = await t.result(id, { ...LEFT, pttResult, ilanDate: undefined });
      expect(body).toMatchObject({ reviewRequired: true });
      expect(body.message).toContain(NOW);
      expect(body.message).toMatch(/yapıştır/i);
      expect(body.message).toContain("İnceleme beklemek süreyi durdurmaz.");
      const row = await t.row(id);
      expect([row.tk21Type, row.tebligSayilmaDate, row.ilanDate, isoDay(row.muhtarlikDate), isoDay(row.pttResultDate)]).toEqual([null, null, null, "2026-09-07", "2026-09-14"]);
      expect((await t.stored()).deliveredAt).toBeNull();
      expect(await t.deadline(id)).toBeNull();
      const [task, ...rest] = await t.tasks();
      expect(rest).toEqual([]);
      expect(task).toMatchObject({ status: "PENDING", priority: "URGENT" });
      expect(isoDay(task.dueDate)).toBe(isoDay(new Date()));
      expect(task.description).toContain(NOW);
    });

    it("'aynı gün' yalnız açık işaretle geçer; muhtar günü yoksa ya da başka bir yapıştırma günü yazılmışsa reddedilir", async () => {
      const t = await world();
      const id = await t.send();
      expect((await t.result(id, { ...LEFT, muhtarlikDate: undefined, ilanDate: undefined, noticeSameDay: true })).status).toBe(400);
      expect((await t.result(id, { ...LEFT, noticeSameDay: true })).status).toBe(400);
      expect((await t.row(id)).pttResult).toBeNull();
      expect((await t.result(id, { ...LEFT, ilanDate: undefined, noticeSameDay: true })).status).toBe(201);
      const row = await t.row(id);
      expect([isoDay(row.ilanDate), isoDay(row.tebligSayilmaDate)]).toEqual(["2026-09-07", "2026-09-07"]);
    });

    it("ileri tarihli yapıştırma ya da sonuç günü kabul edilmez", async () => {
      const t = await world();
      const id = await t.send();
      const response = await t.result(id, { ...LEFT, ilanDate: "2126-09-08" });
      expect([response.status, response.body.message]).toEqual([400, expect.stringContaining("ileri bir gün")]);
    });
  });

  describe("tarihsiz sonuca bugünün tarihi yazılmaz", () => {
    it.each(["TESLIM_EDILDI", "ISYERINDE_TESLIM", "TASINMIS", "VEFAT"])("%s: tarih istenir, hiçbir şey yazılmaz", async (pttResult) => {
      const t = await world();
      const id = await t.send();
      const response = await t.result(id, { pttResult });
      expect(response.status).toBe(400);
      expect(response.body.message).toContain("bugünün tarihi yazılmaz");
      expect(await t.row(id)).toMatchObject({ status: "GONDERILDI", pttResult: null, deliveredAt: null, returnedAt: null });
    });

    it("TK 20: posta sonucu tarihi girilmemişse boş kalır", async () => {
      const t = await world();
      const id = await t.send();
      const response = await t.result(id, { pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-09-01", ilanDate: "2026-09-01" });
      expect(response.status).toBe(201);
      expect((await t.row(id)).pttResultDate).toBeNull();
    });
  });

  describe("TK 20 iki ayrı biçimde tamamlanır", () => {
    it("ihbar kapıya yapıştırıldıysa 15 gün sonra tebliğ edilmiş sayılır", async () => {
      const t = await world();
      const id = await t.send();
      const { body } = await t.result(id, { pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-09-01", muhtarlikDate: "2026-08-31" });
      expect(body.message).toContain("Tebliğ günü 16.09.2026, ilk hesap günü 17.09.2026, itiraz için kanuni son gün 23.09.2026.");
      const row = await t.row(id);
      expect([isoDay(row.ilanDate), isoDay(row.muhtarlikDate), isoDay(row.tebligSayilmaDate)]).toEqual(["2026-09-01", "2026-08-31", "2026-09-16"]);
      expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-16");
      await t.consume();
      expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-09-23");
      expect((await t.listed(id)).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-09-16", lastDay: "2026-09-23" });
    });

    it("evrak yetkili kişiye verildiyse aynı gün tebliğdir; muhtar ya da yapıştırma günü uydurulmaz", async () => {
      const t = await world();
      const id = await t.send();
      const { body, status } = await t.result(id, { pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_20", tk20CompletionMode: "DELIVERED_TO_AUTHORIZED_PERSON", tk20CompletionDate: "2026-09-01", substituteRecipientBasis: "ARTICLE_16" });
      expect(status).toBe(201);
      expect(body.message).toContain("Tebliğ günü 01.09.2026, ilk hesap günü 02.09.2026, itiraz için kanuni son gün 08.09.2026.");
      const row = await t.row(id);
      expect([row.ilanDate, row.muhtarlikDate, isoDay(row.tebligSayilmaDate)]).toEqual([null, null, "2026-09-01"]);
      expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-01");
    });
  });

  it("soru 27 — takip türünün süresi bilinmiyorsa son gün yazılmaz, aynı gün inceleme görevi açılır", async () => {
    const t = await world({ file: { proceedingType: null } });
    const id = await t.send();
    const { body } = await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-09-14" });
    expect(body.message).toContain(NOW);
    expect((await t.tasks()).map((task) => [task.status, task.priority, isoDay(task.dueDate)])).toEqual([["PENDING", "URGENT", isoDay(new Date())]]);
    expect((await t.card()).serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null, text: expect.stringContaining(NOW) });
  });

  it("soru 27 — gün belliyse son günün tatile rastlaması ayrıca söylenir; kayıtlı süre de aynı günü taşır", async () => {
    const t = await world();
    const id = await t.send();
    const { body } = await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-10-22" });
    expect(body.message).toContain("Son gün 29.10.2026 resmî tatile rastlıyor (Cumhuriyet Bayramı); süre tatili izleyen 30.10.2026 günü biter.");
    await t.consume();
    expect(isoDay((await t.deadline(id))?.dueDate)).toBe("2026-10-30");
    expect((await t.card()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-10-22", firstDay: "2026-10-23", lastDay: "2026-10-30", holidayNote: expect.stringContaining("resmî tatile") });
  });

  it("türü seçilmeden girilmiş 'teslim edildi' iadeye çevrilince borçludaki tebliğ günü ve kayıtlı süre geri alınır, söylenir", async () => {
    const t = await world();
    const id = await t.send();
    await t.result(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-09-14" });
    await t.consume();
    expect(await t.deadline(id)).not.toBeNull();
    const back = { pttResult: "TASINMIS", pttResultDate: "2026-09-15" };
    expect((await t.result(id, back)).body.message).toContain("Gerekçeyi açıklama alanına yazın"); // tebliğ günü gerekçesiz kalkmaz (soru 71)
    const { body } = await t.result(id, { ...back, pttResultNote: "Sentetik gerekçe" });
    expect(body.message).toContain("Önceki teslim sonucu ve tarihi geri alındı.");
    expect(await t.stored()).toMatchObject({ serviceStatus: "RETURNED", deliveredAt: null });
    expect(await t.row(id)).toMatchObject({ status: "IADE_GELDI", deliveredAt: null, returnedAt: utcDay("2026-09-15") });
    expect(await t.deadline(id)).toBeNull();
    expect((await t.deadlines(id)).map((row) => row.status)).toEqual(["SUPERSEDED"]);
  });
});
