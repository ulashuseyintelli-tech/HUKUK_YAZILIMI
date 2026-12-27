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
 * Owner kararı 27.12.2026, soru 26/A, 57 ve 71 — elektronik tebligatın sonucunu görevli avukat dayanak belgesi, günü ve gerekçesiyle yazar;
 * tebliğ günü yalnız ulaşma gününden hesaplanır (TK 7/a), posta ya da gönderim gününden türetilmez. Elektronik ve ilanen tebliğde olgu kaydı
 * ve kayıtlı süre satırı aynı işlemde oluşur. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Electronic service (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06g — elektronik tebligat sonucu ve kayıtlı süre (soru 26/A, 57, 71)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "etebr06g");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });
  const world = async (assigned = true) => {
    const t = await createServiceDayWorld(db, app, w);
    if (assigned) await t.assignLawyer();
    return t;
  };
  const reason = "Teslim kaydı incelendi; sentetik gerekçe";
  const evidence = "UETS teslim kaydı SENTETIK-1";
  const active = <T extends { status: string }>(rows: T[]) => rows.filter((row) => row.status === "ACTIVE");
  const audits = (id: string) => db.auditLog.findMany({ where: { tenantId: w.tA, entityId: id }, orderBy: { createdAt: "asc" } });

  // KEP satırı ayrıldı (T9): TK 7/a KEP iletisini anmaz; KEP'in kesin gün taşımadığını service-term-safety-r06g.*.spec.ts sınar.
  it.each(["UETS"])("%s: ulaşma günü belge ve gerekçeyle yazılır; evrak, kart, olgu ve kayıtlı süre aynı tebliğ gününü taşır", async (channel) => {
    const t = await world();
    const id = await t.send({ channel, sentAt: utcDay("2026-08-20") });
    const res = await t.correct(id, { deliveredDate: "2026-09-01", evidence, reason });
    expect([res.status, res.body.serviceTerm]).toEqual([201, expect.objectContaining({ serviceDay: "2026-09-06", lastDay: "2026-09-14" })]);
    expect(await t.row(id)).toMatchObject({ status: "TESLIM_EDILDI", deliveredAt: utcDay("2026-09-01"), tebligSayilmaDate: utcDay("2026-09-06"), pttResultDate: null });
    expect(isoDay((await t.stored()).deliveredAt)).toBe("2026-09-06");
    expect(await t.occurrences(id)).toEqual([
      expect.objectContaining({
        occurrenceType: "ELECTRONIC_DELIVERY_RESULT", serviceRegimeCode: "ELECTRONIC", serviceDateRole: "DIRECT_DELIVERY", serviceCompletionMode: null,
        occurredOn: utcDay("2026-09-01"), evidenceReference: evidence, sourceNote: expect.stringContaining(reason), recordedByUserId: w.u.link, status: "ACTIVE",
      }),
    ]);
    expect(await t.deadline(id)).toMatchObject({ legalServiceDate: utcDay("2026-09-06"), dueDate: utcDay("2026-09-14"), deadlineReasonCode: "UETS_M7A" });
    await t.consume(); // olay tüketicisi aynı satırı bulur, ikinci satır yazmaz
    expect(await t.deadlines(id)).toHaveLength(1);
    expect((await t.listed(id)).metadata.service.electronicResults).toEqual([
      expect.objectContaining({ outcome: "DELIVERED", day: "2026-09-01", evidence, reason, by: w.u.link }),
    ]);
    expect(await audits(id)).toEqual([
      expect.objectContaining({ action: "TEBLIGAT_SERVICE_DATE_ENTERED", userId: w.u.link, metadata: expect.objectContaining({ reason, evidence }) }),
    ]);
  });

  it("gün, belge ya da gerekçe eksikse hiçbir şey yazılmaz; gönderim günü ulaşma günü yerine geçmez", async () => {
    const t = await world();
    const id = await t.send({ channel: "UETS", sentAt: utcDay("2026-08-20") });
    const before = await t.row(id);
    for (const [body, text] of [
      [{ evidence, reason }, "ulaştığı günü yazın"],
      [{ deliveredDate: "2026-09-01", reason }, "belge"],
      [{ deliveredDate: "2026-09-01", evidence: "   ", reason }, "belge"],
      [{ deliveredDate: "2026-09-01", evidence }, "gerekçe"],
      [{ deliveredDate: "2099-01-01", evidence, reason }, "ileri bir gün"],
      [{ pttResultDate: "2026-09-01", evidence, reason }, "Posta sonucu günü yalnız postayla"],
    ] as const) {
      const res = await t.correct(id, body);
      expect([res.status, res.body.message]).toEqual([400, expect.stringContaining(text)]);
    }
    expect(await t.row(id)).toEqual(before);
    expect([await t.occurrences(id), await t.deadlines(id), await audits(id)]).toEqual([[], [], []]);
  });

  it("yalnız dosyada görevli avukat yazar", async () => {
    const t = await world(false);
    const id = await t.send({ channel: "UETS" });
    for (const body of [{ deliveredDate: "2026-09-01", evidence, reason }, { notDeliveredDate: "2026-09-01", evidence, reason }]) {
      for (const user of [w.u.link, w.u.staff, w.u.admin]) {
        const res = await t.correct(id, body, user);
        expect([res.status, res.body.message]).toEqual([403, "Bu kararı yalnız dosyada görevli avukat kaydedebilir. Dosyada görevli avukat yok; önce dosyaya avukat atayın."]);
      }
    }
    expect((await t.row(id)).status).toBe("GONDERILDI");
  });

  it("ulaşmadı sonucu tebliğ günü ve süre doğurmaz; sonradan ulaşma günü yazılabilir, iki sonuç da izde kalır", async () => {
    const t = await world();
    const id = await t.send({ channel: "UETS" });
    const res = await t.correct(id, { notDeliveredDate: "2026-09-01", evidence, reason });
    expect([res.status, res.body.message]).toEqual([201, expect.stringContaining("Tebliğ yapılmış sayılmaz")]);
    expect(await t.row(id)).toMatchObject({ status: "IADE_GELDI", returnedAt: utcDay("2026-09-01"), deliveredAt: null, tebligSayilmaDate: null });
    expect(await t.stored()).toMatchObject({ serviceStatus: "RETURNED", deliveredAt: null });
    expect([await t.occurrences(id), await t.deadlines(id)]).toEqual([[], []]);
    expect((await audits(id)).map((row) => row.action)).toEqual(["TEBLIGAT_ELECTRONIC_NOT_DELIVERED"]);

    expect((await t.correct(id, { deliveredDate: "2026-09-02", evidence: "UETS teslim kaydı SENTETIK-2", reason })).status).toBe(201);
    expect(await t.row(id)).toMatchObject({ status: "TESLIM_EDILDI", returnedAt: null, deliveredAt: utcDay("2026-09-02") });
    expect(await t.stored()).toMatchObject({ serviceStatus: "DELIVERED", deliveredAt: utcDay("2026-09-07") });
    expect((await t.listed(id)).metadata.service.electronicResults.map((row: { outcome: string; day: string }) => [row.outcome, row.day]))
      .toEqual([["NOT_DELIVERED", "2026-09-01"], ["DELIVERED", "2026-09-02"]]);
  });

  it("ulaşmadı sonucu başka evrakla tebliğ edilmiş borçlunun kartını değiştirmez", async () => {
    const t = await world();
    const post = await t.send();
    expect((await t.result(post, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-09-10" })).status).toBe(201);
    const id = await t.send({ channel: "UETS" });
    expect((await t.correct(id, { notDeliveredDate: "2026-09-12", evidence, reason })).status).toBe(201);
    expect(await t.stored()).toMatchObject({ serviceStatus: "DELIVERED", deliveredAt: utcDay("2026-09-10") });
  });

  it("ulaşmadı sonucu tebliğ edilmiş, postayla çıkan ya da ulaşma günü de verilen evrakta kabul edilmez", async () => {
    const t = await world();
    const served = await t.send({ channel: "UETS" });
    expect((await t.correct(served, { deliveredDate: "2026-09-01", evidence, reason })).status).toBe(201);
    const refused = async (id: string, body: object) => {
      const before = await t.row(id);
      const res = await t.correct(id, body);
      expect(await t.row(id)).toEqual(before);
      return res.status;
    };
    expect(await refused(served, { notDeliveredDate: "2026-09-01", evidence, reason })).toBe(409);
    expect(await refused(await t.send(), { notDeliveredDate: "2026-09-01", evidence, reason })).toBe(409);
    expect(await refused(await t.send({ channel: "ILANEN" }), { notDeliveredDate: "2026-09-01", evidence, reason })).toBe(400);
    expect(await refused(await t.send({ channel: "UETS" }), { notDeliveredDate: "2026-09-01", deliveredDate: "2026-09-01", evidence, reason })).toBe(400);
  });

  it("ulaşma günü düzeltilince olgu ve kayıtlı süre yenilenir; usulsüz tebliğde beyan gününe geçer", async () => {
    const t = await world();
    const id = await t.send({ channel: "UETS" });
    await t.correct(id, { deliveredDate: "2026-09-01", evidence, reason });
    expect((await t.correct(id, { deliveredDate: "2026-09-08", reason })).status).toBe(400); // yeni gün de belge ister
    const second = await t.correct(id, { deliveredDate: "2026-09-08", evidence: "UETS teslim kaydı SENTETIK-2", reason });
    expect([second.status, second.body.cardFollowed]).toEqual([201, true]);
    expect((await t.occurrences(id)).map((row) => [isoDay(row.occurredOn), row.status])).toEqual([["2026-09-01", "SUPERSEDED"], ["2026-09-08", "ACTIVE"]]);
    expect(active(await t.deadlines(id)).map((row) => isoDay(row.legalServiceDate))).toEqual(["2026-09-13"]);
    expect((await t.correct(id, { irregular: true, declaredDate: "2026-09-15", reason: "Usulsüzlük şikâyeti" })).status).toBe(201);
    expect(active(await t.deadlines(id)).map((row) => [isoDay(row.legalServiceDate), row.deadlineReasonCode])).toEqual([["2026-09-15", "TK_32"]]);
    expect((await t.correct(id, { irregular: true, reason: "Beyan geri alındı" })).status).toBe(201);
    expect(active(await t.deadlines(id))).toEqual([]);
  });

  it("ilanen tebligatta ilan günü girilince olgu ve kayıtlı süre satırı oluşur", async () => {
    const t = await world(false);
    const id = await t.send({ channel: "ILANEN" });
    const res = await t.correct(id, { ilanDate: "2026-09-01" });
    expect(res.status).toBe(201);
    expect(await t.occurrences(id)).toEqual([
      expect.objectContaining({ occurrenceType: "MANUAL_ATTESTATION", serviceRegimeCode: "PUBLICATION", serviceDateRole: "PUBLICATION", occurredOn: utcDay("2026-09-01") }),
    ]);
    const deadline = await t.deadline(id);
    expect([isoDay(deadline?.legalServiceDate), isoDay(deadline?.dueDate)]).toEqual(["2026-09-08", res.body.serviceTerm.lastDay]);
    await t.correct(id, { ilanDate: "2026-09-02", reason });
    expect(active(await t.deadlines(id)).map((row) => isoDay(row.legalServiceDate))).toEqual(["2026-09-09"]);
  });

  it("kayıtlı kural yalnız genişledi: elektronik rejim yalnız elektronik sonuçla ve doğrudan teslim rolüyle yazılır", async () => {
    const t = await world();
    const id = await t.send({ channel: "UETS" });
    const write = (over: object) =>
      db.serviceOccurrence.create({
        data: {
          tenantId: w.tA, caseId: t.caseId, caseDebtorId: t.caseDebtorId, sourceTebligatId: id, occurrenceType: "ELECTRONIC_DELIVERY_RESULT", sourceSystemCode: "MANUAL",
          sourceCode: "SENTETIK", occurredOn: utcDay("2026-09-01"), timePrecision: "DATE_ONLY", recordedByUserId: w.u.link, addressTypeAtOccurrence: "KEP",
          serviceRegimeCode: "ELECTRONIC", serviceDateRole: "DIRECT_DELIVERY", ...over,
        } as never,
      });
    await expect(write({})).resolves.toMatchObject({ serviceRegimeCode: "ELECTRONIC" });
    for (const over of [
      { occurrenceType: "POSTAL_DELIVERY_RESULT" }, { serviceDateRole: "MUHTAR_DELIVERY" }, { serviceDateRole: "PUBLICATION" }, { serviceDateRole: null },
      { serviceRegimeCode: "TK_21_1" }, { serviceRegimeCode: "PUBLICATION" },
    ]) await expect(write(over)).rejects.toThrow(/occ_p04a1r2_regime_code_pairs_with_date_role_check/);
  });
});
