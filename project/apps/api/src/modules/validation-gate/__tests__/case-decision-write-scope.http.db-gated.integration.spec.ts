// Dosya modülü grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication, Type } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, CASE_NOT_FOUND, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditWriterService } from "../../interest-engine/audit/audit-writer.service";
import { InterestEngineModule } from "../../interest-engine/interest-engine.module";
import { InterestEngineService } from "../../interest-engine/interest-engine.service";
import { LegalTimeShadowModule } from "../../legal-time-shadow/legal-time-shadow.module";
import { LegalTimeShadowService } from "../../legal-time-shadow/legal-time-shadow.service";
import { LimitationEngineModule } from "../../limitation-engine/limitation-engine.module";
import { LimitationEngineService } from "../../limitation-engine/limitation-engine.service";
import { CasePolicyEngine } from "../../policy-engine/case-policy-engine.service";
import { PolicyEngineModule } from "../../policy-engine/policy-engine.module";
import { StageTriggerModule } from "../../stage-trigger/stage-trigger.module";
import { StageTriggerService } from "../../stage-trigger/stage-trigger.service";
import { ValidationGateModule } from "../validation-gate.module";
import { ValidationGateService } from "../validation-gate.service";

/**
 * K-EK-09 (owner 23.12.2026): dosyanın karar / doğrulama / hesap kaydı üreten uçları dosya kapsamı ister. Gerçek HTTP + tek
 * kullanımlık PostgreSQL.
 *
 *  - doğrulama kapısı (6 uç; `ValidationResult` yazar) · aşama tetiği (3 uç; dosyanın bakiye / masraf / politika kararını döner) ·
 *    politika "eylem yürütüldü" kancası (yürütme kaydı + dosya aşaması) → dosya YOLDA;
 *  - faiz hesabı kaydı ve zamanaşımı risk kaydı → dosya GÖVDEDE;
 *  - süre gölge farkı → dosya TEBLİGATTAN çözülür.
 *
 * Kapsam dışı = var olmayan = AYNI 404; hiçbir kayıt oluşmaz, dosyanın aşaması değişmez, servis çağrılmaz.
 *
 * "Eylem yürütüldü" kancası kapsamdan SONRA yönetici yetkisi ister (Y-46); dosyayı gören ama yönetici olmayan 403 alır ve servis
 * çağrılmaz. Öteki uçlarda "gören çalıştırır" iddiası bayrak kapalı yanıtla karşılaştırma ve servisin çağrılmasıyla kurulur.
 * Y-44 / Y-45 / Y-46: aynı uçların gerçek dosyadaki sonucu ve yazdığı satır dosyanın sonundaki bölümde ölçülür.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Case decision write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Op = readonly [name: string, path: (caseId: string) => string, body: (caseId: string) => object];

describeDb("K-EK-09 — doğrulama, aşama, politika, süre, faiz ve zamanaşımı kayıt uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let executionNo = 0;
  const flag = scopeFlag();
  const shadow = scopeFlag("LEGAL_TIME_SHADOW_ENABLED");
  const http = scopeHttp(() => app);
  const TEBLIGAT_NOT_FOUND = { statusCode: 404, message: "Tebligat bulunamadı", error: "Not Found" };

  const calculation = (caseId: unknown) => ({
    request: {
      caseId,
      claimBuckets: [{ id: "k1", amount: 100000, currency: "TRY", startDate: "2025-01-15", interestType: "LEGAL_3095", dayCountBasis: 365 }],
      asOfDate: "2025-03-15",
      mode: "PREVIEW",
      options: { dayCountBasis: 365, sameDayPaymentRule: "END_OF_DAY", roundingMode: "HALF_UP", roundingScope: "PER_SEGMENT", gapPolicy: "BLOCK", claimPriorityRule: "OLDEST_DUE_FIRST" },
    },
    rates: [{ id: "r1", interestType: "LEGAL_3095", validFrom: "2025-01-01", validTo: null, annualRate: 0.24, source: "TCMB", versionHash: "h1", createdAt: "2025-01-01T00:00:00Z" }],
  });
  const risk = (caseId?: unknown) => ({ caseId, claimTypeCode: "TBK_10", level: "RED", ackAction: "PROCEED" });

  const VALIDATION: readonly Op[] = ["validate/GATE_1_CASE_CREATION", "validate-all", "case-creation", "ornek1-generation", "service-of-process", "uyap-integration"].map(
    (name) => [`validation-gate ${name}`, (id: string) => `/validation-gate/${id}/${name}`, () => ({})] as Op,
  );
  const STAGE: readonly Op[] = [
    ["stage-trigger", (id) => `/cases/${id}/stage-trigger`, () => ({ eventCode: "EVT_EXPENSE_APPROVE" })],
    ["uyap/prepare", (id) => `/cases/${id}/uyap/prepare`, () => ({})],
    ["operations", (id) => `/cases/${id}/operations`, () => ({ operationCode: "EVT_EXPENSE_APPROVE", amount: 5 })],
  ];
  const EXECUTED: Op = ["action-executed", (id) => `/policy-engine/cases/${id}/action-executed`, () => ({ actionCode: "REQUEST_EXPENSE", executionId: `yurutme-${++executionNo}-${w.suffix}`, result: { success: true } })];
  const NOT_ADMIN = { statusCode: 403, message: "Bu işlem için ADMIN yetkisi gerekir", error: "Forbidden" };
  const CALCULATE: Op = ["interest-engine/calculate", () => "/interest-engine/calculate", (id) => calculation(id)];
  const RISK: Op = ["limitation-engine/log-risk", () => "/limitation-engine/log-risk", (id) => risk(id)];
  const WRITES: readonly Op[] = [...VALIDATION, EXECUTED, CALCULATE, RISK];
  const OPS: readonly Op[] = [...WRITES, ...STAGE];

  const run = (actor: string, [, path, body]: Op, caseId: string) => http.post(actor, path(caseId), body(caseId));
  const tebligat = (caseId: string, tenantId = w.tA) =>
    db.tebligat.create({ data: { tenantId, caseId, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik adres", recipientName: `ALICI-${w.suffix}`, channel: "PTT", deliveredAt: new Date("2026-07-20T00:00:00Z") } });
  const compute = (actor: string, id: string) => http.post(actor, `/legal-time-shadow/tebligat/${id}/compute`);
  /** Uçların arkasındaki servislere ulaşan çağrı sayısı (gerçek uygulama korunur). */
  const watch = () => {
    const on = (type: Type<unknown>, method: string) => jest.spyOn(app.get(type, { strict: false }) as never, method as never) as unknown as jest.SpyInstance;
    const spies = {
      validateGate: on(ValidationGateService, "validateGate"),
      validateAllGates: on(ValidationGateService, "validateAllGates"),
      triggerStage: on(StageTriggerService, "triggerStage"),
      prepareForUyap: on(StageTriggerService, "prepareForUyap"),
      onActionExecuted: on(CasePolicyEngine, "onActionExecuted"),
      calculate: on(InterestEngineService, "calculate"),
      logLimitationRisk: on(LimitationEngineService, "logLimitationRisk"),
      computeShadowDiff: on(LegalTimeShadowService, "computeShadowDiff"),
    };
    return { spies, total: () => Object.values(spies).reduce((sum, spy) => sum + spy.mock.calls.length, 0), restore: () => Object.values(spies).forEach((spy) => spy.mockRestore()) };
  };
  const footprint = async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    const interest = await Promise.all(
      [...Object.values(w.c), w.missing].flatMap((caseId) => [w.tA, w.tB].map((tenantId) => app.get(AuditWriterService, { strict: false }).getRecordsForCase(caseId, tenantId))),
    );
    return {
      validations: await db.validationResult.count({ where }),
      executions: await db.cpeExecutionRecord.count({ where }),
      shadows: await db.legalTimeShadowDiff.count({ where }),
      risks: await db.limitationRiskLog.count({ where }),
      interest: interest.map((rows) => rows.length),
      stages: await db.case.findMany({ where, select: { id: true, workflowStage: true, updatedAt: true }, orderBy: { id: "asc" } }),
    };
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ValidationGateModule, StageTriggerModule, PolicyEngineModule, InterestEngineModule, LimitationEngineModule, LegalTimeShadowModule]);
    w = await createScopeWorld(db, "karar");
    // Hesap kaydı listesi ödemeleri taşır (soru 61-A): yalnız dosyayı gören altı kişi görme iznini taşır; kayıt yazmak izin istemez.
    await bindScopeWorldClients(db, w, [w.u.resp, w.u.creator, w.u.link, w.u.staff, w.u.deny, w.u.allow]);
    shadow.on();
  });

  afterAll(async () => {
    flag.restore();
    shadow.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.validationResult.deleteMany({ where }).catch(() => undefined);
      await db.limitationRiskLog.deleteMany({ where }).catch(() => undefined);
      await db.legalTimeShadowDiff.deleteMany({ where }).catch(() => undefined);
      await db.cpeExecutionRecord.deleteMany({ where }).catch(() => undefined);
      await db.tebligat.deleteMany({ where }).catch(() => undefined);
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'da bütün uçları çalıştırır; var olmayan dosyada bugünkü yanıtlar", async () => {
    flag.off();
    const before = await footprint();
    const watched = watch();
    try {
      for (const op of OPS) {
        const calls = watched.total();
        const res = await run(op === EXECUTED ? w.u.admin : w.u.nobody, op, w.c.c6);
        expect([op[0], res.status >= 400, watched.total() > calls]).toEqual([op[0], false, true]);
      }
      expect((await run(w.u.nobody, EXECUTED, w.c.c6)).body).toEqual(NOT_ADMIN);
    } finally {
      watched.restore();
    }
    const seeded = await tebligat(w.c.c6);
    expect((await compute(w.u.nobody, seeded.id)).body).toMatchObject({ triggered: true, diff: { caseId: w.c.c6 } });
    const after = await footprint();
    expect(after.shadows).toBe(before.shadows + 1);
    expect(after.interest).not.toEqual(before.interest);
    // Olmayan dosya: doğrulama 201 + "Dosya bulunamadi" bulgusu; aşama tetiği ve politika 404; faiz ve risk kaydı dosyayı aramaz.
    expect((await run(w.u.nobody, VALIDATION[0], w.missing)).body).toMatchObject({ isValid: false, errors: [{ id: "case_not_found" }] });
    expectHiddenResponse(await run(w.u.nobody, STAGE[0], w.missing), { ...CASE_NOT_FOUND, message: "Takip bulunamadı" }, []);
    expectHiddenResponse(await run(w.u.admin, EXECUTED, w.missing), CASE_NOT_FOUND, []);
    expect((await run(w.u.nobody, CALCULATE, w.missing)).body.success).toBe(true);
    expect((await run(w.u.nobody, RISK, w.missing)).body).toEqual({ success: true });
    expectHiddenResponse(await compute(w.u.nobody, w.missing), TEBLIGAT_NOT_FOUND, []);
  });

  describe("bayrak AÇIK — kayıt üreten uç dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it("kapsam dışı dosya = olmayan dosya = başka büronun dosyası = aynı 404; hiçbir kayıt oluşmaz, servis çağrılmaz", async () => {
      const watched = watch();
      try {
        const before = await footprint();
        const targets: Array<[string, string]> = [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow].map((actor) => [actor, w.c.c6]);
        targets.push([w.u.link, w.c.b1], [w.u.allow, w.c.b1], [w.u.allow, w.missing]); // büro B dosyası (uyuşmaz CaseLawyer satırı) ve olmayan kimlik
        for (const [actor, caseId] of targets) for (const op of OPS) expectHiddenResponse(await run(actor, op, caseId), CASE_NOT_FOUND, [w.fileNo("c6"), w.fileNo("b1")]);
        expect(await footprint()).toEqual(before);
        expect(watched.total()).toBe(0);
      } finally {
        watched.restore();
      }
    });

    it("dosyayı gören bugünkü yanıtı alır, servis AYNI dosyayla çağrılır (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async () => {
      const watched = watch();
      const dosya = (name: keyof typeof watched.spies, index: number) => {
        const calls = watched.spies[name].mock.calls;
        return calls[calls.length - 1][index];
      };
      try {
        for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
          for (const op of OPS) {
            if (op === EXECUTED) continue; // yönetici yetkisi ister; aşağıda ayrıca ölçülür
            flag.off();
            const closed = await run(actor, op, w.c[k]);
            flag.on();
            const calls = watched.total();
            const open = await run(actor, op, w.c[k]);
            expect([k, op[0], open.status, watched.total() > calls]).toEqual([k, op[0], closed.status, true]);
            expect(open.status).not.toBe(404);
          }
          expect([dosya("validateGate", 0), dosya("validateAllGates", 0), dosya("triggerStage", 1), dosya("prepareForUyap", 1), dosya("logLimitationRisk", 2)]).toEqual(Array(5).fill(w.c[k]));
          expect((await http.get(actor, `/interest-engine/records?caseId=${w.c[k]}`)).body.length).toBeGreaterThan(0);
          expect((await run(actor, EXECUTED, w.c[k])).body).toEqual(NOT_ADMIN);
        }
      } finally {
        watched.restore();
      }
    });

    it("gövdedeki dosya kimliği: verilmediyse bugünkü yanıt; verilmiş ama geçersizse aynı 404", async () => {
      const before = await footprint();
      // Faiz hesabı dosya kimliği ister (bugünkü doğrulama hatası); zamanaşımı uyarısı dosya açılmadan da kaydedilir.
      expect((await http.post(w.u.nobody, "/interest-engine/calculate", calculation(undefined))).body).toMatchObject({ success: false, error: { code: "E_MISSING_REQUIRED" } });
      expect((await http.post(w.u.nobody, "/interest-engine/calculate", {})).body).toMatchObject({ success: false });
      expect((await http.post(w.u.nobody, "/limitation-engine/log-risk", risk())).body).toEqual({ success: true });
      for (const caseId of [{ not: "" }, [w.c.c4]]) {
        expectHiddenResponse(await http.post(w.u.link, "/interest-engine/calculate", calculation(caseId)), CASE_NOT_FOUND, [w.c.c4]);
        expectHiddenResponse(await http.post(w.u.link, "/limitation-engine/log-risk", risk(caseId)), CASE_NOT_FOUND, [w.c.c4]);
      }
      expect((await footprint()).interest).toEqual(before.interest);
    });

    it("süre gölge farkı: dosya tebligattan çözülür; görünmeyen / başka büro / uyuşmaz satır / olmayan = aynı 404, satır yazılmaz", async () => {
      const [hidden, foreign, mismatch, own] = [await tebligat(w.c.c6), await tebligat(w.c.b1, w.tB), await tebligat(w.c.b1), await tebligat(w.c.c4)];
      const before = await footprint();
      const targets: Array<[string, string]> = [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow].map((actor) => [actor, hidden.id]);
      targets.push([w.u.link, foreign.id], [w.u.link, mismatch.id], [w.u.allow, mismatch.id], [w.v.allow, mismatch.id], [w.u.allow, w.missing]);
      for (const [actor, id] of targets) expectHiddenResponse(await compute(actor, id), TEBLIGAT_NOT_FOUND, [w.c.c6, w.c.b1, "ALICI-"]);
      expect(await footprint()).toEqual(before);
      expect((await compute(w.u.link, own.id)).body).toMatchObject({ triggered: true, diff: { caseId: w.c.c4, sourceTebligatId: own.id } });
      expect((await compute(w.u.allow, hidden.id)).body).toMatchObject({ triggered: true, diff: { caseId: w.c.c6 } });
    });

    it("VIEWER: kayıt yazan uçlarda yazma reddi kapsamdan ÖNCE (ilişkili / kapsam dışı / olmayan aynı 403); kayıt yazmayan aşama uçları yalnız ilişkili dosyada", async () => {
      const own = await tebligat(w.c.c4);
      const before = await footprint();
      for (const caseId of [w.c.c4, w.c.c6, w.missing]) for (const op of WRITES) expect([op[0], (await run(w.u.viewer, op, caseId)).body.code]).toEqual([op[0], "VIEWER_WRITE_DENIED"]);
      for (const id of [own.id, w.missing]) expect((await compute(w.u.viewer, id)).body.code).toBe("VIEWER_WRITE_DENIED");
      for (const op of STAGE) {
        expect([op[0], (await run(w.u.viewer, op, w.c.c4)).status]).toEqual([op[0], 201]);
        for (const caseId of [w.c.c6, w.missing]) expectHiddenResponse(await run(w.u.viewer, op, caseId), CASE_NOT_FOUND, []);
      }
      expect(await footprint()).toEqual(before);
    });

    it("dosyaya bağlı olmayan saf uçlar kapsam istemez", async () => {
      const post = (path: string, body: object) => request(app.getHttpServer()).post(path).set("x-test-user-id", w.u.nobody).send(body);
      expect((await post("/interest-engine/preview", { principalAmount: 100, interestType: "LEGAL_3095", startDate: "2025-01-01", endDate: "2025-02-01" })).status).toBe(200);
      expect((await post("/limitation-engine/check", { caseType: "ILAMSIZ" })).status).toBe(201);
      expect((await post("/limitation-engine/recommend", { hasJudgment: false })).status).toBe(201);
      expect((await post("/validation-gate/bank-claim-validation", { mahiyetCode: "DIGER" })).status).toBe(201);
    });
  });

  describe("gerçek dosyada sonuç (Y-44, Y-45, Y-46)", () => {
    beforeAll(() => flag.on());

    const GATES: ReadonlyArray<readonly [path: string, gateId: string]> = [
      ["validate/GATE_1_CASE_CREATION", "GATE_1_CASE_CREATION"],
      ["case-creation", "GATE_1_CASE_CREATION"],
      ["ornek1-generation", "GATE_2_ORNEK1_GENERATION"],
      ["service-of-process", "GATE_3_SERVICE_OF_PROCESS"],
      ["uyap-integration", "GATE_4_UYAP_INTEGRATION"],
    ];
    const gate = (path: string, caseId = w.c.c4) => http.post(w.u.link, `/validation-gate/${caseId}/${path}`, {});
    const missing = async (path: string) => (await gate(path)).body.missingFields as string[];
    const debtors: string[] = [];
    const addDebtor = async (type: "COMPANY" | "ESTATE", heirs = 0, lifecycleStatus: "ACTIVE" | "PASSIVE" = "ACTIVE") => {
      const debtor = await db.debtor.create({
        data: { tenantId: w.tA, type, name: `BORCLU-${w.suffix}`, estateHeirs: { create: Array.from({ length: heirs }, (_, i) => ({ name: `MIRASCI-${i}`, address: "Sentetik adres" })) } },
      });
      debtors.push(debtor.id);
      return { debtorId: debtor.id, id: (await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: debtor.id, lifecycleStatus } })).id };
    };

    afterEach(async () => {
      await db.caseDebtor.deleteMany({ where: { debtorId: { in: debtors } } });
      await db.debtor.deleteMany({ where: { id: { in: debtors } } });
      debtors.length = 0;
    });

    it("Y-44: altı doğrulama ucu gerçek dosyada sunucu hatası vermez; kapının sonucunu döner ve kaydını yazar", async () => {
      for (const [path, gateId] of GATES) {
        const where = { tenantId: w.tA, caseId: w.c.c4, gateId: gateId as never };
        const before = await db.validationResult.count({ where });
        const res = await gate(path);
        expect([path, res.status, res.body.gateId, res.body.isValid]).toEqual([path, 201, gateId, false]);
        expect(res.body.errors.length).toBeGreaterThan(0);
        expect(await db.validationResult.count({ where })).toBe(before + 1);
      }
      const all = await gate("validate-all");
      expect([all.status, Object.keys(all.body).sort()]).toEqual([201, [...new Set(GATES.map(([, id]) => id))].sort()]);
    });

    it("Y-44: tereke kuralı yalnız tereke borçlusu olan dosyada aranır; mirasçısı olmayan tek tereke bile eksik sayılır", async () => {
      await addDebtor("COMPANY");
      for (const path of ["case-creation", "ornek1-generation"]) expect([path, await missing(path)]).toEqual([path, expect.not.arrayContaining(["case.estateHeirs"])]);
      await addDebtor("ESTATE", 1);
      expect(await missing("case-creation")).not.toContain("case.estateHeirs");
      await addDebtor("ESTATE", 0);
      for (const path of ["case-creation", "ornek1-generation"]) expect([path, await missing(path)]).toEqual([path, expect.arrayContaining(["case.estateHeirs"])]);
      expect((await gate("case-creation")).body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ message: "Tereke takibinde mirasçı bilgileri zorunludur" })]));
      expect(await missing("service-of-process")).not.toContain("case.estateHeirs");
    });

    it("Y-44: borçlu adı yanlışlıkla eksik sayılmaz; tebligat kapısı adresi seçilmemiş tek etkin borçluda bile geçmez", async () => {
      const first = await addDebtor("COMPANY");
      const second = await addDebtor("COMPANY");
      await addDebtor("COMPANY", 0, "PASSIVE"); // dosyadan çıkarılmış borçlu için adres aranmaz
      expect(await missing("case-creation")).not.toContain("case.debtors[0].name");
      const select = async (row: { id: string; debtorId: string }) => {
        const address = await db.debtorAddress.create({ data: { debtorId: row.debtorId, street: "Sentetik sokak", city: "Ankara" } as never });
        await db.caseDebtor.update({ where: { id: row.id }, data: { selectedAddressId: address.id } });
      };
      expect((await gate("service-of-process")).body.isValid).toBe(false);
      await select(first);
      expect((await gate("service-of-process")).body).toMatchObject({ isValid: false, missingFields: ["case.debtors[*].selectedAddressId"] });
      await select(second);
      expect((await gate("service-of-process")).body).toMatchObject({ isValid: true, errors: [] });
    });

    it("Y-45: uyarının başlangıç tarihi geçersizse 400 ve açık ileti döner, satır yazılmaz; geçerli tarih yazılır", async () => {
      const where = { tenantId: w.tA, userId: w.u.link };
      const before = await db.limitationRiskLog.count({ where });
      const post = (startDateInput?: unknown) => http.post(w.u.link, "/limitation-engine/log-risk", { ...risk(), startDateInput });
      for (const value of ["15.03.2024", "03.04.2024", "abc", "2024-02-30", "2024-W10", "2024-03-15T10", ""]) {
        const res = await post(value);
        expect([value, res.status, JSON.stringify(res.body).includes("YYYY-AA-GG")]).toEqual([value, 400, true]);
      }
      expect(await db.limitationRiskLog.count({ where })).toBe(before);
      for (const value of ["2024-03-15", "2024-03-15T00:00:00.000Z"]) expect([value, (await post(value)).body]).toEqual([value, { success: true }]);
      const rows = await db.limitationRiskLog.findMany({ where, orderBy: { createdAt: "desc" }, take: 2 });
      expect(rows.map((r) => r.startDateInput?.toISOString().slice(0, 10))).toEqual(["2024-03-15", "2024-03-15"]);
    });

    it("Y-45: zamanaşımı uyarısı kaydı gerçekten yazılır ve işlemi yapanın adını taşır; yazılamazsa başarı dönmez", async () => {
      const where = { tenantId: w.tA, userId: w.u.link };
      const before = await db.limitationRiskLog.count({ where });
      expect((await run(w.u.link, RISK, w.c.c4)).body).toEqual({ success: true });
      expect((await http.post(w.u.link, "/limitation-engine/log-risk", risk())).body).toEqual({ success: true });
      const rows = await db.limitationRiskLog.findMany({ where, orderBy: { createdAt: "desc" } });
      expect(rows.length).toBe(before + 2);
      expect(rows.slice(0, 2).map((r) => [r.caseId, r.claimTypeCode, r.level, r.ackAction])).toEqual([[null, "TBK_10", "RED", "PROCEED"], [w.c.c4, "TBK_10", "RED", "PROCEED"]]);
      const broken = jest.spyOn((app.get(LimitationEngineService, { strict: false }) as unknown as { prisma: PrismaClient }).prisma.limitationRiskLog, "create").mockRejectedValue(new Error("relation limitation_risk_logs GIZLI"));
      try {
        const res = await run(w.u.link, RISK, w.c.c4);
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain("GIZLI");
      } finally {
        broken.mockRestore();
      }
      expect(await db.limitationRiskLog.count({ where })).toBe(before + 2);
    });

    describe("Y-46: eylem yürütüldü kancası", () => {
      const send = (body: object, actor = w.u.admin, caseId = w.c.c1) => http.post(actor, `/policy-engine/cases/${caseId}/action-executed`, body);
      const valid = (extra: object = {}) => ({ actionCode: "REQUEST_EXPENSE", executionId: `y46-${++executionNo}-${w.suffix}`, result: { success: true }, ...extra });
      let relation: string;

      beforeAll(async () => {
        relation = (await db.lawyer.create({ data: { tenantId: w.tA, userId: w.u.admin, name: "Av", surname: "Yönetici" } })).id;
        await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: relation } });
      });
      afterAll(async () => {
        await db.caseLawyer.deleteMany({ where: { lawyerId: relation } });
        await db.lawyer.deleteMany({ where: { id: relation } });
      });

      it("dolu ve geçerli gövde kabul edilir, bir yürütme kaydı yazar; aynı yürütme kimliği ikinci kayıt açmaz", async () => {
        const body = valid();
        const rows = () => db.cpeExecutionRecord.findMany({ where: { tenantId: w.tA, executionId: body.executionId } });
        expect(await send(body)).toMatchObject({ status: 200, body: { success: true } });
        expect(await rows()).toMatchObject([{ caseId: w.c.c1, actionCode: "REQUEST_EXPENSE", status: "SUCCESS" }]);
        expect((await send(body)).body.success).toBe(true);
        expect(await rows()).toHaveLength(1);
      });

      it("boş ya da eksik gövde 400 ve açık ileti alır (500 değil); hiçbir kayıt oluşmaz, dosya değişmez", async () => {
        const before = await footprint();
        for (const [body, text] of [
          [{}, "actionCode"],
          [valid({ actionCode: "YOK_BOYLE" }), "İşlem kodu (actionCode) geçersiz"],
          [valid({ executionId: "" }), "Yürütme kimliği (executionId) boş olamaz"],
          [valid({ result: undefined }), "İşlem sonucu (result) zorunludur"],
          [valid({ result: {} }), "success"],
          [valid({ result: { success: "evet" } }), "success"],
        ] as Array<[object, string]>) {
          const res = await send(body);
          expect([res.status, JSON.stringify(res.body)]).toEqual([400, expect.stringContaining(text)]);
        }
        expect(await footprint()).toEqual(before);
      });

      it("istemci karar bağlamı ve dosya olgusu gönderemez: 400, kayıt oluşmaz", async () => {
        const before = await footprint();
        const withContext = await send(valid({ context: { actingLawyerId: "x" } }));
        expect([withContext.status, withContext.body.code]).toEqual([400, "CPE_CLIENT_CONTEXT_REJECTED"]);
        expect((await send(valid({ result: { success: true, newFacts: { "case.x": 1 } } }))).status).toBe(400);
        expect(await footprint()).toEqual(before);
      });

      it("aynı denetleyicinin öteki gövdesi ve süzgeci de sözleşmesiyle çalışır", async () => {
        const can = (body: object) => http.post(w.u.link, `/policy-engine/cases/${w.c.c4}/can-perform-action`, body);
        // Owner kararı 27.12.2026, soru 4 (E2 onaylanmadı): işlem kodu taşıyan gövde yeniden 400; kodsuz ve bağlamlı gövde de 400.
        for (const [body, text] of [
          [{ actionCode: "UYAP_QUERY" }, "property actionCode should not exist"],
          [{}, "İşlem kodu (actionCode) geçersiz"],
          [{ actionCode: "UYAP_QUERY", context: {} }, "property context should not exist"],
        ] as Array<[object, string]>) {
          const res = await can(body);
          expect([res.status, JSON.stringify(res.body)]).toEqual([400, expect.stringContaining(text)]);
        }
        expect((await http.get(w.u.link, `/policy-engine/cases/${w.c.c4}/next-actions?scope=CASE`)).body).toMatchObject({ success: true, meta: { scope: "CASE" } });
        expect((await http.get(w.u.link, `/policy-engine/cases/${w.c.c4}/next-actions?scope=YOK`)).status).toBe(400);
      });
    });
  });
});
