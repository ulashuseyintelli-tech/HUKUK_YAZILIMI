// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { A_CASE_KEYS, buildScopeApp, CASE_NOT_FOUND, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { CASE_VIEW_ALL_KEY } from "../../case/case-view-scope";
import { BankModule } from "../bank.module";
import { SETTLEMENT_VERIFY_PERMISSION_KEY } from "../settlement-verifier-authorization.service";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — banka yazma uçları.
 * Gerçek HTTP (BankModule + ValidationPipe) + tek kullanımlık PostgreSQL; JWT yerine DB kimliği. Banka sağlayıcısı YOK.
 *
 *  - `POST transactions/:id/match` dosyaya tahsilat yazar: dosya aktöre görünmüyorsa var olmayan dosyayla AYNI 404; onay
 *    jetonu üretilmez, tahsilat / yevmiye / kuyruk satırı oluşmaz. Önceden alınmış jeton da kapıyı aşmaz.
 *  - Görünmeyen dosyayla eşleşmiş hareket, yazma uçlarında var olmayan hareketle aynı 404'ü alır (eşleme çakışması sızmaz).
 *  - Kapsam işlem yetkisi ÜRETMEZ: dosyayı gören ama üyesi olmayan kişi onay adımında, insan kartı olmayan kişi 403'te kalır.
 *  - Dosyaya bağlanmamış hareketin kesinleşmesi büro düzeyidir (`bank.settlement.verify`); kapsamdan etkilenmez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Bank case write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const SECRET_KEY = "GUIDED_OPEN_CONFIRM_TOKEN_SECRET";
const TX_NOT_FOUND = { code: "RECEIPT_BANK_TRANSACTION_NOT_FOUND" };
const CANDIDATE_NOT_FOUND = { code: "BANK_SETTLEMENT_CANDIDATE_NOT_FOUND" };

describeDb("K-EK-09 — banka yazma uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const previousSecret = process.env[SECRET_KEY];
  const account = { a: "", b: "" };
  /** Avukat kartı + büro geneli görünüm + banka doğrulama yetkisi; hiçbir dosyanın üyesi değil. */
  let chief = "";

  beforeAll(async () => {
    process.env[SECRET_KEY] = randomUUID();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [BankModule]);
    w = await createScopeWorld(db, "bank-write");

    chief = (await db.user.create({ data: { tenantId: w.tA, email: `bank-write-chief-${w.suffix}@example.test`, name: "chief", surname: "KEK09", role: "USER" } })).id;
    await db.lawyer.create({ data: { tenantId: w.tA, userId: chief, name: "Av", surname: "KEK09", isActive: true } });
    const grant = (subjectUserId: string, permissionKey: string) =>
      db.permissionGrant.create({ data: { tenantId: w.tA, subjectUserId, permissionKey, effect: "ALLOW", scope: "GLOBAL" } });
    await grant(chief, CASE_VIEW_ALL_KEY);
    for (const verifier of [chief, w.u.link]) await grant(verifier, SETTLEMENT_VERIFY_PERMISSION_KEY);

    const mkAccount = async (tenantId: string, key: string) =>
      (await db.bankAccount.create({ data: { tenantId, bankCode: "0001", bankName: "Test Bankası", iban: `TRW${key}${w.suffix}`, ownerType: "TENANT", ownerName: key } })).id;
    account.a = await mkAccount(w.tA, "A");
    account.b = await mkAccount(w.tB, "B");
  });

  afterAll(async () => {
    if (previousSecret === undefined) delete process.env[SECRET_KEY];
    else process.env[SECRET_KEY] = previousSecret;
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.bankTransaction.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.bankAccount.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await db?.$disconnect();
  });

  /** Doğrulama kanıtı (değişmez satır): kesinleşmiş hareketin dayanağı ya da kesinleşme isteğinin girdisi. */
  const observedAt = new Date("2026-07-30T09:30:00.000Z");
  const mkEvidence = async (tenantId: string) => {
    const key = randomUUID();
    return db.bankSettlementEvidence.create({
      data: {
        tenantId,
        idempotencyKey: `kanit-${key}`,
        source: "SETTLEMENT_VERIFIER",
        outcome: "SETTLED",
        evidenceReference: `kanit:${key}`,
        evidenceHash: "a".repeat(64),
        actorId: `aktor-${key}`,
        observedAt,
        recordedAt: new Date("2026-07-30T09:31:00.000Z"),
      },
    });
  };
  const mkTx = async (status: "SETTLED" | "PENDING", options: { matchedCaseId?: string; office?: "a" | "b" } = {}) => {
    const tenantId = options.office === "b" ? w.tB : w.tA;
    const evidence = status === "SETTLED" ? await mkEvidence(tenantId) : null;
    const row = await db.bankTransaction.create({
      data: {
        tenantId,
        bankAccountId: account[options.office ?? "a"],
        transactionDate: new Date("2026-07-30T09:00:00.000Z"),
        amount: 500,
        currency: "TRY",
        transactionType: "INCOMING",
        candidateStatus: status,
        referenceNo: `REF-${randomUUID()}`,
        ...(evidence ? { settlementEvidenceId: evidence.id, externalSettledAt: observedAt } : {}),
        ...(options.matchedCaseId ? { isMatched: true, matchedCaseId: options.matchedCaseId, matchedCollectionId: `TAHSILAT-${randomUUID()}` } : {}),
      },
    });
    return { id: row.id, evidence };
  };

  const match = (actor: string, transactionId: string, caseId?: string, extra: object = {}) =>
    http.post(actor, `/bank/transactions/${transactionId}/match`, { ...(caseId === undefined ? {} : { caseId }), ...extra });
  const finality = (actor: string, transactionId: string, evidence: { id: string; idempotencyKey: string }) =>
    http.post(actor, `/bank/transactions/${transactionId}/finality`, { settlementEvidenceId: evidence.id, idempotencyKey: evidence.idempotencyKey });

  /** Dosyada bırakılabilecek izler: tahsilat, yevmiye, otomasyon kuyruğu, denetim (onay jetonu dosya kimliğiyle kaydedilir). */
  const traces = async (caseId: string) => ({
    collections: await db.collection.count({ where: { caseId } }),
    journals: await db.accountingJournalEntry.count({ where: { caseId } }),
    outbox: await db.icrabotOutboxAction.count({ where: { caseId } }),
    audits: await db.auditLog.count({ where: { entityId: caseId } }),
  });
  const row = (id: string) => db.bankTransaction.findUniqueOrThrow({ where: { id } });

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it("dosyayla ilişkisi olmayan avukat onay jetonunu alıp ilişkisiz dosyaya tahsilat yazar (üyelik tek başına engel değil)", async () => {
      const tx = await mkTx("SETTLED");
      const before = await traces(w.c.c6);
      const asked = await match(w.u.resp, tx.id, w.c.c6);
      expect([asked.status, asked.body.outcome, typeof asked.body.confirmation?.token]).toEqual([201, "CONFIRM_REQUIRED", "string"]);
      const written = await match(w.u.resp, tx.id, w.c.c6, { confirmationToken: asked.body.confirmation.token });
      expect([written.status, written.body.collection?.caseId]).toEqual([201, w.c.c6]);
      expect((await traces(w.c.c6)).collections).toBe(before.collections + 1);
      expect((await row(tx.id)).matchedCaseId).toBe(w.c.c6);
    });

    it("başka dosyayla eşleşmiş hareket 409 verir; doğrulama yetkilisi eşleşmiş adayı kesinleştirir", async () => {
      const matched = await mkTx("SETTLED", { matchedCaseId: w.c.c6 });
      expect((await match(w.u.link, matched.id, w.c.c4)).body).toEqual({ code: "RECEIPT_BANK_CASE_CONFLICT" });
      const pending = await mkTx("PENDING", { matchedCaseId: w.c.c6 });
      const done = await finality(w.u.link, pending.id, await mkEvidence(w.tA));
      expect([done.status, done.body.status]).toEqual([201, "TRANSITIONED"]);
    });
  });

  describe("bayrak AÇIK — POST transactions/:id/match", () => {
    beforeAll(() => flag.on());

    it("kapsam dışı dosya var olmayanla aynı 404: onay jetonu üretilmez, tahsilat / yevmiye / kuyruk satırı oluşmaz, hareket değişmez", async () => {
      const tx = await mkTx("SETTLED");
      const before = { hidden: await traces(w.c.c6), missing: await traces(w.missing), row: await row(tx.id) };
      for (const actor of [w.u.resp, w.u.link, w.u.deny, w.u.noView, w.u.nobody, w.u.admin]) {
        expectHiddenResponse(await match(actor, tx.id, w.c.c6), CASE_NOT_FOUND, [w.c.c6, w.fileNo("c6"), "token"]);
      }
      const missing = await match(chief, tx.id, w.missing);
      expect([missing.status, missing.body]).toEqual([404, CASE_NOT_FOUND]);
      expect({ hidden: await traces(w.c.c6), missing: await traces(w.missing), row: await row(tx.id) }).toEqual(before);
    });

    it("bayrak kapalıyken alınmış onay jetonu görünmeyen dosyada geçmez ve tüketilmez", async () => {
      const tx = await mkTx("SETTLED");
      flag.off();
      const asked = await match(w.u.resp, tx.id, w.c.c6);
      flag.on();
      expect(typeof asked.body.confirmation?.token).toBe("string");
      const before = await traces(w.c.c6);
      const res = await match(w.u.resp, tx.id, w.c.c6, { confirmationToken: asked.body.confirmation.token });
      expectHiddenResponse(res, CASE_NOT_FOUND, [w.c.c6]);
      expect([await traces(w.c.c6), (await row(tx.id)).isMatched]).toEqual([before, false]);
    });

    it("her görünürlük dalında yalnız görünen dosya ucun kendi kuralına ulaşır", async () => {
      const tx = await mkTx("PENDING"); // kesinleşmemiş aday: kapıdan geçen istek de tahsilat yazamaz
      for (const [label, actor, keys] of [...w.visibility, ["avukat kartlı büro geneli", chief, [...A_CASE_KEYS]] as const]) {
        for (const k of A_CASE_KEYS) {
          const res = await match(actor, tx.id, w.c[k]);
          expect([label, k, res.status === 404 && res.body?.message === CASE_NOT_FOUND.message]).toEqual([label, k, !keys.includes(k)]);
        }
      }
      expect((await row(tx.id)).isMatched).toBe(false);
    });

    it("dosyayı gören ve üyesi olan avukat eşleştirir; tahsilat yalnız o dosyaya yazılır", async () => {
      const tx = await mkTx("SETTLED");
      const before = await traces(w.c.c4);
      const res = await match(w.u.link, tx.id, w.c.c4);
      expect([res.status, res.body.collection?.caseId, res.body.transaction?.matchedCaseId]).toEqual([201, w.c.c4, w.c.c4]);
      expect((await traces(w.c.c4)).collections).toBe(before.collections + 1);
      expect(await row(tx.id)).toEqual(expect.objectContaining({ isMatched: true, matchedCaseId: w.c.c4 }));
    });

    it("kapsam işlem yetkisi üretmez: üye olmayan görüntüleyen onay adımında, insan kartı olmayan kişi 403'te kalır", async () => {
      const tx = await mkTx("SETTLED");
      const before = (await traces(w.c.c6)).collections;
      for (const [actor, k] of [[chief, "c6"], [w.u.resp, "c1"]] as const) {
        const res = await match(actor, tx.id, w.c[k]);
        expect([k, res.status, res.body.outcome]).toEqual([k, 201, "CONFIRM_REQUIRED"]);
      }
      const noCard = await match(w.u.allow, tx.id, w.c.c6);
      expect([noCard.status, noCard.body.code]).toEqual([403, "RECEIPT_HUMAN_ACTOR_PROFILE_INVALID"]);
      expect([(await traces(w.c.c6)).collections, (await row(tx.id)).isMatched]).toEqual([before, false]);
    });

    it("görünmeyen dosyayla eşleşmiş hareket var olmayan hareketle aynı 404; iki dosyayı da gören kişi bugünkü 409'u alır", async () => {
      const tx = await mkTx("SETTLED", { matchedCaseId: w.c.c6 });
      const before = await row(tx.id);
      const missing = await match(w.u.link, w.missing, w.c.c4);
      expect([missing.status, missing.body]).toEqual([404, TX_NOT_FOUND]);
      for (const actor of [w.u.link, w.u.deny]) {
        const res = await match(actor, tx.id, w.c.c4);
        expect([res.status, res.body]).toEqual([404, TX_NOT_FOUND]);
      }
      const both = await match(chief, tx.id, w.c.c4);
      expect([both.status, both.body]).toEqual([409, { code: "RECEIPT_BANK_CASE_CONFLICT" }]);
      expect(await row(tx.id)).toEqual(before);
    });

    it("iki büro: öteki büronun dosyası ve hareketi kapalıdır; ilişki–dosya uyuşmazlığı yetki üretmez", async () => {
      const txA = await mkTx("SETTLED");
      const txB = await mkTx("SETTLED", { office: "b" });
      const before = { c4: await traces(w.c.c4), b1: await traces(w.c.b1) };
      expectHiddenResponse(await match(w.v.allow, txA.id, w.c.c4), CASE_NOT_FOUND, [w.c.c4]);
      expectHiddenResponse(await match(chief, txA.id, w.c.b1), CASE_NOT_FOUND, [w.c.b1]);
      expectHiddenResponse(await match(w.u.link, txB.id, w.c.b1), CASE_NOT_FOUND, [w.c.b1]); // link'in b1'de CaseLawyer satırı var
      const foreign = await match(w.u.link, txB.id, w.c.c4);
      expect([foreign.status, foreign.body]).toEqual([404, TX_NOT_FOUND]);
      expect({ c4: await traces(w.c.c4), b1: await traces(w.c.b1) }).toEqual(before);
    });

    it("VIEWER her durumda 403 (kapsam sorusundan önce); dosya kimliği hiç verilmemişse ucun kendi 400'ü sürer", async () => {
      const tx = await mkTx("SETTLED");
      for (const caseId of [w.c.c4, w.c.c6, w.missing]) {
        const res = await match(w.u.viewer, tx.id, caseId);
        expect([res.status, res.body.code]).toEqual([403, "VIEWER_WRITE_DENIED"]);
      }
      for (const caseId of [undefined, ""]) {
        const res = await match(w.u.link, tx.id, caseId);
        expect([res.status, res.body]).toEqual([400, { code: "RECEIPT_CASE_REQUIRED" }]);
      }
    });
  });

  describe("bayrak AÇIK — kesinleşme ve doğrulama kanıtı", () => {
    beforeAll(() => flag.on());

    it("dosyaya bağlanmamış aday büro düzeyidir: doğrulama yetkisi yeter; yetkisi olmayan 403 alır", async () => {
      const tx = await mkTx("PENDING");
      const evidence = await mkEvidence(w.tA);
      const denied = await finality(w.u.allow, tx.id, evidence);
      expect(denied.status).toBe(403);
      expect((await row(tx.id)).candidateStatus).toBe("PENDING");
      const done = await finality(w.u.link, tx.id, evidence);
      expect([done.status, done.body.status]).toEqual([201, "TRANSITIONED"]);
      const again = await finality(w.u.link, tx.id, evidence);
      expect([again.status, again.body.status]).toEqual([201, "REPLAYED"]);
    });

    it("görünmeyen dosyayla eşleşmiş aday var olmayan adayla aynı 404; durum ve denetim izi değişmez; dosyayı gören yetkili kesinleştirir", async () => {
      const tx = await mkTx("PENDING", { matchedCaseId: w.c.c6 });
      const own = await mkTx("PENDING", { matchedCaseId: w.c.c4 });
      const evidence = await mkEvidence(w.tA);
      const missing = await finality(w.u.link, w.missing, evidence);
      expect([missing.status, missing.body]).toEqual([404, CANDIDATE_NOT_FOUND]);
      const before = { row: await row(tx.id), audits: await db.auditLog.count({ where: { entityId: tx.id } }) };
      const hidden = await finality(w.u.link, tx.id, evidence);
      expect([hidden.status, hidden.body]).toEqual([404, CANDIDATE_NOT_FOUND]);
      expect({ row: await row(tx.id), audits: await db.auditLog.count({ where: { entityId: tx.id } }) }).toEqual(before);
      const seen = await finality(chief, tx.id, evidence);
      expect([seen.status, seen.body.status]).toEqual([201, "TRANSITIONED"]);
      expect((await finality(w.u.link, own.id, await mkEvidence(w.tA))).body.status).toBe("TRANSITIONED");
    });

    it("doğrulama kanıtı hiçbir dosyaya bağlanmaz: kapsamdan etkilenmez, yalnız doğrulama yetkisi ister", async () => {
      const body = () => ({ idempotencyKey: randomUUID(), outcome: "SETTLED", evidenceReference: "kanit:sentetik", evidenceHash: "b".repeat(64), observedAt: observedAt.toISOString() });
      const ok = await http.post(w.u.link, "/bank/settlement-evidence", body());
      expect([ok.status, ok.body.status]).toEqual([201, "CREATED"]);
      expect((await http.post(w.u.allow, "/bank/settlement-evidence", body())).status).toBe(403);
    });
  });
});
