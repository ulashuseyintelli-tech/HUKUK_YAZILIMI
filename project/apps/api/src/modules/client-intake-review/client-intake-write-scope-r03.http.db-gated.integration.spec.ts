// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { CaseKey, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp } from "../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../test/test-db-env";
import { findOrCreateDebtorAddress } from "../../common/address-hash.util";
import { AuditModule } from "../audit/audit.module";
import { ClientIntakePromotionModule } from "../client-intake-promotion/client-intake-promotion.module";
import { CLIENT_INTAKE_REVIEW_PERMISSION_KEY } from "./client-intake-review-authorization.service";
import { ClientIntakeReviewModule } from "./client-intake-review.module";

/**
 * FINAL-R03 F08 K5 (B) = K-EK-18 (1) ve K-EK-28 (2) — müvekkil beyanında KARAR ve AKTARIM, okuma ile aynı dosya görünüm kapsamındadır.
 *
 * Kabul ölçütleri (karar metni):
 *  - "Kapsam ayarı açıkken izinli ama kapsam dışı kullanıcı dört yazma işleminde bulunamadı yanıtı alır, kayıt değişmez;
 *    ayar kapalıyken mevcut testler aynen geçer."
 *  - "Kapsam dışı 404, yazım 0." (aktarım dahil)
 *  - K-EK-28: dosya üyesi inceleme izni olmadan beyanı okur (200); karar ve aktarım 403; dosyayı göremeyen okuyamaz (404).
 *
 * İzinli = `client.intake.review` ALLOW (karar) ya da PARTNER kartı (aktarım). İzin dosya görünürlüğü ÜRETMEZ.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client intake write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Submission = { id: string; caseId: string; debtorId: string; pending: string; soft: string; address: string };
type Command = {
  name: string;
  /** Yazmadan önce gönderimin durumu. */
  status: "CLIENT_SUBMITTED" | "IN_REVIEW";
  notFound: string;
  call: (actor: string, s: Submission) => request.Test;
};

describeDb("FINAL-R03 F08 K5 / K-EK-18 / K-EK-28 — beyan kararı ve aktarımı dosya görünüm kapsamında (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const client = {} as Record<string, string>;
  const debtor = {} as Record<string, string>;
  const secret = (k: CaseKey) => `BEYAN-${k}-${w.suffix}`;

  const tenantOf = (k: CaseKey) => (k === "b1" ? w.tB : w.tA);
  const authorOf = (k: CaseKey) => (k === "b1" ? w.v.allow : w.u.admin);

  /** Yazılmaya hazır gönderim: biri bekleyen, ikisi onaylı (beyan + adres) alan. */
  async function newSubmission(k: CaseKey, status: Command["status"]): Promise<Submission> {
    const tenantId = tenantOf(k);
    const link = await db.clientIntakeLink.create({
      data: { tenantId, caseId: w.c[k], clientId: client[tenantId], tokenHash: randomUUID(), createdById: authorOf(k), expiresAt: new Date(Date.now() + 86_400_000) } as never,
    });
    const row = await db.clientIntakeSubmission.create({
      data: { tenantId, intakeLinkId: link.id, caseId: w.c[k], clientId: client[tenantId], status } as never,
    });
    const field = async (category: string, reviewStatus: string) =>
      (await db.clientIntakeField.create({ data: { submissionId: row.id, category, value: secret(k), reviewStatus } as never })).id;
    return {
      id: row.id,
      caseId: w.c[k],
      debtorId: debtor[tenantId],
      pending: await field("STRATEGY", "PENDING"),
      soft: await field("INCOME_SOURCE", "APPROVED"),
      address: await field("ADDRESS", "APPROVED"),
    };
  }

  /** Yazımın dokunabileceği her şey: gönderim, alanlar, kanonik beyan, borçlu adresi, denetim izi. */
  async function snapshot() {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    const orderBy = { id: "asc" as const };
    return {
      submissions: await db.clientIntakeSubmission.findMany({ where, orderBy }),
      fields: await db.clientIntakeField.findMany({ where: { submission: where }, orderBy }),
      intel: await db.clientIntelStatement.findMany({ where, orderBy }),
      addresses: await db.debtorAddress.findMany({ where: { debtor: where }, orderBy }),
      audits: await db.auditLog.findMany({ where, orderBy }),
    };
  }

  const REVIEW: Command[] = [
    { name: "üstlen", status: "CLIENT_SUBMITTED", notFound: "Gönderim bulunamadı", call: (a, s) => http.post(a, `/client-intake-submissions/${s.id}/claim`) },
    { name: "gönderimi reddet", status: "IN_REVIEW", notFound: "Gönderim bulunamadı", call: (a, s) => http.post(a, `/client-intake-submissions/${s.id}/reject`, { note: "Sentetik gerekçe" }) },
    { name: "toplu alan kararı", status: "IN_REVIEW", notFound: "Gönderim bulunamadı", call: (a, s) => http.post(a, `/client-intake-submissions/${s.id}/fields/bulk-review`, { fieldIds: [s.pending], decision: "APPROVE" }) },
    { name: "tek alan kararı", status: "IN_REVIEW", notFound: "Alan bulunamadı", call: (a, s) => http.post(a, `/client-intake-fields/${s.pending}/review`, { decision: "APPROVE" }) },
  ];
  const PROMOTE: Command[] = [
    { name: "toplu aktarım", status: "IN_REVIEW", notFound: "Gönderim bulunamadı", call: (a, s) => http.post(a, `/client-intake-submissions/${s.id}/promote`, { debtorId: s.debtorId }) },
    { name: "adres aktarımı", status: "IN_REVIEW", notFound: "Alan bulunamadı", call: (a, s) => http.post(a, `/client-intake-fields/${s.address}/promote-address`, { debtorId: s.debtorId, street: `Sentetik Sokak ${s.id}`, city: "Ankara" }) },
    { name: "beyan aktarımı", status: "IN_REVIEW", notFound: "Alan bulunamadı", call: (a, s) => http.post(a, `/client-intake-fields/${s.soft}/promote-soft`, { debtorId: s.debtorId }) },
  ];
  const ALL = [...REVIEW, ...PROMOTE].map((c) => [c.name, c] as const);
  const hidden = (message: string) => ({ statusCode: 404, message, error: "Not Found" });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientIntakeReviewModule, ClientIntakePromotionModule]);
    w = await createScopeWorld(db, "beyan-yazim");
    for (const tenantId of [w.tA, w.tB]) {
      client[tenantId] = (await db.client.create({ data: { tenantId, type: "COMPANY", name: `Sentetik Müvekkil ${w.suffix}` } as never })).id;
      debtor[tenantId] = (await db.debtor.create({ data: { tenantId, type: "COMPANY", name: `Sentetik Borçlu ${w.suffix}` } as never })).id;
    }
    for (const k of ["c4", "c5", "c6", "b1"] as CaseKey[]) await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor[tenantOf(k)] } });
    // Karar izni: link (c4 üyesi), nobody (hiçbir dosyayı görmez), allow (büro geneli görünüm), v.allow (büro B).
    for (const [tenantId, subjectUserId] of [[w.tA, w.u.link], [w.tA, w.u.nobody], [w.tA, w.u.allow], [w.tB, w.v.allow]]) {
      await db.permissionGrant.create({ data: { tenantId, subjectUserId, permissionKey: CLIENT_INTAKE_REVIEW_PERMISSION_KEY, effect: "ALLOW", scope: "GLOBAL" } });
    }
    // Aktarım yetkisi: aynı kişilere PARTNER kartı (dosya ilişkisi eklemez).
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { lawyerRank: "PARTNER" } });
    for (const [tenantId, userId] of [[w.tA, w.u.nobody], [w.tA, w.u.allow], [w.tB, w.v.allow]]) {
      await db.lawyer.create({ data: { tenantId, userId, name: "Av", surname: "Ortak", lawyerRank: "PARTNER", isActive: true } });
    }
  });

  afterEach(() => flag.off());

  afterAll(async () => {
    flag.restore();
    await w?.cleanup(async (tenantIds) => {
      const where = { tenantId: { in: tenantIds } };
      await db.clientIntakeSubmission.deleteMany({ where });
      await db.clientIntakeLink.deleteMany({ where });
      await db.clientIntelStatement.deleteMany({ where });
      await db.debtorAddress.deleteMany({ where: { debtor: where } });
      await db.caseDebtor.deleteMany({ where: { case: where } });
      await db.debtor.deleteMany({ where });
      await db.client.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  it.each(ALL)("%s: kapsam ayarı açıkken izinli ama kapsam dışı kullanıcı 404 alır, yazım 0", async (_name, command) => {
    const outside = await newSubmission("c6", command.status);
    const before = await snapshot();
    flag.on();
    const res = await command.call(w.u.nobody, outside);
    expectHiddenResponse(res, hidden(command.notFound), [secret("c6"), w.fileNo("c6"), outside.id]);
    expect(await snapshot()).toEqual(before);
  });

  it.each(ALL)("%s: kapsam dışı = var olmayan = başka büronun kaydı (aynı yanıt)", async (_name, command) => {
    const outside = await newSubmission("c6", command.status);
    const foreign = await newSubmission("b1", command.status);
    const missing: Submission = { ...outside, id: w.missing, pending: w.missing, soft: w.missing, address: w.missing };
    const before = await snapshot();
    flag.on();
    const answers = [
      await command.call(w.u.nobody, outside),
      await command.call(w.u.nobody, missing),
      await command.call(w.u.allow, foreign), // büro geneli görünüm başka büroya geçmez
      await command.call(w.u.link, foreign), // başka büronun dosyasındaki yetim avukat satırı kapsam üretmez
      await command.call(w.v.allow, outside),
    ];
    expect(answers.map((res) => [res.status, res.body])).toEqual(answers.map(() => [404, hidden(command.notFound)]));
    expect(await snapshot()).toEqual(before);
  });

  it.each(ALL)("%s: dosyayı gören izinli kullanıcı ve büro geneli görünüm izni olan kişi işlemi yapar", async (_name, command) => {
    for (const actor of [w.u.link, w.u.allow]) {
      const inside = await newSubmission("c4", command.status);
      flag.on();
      const res = await command.call(actor, inside);
      expect([command.name, res.status]).toEqual([command.name, 201]);
      const audits = await db.auditLog.findMany({ where: { tenantId: w.tA, userId: actor, OR: [{ entityId: { in: [inside.id, inside.pending, inside.soft, inside.address] } }, { metadata: { path: ["submissionId"], equals: inside.id } }] } });
      expect([command.name, audits.length]).toEqual([command.name, 1]);
      flag.off();
    }
  });

  it.each(ALL)("%s: kapsam ayarı kapalıyken davranış değişmez (izinli kullanıcı işlemi yapar)", async (_name, command) => {
    const outside = await newSubmission("c6", command.status);
    flag.off();
    expect([command.name, (await command.call(w.u.nobody, outside)).status]).toEqual([command.name, 201]);
  });

  it("aktarım yetkisi sorgusu kapsam dışı gönderimin varlığını bildirmez; kapsam ayarı kapalıyken yanıt değişmez", async () => {
    const path = (id: string) => `/client-intake-submissions/${id}/promotion-capability`;
    const outside = await newSubmission("c6", "IN_REVIEW");
    const inside = await newSubmission("c4", "IN_REVIEW");
    flag.on();
    for (const id of [outside.id, w.missing]) expectHiddenResponse(await http.get(w.u.nobody, path(id)), hidden("Gönderim bulunamadı"), []);
    expect((await http.get(w.u.link, path(inside.id))).body).toEqual({ canPromote: true });
    flag.off();
    const open = await http.get(w.u.nobody, path(outside.id));
    expect([open.status, open.body]).toEqual([200, { canPromote: true }]);
  });

  it("F08 K7: borçluda kayıtlı adres aktarılınca yanıt mevcut adresi ve tamamlanan gönderimi bildirir; yetkisiz ve kapsam dışı istek hiçbir şey yazmaz", async () => {
    const address = { street: `Kayıtlı Sokak ${w.suffix}`, city: "Ankara" };
    const { address: existing } = await findOrCreateDebtorAddress(db, { debtorId: debtor[w.tA], ...address, country: "Türkiye" });
    const promote = (actor: string, s: Submission) => http.post(actor, `/client-intake-fields/${s.address}/promote-address`, { debtorId: s.debtorId, ...address });
    const inside = await newSubmission("c4", "IN_REVIEW");
    const outside = await newSubmission("c6", "IN_REVIEW");
    await db.clientIntakeField.updateMany({ where: { id: { in: [inside.pending, inside.soft] } }, data: { reviewStatus: "REJECTED" } });
    const before = await snapshot();
    flag.on();

    expectHiddenResponse(await promote(w.u.nobody, outside), hidden("Alan bulunamadı"), [existing.id]);
    const denied = await promote(w.u.viewer, inside);
    expect([denied.status, JSON.stringify(denied.body).includes(existing.id)]).toEqual([403, false]);
    expect(await snapshot()).toEqual(before);

    const res = await promote(w.u.link, inside);
    expect([res.status, res.body]).toEqual([201, { result: "DUPLICATE_ADDRESS", debtorAddressId: existing.id, submissionStatus: "COMPLETED" }]);
    const after = await snapshot();
    expect(after.addresses).toEqual(before.addresses);
    expect(after.audits).toHaveLength(before.audits.length + 1);
    const read = await http.get(w.u.link, `/client-intake-submissions/${inside.id}`);
    expect(read.body.status).toBe("COMPLETED");
    expect(read.body.fields.find((f: { id: string }) => f.id === inside.address)).toMatchObject({ promotedRefType: "DebtorAddress", promotedRefId: existing.id });
  });

  describe("K-EK-28 — inceleme izni olmayan dosya üyesi", () => {
    it("beyanı okur (200); dosyayı göremeyen kişi okuyamaz (404)", async () => {
      const s = await newSubmission("c5", "IN_REVIEW");
      flag.on();
      const member = await http.get(w.u.staff, `/client-intake-submissions/${s.id}`);
      expect(member.status).toBe(200);
      expect(member.body.fields.map((f: { id: string }) => f.id).sort()).toEqual([s.pending, s.soft, s.address].sort());
      expect((await http.get(w.u.staff, `/client-intake-submissions?caseId=${s.caseId}`)).body.some((row: { id: string }) => row.id === s.id)).toBe(true);
      // Kapsam dışı: izni olan (nobody) da olmayan (noView) da aynı 404'ü alır.
      for (const actor of [w.u.nobody, w.u.noView]) {
        expectHiddenResponse(await http.get(actor, `/client-intake-submissions/${s.id}`), hidden("Gönderim bulunamadı"), [secret("c5")]);
      }
    });

    it.each(ALL)("%s: 403 alır, yazım 0", async (_name, command) => {
      const s = await newSubmission("c5", command.status);
      const before = await snapshot();
      flag.on();
      const res = await command.call(w.u.staff, s);
      expect([command.name, res.status]).toEqual([command.name, 403]);
      expect(JSON.stringify(res.body)).not.toContain(secret("c5"));
      expect(await snapshot()).toEqual(before);
    });

    it("yetki sorguları okuma ile yazmayı ayırır: okuyabilen üye karar veremez, aktaramaz", async () => {
      const s = await newSubmission("c5", "IN_REVIEW");
      flag.on();
      expect((await http.get(w.u.staff, "/client-intake-review-capability")).body).toEqual({ canReview: false });
      expect((await http.get(w.u.staff, `/client-intake-submissions/${s.id}/promotion-capability`)).body).toEqual({ canPromote: false });
    });
  });
});
