// CaseModule zincirinin çektiği pdf-poppler Linux'ta import anında çıkar; bu test PDF dönüştürmez.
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
import { loadServiceStatusHistory } from "../../debtor/service-status-history";
import { TebligatModule } from "../tebligat.module";

/**
 * FINAL R06g — owner kararı 27.12.2026, soru 26/A: tereke ve kamu kurumu borçlusunda görevli avukat muhatabı ve gerekçesini yazar,
 * incelemeyi kapatır. Mirasçılar tek tek; kamu kurumunda elektronik tebligat esastır. Karar tebliğ rejimi ya da tarihi yazmaz.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir. Olgu kayıtları silinemediği için dünya temizlenmez, adları tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Muhatap kararı (R06g) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R06g soru 26/A — muhatap kararı ve incelemenin kapatılması", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  let sequence = 0;
  const REASON = "Mirasçılık belgesi incelendi; sentetik gerekçe";
  const NO_ELECTRONIC = "Kurumun elektronik tebligat adresi sorguda çıkmadı; sentetik gerekçe";
  const ONLY_LAWYER = "Bu kararı yalnız dosyada görevli avukat kaydedebilir.";

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "muhatap26");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });
  afterEach(() => flag.off());

  /** Kendi dosyası ve borçlusu; `w.u.link` dosyada görevli avukattır. */
  const world = async (type: "ESTATE" | "PUBLIC_INSTITUTION" | "INDIVIDUAL") => {
    const base = await db.case.findUniqueOrThrow({ where: { id: w.c.c4 }, include: { lawyers: true } });
    const n = ++sequence;
    const file = await db.case.create({
      data: {
        tenantId: w.tA, clientId: base.clientId, fileNumber: `M26-${n}-${w.suffix}`, type: "GENERAL_EXECUTION", proceedingType: "GENERAL_EXECUTION",
        caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER",
      } as never,
    });
    const own = await db.lawyer.findFirstOrThrow({ where: { userId: w.u.link } });
    await db.caseLawyer.create({ data: { caseId: file.id, lawyerId: own.id, role: base.lawyers.find((row) => row.lawyerId === own.id)!.role } });
    const debtor = await db.debtor.create({
      data: {
        tenantId: w.tA, type, name: `Sentetik Borçlu ${n}`,
        ...(type === "ESTATE" && {
          estateHeirs: { create: [1, 2].map((i) => ({ name: `Sentetik Mirasçı ${n}-${i}`, address: `Sentetik Miras Sk. ${n}-${i}`, city: "Ankara", district: "Çankaya", sortOrder: i })) },
        }),
      } as never,
      include: { estateHeirs: { orderBy: { sortOrder: "asc" } } },
    });
    const { id: caseDebtorId } = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id } });
    const body = (extra: object = {}) => ({
      caseId: file.id, caseDebtorId, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: `Sentetik Miras Sk. ${n}-1 Çankaya/Ankara`,
      recipientName: "Sentetik Kurum Hukuk Birimi", channel: "PTT", ...extra,
    });
    const create = (extra: object = {}, user = w.u.link) => http.post(user, "/tebligat", body(extra));
    /** Eski akıştan kalan, muhtara bırakılmış ve incelemede bekleyen evrak. */
    const waiting = async () => {
      const row = await db.tebligat.create({ data: { ...body(), tenantId: w.tA, status: "GONDERILDI" } as never });
      const res = await http.post(w.u.link, `/tebligat/${row.id}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-22" });
      expect(res.status).toBe(201);
      return row.id;
    };
    const close = (id: string, input: object, user = w.u.link) => http.post(user, `/tebligat/${id}/recipient-review`, input);
    const listed = async (id: string) => (await http.get(w.u.link, `/tebligat/case/${file.id}`)).body.find((row: { id: string }) => row.id === id);
    const card = () => db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtorId } });
    const task = (id: string) => db.task.findFirst({ where: { tenantId: w.tA, dedupeKey: `TK21_2_REVIEW:${id}` } });
    const count = () => db.tebligat.count({ where: { caseId: file.id } });
    const audits = (id: string) => db.auditLog.findMany({ where: { tenantId: w.tA, entityType: "TEBLIGAT", entityId: id } });
    return { caseId: file.id, caseDebtorId, debtorId: debtor.id, heirs: debtor.estateHeirs, create, waiting, close, listed, card, task, count, audits };
  };

  describe("muhatap kararıyla tebligat oluşturma", () => {
    it("terekede her mirasçıya ayrı evrak çıkar; ad kayıttan gelir, karar ve gerekçe kayda geçer", async () => {
      const t = await world("ESTATE");
      for (const heir of t.heirs) {
        const res = await t.create({ recipientHeirId: heir.id, recipientReason: REASON, recipientName: "yok sayılır" });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ recipientName: heir.name, caseDebtorId: t.caseDebtorId, status: "HAZIRLANDI", tebligSayilmaDate: null, tk21Type: null });
        expect(res.body.metadata.recipientDecision).toMatchObject({ kind: "ESTATE", heirId: heir.id, recipientName: heir.name, reason: REASON, decidedById: w.u.link });
        expect((await t.audits(res.body.id)).map((row) => [row.action, row.userId])).toEqual([["TEBLIGAT_RECIPIENT_DECIDED", w.u.link]]);
      }
      expect(await t.count()).toBe(2);
    });

    it("karar yazılmadan eski ret aynen durur; mirasçı, gerekçe ya da borçlu yanlışsa hiçbir şey yazılmaz", async () => {
      const [t, other] = [await world("ESTATE"), await world("ESTATE")];
      const plain = await t.create();
      expect([plain.status, plain.body.message]).toEqual([400, "Tereke borçlusuna tebligat buradan oluşturulamaz; ayrı inceleme gerekir. Muhatabı ve tebligat yolunu görevli avukat belirlesin."]);
      expect((await t.create({ recipientHeirId: t.heirs[0].id })).status).toBe(400);
      expect((await t.create({ recipientHeirId: t.heirs[0].id, recipientReason: "   " })).status).toBe(400);
      expect((await t.create({ recipientReason: REASON })).body.message).toContain("Mirasçıyı seçin");
      expect((await t.create({ recipientReason: REASON, recipientHeirId: other.heirs[0].id })).body.message).toContain("Mirasçıyı seçin");
      expect(await t.count()).toBe(0);
    });

    it("yalnız dosyada görevli avukat karar yazar: personel ve yönetici yazamaz, kapsam dışı aynı 404", async () => {
      const t = await world("ESTATE");
      const given = { recipientHeirId: t.heirs[0].id, recipientReason: REASON };
      for (const user of [w.u.staff, w.u.admin, w.u.resp]) {
        const res = await t.create(given, user);
        expect([res.status, res.body.message]).toEqual([403, ONLY_LAWYER]);
      }
      flag.on();
      expect((await t.create(given, w.u.nobody)).status).toBe(404);
      expect(await t.count()).toBe(0);
    });

    it("gerçek kişi borçluda muhatap kararı kabul edilmez", async () => {
      const t = await world("INDIVIDUAL");
      expect((await t.create({ recipientReason: REASON })).status).toBe(400);
      expect((await t.create()).status).toBe(201);
    });

    it("adres sırası her mirasçıda ayrı işler: birinin denemesi ötekine MERNİS yolunu açmaz", async () => {
      const t = await world("ESTATE");
      const first = await t.create({ recipientHeirId: t.heirs[0].id, recipientReason: REASON });
      await http.post(w.u.link, `/tebligat/${first.body.id}/send`, {});
      expect((await http.post(w.u.link, `/tebligat/${first.body.id}/ptt-result`, { pttResult: "TASINMIS", pttResultDate: "2026-07-22" })).status).toBe(201);
      const mernis = (heir: { id: string }) => t.create({ recipientHeirId: heir.id, recipientReason: REASON, addressType: "MERNIS" });
      expect((await mernis(t.heirs[1])).body.message).toContain("Önce bilinen adrese");
      expect((await mernis(t.heirs[0])).status).toBe(201);
    });

    it("kamu kurumunda elektronik yol esastır; başka yol ancak nedeni yazılarak seçilir", async () => {
      const t = await world("PUBLIC_INSTITUTION");
      const physical = await t.create({ recipientReason: REASON });
      expect([physical.status, physical.body.message]).toEqual([400, "Kamu kurumu borçluda elektronik tebligat esastır (TK 7/a). Başka yol seçiyorsanız elektronik tebligatın neden yapılamadığını yazın."]);
      const electronic = await t.create({ recipientReason: REASON, channel: "UETS", addressType: "KEP", addressText: "sentetik-uets-adresi" });
      expect(electronic.status).toBe(201);
      expect(electronic.body.metadata.recipientDecision).toMatchObject({ kind: "PUBLIC_INSTITUTION", recipientName: "Sentetik Kurum Hukuk Birimi", heirId: null });
      const justified = await t.create({ recipientReason: REASON, electronicNotPossibleReason: NO_ELECTRONIC });
      expect(justified.status).toBe(201);
      expect(justified.body.metadata.recipientDecision.electronicNotPossibleReason).toBe(NO_ELECTRONIC);
    });

    it("elektronik evraka posta sonucu yazılmaz: TK 7/a tarihi posta gününden türetilmez", async () => {
      const t = await world("PUBLIC_INSTITUTION");
      const { id } = (await t.create({ recipientReason: REASON, channel: "UETS", addressType: "KEP", addressText: "sentetik-uets-adresi" })).body;
      await http.post(w.u.link, `/tebligat/${id}/send`, {});
      expect((await http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-22" })).status).toBe(400);
      expect(await db.tebligat.findUniqueOrThrow({ where: { id } })).toMatchObject({ pttResult: null, deliveredAt: null });
    });

    it("bir mirasçıya teslim, borçlu kartını bütün tereke için tebliğ edilmiş göstermez", async () => {
      const t = await world("ESTATE");
      const { id } = (await t.create({ recipientHeirId: t.heirs[0].id, recipientReason: REASON })).body;
      await http.post(w.u.link, `/tebligat/${id}/send`, {});
      const res = await http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-22" });
      expect(res.status).toBe(201);
      expect(res.body.message).toContain("yalnız bu mirasçı");
      expect((await db.tebligat.findUniqueOrThrow({ where: { id } })).status).toBe("TESLIM_EDILDI");
      expect(await t.card()).toMatchObject({ deliveredAt: null });
      expect(["DELIVERED", "MUHTAR"]).not.toContain((await t.card()).serviceStatus);
    });
  });

  describe("tebliğ günü kurallarıyla birlikte (soru 27, 57, 71)", () => {
    const detail = async (t: { caseId: string; caseDebtorId: string }) => (await http.get(w.u.link, `/debtors/case/${t.caseId}/${t.caseDebtorId}`)).body;

    it("tek mirasçının evrakında tebliğ tarihi düzeltilir ya da girilir; borçlu kartı ve tereke süresi yazılmaz", async () => {
      const t = await world("ESTATE");
      const before = await t.card();
      const { id } = (await t.create({ recipientHeirId: t.heirs[0].id, recipientReason: REASON })).body;
      await http.post(w.u.link, `/tebligat/${id}/send`, {}); // gönderim günü bugün yazılır; gerçek gün düzeltmede girilir
      await http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-22" });
      const corrected = await http.post(w.u.link, `/tebligat/${id}/service-date`, { sentDate: "2026-07-14", deliveredDate: "2026-07-21", reason: "Sentetik düzeltme" });
      expect([corrected.status, corrected.body.cardFollowed]).toEqual([201, false]);
      expect(corrected.body.message).toContain("yalnız bu mirasçı");
      const electronic = (await t.create({ recipientHeirId: t.heirs[1].id, recipientReason: REASON, channel: "UETS" })).body;
      expect(electronic).toMatchObject({ status: "HAZIRLANDI", channel: "UETS" });
      await http.post(w.u.link, `/tebligat/${electronic.id}/send`, {});
      const entered = await http.post(w.u.link, `/tebligat/${electronic.id}/service-date`, { sentDate: "2026-07-14", deliveredDate: "2026-07-16", evidence: "UETS teslim kaydı SENTETIK-1", reason: REASON });
      expect([entered.status, entered.body.cardFollowed]).toEqual([201, false]);
      expect(await db.legalDeadlineSnapshot.count({ where: { sourceTebligatId: electronic.id, status: "ACTIVE" } })).toBe(0); // ölüm günü ve ret süresi bilinmeden son gün yazılmaz (İİK m.53)
      expect((await t.listed(id)).serviceTerm).toMatchObject({ serviceDay: "2026-07-21" });
      const { serviceStatus, deliveredAt } = await t.card();
      expect([serviceStatus, deliveredAt]).toEqual([before.serviceStatus, null]);
      const { serviceTerm } = await detail(t);
      expect(serviceTerm).toMatchObject({ status: "REVIEW", serviceDay: null, lastDay: null });
      expect(serviceTerm.text).toContain("yalnız muhatap mirasçı");
    });

    it("muhatap kararıyla kapanan incelemede tebliğ gününün yazılmadığı uyarısı evrakta ve kartta kalır", async () => {
      const t = await world("ESTATE");
      const id = await t.waiting();
      await t.close(id, { recipientHeirId: t.heirs[0].id, reason: REASON });
      for (const term of [(await t.listed(id)).serviceTerm, (await detail(t)).serviceTerm]) {
        expect(term).toMatchObject({ status: "REVIEW", serviceDay: null, lastDay: null });
        expect(term.text).toContain("Hesaplanamadı, mazbatayı hemen inceleyin.");
        expect(term.text).toContain("tebliğ günü yazılı değil");
        expect(term.text).not.toContain("inceleme bekliyor");
      }
    });
  });

  describe("terekenin kartını başka bir evrak yazmışken (soru 26 ile 57, 71)", () => {
    const enter = (id: string, body: object) => http.post(w.u.link, `/tebligat/${id}/ptt-result`, body);
    const correct = (id: string, deliveredDate: string) => http.post(w.u.link, `/tebligat/${id}/service-date`, { deliveredDate, reason: "Sentetik düzeltme" });
    const ok = async (pending: PromiseLike<{ status: number; body: any }>) => {
      const res = await pending;
      expect([res.status, res.body.message]).toEqual([201, expect.any(String)]);
      return res.body;
    };
    /** Muhatap kararı taşımayan eski evrak, bir mirasçının evrakı ve kartın özeti. */
    const mixed = async () => {
      const t = await world("ESTATE");
      const old = await db.tebligat.create({
        data: { tenantId: w.tA, caseId: t.caseId, caseDebtorId: t.caseDebtorId, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Eski Sk. 1", recipientName: "Sentetik", channel: "PTT", status: "GONDERILDI" } as never,
      });
      const { id: heir } = (await t.create({ recipientHeirId: t.heirs[0].id, recipientReason: REASON })).body;
      await http.post(w.u.link, `/tebligat/${heir}/send`, {});
      const card = async () => {
        const row = await t.card();
        return [row.serviceStatus ?? "NOT_STARTED", row.deliveredAt?.toISOString().slice(0, 10) ?? null];
      };
      const rows = () => loadServiceStatusHistory(db, w.tA, [t.caseDebtorId]);
      return { ...t, old: old.id, heir, state: card, rows };
    };
    const delivered = (day: string) => ({ pttResult: "TESLIM_EDILDI", pttResultDate: day });
    const moved = { pttResult: "TASINMIS", pttResultDate: "2026-07-22", pttResultNote: "Sentetik yeniden giriş" };
    const muhtar = { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-22", pttResultNote: "Sentetik yeniden giriş" };

    it.each([["taşınmış", moved], ["muhtara bırakıldı", muhtar]])("mirasçı evrakına yeniden girilen sonuç (%s) öteki evrakın kart kaydını geri almaz", async (_name, again) => {
      const t = await mixed();
      await ok(enter(t.old, delivered("2026-07-10")));
      expect(await t.state()).toEqual(["DELIVERED", "2026-07-10"]);
      await ok(enter(t.heir, delivered("2026-07-22")));
      const rows = await t.rows();
      expect(rows.map((row) => [row.toStatus, row.tebligatId, row.inForce])).toEqual([["DELIVERED", t.old, true]]);
      const { message } = await ok(enter(t.heir, again));
      expect(message).not.toMatch(/borçlunun önceki tebliğ durumu|(^|[.] )Önceki teslim/);
      expect(await t.state()).toEqual(["DELIVERED", "2026-07-10"]);
      expect(await t.rows()).toEqual(rows);
      expect((await db.tebligat.findUniqueOrThrow({ where: { id: t.heir } })).deliveredAt).toBeNull();
    });

    it.each([["muhtara bırakıldı", muhtar, "NOT_STARTED"], ["taşınmış", moved, "RETURNED"]])(
      "öteki evrakın kendi sonucu değişince (%s) kart kaydı geri alınır; arada mirasçıya girilen sonuçlar engellemez", async (_name, again, status) => {
        const t = await mixed();
        await ok(enter(t.old, delivered("2026-07-10")));
        await ok(enter(t.heir, delivered("2026-07-22")));
        await ok(correct(t.heir, "2026-07-21"));
        await ok(enter(t.heir, moved));
        expect(await t.state()).toEqual(["DELIVERED", "2026-07-10"]);
        const { message } = await ok(enter(t.old, again));
        expect(message).not.toContain("bağlı olmadığı için değişmedi");
        expect(await t.state()).toEqual([status, null]);
      });

    it("mirasçının sonucu önce girilmişse de kart yalnız öteki evrakı izler", async () => {
      const t = await mixed();
      await ok(enter(t.heir, delivered("2026-07-08")));
      expect(await t.state()).toEqual(["NOT_STARTED", null]);
      await ok(enter(t.old, delivered("2026-07-10")));
      await ok(enter(t.heir, moved));
      expect(await t.state()).toEqual(["DELIVERED", "2026-07-10"]);
      await ok(enter(t.old, muhtar));
      expect(await t.state()).toEqual(["NOT_STARTED", null]);
    });

    it("tarih düzeltmesi: mirasçınınki karta geçmez; öteki evrakınki geçer, kartın günü mirasçının gününe denk gelse de", async () => {
      const t = await mixed();
      await ok(enter(t.old, delivered("2026-07-10")));
      await ok(enter(t.heir, delivered("2026-07-22")));
      expect(await ok(correct(t.heir, "2026-07-10"))).toMatchObject({ cardFollowed: false });
      expect(await t.state()).toEqual(["DELIVERED", "2026-07-10"]);
      expect(await ok(correct(t.old, "2026-07-13"))).toMatchObject({ cardFollowed: true });
      expect(await t.state()).toEqual(["DELIVERED", "2026-07-13"]);
      await ok(enter(t.heir, moved));
      expect(await t.state()).toEqual(["DELIVERED", "2026-07-13"]);
      await ok(enter(t.old, muhtar));
      expect(await t.state()).toEqual(["NOT_STARTED", null]);
    });

    it("mirasçı evrakı yokken geri alma ve düzeltme aynen işler", async () => {
      const t = await mixed();
      await ok(enter(t.old, delivered("2026-07-10")));
      expect(await ok(correct(t.old, "2026-07-13"))).toMatchObject({ cardFollowed: true });
      expect((await ok(enter(t.old, moved))).message).toContain("Önceki teslim sonucu ve tarihi geri alındı.");
      expect(await t.state()).toEqual(["RETURNED", null]);
    });

    it("elle yazılmış eski kart, yalnız bir mirasçıya tebliğ yapıldı diye kilitlenmez; terekenin kendi evrakı varken kilitlidir", async () => {
      for (const [own, status] of [[false, 200], [true, 409]] as const) {
        const t = await mixed();
        await db.caseDebtor.update({ where: { id: t.caseDebtorId }, data: { serviceStatus: "DELIVERED", deliveredAt: new Date("2026-07-01") } });
        await ok(enter(t.heir, delivered("2026-07-22")));
        if (own) await ok(enter(t.old, delivered("2026-07-10")));
        const res = await request(app.getHttpServer()).put(`/debtors/case/${t.caseId}/${t.caseDebtorId}/service`).set("x-test-user-id", w.u.link).send({ status: "RETURNED", returnedAt: "2026-07-02", returnReason: "MOVED", directEntry: true });
        expect([own, res.status, res.body.code]).toEqual([own, status, own ? "SERVICE_DATE_FROM_NOTICE" : undefined]);
        expect((await t.state())[0]).toBe(own ? "DELIVERED" : "RETURNED");
      }
    });
  });

  describe("mirasçının evrakı tarih uyarısını gizlemez (soru 26 ile 57, 71)", () => {
    const enter = async (id: string, day: string) =>
      expect((await http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: day })).status).toBe(201);
    /** Kartı 15.07 yazan eski kayıt; istenirse aynı gün bir mirasçıya kıymet takdiri tebliğ edilmiştir. */
    const read = async (own: boolean, heirNotice: boolean) => {
      const t = await world("ESTATE");
      if (own) {
        const row = await db.tebligat.create({
          data: { tenantId: w.tA, caseId: t.caseId, caseDebtorId: t.caseDebtorId, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Eski Sk. 1", recipientName: "Sentetik", channel: "PTT", status: "GONDERILDI" } as never,
        });
        await enter(row.id, "2026-07-10");
      }
      if (heirNotice) {
        const res = await t.create({ tebligatType: "KIYMET_TAKDIRI", recipientHeirId: t.heirs[0].id, recipientReason: REASON });
        expect(res.status).toBe(201);
        await enter(res.body.id, "2026-07-15");
      }
      await db.caseDebtor.update({ where: { id: t.caseDebtorId }, data: { serviceStatus: "DELIVERED", deliveredAt: new Date("2026-07-15") } });
      return (await http.get(w.u.link, `/debtors/case/${t.caseId}/${t.caseDebtorId}`)).body;
    };

    it.each([false, true])("terekenin evrakı 10.07, kart 15.07: iki tarih de yazılır, son gün verilmez (mirasçı evrakı: %s)", async (heirNotice) => {
      const body = await read(true, heirNotice);
      expect(body.serviceDateConflict).toMatchObject({ cardDay: "2026-07-15", tebligatDay: "2026-07-10" });
      expect(body.serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
    });

    it.each([false, true])("terekenin evrakı yokken elle yazılmış gün hiçbir evraka dayanmaz (mirasçı evrakı: %s)", async (heirNotice) => {
      const { serviceTerm } = await read(false, heirNotice);
      expect(serviceTerm).toMatchObject({ status: "REVIEW", lastDay: null });
      expect(serviceTerm.text).toContain("hiçbir evraka dayanmıyor");
    });
  });

  describe("bekleyen incelemenin kapatılması", () => {
    it("tereke: muhatap ve gerekçe yazılınca inceleme ve görev kapanır; rejim, tarih ve kart değişmez", async () => {
      const t = await world("ESTATE");
      const id = await t.waiting();
      expect(await t.listed(id)).toMatchObject({ tk21_2ReviewRequired: true, recipientReviewOpen: true });
      const summary = async () => (await http.get(w.u.link, `/tebligat/summary?caseId=${t.caseId}`)).body.bekleyenIslem;
      expect(await summary()).toBe(1);
      const before = await db.tebligat.findUniqueOrThrow({ where: { id } });
      const res = await t.close(id, { recipientHeirId: t.heirs[1].id, reason: REASON });
      expect(res.status).toBe(201);
      expect(res.body.message).toContain("Tebliğ tarihi yazılmadı");
      const after = await db.tebligat.findUniqueOrThrow({ where: { id } });
      expect(after.metadata).toMatchObject({ recipientReview: { kind: "ESTATE", heirId: t.heirs[1].id, recipientName: t.heirs[1].name, reason: REASON, decidedById: w.u.link } });
      expect({ ...after, metadata: null, updatedAt: null }).toEqual({ ...before, metadata: null, updatedAt: null });
      expect(await t.listed(id)).toMatchObject({ tk21_2ReviewRequired: false, recipientReviewOpen: false });
      expect(await summary()).toBe(0);
      expect(await t.task(id)).toMatchObject({ status: "COMPLETED", resolutionType: "MANUAL", completedByUserId: w.u.link });
      expect((await t.audits(id)).map((row) => row.action)).toEqual(["TEBLIGAT_RECIPIENT_REVIEW_CLOSED"]);
      expect((await t.close(id, { recipientHeirId: t.heirs[1].id, reason: REASON })).status).toBe(409);
      const detail = (await http.get(w.u.link, `/debtors/case/${t.caseId}/${t.caseDebtorId}`)).body;
      expect(JSON.stringify(detail)).not.toContain("inceleme bekliyor");
    });

    it("kamu kurumu: fiziki evrakta elektronik tebligatın yapılamama nedeni de aranır", async () => {
      const t = await world("PUBLIC_INSTITUTION");
      const id = await t.waiting();
      const given = { recipientName: "Sentetik Kurum Hukuk Birimi", reason: REASON };
      expect((await t.close(id, given)).body.message).toContain("elektronik tebligat esastır");
      expect((await t.close(id, { reason: REASON, electronicNotPossibleReason: NO_ELECTRONIC })).status).toBe(400);
      expect(await t.task(id)).toMatchObject({ status: "PENDING" });
      expect((await t.close(id, { ...given, electronicNotPossibleReason: NO_ELECTRONIC })).status).toBe(201);
      expect(await t.task(id)).toMatchObject({ status: "COMPLETED" });
    });

    it("eksik gerekçe, yanlış mirasçı ve yetkisiz kullanıcı incelemeyi kapatamaz", async () => {
      const [t, other] = [await world("ESTATE"), await world("ESTATE")];
      const id = await t.waiting();
      expect((await t.close(id, { recipientHeirId: t.heirs[0].id, reason: " " })).status).toBe(400);
      expect((await t.close(id, { recipientHeirId: other.heirs[0].id, reason: REASON })).status).toBe(400);
      for (const user of [w.u.staff, w.u.admin, w.u.resp]) expect((await t.close(id, { recipientHeirId: t.heirs[0].id, reason: REASON }, user)).status).toBe(403);
      expect((await t.close(id, { recipientHeirId: t.heirs[0].id, reason: REASON }, w.u.viewer)).status).toBe(403);
      flag.on();
      expect((await t.close(id, { recipientHeirId: t.heirs[0].id, reason: REASON }, w.u.nobody)).status).toBe(404);
      expect(await t.task(id)).toMatchObject({ status: "PENDING" });
      expect(await t.audits(id)).toEqual([]);
    });

    it("yeni posta sonucu incelemeyi ve görevi yeniden açar; eski karar yeni sonuca geçmez", async () => {
      const t = await world("ESTATE");
      const id = await t.waiting();
      expect((await t.close(id, { recipientHeirId: t.heirs[0].id, reason: REASON })).status).toBe(201);
      expect((await http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-24" })).status).toBe(201);
      expect(await t.listed(id)).toMatchObject({ tk21_2ReviewRequired: true });
      expect(await t.task(id)).toMatchObject({ status: "PENDING", completedByUserId: null });
    });

    it("gerçek kişi borçlunun muhtar incelemesi bu yoldan kapanmaz", async () => {
      const t = await world("INDIVIDUAL");
      const row = await db.tebligat.create({
        data: { tenantId: w.tA, caseId: t.caseId, caseDebtorId: t.caseDebtorId, tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: "Sentetik Sk. 9 Ankara", recipientName: "Sentetik", channel: "PTT", status: "GONDERILDI" } as never,
      });
      await http.post(w.u.link, `/tebligat/${row.id}/ptt-result`, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-22" });
      expect(await t.listed(row.id)).toMatchObject({ tk21_2ReviewRequired: true, recipientReviewOpen: false });
      expect((await t.close(row.id, { recipientName: "Sentetik", reason: REASON })).status).toBe(400);
      expect(await t.listed(row.id)).toMatchObject({ tk21_2ReviewRequired: true });
    });
  });

  describe("ekranın okuduğu seçenekler", () => {
    const options = async (user: string, t: { caseId: string; caseDebtorId: string }, withDebtor = true) =>
      http.get(user, `/tebligat/recipient-options/${t.caseId}${withDebtor ? `?caseDebtorId=${t.caseDebtorId}` : ""}`);

    it("görevli avukata mirasçılar adresleriyle gelir; öteki kullanıcıya adres verilmez", async () => {
      const t = await world("ESTATE");
      const mine = (await options(w.u.link, t, false)).body;
      expect(mine).toMatchObject({ kind: "ESTATE", canDecide: true, caseDebtorId: t.caseDebtorId });
      expect(mine.heirs).toEqual(t.heirs.map((heir) => ({ id: heir.id, name: heir.name, addressText: `${heir.address} Çankaya Ankara`, city: "Ankara" })));
      const other = (await options(w.u.staff, t)).body;
      expect(other).toMatchObject({ kind: "ESTATE", canDecide: false, heirs: [] });
    });

    it("gerçek kişi borçluda karar istenmez; kapsam dışı aynı 404", async () => {
      const [plain, estate] = [await world("INDIVIDUAL"), await world("ESTATE")];
      expect((await options(w.u.link, plain)).body).toEqual({ kind: null, canDecide: false, caseDebtorId: null, heirs: [] });
      expect((await options(w.u.link, { caseId: plain.caseId, caseDebtorId: estate.caseDebtorId })).body.kind).toBeNull();
      flag.on();
      expect((await options(w.u.nobody, estate)).status).toBe(404);
    });
  });
});
