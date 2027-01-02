// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { ServiceOccurrenceRecordedConsumerService } from "../service-occurrence/service-occurrence-recorded.consumer";
import { TebligatModule } from "../tebligat.module";

/**
 * FINAL R06b S21 K7 — muhtara bırakılan ve TK 21/2 incelemesi bekleyen sonuçta sorumlu avukata görev açılır. Olası son gün gösterilmez:
 * "hesaplanamadı, mazbatayı hemen inceleyin" denir (owner kararı 27.12.2026, soru 27).
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir. Olgu kayıtları silinemediği için dünya temizlenmez, adları tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("TK 21/2 review (R06b) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R06b S21 K7 — süre uyarısı ve inceleme görevi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  let sequence = 0;
  const DATES = { pttResultDate: "2026-07-22", ilanDate: "2026-07-20" };
  const NOT_CALCULATED = "Hesaplanamadı, mazbatayı hemen inceleyin.";
  const NOT_STOPPED = "İnceleme beklemek süreyi durdurmaz.";
  /** Hiçbir yanıtta tahmini son gün yoktur. */
  const expectNoEstimate = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/possibleLastDay|Olası s/);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "tk212r06b");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  const lawyer = async (over: { rank?: "LAWYER" | "INTERN"; isActive?: boolean; userActive?: boolean } = {}) => {
    const key = `k7-${++sequence}-${w.suffix}`;
    const user = await db.user.create({ data: { tenantId: w.tA, email: `${key}@example.test`, name: key, surname: "K7", isActive: over.userActive ?? true } });
    const row = await db.lawyer.create({ data: { tenantId: w.tA, userId: user.id, name: "Av", surname: key, lawyerRank: over.rank ?? "LAWYER", isActive: over.isActive ?? true } });
    return { userId: user.id, lawyerId: row.id };
  };
  /** Kendi dosyası, borçlusu, MERNİS adresi ve gönderilmiş tebligatı. */
  const world = async (over: { file?: object; address?: object; tebligat?: object; link?: object } = {}) => {
    const { clientId } = await db.case.findUniqueOrThrow({ where: { id: w.c.c4 } });
    const file = await db.case.create({
      data: {
        tenantId: w.tA, clientId, fileNumber: `K7-${++sequence}-${w.suffix}`, type: "GENERAL_EXECUTION", proceedingType: "GENERAL_EXECUTION",
        caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER", ...over.file,
      } as never,
    });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik Borçlu ${sequence}` } });
    const caseDebtor = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id, ...over.link } as never });
    const address = await db.debtorAddress.create({
      data: {
        debtorId: debtor.id, street: `Sentetik Muhtar Sk. ${sequence}`, city: "Ankara", type: "MERNIS", source: "MERNIS",
        tk21_2Eligibility: "NOT_APPLICABLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedAt: new Date("2026-07-01"), ...over.address,
      } as never,
    });
    const send = async (extra: object = {}) =>
      (await db.tebligat.create({
        data: {
          tenantId: w.tA, caseId: file.id, caseDebtorId: caseDebtor.id, addressId: address.id, tebligatType: "ODEME_EMRI", addressType: "MERNIS",
          addressText: `${address.street}, Ankara`, recipientName: "Sentetik Borçlu", channel: "PTT", status: "GONDERILDI", ...over.tebligat, ...extra,
        } as never,
      })).id;
    const id = await send();
    const left = async (body: object = DATES, tebligatId = id) => {
      const res = await http.post(w.u.link, `/tebligat/${tebligatId}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultNote: "Sentetik gerekçe", ...body });
      if (res.status !== 201) throw new Error(`posta sonucu ${res.status}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const decide = (tk21_2Eligibility: string | null) => db.debtorAddress.update({ where: { id: address.id }, data: { tk21_2Eligibility } });
    const listed = async () => (await http.get(w.u.link, `/tebligat/case/${file.id}`)).body.find((row: { id: string }) => row.id === id);
    const debtorRow = async () => (await http.get(w.u.link, `/debtors/case/${file.id}`)).body.items[0];
    const debtorDetail = async () => (await http.get(w.u.link, `/debtors/case/${file.id}/${caseDebtor.id}`)).body;
    const tasks = () => db.task.findMany({ where: { caseId: file.id }, include: { historyEvents: { orderBy: { createdAt: "asc" } } } });
    return { caseId: file.id, caseDebtorId: caseDebtor.id, id, send, left, decide, listed, debtorRow, debtorDetail, tasks };
  };
  const codes = (row: { issues: { code: string }[] }) => row.issues.map((issue) => issue.code).filter((code) => code.startsWith("SERVICE") || code.startsWith("TK21"));

  describe("süre uyarısı", () => {
    it("süre hesaplanamadı denir; sonuç iletisinde, tebligat ve borçlu ekranlarının verisinde görünür, kesin tarih yazılmaz", async () => {
      const t = await world();
      const response = await t.left();
      expect(response.message).toContain(NOT_CALCULATED);
      expect(response.message).toContain(NOT_STOPPED);
      expectNoEstimate(response);
      const review = { text: expect.stringMatching(/^Hesaplanamadı, mazbatayı hemen inceleyin\. .* İnceleme beklemek süreyi durdurmaz\./) };
      expect(await t.listed()).toMatchObject({ tk21_2ReviewRequired: true, tk21_2Review: review, tk21Type: null, tebligSayilmaDate: null });
      for (const row of [await t.debtorRow(), await t.debtorDetail()]) {
        expect(row).toMatchObject({ serviceStatus: "NOT_STARTED", serviceLabel: "Muhtara bırakıldı — inceleme bekliyor", tk21_2Review: review, alertLevel: "DANGER" });
        expectNoEstimate(row);
        expect(row.serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: null, lastDay: null });
        expect([row.deliveredAt, row.finalizationDate, codes(row)]).toEqual([undefined, undefined, ["TK21_2_REVIEW"]]);
      }
    });

    it("yapıştırma günü yoksa başka tarihten sayılmaz", async () => {
      const t = await world();
      const response = await t.left({ pttResultDate: "2026-07-22", muhtarlikDate: "2026-07-21" });
      expect(response.message).toContain(NOT_CALCULATED);
      expectNoEstimate(response);
    });

    it("hiç tarih girilmemişse bugünün tarihi uydurulmaz", async () => {
      const t = await world();
      expect((await t.left({})).message).toContain(NOT_CALCULATED);
      const { pttResultDate, ilanDate } = await db.tebligat.findUniqueOrThrow({ where: { id: t.id } });
      expect([pttResultDate, ilanDate]).toEqual([null, null]);
    });

    it.each([
      ["takip türü belirsiz", { file: { proceedingType: null } }],
      ["süresi takip türü kuralında olmayan evrak", { tebligat: { tebligatType: "HACIZ_IHBARNAMESI_89_1" } }],
      ["süreyi mahkeme / icra müdürü belirler", { file: { proceedingType: "JUDGMENT_ENFORCEMENT", judgmentExecutionType: "SPECIFIC_PERFORMANCE" } }],
    ])("%s: tarih üretilmez, hemen incelenmesi istenir", async (_label, over) => {
      const t = await world(over);
      const response = await t.left();
      expect(response.message).toContain(NOT_CALCULATED);
      expect(response.message).toContain(NOT_STOPPED);
      expectNoEstimate([response, await t.debtorRow()]);
    });

    it("kambiyo takibinde de incelemedeki sonuçtan gün hesaplanmaz; karar girilince itiraz süresi kullanılır", async () => {
      const t = await world({ file: { proceedingType: "CAMBIO" } });
      expectNoEstimate(await t.left());
      await t.decide("APPLICABLE");
      expect((await t.left()).serviceTerm).toMatchObject({ status: "OK", serviceDay: "2026-07-20", firstDay: "2026-07-21", lastDay: "2026-07-27" });
    });

    it("gönderilmiş ve bekleyen borçluda 'takılı' uyarısı yerine inceleme uyarısı çıkar; birden çok sonuçta da gün gösterilmez", async () => {
      const t = await world({ link: { serviceStatus: "SENT", sentAt: new Date("2026-07-01") } });
      expect(codes(await t.debtorRow())).toEqual(["SERVICE_STUCK"]);
      await t.left();
      await t.left({ pttResultDate: "2026-07-10", ilanDate: "2026-07-10" }, await t.send());
      const row = await t.debtorRow();
      expect(codes(row)).toEqual(["TK21_2_REVIEW"]);
      expectNoEstimate(row);
    });

    it("tereke borçlusunda nedeni ayrı incelemedir", async () => {
      const t = await world();
      const { debtorId } = await db.caseDebtor.findUniqueOrThrow({ where: { id: t.caseDebtorId } });
      await db.debtor.update({ where: { id: debtorId }, data: { type: "ESTATE" } });
      expect((await t.left()).message).toContain(`${NOT_CALCULATED} Tereke borçlusunun tebligatı ayrı inceleme gerektirir.`);
    });

    it("karar 'uygulanabilir' olup sonuç yeniden girilince inceleme kalkar", async () => {
      const t = await world();
      await t.left();
      await t.decide("APPLICABLE");
      expect((await t.listed()).tk21_2Review.text).toContain("TK 21/2 uygulanabilir kararı kayıtlı.");
      await t.left();
      expect(await t.listed()).toMatchObject({ tk21_2ReviewRequired: false, tk21Type: "TK_21_2" });
      const row = await t.debtorRow();
      expect([row.tk21_2Review, codes(row), row.serviceStatus]).toEqual([undefined, [], "MUHTAR"]);
    });
  });

  describe("sorumlu avukat görevi", () => {
    it("tek görev açılır; aynı sonuç yeniden ve eşzamanlı girilince çoğalmaz; kesin yazımda kapanır, yeniden incelemede açılır", async () => {
      const responsible = await lawyer();
      const t = await world({ file: { responsibleLawyerId: responsible.lawyerId } });
      await Promise.all([t.left(), t.left()]);
      await t.left({ ...DATES, ilanDate: "2026-07-21" });
      const [task, ...rest] = await t.tasks();
      expect(rest).toEqual([]);
      expect(task).toMatchObject({ status: "PENDING", priority: "URGENT", taskCategory: "LEGAL_WORKFLOW", assigneeId: responsible.userId, dedupeKey: `TK21_2_REVIEW:${t.id}` });
      expect(task.description).toContain(NOT_CALCULATED);
      expectNoEstimate(task.description);
      expect(task.description).toContain(NOT_STOPPED);
      expect(task.historyEvents).toHaveLength(1);

      await t.decide("APPLICABLE");
      await t.left();
      expect(await t.tasks()).toMatchObject([{ status: "COMPLETED", resolutionType: "AUTO_SYSTEM", completedByUserId: null, completedAt: expect.any(Date) }]);

      await t.decide("NOT_APPLICABLE");
      await t.left();
      const [reopened] = await t.tasks();
      expect(reopened).toMatchObject({ id: task.id, status: "PENDING", completedAt: null, resolutionType: null, assigneeId: responsible.userId });
      expect(reopened.historyEvents.filter((event) => ["STATUS_CHANGED", "REOPENED"].includes(event.eventType)).map((event) => event.toValue).sort()).toEqual(["COMPLETED", "PENDING"]);
    });

    it("sonuç iade olarak düzeltilince görev kapanır", async () => {
      const t = await world();
      await t.left();
      await t.left({ pttResult: "TASINMIS", pttResultDate: "2026-07-22" });
      expect(await t.tasks()).toMatchObject([{ status: "COMPLETED", resolutionType: "AUTO_SYSTEM" }]);
    });

    it("sorumlu avukat yoksa ya da hesabı kapalıysa dosyadaki öteki avukata, o da yoksa yöneticiye düşer", async () => {
      const closed = await lawyer({ userActive: false });
      const [assistant, assigned, intern] = [await lawyer(), await lawyer(), await lawyer({ rank: "INTERN" })];
      const file = { responsibleLawyerId: closed.lawyerId };
      const other = await world({ file });
      await db.caseLawyer.create({ data: { caseId: other.caseId, lawyerId: assistant.lawyerId, role: "ASSISTANT" } });
      await db.caseLawyer.create({ data: { caseId: other.caseId, lawyerId: assigned.lawyerId, role: "ASSIGNED" } });
      await other.left();
      expect((await other.tasks()).map((task) => task.assigneeId)).toEqual([assigned.userId]);

      const none = await world({ file });
      await db.caseLawyer.create({ data: { caseId: none.caseId, lawyerId: intern.lawyerId, role: "INTERN" } });
      await none.left();
      expect((await none.tasks()).map((task) => task.assigneeId)).toEqual([w.u.admin]);
    });

    it("görev yazılamazsa sonuç da yazılmaz", async () => {
      const t = await world();
      const name = `r06b_k7_${t.id.replace(/\W/g, "")}`;
      await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."caseId" = '${t.caseId}' THEN RAISE EXCEPTION 'sentetik ret'; END IF; RETURN NEW; END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "Task" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
      try {
        await expect(t.left()).rejects.toThrow("posta sonucu 500");
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "Task"`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
      }
      expect(await db.tebligat.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ status: "GONDERILDI", pttResult: null });
      expect(await db.serviceOccurrence.count({ where: { sourceTebligatId: t.id } })).toBe(0);
    });
  });

  it("süre tüketicisi rejimsiz muhtar olgusunu hata saymadan 'inceleme bekliyor' diye kapatır; kesin yazılınca süreyi hesaplar", async () => {
    const t = await world();
    const consume = async () => {
      const entry = await db.icrabotTimelineEntry.findFirstOrThrow({ where: { tenantId: w.tA, caseId: t.caseId, type: "SERVICE_OCCURRENCE_RECORDED" }, orderBy: { createdAt: "desc" } });
      await app.get(ServiceOccurrenceRecordedConsumerService).handle({ timelineEntryId: entry.id }, t.caseId, { actionId: "a", tenantId: w.tA, actionType: "t" } as never);
      return db.legalDeadlineSnapshot.count({ where: { sourceTebligatId: t.id } });
    };
    await t.left();
    expect(await consume()).toBe(0);
    await t.decide("APPLICABLE");
    await t.left();
    expect(await consume()).toBe(1);
  });
});
