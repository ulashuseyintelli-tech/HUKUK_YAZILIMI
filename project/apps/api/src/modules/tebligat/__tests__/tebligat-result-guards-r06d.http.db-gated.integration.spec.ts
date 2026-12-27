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
 * R06d — tebligat sonucu kapıları: başka metin için verilmiş TK 21/2 kararı yetmez; "gönderildi" ve genel güncelleme girilmiş posta
 * sonucunu değiştirmez; TK 21/1'de muhtara bırakılma tarihi yoksa bugünün tarihi yazılmaz, sonuç incelemeye düşer.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir. Olgu kayıtları silinemediği için dünya temizlenmez, adları tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Tebligat result guards (R06d) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06d — tebligat sonucu kapıları (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);
  let sequence = 0;
  const MUHTAR = { pttResult: "MUHTARLIGA_BIRAKILDI" };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "tebr06d");
    flag.off();
  });
  afterAll(async () => {
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  /** Kendi dosyası, tek borçlusu, "uygulanabilir" kararlı MERNİS adresi ve tebligatı. */
  const world = async (tebligat: object = {}) => {
    const { clientId } = await db.case.findUniqueOrThrow({ where: { id: w.c.c4 } });
    const file = await db.case.create({
      data: {
        tenantId: w.tA, clientId, fileNumber: `R06D-${++sequence}-${w.suffix}`, type: "GENERAL_EXECUTION", proceedingType: "GENERAL_EXECUTION",
        caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER",
      } as never,
    });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik Borçlu ${sequence}` } });
    const caseDebtor = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id } as never });
    const address = await db.debtorAddress.create({
      data: {
        debtorId: debtor.id, street: `Sentetik Kapı Sk. ${sequence}`, city: "Ankara", type: "MERNIS", source: "MERNIS",
        tk21_2Eligibility: "APPLICABLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedAt: new Date("2026-07-01"),
      } as never,
    });
    const text = `${address.street}, Ankara`;
    const { id } = await db.tebligat.create({
      data: {
        tenantId: w.tA, caseId: file.id, caseDebtorId: caseDebtor.id, tebligatType: "ODEME_EMRI", addressType: "BILINEN",
        addressText: "Sentetik Bilinen Sk. 1, Ankara", recipientName: "Sentetik Borçlu", channel: "PTT", status: "GONDERILDI", ...tebligat,
      } as never,
    });
    const result = async (body: object, tebligatId = id) => {
      const res = await http.post(w.u.link, `/tebligat/${tebligatId}/ptt-result`, { pttResultNote: "Sentetik gerekçe", ...body });
      if (res.status !== 201) throw new Error(`posta sonucu ${res.status}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const row = (tebligatId = id) => db.tebligat.findUniqueOrThrow({ where: { id: tebligatId } });
    const listed = async () => (await http.get(w.u.link, `/tebligat/case/${file.id}`)).body.find((item: { id: string }) => item.id === id);
    const debtorState = async () => {
      const { serviceStatus, deliveredAt } = await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtor.id } });
      return [serviceStatus, deliveredAt?.toISOString().slice(0, 10) ?? null];
    };
    const tasks = () => db.task.findMany({ where: { caseId: file.id } });
    const occurrence = () => db.serviceOccurrence.findFirstOrThrow({ where: { sourceTebligatId: id }, orderBy: { recordedAt: "desc" } });
    const consume = async () => {
      const entry = await db.icrabotTimelineEntry.findFirstOrThrow({ where: { caseId: file.id, type: "SERVICE_OCCURRENCE_RECORDED" }, orderBy: { createdAt: "desc" } });
      await app.get(ServiceOccurrenceRecordedConsumerService).handle({ timelineEntryId: entry.id }, file.id, { actionId: "a", tenantId: w.tA, actionType: "t" } as never);
      return db.legalDeadlineSnapshot.count({ where: { sourceTebligatId: id } });
    };
    return { id, caseId: file.id, debtorId: debtor.id, caseDebtorId: caseDebtor.id, addressId: address.id, text, result, row, listed, debtorState, tasks, occurrence, consume };
  };

  describe("TK 21/2 kararı, tebligattaki metin için verilmiş olmalıdır", () => {
    const bound = async (addressText: (text: string) => string) => {
      const t = await world({ pttResult: "ADRESTE_BULUNAMADI", status: "IADE_GELDI", nextAction: "MERNIS_TEBLIGAT" });
      const created = await http.post(w.u.link, "/tebligat", {
        caseId: t.caseId, caseDebtorId: t.caseDebtorId, addressId: t.addressId, tebligatType: "ODEME_EMRI", addressType: "MERNIS",
        addressText: addressText(t.text), recipientName: "Sentetik Borçlu", channel: "PTT",
      });
      expect(created.status).toBe(201);
      return { t, id: created.body.id as string };
    };

    it("kararlı adresin kimliğiyle bambaşka metne çıkarılan evrakta kesin yazılmaz", async () => {
      const { t, id } = await bound(() => "Bambaşka Cad. 99, İzmir");
      const response = await t.result({ ...MUHTAR, pttResultDate: "2026-07-20", ilanDate: "2026-07-20" }, id);
      expect(response).toMatchObject({ reviewRequired: true, message: expect.stringContaining("TK 21/2 uygulanabilir kararı tebligattaki adres metni için verilmemiş.") });
      expect(await t.row(id)).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: null, tebligSayilmaDate: null });
      expect(await t.debtorState()).toEqual(["NOT_STARTED", null]);
    });

    it("metin kararlı adresin metniyse kesin yazılır", async () => {
      const { t, id } = await bound((text) => text);
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-20", ilanDate: "2026-07-20" }, id);
      expect(await t.row(id)).toMatchObject({ tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-20") });
    });
  });

  describe("'gönderildi' yalnız hazırlanmış tebligatta işler", () => {
    const send = (id: string) => http.post(w.u.link, `/tebligat/${id}/send`, { barcodeNo: "SENTETIK-1" });

    it("hazırlanmış tebligat gönderildi olur; ikinci istek barkodu ve gönderim zamanını ezmez", async () => {
      const t = await world({ status: "HAZIRLANDI" });
      expect((await send(t.id)).status).toBe(201);
      const sent = await t.row();
      expect(sent).toMatchObject({ status: "GONDERILDI", barcodeNo: "SENTETIK-1", sentAt: expect.any(Date) });
      expect((await http.post(w.u.link, `/tebligat/${t.id}/send`, {})).status).toBe(409);
      expect(await t.row()).toEqual(sent);
    });

    it("aynı anda gelen iki istekten yalnız biri yazar", async () => {
      const t = await world({ status: "HAZIRLANDI" });
      expect((await Promise.all([send(t.id), send(t.id)])).map((res) => res.status).sort()).toEqual([201, 409]);
    });

    it("inceleme bekleyen sonuç eski sayfadan gelen istekle listeden silinmez", async () => {
      const t = await world({ addressType: "MERNIS" });
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-20" });
      const before = await t.row();
      expect((await send(t.id)).status).toBe(409);
      expect(await t.row()).toEqual(before);
      expect((await t.listed()).tk21_2ReviewRequired).toBe(true);
    });

    it.each(["TESLIM_EDILDI", "IADE_GELDI", "TEBLIG_EDILMIS_SAYILDI", "IPTAL"])("%s durumundaki tebligat gönderilmiş sayılmaz", async (status) => {
      const t = await world({ status });
      expect((await send(t.id)).status).toBe(409);
      expect((await t.row()).status).toBe(status);
    });
  });

  describe("genel güncelleme girilmiş posta sonucunu değiştirmez", () => {
    it("durum ve teslim tarihi reddedilir, hiçbir alan yazılmaz; not ve barkod düzenlenebilir", async () => {
      const t = await world({ addressType: "MERNIS" });
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-20" });
      const before = await t.row();
      for (const body of [{ status: "TESLIM_EDILDI" }, { deliveredAt: "2026-07-20" }, { status: "GONDERILDI", notes: "yazılmaz" }]) {
        const res = await put(`/tebligat/${t.id}`, body);
        expect([res.status, res.body.message]).toEqual([409, expect.stringContaining("Posta sonucu girilmiş")]);
      }
      expect(await t.row()).toEqual(before);
      expect((await put(`/tebligat/${t.id}`, { status: "MUHTARLIGA_BIRAKILDI", notes: "Sentetik not", barcodeNo: "SENTETIK-2" })).status).toBe(200);
      expect(await t.row()).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", notes: "Sentetik not", barcodeNo: "SENTETIK-2" });
      expect((await t.listed()).tk21_2ReviewRequired).toBe(true);
    });

    it("sonuç girilmemiş tebligatta durum eskisi gibi düzenlenir", async () => {
      const t = await world();
      expect((await put(`/tebligat/${t.id}`, { status: "IPTAL" })).status).toBe(200);
      expect((await t.row()).status).toBe("IPTAL");
    });

    it("güncelleme sürerken girilen posta sonucu ezilmez", async () => {
      for (let round = 0; round < 10; round++) {
        const t = await world();
        const [update] = await Promise.all([put(`/tebligat/${t.id}`, { status: "IPTAL" }), t.result({ pttResult: "TASINMIS", pttResultDate: "2026-07-20" })]);
        expect([200, 409]).toContain(update.status);
        expect(await t.row()).toMatchObject({ status: "IADE_GELDI", pttResult: "TASINMIS" });
      }
    });
  });

  describe("TK 21/1: kapıya yapıştırma günü yoksa başka gün yazılmaz (27/a, R06g soru 57)", () => {
    it.each([
      ["muhtara bırakıldı", MUHTAR, "2026-07-22"],
      ["imtina", { pttResult: "IMTINA" }, "2026-07-22"],
      ["hiç tarih yok", MUHTAR, undefined],
    ])("%s: olgu yazılır, rejim / tarih / borçlu durumu yazılmaz, inceleme ve görev açılır, süre hesaplanmaz", async (_label, body, pttResultDate) => {
      const t = await world();
      const response = await t.result({ ...body, pttResultDate });
      expect(response).toMatchObject({ reviewRequired: true, message: expect.stringContaining("tebliğ rejimi ve tarihi yazılmadı") });
      for (const part of ["İhbarnamenin kapıya yapıştırıldığı gün girilmemiş.", "Mazbatadaki yapıştırma gününü yazıp posta sonucunu yeniden girin."]) expect(response.message).toContain(part);
      expect(response.message).not.toContain("TK 21/2");
      expect(await t.row()).toMatchObject({
        status: "MUHTARLIGA_BIRAKILDI", pttResult: body.pttResult, pttResultDate: pttResultDate ? new Date(pttResultDate) : null,
        muhtarlikDate: null, tk21Type: null, tebligSayilmaDate: null, nextAction: null,
      });
      expect(await t.occurrence()).toMatchObject({ sourceCode: "MUHTARLIGA_BIRAKILDI", serviceRegimeCode: null, serviceDateRole: null });
      expect(await t.debtorState()).toEqual(["NOT_STARTED", null]);
      expect((await t.listed()).tk21_2ReviewRequired).toBe(true);
      expect(await t.tasks()).toMatchObject([{ status: "PENDING", title: "Muhtara bırakılan tebligatı inceleyin (yapıştırma günü eksik)" }]);
      expect(await t.consume()).toBe(0);
    });

    it("öncelik denetimi tarihsiz sonucu 'başarılı' saymaz; tarih girilince sonuç tamamlanır ve görev kapanır", async () => {
      const t = await world();
      const priority = async () => (await http.get(w.u.link, `/tebligat/check-priority/${t.caseId}?caseDebtorId=${t.caseDebtorId}`)).body;
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-22" });
      expect(await priority()).toMatchObject({ suggestedAction: "BEKLE", canUseMernis: false, mustUseBilinen: false });
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-22", muhtarlikDate: "2026-07-20", ilanDate: "2026-07-21" });
      expect(await t.row()).toMatchObject({ tk21Type: "TK_21_1", tebligSayilmaDate: new Date("2026-07-21"), nextAction: "TEBLIG_TAMAMLANDI" });
      expect(await t.debtorState()).toEqual(["MUHTAR", "2026-07-21"]);
      expect(await t.tasks()).toMatchObject([{ status: "COMPLETED" }]);
      expect(await priority()).toMatchObject({ suggestedAction: "TEBLIG_TAMAMLANDI" });
      expect(await t.consume()).toBe(1);
    });

    it("önceki girişte kayıtlı yapıştırma günü yeniden istenmez", async () => {
      const t = await world();
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-22", ilanDate: "2026-07-21" });
      await t.result({ ...MUHTAR, pttResultDate: "2026-07-23" });
      expect(await t.row()).toMatchObject({ tk21Type: "TK_21_1", tebligSayilmaDate: new Date("2026-07-21") });
    });

    it.each([
      ["TK 21/1", {}, { ilanDate: "2026-07-21" }, "TK_21_1"],
      ["TK 21/2", { addressType: "MERNIS" }, { ilanDate: "2026-07-21" }, "TK_21_2"],
    ])("%s: sonuç tarihi girilmemişse olgu, borçlu ve süre bugünden değil tebliğ gününden yazılır", async (_label, over, dates, tk21Type) => {
      const t = await world(over);
      if (tk21Type === "TK_21_2") await db.tebligat.update({ where: { id: t.id }, data: { addressText: t.text } });
      await t.result({ ...MUHTAR, ...dates });
      expect(await t.row()).toMatchObject({ tk21Type, tebligSayilmaDate: new Date("2026-07-21"), pttResultDate: null });
      expect((await t.occurrence()).occurredOn).toEqual(new Date("2026-07-21"));
      expect(await t.debtorState()).toEqual(["MUHTAR", "2026-07-21"]);
    });

    it("iade sonucu muhtara bırakıldı diye düzeltilince iadenin tarihi borçluya tebliğ tarihi olarak geçmez", async () => {
      const t = await world();
      await t.result({ pttResult: "TASINMIS", pttResultDate: "2026-07-10" });
      await t.result({ ...MUHTAR, ilanDate: "2026-07-21" });
      expect([(await t.row()).pttResultDate, await t.debtorState()]).toEqual([null, ["MUHTAR", "2026-07-21"]]);
    });

    it("bugünün tarihiyle yazılmış eski kayıt kendiliğinden değişmez ve inceleme istemez", async () => {
      const t = await world({ status: "MUHTARLIGA_BIRAKILDI", ...MUHTAR, tk21Type: "TK_21_1", tebligSayilmaDate: new Date("2026-07-05"), nextAction: "TEBLIG_TAMAMLANDI" });
      const before = await t.row();
      expect((await t.listed()).tk21_2ReviewRequired).toBe(false);
      expect(await t.row()).toEqual(before);
    });
  });

  // R06d inceleme, belge bulgusu 7: yalnız 21/2 siliniyordu; 21/1 ve TK 20 rejimi ile tebliğ günü sonraki sonuçta duruyordu.
  describe("muhtar sonucu düzeltilince önceki rejim ve tebliğ günü kalmaz", () => {
    const TK20 = { ...MUHTAR, tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-07-06", pttResultDate: "2026-07-06", muhtarlikDate: "2026-07-06" };
    const TK211 = { ...MUHTAR, pttResultDate: "2026-07-06", ilanDate: "2026-07-06" };
    const notes = async (t: { caseDebtorId: string }) =>
      (await db.serviceHistory.findMany({ where: { caseDebtorId: t.caseDebtorId }, orderBy: { createdAt: "asc" } })).map((row) => row.note).filter((note) => note?.includes("geri alındı"));

    it.each([
      ["TK 21/1", "iade", TK211, "TASINMIS", "IADE_GELDI", ["RETURNED", null]],
      ["TK 21/1", "teslim", TK211, "TESLIM_EDILDI", "TESLIM_EDILDI", ["DELIVERED", "2026-07-20"]],
      ["TK 20", "iade", TK20, "TASINMIS", "IADE_GELDI", ["RETURNED", null]],
      ["TK 20", "teslim", TK20, "TESLIM_EDILDI", "TESLIM_EDILDI", ["DELIVERED", "2026-07-20"]],
    ])("%s → %s", async (regime, _to, first, pttResult, status, debtor) => {
      const t = await world();
      await t.result(first);
      expect((await t.row()).tebligSayilmaDate).not.toBeNull();
      await expect(t.result({ pttResult, pttResultDate: "2026-07-20", pttResultNote: undefined })).rejects.toThrow(/posta sonucu 400: .*Gerekçeyi açıklama alanına yazın/); // R06g soru 71
      const { message } = await t.result({ pttResult, pttResultDate: "2026-07-20" });
      expect(await t.row()).toMatchObject({ status, tk21Type: null, tebligSayilmaDate: null });
      expect(await t.debtorState()).toEqual(debtor);
      expect(message).toContain(`Önceki ${regime} sonucu ve tarihi geri alındı.`);
      expect(await notes(t)).toEqual([expect.stringContaining(`${regime} kaydı geri alındı`)]);
    });

    it("aynı rejim yeniden girilince geri alma yazılmaz", async () => {
      const t = await world();
      await t.result(TK211);
      const { message } = await t.result({ ...TK211, pttResultDate: "2026-07-07" });
      expect(await t.row()).toMatchObject({ tk21Type: "TK_21_1", tebligSayilmaDate: new Date("2026-07-06") });
      expect([message.includes("geri alındı"), await notes(t)]).toEqual([false, []]);
      // Aynı sonuçta tebliğ günü yeniden girişle değişmez; gerekçeli düzeltme istenir (R06g soru 71).
      await expect(t.result({ ...TK211, ilanDate: "2026-07-07" })).rejects.toThrow(/posta sonucu 409: .*Tebliğ tarihini düzelt/);
      expect(await t.row()).toMatchObject({ tebligSayilmaDate: new Date("2026-07-06") });
    });

    it("TK 20 sonucu 21/1 diye düzeltilince yeni rejim ve gün yazılır, borçludaki gün yeni sonuçtandır", async () => {
      const t = await world();
      await t.result(TK20);
      await t.result({ ...TK211, pttResultDate: "2026-07-09", ilanDate: "2026-07-09" });
      expect(await t.row()).toMatchObject({ tk21Type: "TK_21_1", tebligSayilmaDate: new Date("2026-07-09") });
      expect(await t.debtorState()).toEqual(["MUHTAR", "2026-07-09"]);
    });
  });
});
