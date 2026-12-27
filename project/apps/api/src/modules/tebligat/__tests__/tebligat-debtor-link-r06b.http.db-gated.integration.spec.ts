// CaseLifecycleModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { buildScopeApp, createScopeWorld, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { DebtorModule } from "../../debtor/debtor.module";
import { ServiceOccurrenceRecordedConsumerService } from "../service-occurrence/service-occurrence-recorded.consumer";
import { TebligatModule } from "../tebligat.module";

/**
 * FINAL R06b S21 K6–K8 — ekranın gerçekten gönderdiği gövdeyle (borçlu ve adres kimliği olmadan) tebligat akışı.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir. Olgu kayıtları silinemediği için dünya temizlenmez, adları tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Tebligat debtor link (R06b) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R06b S21 — ekrandan açılan tebligatın borçlusu ve incelemesi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  let sequence = 0;
  const DATES = { pttResultDate: "2026-07-22", ilanDate: "2026-07-20" };
  const FOREIGN = { source: "UYAP", type: "MERNIS", verifiedSource: "Borçluya ait sayılmayan yanıt: aile üyelerinin adresi (UYAP 13 - sentetik)", tk21_2Eligibility: null };
  const WHICH = "Tebligatın hangi borçluya çıkarılacağını seçin.";

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "bag-r06b");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  const world = async (address: object = {}) => {
    const { clientId } = await db.case.findUniqueOrThrow({ where: { id: w.c.c4 } });
    const file = await db.case.create({
      data: {
        tenantId: w.tA, clientId, fileNumber: `BAG-${++sequence}-${w.suffix}`, type: "GENERAL_EXECUTION", proceedingType: "GENERAL_EXECUTION",
        caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER",
      } as never,
    });
    /** Dosyaya borçlu ve MERNİS adresi ekler. */
    const debtor = async (type = "INDIVIDUAL", over: object = {}, link: object = {}) => {
      const row = await db.debtor.create({ data: { tenantId: w.tA, type: type as never, name: `Sentetik Borçlu ${++sequence}` } });
      const { id: caseDebtorId } = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: row.id, ...link } as never });
      const a = await db.debtorAddress.create({
        data: { debtorId: row.id, street: `Sentetik Bağ Sk. ${sequence}`, city: "Ankara", type: "MERNIS", source: "MERNIS", tk21_2Eligibility: "APPLICABLE", ...over } as never,
      });
      return { debtorId: row.id, caseDebtorId, addressId: a.id, street: a.street, text: `${a.street}, Ankara` };
    };
    const own = await debtor("INDIVIDUAL", address);
    /** Canlı ekranın gönderdiği gövde. */
    const create = (body: object = {}) =>
      http.post(w.u.link, "/tebligat", { caseId: file.id, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: own.text, recipientName: "Sentetik Borçlu", channel: "PTT", ...body });
    const mernis = (id: string, body: object = {}) => http.post(w.u.link, `/tebligat/${id}/create-mernis`, { mernisAddress: own.text, ...body });
    /** Eski ekranın bıraktığı, borçlu bağı olmayan kayıt. */
    const old = async (extra: object = {}) =>
      (await db.tebligat.create({
        data: { tenantId: w.tA, caseId: file.id, tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: own.text, recipientName: "Sentetik Borçlu", channel: "PTT", status: "GONDERILDI", ...extra } as never,
      })).id;
    const result = (id: string, body: object = {}) => http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", ...DATES, ...body });
    const row = (id: string) => db.tebligat.findUniqueOrThrow({ where: { id } });
    const shown = async () => Object.fromEntries((await http.get(w.u.link, `/debtors/case/${file.id}`)).body.items.map((item: any) => [item.caseDebtorId, item]));
    const manual = (body: object) =>
      request(app.getHttpServer()).put(`/debtors/case/${file.id}/${own.caseDebtorId}/service`).set("x-test-user-id", w.u.link).send({ status: "MUHTAR", directEntry: true, deliveredAt: "2026-07-20", ...body });
    return { caseId: file.id, ...own, debtor, create, mernis, old, result, row, shown, manual };
  };
  const codes = (item: { issues: { code: string }[] }) => item.issues.map((issue) => issue.code).filter((code) => /^(SERVICE|TK21)/.test(code));

  describe("borçlu bağı (K7)", () => {
    it("tek etkin borçluda ekranın gövdesi yeter: bağ kurulur, kayıtlı 'uygulanabilir' kararı bulunur, inceleme açılmaz", async () => {
      const t = await world();
      const selected = await db.debtorAddress.create({ data: { debtorId: t.debtorId, street: "Sentetik Seçili Sk. 1", city: "Ankara", type: "DECLARED", source: "CLIENT" } as never });
      await db.caseDebtor.update({ where: { id: t.caseDebtorId }, data: { selectedAddressId: selected.id } });
      const known = (await t.create()).body;
      expect(known.caseDebtorId).toBe(t.caseDebtorId);
      expect((await t.result(known.id, { pttResult: "TASINMIS", ilanDate: undefined })).status).toBe(201);
      const second = (await t.mernis(known.id)).body;
      expect(second.caseDebtorId).toBe(t.caseDebtorId);
      expect((await t.result(second.id)).body.reviewRequired).toBeUndefined();
      expect(await t.row(second.id)).toMatchObject({ tk21Type: "TK_21_2", caseDebtorId: t.caseDebtorId });
      expect((await t.shown())[t.caseDebtorId].serviceStatus).toBe("MUHTAR");
      // Geçmiş satırı evrakın yazıldığı adresi taşır; borçluda seçili başka adres onun yerine geçmez.
      const attempts = await db.serviceHistory.findMany({ where: { caseDebtorId: t.caseDebtorId } });
      expect(attempts.map((row) => row.addressId)).toEqual([t.addressId, t.addressId]);
    });

    it("birden çok etkin borçluda seçim istenir; ayrılmış borçlu sayılmaz; 89 ihbarnamesi ve belirsiz evrak borçluya bağlanmaz", async () => {
      const t = await world();
      const other = await t.debtor("INDIVIDUAL", {}, { lifecycleStatus: "PASSIVE", passivatedAt: new Date("2026-07-01") });
      expect((await t.create()).body.caseDebtorId).toBe(t.caseDebtorId);
      const third = await t.create({ tebligatType: "HACIZ_IHBARNAMESI_89_1" });
      expect([third.status, third.body.caseDebtorId ?? null]).toEqual([201, null]);
      expect((await t.create({ tebligatType: "DIGER" })).body.caseDebtorId ?? null).toBeNull();
      await db.caseDebtor.update({ where: { id: other.caseDebtorId }, data: { lifecycleStatus: "ACTIVE", passivatedAt: null } as never });
      const refused = await t.create();
      expect([refused.status, refused.body.message]).toEqual([400, `Dosyada birden çok borçlu var. ${WHICH}`]);
      expect((await t.create({ caseDebtorId: other.caseDebtorId, addressText: other.text })).body.caseDebtorId).toBe(other.caseDebtorId);
    });

    it("eski bağsız kayıt: tek borçluda sonuçla birlikte bağlanır, inceleme kapanabilir", async () => {
      const t = await world({ tk21_2Eligibility: null });
      const id = await t.old();
      expect((await t.result(id)).body).toMatchObject({ reviewRequired: true });
      expect((await t.row(id)).caseDebtorId).toBe(t.caseDebtorId);
      await db.debtorAddress.update({ where: { id: t.addressId }, data: { tk21_2Eligibility: "APPLICABLE" } });
      expect((await t.result(id)).body.reviewRequired).toBeUndefined();
      expect((await t.row(id)).tk21Type).toBe("TK_21_2");
    });

    it("eski bağsız kayıt, birden çok borçlu: borçlu seçilene kadar inceleme sürer; bağ sonra değiştirilemez, başka dosyanın borçlusu kabul edilmez", async () => {
      const t = await world();
      const [other, foreign] = [await t.debtor(), await world()];
      const id = await t.old();
      const first = (await t.result(id)).body;
      expect([first.reviewRequired, first.message]).toEqual([true, expect.stringContaining("Posta sonucunu borçlusunu seçerek yeniden girin.")]);
      expect((await t.result(id, { caseDebtorId: foreign.caseDebtorId })).status).toBe(400);
      expect((await t.row(id)).caseDebtorId).toBeNull();
      expect((await t.result(id, { caseDebtorId: t.caseDebtorId })).body.reviewRequired).toBeUndefined();
      expect(await t.row(id)).toMatchObject({ caseDebtorId: t.caseDebtorId, tk21Type: "TK_21_2" });
      expect((await t.result(id, { caseDebtorId: other.caseDebtorId })).status).toBe(400);
    });

    it("eşzamanlı iki farklı seçimden yalnız biri bağlanır", async () => {
      const t = await world();
      const other = await t.debtor();
      const id = await t.old();
      const statuses = (await Promise.all([t.caseDebtorId, other.caseDebtorId].map((caseDebtorId) => t.result(id, { caseDebtorId })))).map((res) => res.status).sort();
      expect(statuses[0]).toBe(201);
      expect([400, 409]).toContain(statuses[1]);
    });

    it("eski bağsız iade MERNİS adımının önceki denemesi sayılır; birden çok borçluda MERNİS adımı seçim ister", async () => {
      const t = await world();
      const id = await t.old({ addressType: "BILINEN", status: "IADE_GELDI", pttResult: "TASINMIS", nextAction: "MERNIS_TEBLIGAT" });
      expect((await t.create({ addressType: "MERNIS" })).status).toBe(201);
      await t.debtor();
      expect((await t.mernis(id)).body.message).toContain(WHICH);
      expect((await t.mernis(id, { caseDebtorId: t.caseDebtorId })).body.caseDebtorId).toBe(t.caseDebtorId);
    });
  });

  describe("borçlu listesinde görünürlük (K7)", () => {
    const AWAITING = { status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: new Date("2026-07-22"), ilanDate: new Date("2026-07-20") };
    const review = { possibleLastDay: "2026-07-27T00:00:00.000Z" };

    it("borçlusu yazılmamış eski incelemenin olası süresi borçluda görünür, 'başlatılmadı' denmez", async () => {
      const t = await world({ tk21_2Eligibility: null });
      await t.old(AWAITING);
      const item = (await t.shown())[t.caseDebtorId];
      expect(item).toMatchObject({ tk21_2Review: review, alertLevel: "DANGER", serviceLabel: "Muhtara bırakıldı — inceleme bekliyor" });
      expect(codes(item)).toEqual(["TK21_2_REVIEW"]);
      expect((await http.get(w.u.link, `/debtors/case/${t.caseId}/${t.caseDebtorId}`)).body.tk21_2Review).toMatchObject(review);
    });

    it("borçlusu belli değilse bütün etkin borçlularda görünür; 89 ihbarnamesi borçluya yansımaz", async () => {
      const t = await world();
      const other = await t.debtor();
      await t.old({ ...AWAITING, tebligatType: "HACIZ_IHBARNAMESI_89_1" });
      expect(Object.values(await t.shown()).map((item: any) => item.tk21_2Review)).toEqual([undefined, undefined]);
      await t.old(AWAITING);
      const items = await t.shown();
      for (const id of [t.caseDebtorId, other.caseDebtorId]) {
        expect([items[id].tk21_2Review.possibleLastDay, codes(items[id])]).toEqual([review.possibleLastDay, ["TK21_2_REVIEW"]]);
      }
    });
  });

  describe("borçluya ait sayılmayan adres (K6)", () => {
    const REASON = { addressReason: "Sentetik gerekçe", addressBasis: "Sentetik dayanak" };
    const audits = (id: string) => db.auditLog.count({ where: { entityId: id, action: "FOREIGN_ADDRESS_SELECTED" } });

    it.each([["ödeme emri", {}], ["borçluya kendiliğinden bağlanmayan evrak", { tebligatType: "DIGER" }]])("bağsız istek, %s: gerekçe istenir, verilince iz yazılır", async (_label, extra) => {
      const t = await world(FOREIGN);
      const refused = await t.create(extra);
      expect([refused.status, await db.tebligat.count({ where: { caseId: t.caseId } })]).toEqual([400, 0]);
      const accepted = await t.create({ ...extra, ...REASON });
      expect([accepted.status, await audits(accepted.body.id)]).toEqual([201, 1]);
    });

    it("metin başka bir borçlunun kendi adresiyse istenmez; 89 ihbarnamesinde sorulmaz", async () => {
      const t = await world(FOREIGN);
      expect((await t.create({ tebligatType: "HACIZ_IHBARNAMESI_89_1" })).status).toBe(201);
      await t.debtor("INDIVIDUAL", { street: t.street });
      expect((await t.create({ tebligatType: "DIGER" })).status).toBe(201);
    });

    it("adres kimliği borçlunun kendi adresi, yazılan metin ait sayılmayan adres: gerekçe istenir", async () => {
      const t = await world();
      const { street } = await db.debtorAddress.create({ data: { debtorId: t.debtorId, street: `Yabancı Sk. ${sequence}`, city: "Ankara", ...FOREIGN } as never });
      const body = { caseDebtorId: t.caseDebtorId, addressId: t.addressId, addressText: `${street}, Ankara` };
      expect((await t.create(body)).status).toBe(400);
      expect((await t.create({ ...body, ...REASON })).status).toBe(201);
      expect((await t.create({ ...body, addressText: "Serbest yazılmış başka metin" })).status).toBe(201);
      expect((await t.create({ ...body, addressText: t.text })).status).toBe(201);
    });
  });

  describe("tereke ve kamu borçlusu (K8)", () => {
    const CASES = [
      ["21/1", { ilanDate: undefined }],
      ["21/1, tarih yok", { ilanDate: undefined, pttResultDate: undefined }],
      ["21/1, imtina", { pttResult: "IMTINA", ilanDate: undefined }],
      ["TK 20", { tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-07-20" }],
    ] as const;
    it.each((["ESTATE", "PUBLIC_INSTITUTION"] as const).flatMap((type) => CASES.map(([label, body]) => [type, label, body] as const)))(
      "%s, bilinen adres, %s: rejim ve tebliğ tarihi yazılmaz, olgu ve görev yazılır", async (type, label, body) => {
        const t = await world();
        await db.debtor.update({ where: { id: t.debtorId }, data: { type } });
        const id = await t.old({ addressType: "BILINEN", caseDebtorId: t.caseDebtorId });
        const res = await t.result(id, body);
        expect([res.status, res.body.reviewRequired, res.body.message]).toEqual([201, true, expect.stringContaining("tebliğ rejimi ve tarihi yazılmadı")]);
        expect(await t.row(id)).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: null, tebligSayilmaDate: null, nextAction: null });
        const occurrence = await db.serviceOccurrence.findFirstOrThrow({ where: { sourceTebligatId: id } });
        expect(occurrence).toMatchObject({ serviceRegimeCode: null, serviceDateRole: null });
        const [task] = await db.task.findMany({ where: { caseId: t.caseId } });
        expect(task).toMatchObject({ status: "PENDING", title: "Muhtara bırakılan tebligatı inceleyin (tereke / kamu kurumu)" });
        if (label === "TK 20") for (const text of [occurrence.sourceNote, task.description]) expect(text).toContain("NOTICE_POSTED, 2026-07-20");
        const item = (await t.shown())[t.caseDebtorId];
        expect([item.serviceStatus, item.deliveredAt, codes(item)]).toEqual(["NOT_STARTED", undefined, ["TK21_2_REVIEW"]]);
        expect((await http.get(w.u.link, `/tebligat/case/${t.caseId}`)).body[0].tk21_2ReviewRequired).toBe(true);
        const entry = await db.icrabotTimelineEntry.findFirstOrThrow({ where: { caseId: t.caseId, type: "SERVICE_OCCURRENCE_RECORDED" } });
        await app.get(ServiceOccurrenceRecordedConsumerService).handle({ timelineEntryId: entry.id }, t.caseId, { actionId: "a", tenantId: w.tA, actionType: "t" } as never);
        expect(await db.legalDeadlineSnapshot.count({ where: { sourceTebligatId: id } })).toBe(0);
      });

    it("olağan borçluda bilinen adres sonucu eskisi gibi yazılır; önce yazılmış sonuç tür değişince yeniden girilirse geri alınır", async () => {
      const t = await world();
      const id = await t.old({ addressType: "BILINEN" });
      await t.result(id, { ilanDate: undefined, muhtarlikDate: "2026-07-20" }); // tarihsiz sonuç artık incelemeye düşer (soru 27/a)
      expect([(await t.row(id)).tk21Type, (await t.shown())[t.caseDebtorId].serviceStatus]).toEqual(["TK_21_1", "MUHTAR"]);
      await db.debtor.update({ where: { id: t.debtorId }, data: { type: "ESTATE" } });
      await t.result(id, { ilanDate: undefined });
      expect([(await t.row(id)).tk21Type, (await t.shown())[t.caseDebtorId].serviceStatus]).toEqual([null, "NOT_STARTED"]);
    });

    it("karma dosyada borçlu seçilmezse seçim istenir, olağan borçlu seçilince tebligat açılır, kamu borçlusunda açılmaz", async () => {
      const t = await world();
      const institution = await t.debtor("PUBLIC_INSTITUTION");
      expect((await t.create()).body.message).toContain(WHICH);
      expect((await t.create({ caseDebtorId: t.caseDebtorId })).status).toBe(201);
      expect((await t.create({ caseDebtorId: institution.caseDebtorId })).status).toBe(400);
    });
  });

  describe("elle durum (K7, K8)", () => {
    const untouched = async (t: Awaited<ReturnType<typeof world>>) => {
      expect(await db.caseDebtor.findUniqueOrThrow({ where: { id: t.caseDebtorId } })).toMatchObject({ serviceStatus: "NOT_STARTED", deliveredAt: null });
      expect(await db.serviceHistory.count({ where: { caseDebtorId: t.caseDebtorId } })).toBe(0);
    };

    it("kararsız MERNİS adresinde muhtar yazılmaz; olası son gün ve posta sonucu yolu söylenir; karar verilince yazılır", async () => {
      const t = await world({ tk21_2Eligibility: null });
      const res = await t.manual({ addressId: t.addressId });
      expect(res.status).toBe(400);
      for (const text of ["Olası son gün: 27 Tem 2026", "İnceleme beklemek süreyi durdurmaz.", "Tebligat kartından girin"]) expect(res.body.message).toContain(text);
      const blind = await t.manual({});
      expect([blind.status, blind.body.message]).toEqual([400, expect.stringContaining("adresi seçin")]);
      await untouched(t);
      await db.debtorAddress.update({ where: { id: t.addressId }, data: { tk21_2Eligibility: "APPLICABLE" } });
      expect((await t.manual({ addressId: t.addressId })).status).toBe(200);
      await db.debtorAddress.update({ where: { id: t.addressId }, data: { tk21_2Eligibility: null } });
      expect((await t.manual({ addressId: t.addressId, notes: "Sentetik not" })).status).toBe(200); // aynı tarih: yeni kesin yazım değil
      expect((await t.manual({ addressId: t.addressId, deliveredAt: "2026-07-24" })).status).toBe(400);
    });

    it("bilinen adreste yazılır; tereke borçlusunda hiçbir adreste yazılmaz", async () => {
      const t = await world({ type: "DECLARED", source: "CLIENT", tk21_2Eligibility: null });
      await db.debtor.update({ where: { id: t.debtorId }, data: { type: "ESTATE" } });
      const res = await t.manual({ addressId: t.addressId });
      expect([res.status, res.body.message]).toEqual([400, expect.stringContaining("Tereke borçlusunun tebligatı ayrı inceleme gerektirir.")]);
      await untouched(t);
      await db.debtor.update({ where: { id: t.debtorId }, data: { type: "INDIVIDUAL" } });
      expect((await t.manual({ addressId: t.addressId })).status).toBe(200);
    });
  });

  it("silinip aynı metinle yeniden eklenen kararsız adreste eski 'uygulanabilir' kararı geçerli sayılmaz (S22)", async () => {
    const t = await world();
    const id = await t.old({ caseDebtorId: t.caseDebtorId, addressId: t.addressId });
    expect((await request(app.getHttpServer()).delete(`/addresses/${t.addressId}`).set("x-test-user-id", w.u.link)).status).toBe(200);
    const added = await http.post(w.u.link, `/debtors/${t.debtorId}/addresses`, { type: "MERNIS", source: "MERNIS", street: t.street, city: "Ankara" });
    expect([added.status, added.body.tk21_2Eligibility]).toEqual([201, "UNDETERMINED"]);
    const { body } = await t.result(id);
    expect([body.reviewRequired, body.message]).toEqual([true, expect.stringContaining("TK 21/2 kararı yok.")]);
  });

  it("incelemedeki sonuç tarihsiz yeniden girilince kayıtlı posta tarihi ve olası son gün korunur (K7)", async () => {
    const t = await world({ tk21_2Eligibility: null });
    const id = await t.old({ caseDebtorId: t.caseDebtorId });
    const first = (await t.result(id, { ilanDate: undefined })).body;
    const again = (await t.result(id, { ilanDate: undefined, pttResultDate: undefined })).body;
    expect((await t.row(id)).pttResultDate?.toISOString().slice(0, 10)).toBe("2026-07-22");
    expect(again.possibleLastDay).toBe(first.possibleLastDay);
    const occurrences = await db.serviceOccurrence.findMany({ where: { sourceTebligatId: id } });
    expect(new Set(occurrences.map((row) => row.occurredOn.toISOString().slice(0, 10)))).toEqual(new Set(["2026-07-22"]));
  });

  it("MERNİS adresinden de dönünce ilan yolu kendiliğinden önerilmez (K5)", async () => {
    const t = await world();
    const id = await t.old({ caseDebtorId: t.caseDebtorId });
    const { body } = await t.result(id, { pttResult: "TASINMIS", ilanDate: undefined });
    expect(body.message).not.toMatch(/[iİ]lan/);
    expect((await t.row(id)).nextAction).toBe("ILANEN_TEBLIGAT");
  });
});
