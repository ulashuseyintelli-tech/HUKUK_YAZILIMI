import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { LegalDeadlineModule } from "../../legal-deadline/legal-deadline.module";
import { LegalPeriodCalculationService } from "../../legal-deadline/legal-period-calculation.service";
import { OwnerConfirmationModule } from "../owner-confirmation.module";

/** Owner talimatı 31.12.2026, S35-A ve S36: takvimi ve hukukçu incelemesini yalnız yetkili sahip karara bağlar. Gerçek HTTP + PostgreSQL; veri sentetiktir. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Owner confirmation (R06i) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("S35 / S36 — yetkili kişinin onay kaydı", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const PATH = "/owner-confirmations";
  const read = async (user = w.u.resp) => (await http.get(user, PATH)).body;
  const itemOf = async (subject: string, user = w.u.resp) => (await read(user)).items.find((row: any) => row.subject === subject);
  const decide = async (subject: string, extra: object = {}, user = w.u.resp) =>
    http.post(user, PATH, { subject, contentHash: (await itemOf(subject, user)).contentHash, decision: "CONFIRMED", ...extra });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, LegalDeadlineModule, OwnerConfirmationModule]);
    w = await createScopeWorld(db, "onaykaydi");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => { await db.specialDay.deleteMany({ where: { tenantId: { in: tenants } } }); });
    await db?.$disconnect();
  });

  it("yetkili sahip tanımlı değilken herkes okur, kimse onaylayamaz; hiçbir konu önceden onaylı değildir", async () => {
    const body = await read(w.u.admin);
    expect(body).toMatchObject({ canDecide: false, blockedReason: expect.stringMatching(/tanımlı değil/) });
    expect(body.items.map((row: any) => row.subject)).toEqual([
      "CALENDAR:2025", "CALENDAR:2026", "CALENDAR:2027", "ADDRESS_REGISTRY_ROW:1", "ADDRESS_REGISTRY_ROW:29",
      ...["MAHKEME_ILAMI", "NOTER_SENEDI", "MAHKEME_SULH_KABUL", "ICRA_KEFALETI", "AVUKAT_UZLASMASI", "ARABULUCULUK"].map((kind) => `JUDGMENT_FIELDS:${kind}`),
    ]);
    expect(new Set(body.items.map((row: any) => row.state))).toEqual(new Set(["PENDING"]));
    expect((await decide("CALENDAR:2026", {}, w.u.admin)).status).toBe(403);
    expect(await db.ownerConfirmation.count({ where: { tenantId: w.tA } })).toBe(0);
  });

  describe("yetkili sahip tanımlıyken", () => {
    beforeAll(async () => {
      await db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId: w.u.resp, permissionKey: "office.client_finance.manage", effect: "ALLOW", scope: "GLOBAL", grantedByUserId: w.u.resp } });
    });

    it("yalnız sahip onaylar; yönetici rolü yetmez, salt okuma rolü yazamaz; karar kişi, tarih ve denetim kaydıyla durur", async () => {
      expect(await read(w.u.admin)).toMatchObject({ canDecide: false, blockedReason: expect.stringMatching(/yönetici olmak yetmez/) });
      for (const user of [w.u.admin, w.u.allow, w.u.viewer]) expect((await decide("CALENDAR:2026", {}, user)).status).toBe(403);
      expect(await read()).toMatchObject({ canDecide: true, blockedReason: null });
      const res = await decide("CALENDAR:2026", { note: "Sentetik not" });
      expect(res.status).toBe(201);
      expect(await itemOf("CALENDAR:2026")).toMatchObject({ state: "CONFIRMED", decision: { decision: "CONFIRMED", note: "Sentetik not", decidedBy: "resp P3", decidedAt: expect.any(String) } });
      expect((await itemOf("CALENDAR:2027")).state).toBe("PENDING");
      expect(await db.auditLog.count({ where: { tenantId: w.tA, action: "OWNER_CONFIRMATION_CONFIRMED", userId: w.u.resp } })).toBe(1);
      expect((await http.get(w.v.allow, PATH)).body.items.every((row: any) => row.state === "PENDING")).toBe(true); // öteki büro
    });

    it("takvim içeriği bayramları, arifeyi, 28 Ekim'i ve cuma sonrası cumartesiyi gösterir", async () => {
      const { content } = await itemOf("CALENDAR:2026");
      const lines = content.lines.map((line: any) => `${line.label}: ${line.value}`);
      expect(lines).toEqual(expect.arrayContaining([
        "19.03.2026 perşembe: bayram arifesi (yarım gün, 13.00'ten sonra tatil)", "20.03.2026 cuma: Ramazan Bayramı", "27.05.2026 çarşamba: Kurban Bayramı",
        "02.05.2026 cumartesi: Emek ve Dayanışma Günü sonrasındaki cumartesi", "28.10.2026 çarşamba: Cumhuriyet Bayramı başlangıcı (yarım gün, 13.00'ten sonra tatil)", "29.10.2026 perşembe: Cumhuriyet Bayramı",
      ]));
    });

    it("görülen içerik değişmişse 409, tanınmayan konu 400, gerekçesiz ret 400; ret son karar olur ve önceki kayıt durur", async () => {
      expect((await decide("ADDRESS_REGISTRY_ROW:1", { contentHash: "0".repeat(64) })).status).toBe(409);
      const { contentHash } = await itemOf("ADDRESS_REGISTRY_ROW:1");
      for (const subject of ["ADDRESS_REGISTRY_ROW:2", "CALENDAR:2031"]) expect((await http.post(w.u.resp, PATH, { subject, contentHash, decision: "CONFIRMED" })).status).toBe(400);
      expect((await decide("JUDGMENT_FIELDS:NOTER_SENEDI", { decision: "REJECTED", note: "  " })).status).toBe(400);
      expect((await decide("JUDGMENT_FIELDS:NOTER_SENEDI")).status).toBe(201);
      expect((await decide("JUDGMENT_FIELDS:NOTER_SENEDI", { decision: "REJECTED", note: "Sentetik değişiklik" })).status).toBe(201);
      expect((await itemOf("JUDGMENT_FIELDS:NOTER_SENEDI")).state).toBe("REJECTED");
      expect(await db.ownerConfirmation.count({ where: { tenantId: w.tA, subject: "JUDGMENT_FIELDS:NOTER_SENEDI" } })).toBe(2);
    });

    it("büro takvimi, girilen günler değişince yeniden onay bekler; resmî listeden farkı yazar", async () => {
      expect(await itemOf("OFFICE_CALENDAR:2026")).toBeUndefined(); // büro gün girmemiş
      const row = await db.specialDay.create({ data: { tenantId: w.tA, name: "Sentetik bayram", type: "RELIGIOUS", month: 3, day: 21, isVariable: true, year: 2026 } });
      const shown = await itemOf("OFFICE_CALENDAR:2026");
      expect(shown.content.warnings.join(" ")).toMatch(/20\.03\.2026/);
      expect(shown.content.warnings.join(" ")).not.toMatch(/21\.03\.2026/);
      expect((await decide("OFFICE_CALENDAR:2026")).status).toBe(201);
      expect((await itemOf("OFFICE_CALENDAR:2026")).state).toBe("CONFIRMED");
      await db.specialDay.update({ where: { id: row.id }, data: { day: 25 } });
      const changed = await itemOf("OFFICE_CALENDAR:2026");
      expect(changed.state).toBe("STALE");
      expect(changed.content.warnings.join(" ")).toMatch(/resmî listede olmayan günler: 25\.03\.2026/);
    });

    it("süre hesabı onaysız takvimi söyler, onaylanınca not kalkar; günler değişmez", async () => {
      const periods = app.get(LegalPeriodCalculationService, { strict: false });
      jest.spyOn((periods as any).proceedingClassificationService, "resolveProceedingClassification").mockResolvedValue({ proceedingType: "GENERAL_EXECUTION", subTypeCode: null });
      const termAt = (day: string) => periods.termFor(w.tA, w.c.c4, new Date(`${day}T00:00:00.000Z`));
      const waiting = await termAt("2027-04-05");
      expect(waiting).toMatchObject({ calendarNote: expect.stringMatching(/2027 tatil takvimi henüz onaylanmadı/) });
      expect((await termAt("2026-04-06"))?.calendarNote).toBeNull();
      expect((await decide("CALENDAR:2027")).status).toBe(201);
      expect(await termAt("2027-04-05")).toEqual({ ...waiting, calendarNote: null });
    });

    it("kayıt değiştirilemez ve silinemez", async () => {
      const { id } = await db.ownerConfirmation.findFirstOrThrow({ where: { tenantId: w.tA } });
      await expect(db.ownerConfirmation.update({ where: { id }, data: { decision: "CONFIRMED" } })).rejects.toThrow(/immutable/);
      await expect(db.ownerConfirmation.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
      await expect(db.$executeRawUnsafe('TRUNCATE "OwnerConfirmation"')).rejects.toThrow(/cannot be truncated/);
    });
  });
});
