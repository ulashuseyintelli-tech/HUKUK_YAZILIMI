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
import { grantClientFinance } from "../../../../test/finance-access";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import * as boundary from "../../../common/f03-boundary";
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
 *  - Sahibi müvekkil olan ESKİ hesap satırı (yeni müvekkil hesabı müvekkil profilindedir, H-13/A) müvekkilin adını ve IBAN'ını taşır:
 *    hesap uçlarında yalnız aktörün gördüğü bir dosyanın müvekkili için vardır. Büro hesapları değişmez.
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

    // Eşleştirme tahsilat yazar (soru 61-A): dosyaların müvekkili vardır ve konusu dosya kapsamı / işlem yetkisi olan kişiler onun mali iznini taşır.
    const party = (await db.client.create({ data: { tenantId: w.tA, type: "PERSON", name: `MUVEKKIL-ortak-${w.suffix}` } as never })).id;
    for (const k of A_CASE_KEYS) await db.caseClient.create({ data: { caseId: w.c[k], clientId: party, role: "ALACAKLI" } });
    for (const actor of new Set([chief, ...w.visibility.map(([, id]) => id)])) await grantClientFinance(db, w.tA, actor, party);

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
        await db.bankIntegrationLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.bankTransaction.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.bankAccount.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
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
  const mkTx = async (status: "SETTLED" | "PENDING", options: { matchedCaseId?: string; office?: "a" | "b"; accountId?: string } = {}) => {
    const tenantId = options.office === "b" ? w.tB : w.tA;
    const evidence = status === "SETTLED" ? await mkEvidence(tenantId) : null;
    const row = await db.bankTransaction.create({
      data: {
        tenantId,
        bankAccountId: options.accountId ?? account[options.office ?? "a"],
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

    it("dosya kimliği verilmeyen istek de gizli hareketi var olmayandan ayırt ettirmez", async () => {
      const tx = await mkTx("SETTLED", { matchedCaseId: w.c.c6 });
      for (const caseId of [undefined, "", "  "]) {
        const missing = await match(w.u.link, w.missing, caseId);
        const hidden = await match(w.u.link, tx.id, caseId);
        expect([caseId, hidden.status, hidden.body]).toEqual([caseId, missing.status, missing.body]);
      }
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

  describe("sahibi müvekkil olan eski hesap satırı", () => {
    /** Hesap anahtarı = müvekkilin dosyası; `bos` = dosyası olmayan müvekkil, `sahipsiz` = sahibi yazılmamış eski satır. */
    const client = {} as Record<"c4" | "c6" | "bos", string>;
    const owned = {} as Record<"c4" | "c6" | "bos" | "sahipsiz", string>;
    const iban = (key: string) => `TRM${key}${w.suffix}`.toUpperCase(); // havale ucu IBAN'ı büyük harfe çevirip arar
    const list = async (actor: string, query = "") => {
      const res = await http.get(actor, `/bank/accounts${query}`);
      return { status: res.status, ids: ((res.body ?? []) as Array<{ id: string }>).map((a) => a.id).sort(), text: JSON.stringify(res.body ?? {}) };
    };
    const transfer = (actor: string, fromIban: string) => http.post(actor, "/bank/transfer", { fromIban, toIban: "TR000000000000000000000000", amount: 1 });
    const logs = () => db.bankIntegrationLog.count({ where: { tenantId: w.tA } });

    beforeAll(async () => {
      for (const key of ["c4", "c6", "bos"] as const) {
        client[key] = (await db.client.create({ data: { tenantId: w.tA, type: "PERSON", name: `MUVEKKIL-${key}-${w.suffix}` } as never })).id;
        if (key !== "bos") await db.caseClient.create({ data: { caseId: w.c[key], clientId: client[key], role: "ALACAKLI" } });
      }
      // Konu dosya kapsamıdır: hareketi işleyen iki kişinin mali izni tamdır, ret yalnız dosya kapsamından gelir.
      for (const actor of [w.u.link, chief]) await grantClientFinance(db, w.tA, actor, ...Object.values(client));
      for (const key of ["c4", "c6", "bos", "sahipsiz"] as const) {
        const ownerId = key === "sahipsiz" ? null : client[key];
        owned[key] = (
          await db.bankAccount.create({ data: { tenantId: w.tA, bankCode: "0001", bankName: "Test Bankası", iban: iban(key), ownerType: "CLIENT", ownerId, ownerName: `MUVEKKIL-${key}-${w.suffix}` } })
        ).id;
      }
    });

    it("bayrak KAPALI (varsayılan): ilişkisiz kişi bütün müvekkil hesaplarını adı ve IBAN'ıyla listeler (karakterizasyon)", async () => {
      flag.off();
      const seen = await list(w.u.nobody);
      expect([seen.status, seen.ids]).toEqual([200, [account.a, ...Object.values(owned)].sort()]);
      expect([seen.text.includes(`MUVEKKIL-c6-${w.suffix}`), seen.text.includes(iban("c6"))]).toEqual([true, true]);
    });

    it("bayrak AÇIK, liste: büro hesabı herkese; müvekkil hesabı yalnız görünen dosyanın müvekkili için; bağlanamayan satır yalnız büro geneli izinle", async () => {
      flag.on();
      for (const [label, actor, visible] of [...w.visibility, ["VIEWER (atanmış)", w.u.viewer, ["c4"]] as const]) {
        const full = actor === w.u.allow;
        const mine = full ? Object.values(owned) : visible.includes("c4") ? [owned.c4] : [];
        const seen = await list(actor);
        expect([label, seen.status, seen.ids]).toEqual([label, 200, [account.a, ...mine].sort()]);
        for (const key of ["c4", "c6", "bos", "sahipsiz"] as const) {
          const sees = mine.includes(owned[key]);
          expect([label, key, seen.text.includes(`MUVEKKIL-${key}-${w.suffix}`), seen.text.includes(iban(key))]).toEqual([label, key, sees, sees]);
        }
      }
    });

    it("bayrak AÇIK, süzgeç: gizli müvekkilin hesabı var olmayan müvekkilinkiyle aynı boş listeyi verir; öteki büro yalnız kendi hesabını görür", async () => {
      flag.on();
      const missing = await list(w.u.link, `?ownerType=CLIENT&ownerId=${w.missing}`);
      expect([missing.status, missing.text]).toEqual([200, "[]"]);
      expect(await list(w.u.link, `?ownerType=CLIENT&ownerId=${client.c6}`)).toEqual(missing);
      expect((await list(w.u.link, `?ownerType=CLIENT&ownerId=${client.c4}`)).ids).toEqual([owned.c4]);
      expect((await list(w.v.allow)).ids).toEqual([account.b]);
    });

    it("bayrak AÇIK, kısıtlı salt okuma profili: sahip kimliği okunamadığı için müvekkil hesabı görünen dosyada da dönmez; büro hesabı döner", async () => {
      flag.on();
      const original = boundary.limited;
      try {
        Object.assign(boundary, { limited: true });
        const seen = await list(w.u.link);
        expect([seen.status, seen.ids]).toEqual([200, [account.a]]);
        expect((await list(w.u.allow)).ids).toEqual([account.a, ...Object.values(owned)].sort()); // büro geneli izin: bugünkü sorgu
      } finally {
        Object.assign(boundary, { limited: original });
      }
    });

    it("bayrak AÇIK, bakiye / eşitleme / havale: gizli müvekkilin hesabı var olmayan hesapla aynı yanıtı alır, işlem kaydı yazılmaz; görünende uca ulaşılır", async () => {
      flag.on();
      const before = await logs();
      for (const key of ["c6", "bos", "sahipsiz"] as const) {
        for (const [name, run] of [
          ["bakiye", (id: string) => http.get(w.u.link, `/bank/accounts/${id}/balance`)],
          ["eşitleme", (id: string) => http.post(w.u.link, `/bank/accounts/${id}/sync`, {})],
        ] as const) {
          const missing = await run(w.missing);
          const hidden = await run(owned[key]);
          expect([key, name, missing.status]).toEqual([key, name, 404]);
          expect([key, name, hidden.status, hidden.body]).toEqual([key, name, missing.status, missing.body]);
        }
        const missing = await transfer(w.u.link, iban("yok"));
        const hidden = await transfer(w.u.link, iban(key));
        expect([key, missing.body.errorCode]).toEqual([key, "ACCOUNT_NOT_FOUND"]);
        expect([key, hidden.status, hidden.body]).toEqual([key, missing.status, missing.body]);
      }
      expect(await logs()).toBe(before);

      // Görünen müvekkilin hesabı ve büro hesabı ucun kendi yanıtına ulaşır (entegrasyon yok → 503 / NOT_INTEGRATED).
      for (const id of [owned.c4, account.a]) expect([id, (await http.get(w.u.link, `/bank/accounts/${id}/balance`)).status]).toEqual([id, 503]);
      expect((await transfer(w.u.link, iban("c4"))).body.errorCode).toBe("NOT_INTEGRATED");
      expect((await http.post(w.u.link, `/bank/accounts/${owned.c4}/sync`, {})).status).not.toBe(404);
    });

    it("bayrak AÇIK, eşleştirme / kesinleştirme: gizli müvekkilin hesabındaki hareket var olmayan hareketle aynı 404; hareket ve dosya değişmez", async () => {
      flag.on();
      const before = await traces(w.c.c4);
      for (const key of ["c6", "bos", "sahipsiz"] as const) {
        const settled = await mkTx("SETTLED", { accountId: owned[key] });
        const matched = await match(w.u.link, settled.id, w.c.c4);
        expect([key, matched.status, matched.body]).toEqual([key, 404, TX_NOT_FOUND]);
        const pending = await mkTx("PENDING", { accountId: owned[key] });
        const done = await finality(w.u.link, pending.id, await mkEvidence(w.tA));
        expect([key, done.status, done.body]).toEqual([key, 404, CANDIDATE_NOT_FOUND]);
        expect([key, (await row(settled.id)).isMatched, (await row(pending.id)).candidateStatus]).toEqual([key, false, "PENDING"]);
      }
      expect(await traces(w.c.c4)).toEqual(before);

      // Görünen müvekkilin hesabında ve büro geneli izinle bugünkü sonuç.
      const own = await match(w.u.link, (await mkTx("SETTLED", { accountId: owned.c4 })).id, w.c.c4);
      expect([own.status, own.body.collection?.caseId]).toEqual([201, w.c.c4]);
      for (const [actor, key] of [[w.u.link, "c4"], [chief, "c6"]] as const) {
        const done = await finality(actor, (await mkTx("PENDING", { accountId: owned[key] })).id, await mkEvidence(w.tA));
        expect([key, done.status, done.body.status]).toEqual([key, 201, "TRANSITIONED"]);
      }
    });
  });
});
