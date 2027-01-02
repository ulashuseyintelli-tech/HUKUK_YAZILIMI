// CaseModule grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { LegalCaseStatus, Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { CASE_NOT_FOUND, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag } from "../../../../test/p3-scope-world";
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { officeFingerprint } from "../../case/__tests__/office-fingerprint";
import { CaseModule } from "../../case/case.module";
import { OfficeApprovalExecutorModule } from "../../office-approval/office-approval-executor.module";
import { OfficeApprovalExecutorService } from "../../office-approval/office-approval-executor.service";
import { CaseStatusModule } from "../case-status.module";

/**
 * K-EK-04 (owner kararı FINAL R03 §3, 23.12.2026) — mali kapanış onayı beklerken dosyanın statüsü başka yoldan değişmez.
 *
 * Önceki davranış: `HITAM` talebi onay beklerken aynı dosya `SULH` ile onaysız kapatılabiliyor (201), bekleyen talep boşa
 * düşüyordu. Kural:
 *  1. bekleyen `FINANCIAL_CASE_CLOSE` talebi varken statü değişikliği 409 alır: kod + hangi onayın beklediği + ne yapılacağı.
 *     Dosya, statü geçmişi ve karar kaydı değişmez; ret denetime yazılır. İstenen BAŞKA bir mali kapanış statüsüyse yanıt "bekleyen
 *     kapanış onayı var" zarfıdır (201; ekran bunu kendi metniyle gösterir): ikinci talep açılmaz, ret yine denetime yazılır;
 *  2. kural, onaylanmış statü talebinin yürütücüsü ve eski `Case.status` alanı (`PUT /cases/:id`) için de geçerlidir;
 *  3. talep sonuçlanınca (onay, ret, revizyon, geri çekme) statü yeniden değişir; onaylanan kapanış kendi yolundan uygulanır;
 *  4. talebi açan ile statüyü değiştiren aynı dosya satırında sıralanır: yarışta da bekleyen onay aşılmaz;
 *  5. onaylanan kapanış, ondan önce onaylanmış statü talebiyle geri açılmaz (ilk yürütme, yeniden deneme, yarış).
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Financial close status lock requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const LOCKED = "CASE_STATUS_LOCKED_BY_PENDING_FINANCIAL_CLOSE";
const SUPERSEDED = "CASE_STATUS_APPROVAL_OLDER_THAN_FINANCIAL_CLOSE";
const lockedMessage = (label: string, day: string) =>
  `Bu dosya "${label}" statüsüyle mali kapanış onayı bekliyor (talep tarihi ${day}). Onay sonuçlanana kadar dosyanın statüsü değiştirilemez. ` +
  "Onay yetkilisi talebi Onay Kutusu'nda onaylayabilir ya da reddedebilir; talebi açan kişi Onay Kutusu'nun Taleplerim sekmesinden geri çekebilir. " +
  "Talep sonuçlandıktan sonra değişikliği yeniden yapın.";
const REASON = "EK04 gerekçe metni";

describeDb("K-EK-04 — bekleyen mali kapanış onayı statüyü kilitler (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  const scope = scopeFlag();
  const approvalGate = scopeFlag("OFFICE_APPROVAL_CHANGE_STATUS_GATE");
  const confirmGate = scopeFlag("GUIDED_OPEN_CONFIRM_GATE");
  const confirmSecret = scopeFlag("GUIDED_OPEN_CONFIRM_TOKEN_SECRET"); // teyit isteği için koşuya özgü sentetik anahtar
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  /** Bağımsız onay yetkilisi (PARTNER avukat). */
  let partner = "";
  let clientA = "";
  let seq = 0;
  const fingerprint = officeFingerprint(() => db, () => [w.tA, w.tB]);

  const send = (verb: "post" | "put", actor: string, path: string, body: object = {}) =>
    request(app.getHttpServer())[verb](path).set("x-test-user-id", actor).send(body);
  const change = (actor: string, caseId: string, status: string, reason?: string) =>
    send("post", actor, `/case-status/${caseId}/change`, { status, ...(reason ? { reason } : {}) });
  const decide = (actor: string, requestId: string, action: "approve" | "reject" | "request-revision" | "cancel") =>
    send("post", actor, `/office-approvals/${requestId}/${action}`, action === "reject" || action === "request-revision" ? { note: "EK04 karar" } : {});

  const mkCase = async () =>
    (await db.case.create({ data: { tenantId: w.tA, fileNumber: `EK04-${++seq}-${w.suffix}`, type: "GENERAL_EXECUTION", clientId: clientA, responsibleLawyerId: w.lawyer.resp } as never })).id;
  /** Dosya Sorumlusu mali kapanış ister; talep onay bekler, statü değişmez. */
  const requestClose = async (caseId: string, status: LegalCaseStatus = "HITAM") => {
    const res = await change(w.u.resp, caseId, status, "tam ödeme");
    expect([res.status, res.body.reasonCode, res.body.approval?.status]).toEqual([201, "FINANCIAL_CASE_CLOSE_REQUIRES_APPROVAL", "PENDING_APPROVAL"]);
    return res.body.approval.requestId as string;
  };
  const requests = (caseId: string, where: Prisma.OfficeApprovalRequestWhereInput = {}) =>
    db.officeApprovalRequest.findMany({ where: { tenantId: w.tA, targetRef: caseId, ...where }, select: { id: true, actionCode: true, status: true } });
  const state = async (caseId: string) => ({
    ...(await db.case.findUniqueOrThrow({
      where: { id: caseId },
      select: { caseStatus: true, status: true, notes: true, isAutomationEnabled: true, nextActionAt: true, updatedAt: true },
    })),
    history: await db.caseStatusHistory.findMany({
      where: { caseId }, orderBy: { createdAt: "asc" }, select: { fromStatus: true, toStatus: true, changedById: true, approvalRequestId: true },
    }),
    decisions: await db.decisionLog.count({ where: { caseId } }),
  });
  const refusals = (caseId: string) => db.auditLog.findMany({ where: { tenantId: w.tA, entityType: "CASE", entityId: caseId, reasonCode: LOCKED } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    process.env.GUIDED_OPEN_CONFIRM_TOKEN_SECRET = randomUUID();
    app = await buildScopeApp(() => db, [CaseModule, CaseStatusModule, OfficeApprovalExecutorModule]);
    w = await createScopeWorld(db, "ek04");
    partner = (await db.user.create({ data: { tenantId: w.tA, email: `ek04-partner-${w.suffix}@example.test`, name: "partner", surname: "P3", role: "USER" } })).id;
    await db.lawyer.create({ data: { tenantId: w.tA, userId: partner, name: "Av", surname: "Ortak", isActive: true, lawyerRank: "PARTNER", tckn: "10000000146" } });
    // Onay kararı iki tarafın da kimliği kanıtlı kişi olmasını ister (B03-b): talep açanların kartı da TCKN taşır; numaralar üretilmiştir.
    await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { tckn: "20000000046" } });
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { tckn: "30000000014" } });
    // Kapanışı izinsiz kişi tek başına yapamaz (soru 61-A) ve mali kapanışı büronun mali yetki sahibi ile ikinci mali yetkilisi onaylar (soru 51-B).
    clientA = (await bindScopeWorldClients(db, w, [w.u.resp, w.u.link, w.u.creator])).A;
    await grantClientFinance(db, w.tA, partner, clientA);
    await appointFinanceManager(db, w.tA, partner);
    await appointSecondFinanceApprover(db, w.tA, w.u.link);
  });

  beforeEach(() => {
    scope.off();
    approvalGate.off();
    confirmGate.off();
  });

  afterAll(async () => {
    scope.restore();
    approvalGate.restore();
    confirmGate.restore();
    confirmSecret.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.officeApprovalRequest.deleteMany({ where: { tenantId: { in: tenants } } }).catch(() => undefined);
    });
    await db.$disconnect();
  });

  it.each(["SULH", "FERAGAT", "AZIL", "ISLEMDE", "DERKENAR", "DERDEST"])(
    "onay beklerken %s 409 alır: hangi onayın beklediğini ve ne yapılacağını söyler; reddin yazdığı tek satır denetim kaydıdır",
    async (status) => {
      const caseId = await mkCase();
      const requestId = await requestClose(caseId);
      await db.officeApprovalRequest.update({ where: { id: requestId }, data: { createdAt: new Date("2026-12-22T22:30:00Z") } }); // TSİ 23.12.2026 01:30
      await db.auditLog.deleteMany({ where: { tenantId: w.tA } });
      const [before, rows] = [await state(caseId), await fingerprint()];

      const res = await change(w.u.link, caseId, status, REASON);

      expect([res.status, res.body]).toEqual([409, { code: LOCKED, message: lockedMessage("Hitam", "23.12.2026"), approvalRequestId: requestId }]);
      expect(await state(caseId)).toEqual(before);
      const audit = await db.auditLog.findMany({ where: { tenantId: w.tA } });
      expect(audit).toEqual([
        expect.objectContaining({
          action: "CASE_STATUS_CHANGE_REFUSED", entityType: "CASE", entityId: caseId, userId: w.u.link, decisionResult: "DENY", reasonCode: LOCKED,
          metadata: { approvalRequestId: requestId, refusedStatus: status },
        }),
      ]);
      expect(JSON.stringify(audit)).not.toContain(REASON);
      await db.auditLog.deleteMany({ where: { tenantId: w.tA } });
      expect(await fingerprint()).toBe(rows);
    },
  );

  it("aynı kapanış yeniden istenince tek talep kalır; başka kapanış statüsü ikinci talep açmaz, statü değişmez, ret denetime yazılır", async () => {
    const caseId = await mkCase();
    const requestId = await requestClose(caseId);
    const again = await change(w.u.link, caseId, "HITAM", "tam ödeme");
    expect([again.status, again.body.reasonCode, again.body.approval.requestId]).toEqual([201, "FINANCIAL_CASE_CLOSE_REQUIRES_APPROVAL", requestId]);
    expect(await refusals(caseId)).toEqual([]); // aynı isteğin yinelenmesi ret değildir
    const other = await change(w.u.link, caseId, "BATAK", REASON);
    expect([other.status, other.body.reasonCode, other.body.approval.requestId]).toEqual([201, "FINANCIAL_CASE_CLOSE_PENDING_EXISTS", requestId]);
    const refused = await refusals(caseId);
    expect(refused).toEqual([
      expect.objectContaining({
        action: "CASE_STATUS_CHANGE_REFUSED", userId: w.u.link, decisionResult: "DENY", metadata: { approvalRequestId: requestId, refusedStatus: "BATAK" },
      }),
    ]);
    expect(JSON.stringify(refused)).not.toContain(REASON);
    expect(await requests(caseId)).toEqual([{ id: requestId, actionCode: "FINANCIAL_CASE_CLOSE", status: "PENDING_APPROVAL" }]);
    expect(await state(caseId)).toMatchObject({ caseStatus: "DERDEST", isAutomationEnabled: true, history: [], decisions: 0 });
  });

  it.each([
    ["reddedilince", (id: string) => decide(partner, id, "reject")],
    ["revizyon istenince", (id: string) => decide(partner, id, "request-revision")],
    ["talebi açan geri çekince", (id: string) => decide(w.u.resp, id, "cancel")],
  ])("talep %s statü yeniden değişir", async (_label, conclude) => {
    const caseId = await mkCase();
    const requestId = await requestClose(caseId);
    expect((await change(w.u.link, caseId, "SULH", REASON)).status).toBe(409);
    expect((await conclude(requestId)).status).toBe(201);
    const res = await change(w.u.link, caseId, "SULH", REASON);
    expect([res.status, res.body.success]).toEqual([201, true]);
    expect(await state(caseId)).toMatchObject({
      caseStatus: "SULH", isAutomationEnabled: false, decisions: 1,
      history: [{ fromStatus: "DERDEST", toStatus: "SULH", changedById: w.u.link, approvalRequestId: null }],
    });
  });

  it("meşru onay yolu bozulmaz: onaylanan kapanış uygulanır, ardından statü yeniden değişir", async () => {
    const caseId = await mkCase();
    const requestId = await requestClose(caseId);
    expect((await change(w.u.link, caseId, "SULH")).status).toBe(409);
    const approved = await decide(partner, requestId, "approve");
    expect([approved.status, approved.body.data?.status, approved.body.data?.executionStatus]).toEqual([201, "APPROVED", "SUCCEEDED"]);
    const closed = { fromStatus: "DERDEST", toStatus: "HITAM", changedById: partner, approvalRequestId: requestId };
    expect(await state(caseId)).toMatchObject({ caseStatus: "HITAM", isAutomationEnabled: false, history: [closed], decisions: 1 });
    expect((await change(w.u.link, caseId, "ISLEMDE", "yeniden açıldı")).status).toBe(201);
    expect((await state(caseId)).history).toEqual([closed, { fromStatus: "HITAM", toStatus: "ISLEMDE", changedById: w.u.link, approvalRequestId: null }]);
  });

  it("yalnız bu dosyanın bekleyen mali kapanışı engeller: başka büro, başka dosya, başka işlem ve sonuçlanmış talepler engellemez", async () => {
    const [caseId, otherCaseId] = [await mkCase(), await mkCase()];
    const row = (data: Partial<Prisma.OfficeApprovalRequestUncheckedCreateInput>) =>
      db.officeApprovalRequest.create({
        data: {
          tenantId: w.tA, actionCode: "FINANCIAL_CASE_CLOSE", targetType: "LegalCase", targetRef: caseId, requesterUserId: w.u.resp,
          savedIntent: { status: "HITAM" }, payloadHash: "ek04", ...data,
        },
      });
    await row({ tenantId: w.tB });
    await row({ targetRef: otherCaseId });
    await row({ actionCode: "CHANGE_STATUS" });
    await row({ targetType: "COLLECTION" });
    for (const status of ["APPROVED", "REJECTED", "REVISION_REQUESTED", "CANCELLED", "EXPIRED"] as const) await row({ status });
    expect((await change(w.u.link, caseId, "SULH")).status).toBe(201);
    expect((await change(w.u.link, otherCaseId, "SULH")).status).toBe(409);
  });

  it.each([
    ["onay kapısı zorunlu", "OFFICE_APPROVAL_CHANGE_STATUS_GATE", "enforce", "APPROVAL_REQUIRED"],
    ["onay kapısı kayıt kipinde", "OFFICE_APPROVAL_CHANGE_STATUS_GATE", "create", undefined],
    ["teyit kapısı açık", "GUIDED_OPEN_CONFIRM_GATE", "on", "CONFIRM_REQUIRED"],
  ])("%s olsa da 409 döner; ikinci onay talebi ya da teyit isteği üretilmez", async (_label, flag, value, openOutcome) => {
    const [caseId, freeCaseId] = [await mkCase(), await mkCase()];
    const requestId = await requestClose(caseId);
    process.env[flag] = value;
    const res = await change(w.u.link, caseId, "SULH", REASON);
    expect([res.status, res.body.code, res.body.approvalRequestId]).toEqual([409, LOCKED, requestId]);
    expect((await requests(caseId)).map((r) => r.id)).toEqual([requestId]);
    expect((await state(caseId)).caseStatus).toBe("DERDEST");
    // Karşı örnek: bekleyen kapanış yokken kapı bugünkü gibi çalışır.
    const free = await change(w.u.link, freeCaseId, "SULH", REASON);
    expect([free.status, free.body.outcome]).toEqual([201, openOutcome]);
  });

  it("onaylanmış statü talebinin yürütücüsü de bekleyen kapanışı aşamaz; kapanış reddedilince uygulanır", async () => {
    const caseId = await mkCase();
    process.env.OFFICE_APPROVAL_CHANGE_STATUS_GATE = "enforce";
    const asked = await change(w.u.link, caseId, "SULH", REASON);
    const changeRequestId = asked.body.approval?.requestId as string;
    approvalGate.off();
    expect((await decide(partner, changeRequestId, "approve")).status).toBe(201);
    const closeRequestId = await requestClose(caseId);
    const executor = app.get(OfficeApprovalExecutorService, { strict: false });

    expect((await executor.execute(changeRequestId, w.tA, w.u.admin)).executionStatus).toBe("FAILED");
    expect(await state(caseId)).toMatchObject({ caseStatus: "DERDEST", history: [], decisions: 0 });
    expect(await refusals(caseId)).toEqual([expect.objectContaining({ userId: partner, metadata: { approvalRequestId: closeRequestId, refusedStatus: "SULH" } })]);

    expect((await decide(partner, closeRequestId, "reject")).status).toBe(201);
    expect((await executor.executeRetry(changeRequestId, w.tA, w.u.admin, 3)).executionStatus).toBe("SUCCEEDED");
    expect(await state(caseId)).toMatchObject({ caseStatus: "SULH", history: [{ fromStatus: "DERDEST", toStatus: "SULH", changedById: partner, approvalRequestId: changeRequestId }] });
  });

  /** Statü talebi açılır ve onaylanır; henüz yürütülmez (zamanlayıcının işi). */
  const approvedChange = async (caseId: string, status: string) => {
    process.env.OFFICE_APPROVAL_CHANGE_STATUS_GATE = "enforce";
    const asked = await change(w.u.link, caseId, status, REASON);
    approvalGate.off();
    const requestId = asked.body.approval?.requestId as string;
    expect((await decide(partner, requestId, "approve")).status).toBe(201);
    return requestId;
  };

  it.each([
    ["kapanış beklerken reddedilen talebin yeniden denemesi", true],
    ["kapanıştan önce onaylanmış, henüz yürütülmemiş talep", false],
  ])("onaylanan kapanış eski onayla geri açılmaz: %s", async (_label, triedWhilePending) => {
    const caseId = await mkCase();
    const executor = app.get(OfficeApprovalExecutorService, { strict: false });
    const changeRequestId = await approvedChange(caseId, "ISLEMDE");
    const closeRequestId = await requestClose(caseId);
    if (triedWhilePending) expect((await executor.execute(changeRequestId, w.tA, w.u.admin)).executionStatus).toBe("FAILED");
    expect((await decide(partner, closeRequestId, "approve")).status).toBe(201);
    const closed = await state(caseId);
    expect(closed).toMatchObject({ caseStatus: "HITAM", isAutomationEnabled: false, history: [{ fromStatus: "DERDEST", toStatus: "HITAM" }] });

    const late = triedWhilePending
      ? await executor.executeRetry(changeRequestId, w.tA, w.u.admin, 3)
      : await executor.execute(changeRequestId, w.tA, w.u.admin);
    expect(late.executionStatus).toBe("FAILED");
    expect(await state(caseId)).toEqual(closed);
    expect(await db.auditLog.findMany({ where: { tenantId: w.tA, entityType: "CASE", entityId: caseId, reasonCode: SUPERSEDED } })).toEqual([
      expect.objectContaining({
        action: "CASE_STATUS_CHANGE_REFUSED", userId: partner, decisionResult: "DENY",
        metadata: { approvalRequestId: closeRequestId, refusedStatus: "ISLEMDE" },
      }),
    ]);

    // Karşı örnek: kapanıştan SONRA onaylanan talep dosyayı bugünkü gibi değiştirir.
    const reopenId = await approvedChange(caseId, "DERKENAR");
    expect((await executor.execute(reopenId, w.tA, w.u.admin)).executionStatus).toBe("SUCCEEDED");
    expect((await state(caseId)).caseStatus).toBe("DERKENAR");
  });

  it("genel dosya güncellemesinin eski durum alanı da kilitlidir; durumu değiştirmeyen güncelleme sürer", async () => {
    const caseId = await mkCase();
    const requestId = await requestClose(caseId);
    const before = await state(caseId);
    const path = `/cases/${caseId}`;
    const res = await send("put", w.u.link, path, { status: "CLOSED", notes: "EK04 not" });
    expect([res.status, res.body.code, res.body.approvalRequestId]).toEqual([409, LOCKED, requestId]);
    expect(await state(caseId)).toEqual(before);
    expect(await refusals(caseId)).toEqual([
      expect.objectContaining({ action: "CASE_STATUS_CHANGE_REFUSED", userId: w.u.link, decisionResult: "DENY", metadata: { approvalRequestId: requestId, refusedStatus: "CLOSED" } }),
    ]);
    expect((await send("put", w.u.link, path, { status: "ACTIVE", notes: "EK04 not" })).status).toBe(200);
    expect(await state(caseId)).toMatchObject({ status: "ACTIVE", notes: "EK04 not" });
    expect((await decide(partner, requestId, "reject")).status).toBe(201);
    expect((await send("put", w.u.link, path, { status: "CLOSED" })).status).toBe(200);
    expect((await state(caseId)).status).toBe("CLOSED");
  });

  it("dosyayı göremeyen kullanıcı bekleyen onayı öğrenemez: var olmayan dosyayla aynı 404, kayıt yok", async () => {
    const caseId = await mkCase();
    const requestId = await requestClose(caseId);
    expectHiddenResponse(await change(w.v.allow, caseId, "SULH"), CASE_NOT_FOUND, [requestId]); // başka büro
    scope.on();
    for (const actor of [w.u.link, w.u.admin]) {
      expectHiddenResponse(await change(actor, caseId, "SULH"), CASE_NOT_FOUND, [requestId]);
      expectHiddenResponse(await send("put", actor, `/cases/${caseId}`, { status: "CLOSED" }), CASE_NOT_FOUND, [requestId]);
    }
    expect(await refusals(caseId)).toEqual([]);
    expect((await change(w.u.resp, caseId, "SULH")).body.code).toBe(LOCKED); // dosyayı gören aynı istekte 409 alır
  });

  describe("yarış", () => {
    /** Dosya satırını dışarıdan kilitler; `free` ile (varsa değişikliği işleyerek) bırakır. */
    const holdCase = async (caseId: string, mutate?: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      let release!: () => void;
      let locked!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const ready = new Promise<void>((resolve) => (locked = resolve));
      const done = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "id" = ${caseId} FOR UPDATE`;
        await mutate?.(tx);
        locked();
        await gate;
      }, { timeout: 60_000 });
      await Promise.race([ready, done]);
      return { free: async () => { release(); await done; } };
    };
    /** İstekler gerçekten dosya kilidinde beklerken döner: bekleyen sorgu görülmeden yarış kurulmuş sayılmaz. */
    const waitForCaseWaiters = async (expected: number) => {
      for (let i = 0; ; i++) {
        const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"Case"%'`;
        if (n >= expected) return;
        if (i > 200) throw new Error(`Dosya kilidinde ${expected} istek beklemedi (görülen: ${n})`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    /** İki işlemi verilen sırayla dosya kilidine sokar, sonra kilidi bırakır. */
    const inOrder = async <A, B>(caseId: string, first: () => PromiseLike<A>, second: () => PromiseLike<B>): Promise<[A, B]> => {
      const lock = await holdCase(caseId);
      const started: Array<Promise<unknown>> = [];
      try {
        started.push(Promise.resolve(first().then((res) => res)));
        await waitForCaseWaiters(1);
        started.push(Promise.resolve(second().then((res) => res)));
        await waitForCaseWaiters(2);
      } finally {
        await lock.free();
        await Promise.allSettled(started);
      }
      return Promise.all(started) as Promise<[A, B]>;
    };

    it.each([
      ["statü değişikliği", (caseId: string) => change(w.u.link, caseId, "SULH", REASON)],
      ["eski durum alanı", (caseId: string) => send("put", w.u.link, `/cases/${caseId}`, { status: "CLOSED" })],
    ])("kapanış talebi önce yazıldıysa ön denetimi geçmiş %s kilit altında 409 alır", async (_label, bypass) => {
      const caseId = await mkCase();
      const before = await state(caseId);
      const [close, late] = await inOrder(caseId, () => change(w.u.resp, caseId, "HITAM"), () => bypass(caseId));
      expect([close.status, close.body.outcome]).toEqual([201, "APPROVAL_REQUIRED"]);
      expect([late.status, late.body.code, late.body.approvalRequestId]).toEqual([409, LOCKED, close.body.approval.requestId]);
      expect(await state(caseId)).toEqual(before);
      expect(await refusals(caseId)).toHaveLength(1);
    });

    it("statü değişikliği önce yazıldıysa korunur; talep ondan sonra açılır ve sonraki değişikliği kilitler", async () => {
      const caseId = await mkCase();
      const [changed, close] = await inOrder(caseId, () => change(w.u.link, caseId, "SULH"), () => change(w.u.resp, caseId, "HITAM"));
      expect([changed.status, changed.body.success, close.status, close.body.outcome]).toEqual([201, true, 201, "APPROVAL_REQUIRED"]);
      expect((await state(caseId)).caseStatus).toBe("SULH");
      expect((await change(w.u.link, caseId, "ISLEMDE")).status).toBe(409);
    });

    it.each([
      ["aynı", "HITAM", "FINANCIAL_CASE_CLOSE_REQUIRES_APPROVAL", []],
      ["farklı", "INFAZ", "FINANCIAL_CASE_CLOSE_PENDING_EXISTS", ["INFAZ"]],
    ])("eşzamanlı iki kapanış talebinden (%s statü) tek talep kalır", async (_label, second, reasonCode, refusedStatuses) => {
      const caseId = await mkCase();
      const [a, b] = await inOrder(caseId, () => change(w.u.resp, caseId, "HITAM"), () => change(w.u.link, caseId, second));
      expect([a.status, b.status, b.body.reasonCode, b.body.approval.requestId]).toEqual([201, 201, reasonCode, a.body.approval.requestId]);
      expect(await requests(caseId)).toHaveLength(1);
      expect((await refusals(caseId)).map((row) => (row.metadata as { refusedStatus: string }).refusedStatus)).toEqual(refusedStatuses);
    });

    it("onay uygulanırken gelen statü değişikliği 409 alır, onayı bozmaz; onay bitince yeniden mümkündür", async () => {
      const caseId = await mkCase();
      const requestId = await requestClose(caseId);
      const lock = await holdCase(caseId);
      const approval = decide(partner, requestId, "approve").then((res) => res);
      let during: request.Response | undefined;
      try {
        await waitForCaseWaiters(1);
        during = await change(w.u.link, caseId, "SULH");
      } finally {
        await lock.free();
        await approval.catch(() => undefined);
      }
      expect([during?.status, during?.body.code]).toEqual([409, LOCKED]);
      expect((await approval).status).toBe(201);
      expect((await state(caseId)).caseStatus).toBe("HITAM");
      expect((await change(w.u.link, caseId, "ISLEMDE")).status).toBe(201);
    });

    it("onay ile statü değişiklikleri birlikte gelince kapanış yalnız onayla, bir kez uygulanır; kilit düğümü ya da 500 olmaz", async () => {
      for (let round = 0; round < 6; round++) {
        const caseId = await mkCase();
        const requestId = await requestClose(caseId);
        const [approval, ...changes] = await Promise.all([
          decide(partner, requestId, "approve"), change(w.u.link, caseId, "SULH"), change(w.u.creator, caseId, "FERAGAT"),
        ]);
        expect(approval.status).toBe(201);
        for (const res of changes) expect([201, 409]).toContain(res.status);
        const { history } = await state(caseId);
        // Onaydan önce hiçbir değişiklik geçmez: ilk satır onaylı kapanıştır; başarılı değişiklikler ondan sonra gelir.
        expect(history[0]).toEqual({ fromStatus: "DERDEST", toStatus: "HITAM", changedById: partner, approvalRequestId: requestId });
        expect(history).toHaveLength(1 + changes.filter((res) => res.status === 201).length);
      }
    });

    it("onay sürerken yinelenen kapanış isteği hangi sırada gelirse gelsin kilit düğümü yaratmaz", async () => {
      for (const approvalFirst of [true, false]) {
        const caseId = await mkCase();
        const requestId = await requestClose(caseId);
        const approve = () => decide(partner, requestId, "approve");
        const repeat = () => change(w.u.resp, caseId, "HITAM", "tam ödeme");
        const results = await inOrder(caseId, approvalFirst ? approve : repeat, approvalFirst ? repeat : approve);
        expect(results.map((res) => res.status)).toEqual([201, 201]);
        expect((await state(caseId)).history).toEqual([{ fromStatus: "DERDEST", toStatus: "HITAM", changedById: partner, approvalRequestId: requestId }]);
      }
    });

    it.each([true, false])("eski onaylı statü talebi ile kapanış onayı yarışınca dosya kapalı kalır (kilide önce onay girer: %s)", async (approvalFirst) => {
      const caseId = await mkCase();
      const changeRequestId = await approvedChange(caseId, "ISLEMDE");
      const closeRequestId = await requestClose(caseId);
      const approve = () => decide(partner, closeRequestId, "approve").then((res) => res.status);
      const execute = () =>
        app.get(OfficeApprovalExecutorService, { strict: false }).execute(changeRequestId, w.tA, w.u.admin).then((row) => row.executionStatus);
      const results = approvalFirst ? await inOrder(caseId, approve, execute) : (await inOrder(caseId, execute, approve)).reverse();
      expect(results).toEqual([201, "FAILED"]);
      expect(await state(caseId)).toMatchObject({
        caseStatus: "HITAM", history: [{ fromStatus: "DERDEST", toStatus: "HITAM", changedById: partner, approvalRequestId: closeRequestId }],
      });
    });

    it("bayat okumayla aynı eski durumu gönderen güncelleme eşzamanlı durum değişikliğini geri almaz", async () => {
      const caseId = await mkCase();
      const lock = await holdCase(caseId, (tx) => tx.case.update({ where: { id: caseId }, data: { status: "CLOSED" } }));
      const late = send("put", w.u.link, `/cases/${caseId}`, { status: "ACTIVE", notes: "EK04 not" }).then((res) => res);
      try {
        await waitForCaseWaiters(1);
      } finally {
        await lock.free();
        await late.catch(() => undefined);
      }
      expect((await late).status).toBe(200);
      expect(await state(caseId)).toMatchObject({ status: "CLOSED", notes: "EK04 not" });
    });

    it("kilitte beklerken statü değiştiyse geçmiş satırı güncel statüden yazılır", async () => {
      const caseId = await mkCase();
      const lock = await holdCase(caseId, (tx) => tx.case.update({ where: { id: caseId }, data: { caseStatus: "ISLEMDE" } }));
      const late = change(w.u.link, caseId, "SULH").then((res) => res);
      try {
        await waitForCaseWaiters(1);
      } finally {
        await lock.free();
        await late.catch(() => undefined);
      }
      expect((await late).status).toBe(201);
      expect((await state(caseId)).history).toEqual([{ fromStatus: "ISLEMDE", toStatus: "SULH", changedById: w.u.link, approvalRequestId: null }]);
    });
  });
});
