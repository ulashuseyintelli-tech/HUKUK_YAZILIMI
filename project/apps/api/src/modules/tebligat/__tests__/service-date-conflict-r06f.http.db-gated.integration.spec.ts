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
 * R06f — borçlu kartındaki tebliğ tarihi ile tebligat kaydındaki farklı günse iki tarih birlikte uyarılır; hiçbir kayıt ve hesap değişmez.
 * Hangi günün esas alınacağı hukuki karardır, burada verilmez. Hangi ekranın hangi kaydı okuduğu da ölçülür.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir. Olgu kayıtları silinemediği için dünya temizlenmez, adları tekildir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Service date conflict (R06f) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("R06f — tebliğ tarihi iki kayıtta farklı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", w.u.link).send(body);
  const savedCutover = process.env.LEGAL_TIME_CUTOVER;
  let sequence = 0;
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, DebtorModule, TebligatModule]);
    w = await createScopeWorld(db, "tebr06f");
    flag.off();
  });
  beforeEach(() => { delete process.env.LEGAL_TIME_CUTOVER; });
  afterAll(async () => {
    if (savedCutover === undefined) delete process.env.LEGAL_TIME_CUTOVER; else process.env.LEGAL_TIME_CUTOVER = savedCutover;
    flag.restore();
    await app?.close();
    await db?.$disconnect();
  });

  type Fields = Record<string, unknown>;
  /** Kendi dosyası, tek borçlusu ve verilen tebligatları olan dünya. `card`: borçlu kartının yazılı hâli. */
  const world = async (tebligatlar: Fields[], card: Fields = {}) => {
    const { clientId } = await db.case.findUniqueOrThrow({ where: { id: w.c.c4 } });
    const file = await db.case.create({
      data: {
        tenantId: w.tA, clientId, fileNumber: `R06F-${++sequence}-${w.suffix}`, type: "GENERAL_EXECUTION", proceedingType: "GENERAL_EXECUTION",
        caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER",
      } as never,
    });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik Borçlu ${sequence}` } });
    const caseDebtor = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id, ...card } as never });
    const ids: string[] = [];
    for (const [index, fields] of tebligatlar.entries()) {
      ids.push((await db.tebligat.create({
        data: {
          tenantId: w.tA, caseId: file.id, caseDebtorId: caseDebtor.id, tebligatType: "ODEME_EMRI", addressType: "BILINEN",
          addressText: "Sentetik Bilinen Sk. 1, Ankara", recipientName: "Sentetik Borçlu", channel: "PTT", status: "GONDERILDI",
          createdAt: new Date(Date.UTC(2026, 10, 1 + index)), ...fields,
        } as never,
      })).id);
    }
    const cardPath = `/debtors/case/${file.id}/${caseDebtor.id}`;
    const card_ = async () => (await http.get(w.u.link, cardPath)).body;
    const listed = async () => (await http.get(w.u.link, `/tebligat/case/${file.id}`)).body as { id: string; serviceDateConflict?: { text: string } }[];
    const debtorRow = async () => {
      const { body } = await http.get(w.u.link, `/debtors/case/${file.id}`);
      return body.items.find((row: { caseDebtorId: string }) => row.caseDebtorId === caseDebtor.id);
    };
    return { caseId: file.id, caseDebtorId: caseDebtor.id, ids, cardPath, card: card_, listed, debtorRow };
  };
  const delivered = (date: string | null, over: Fields = {}) => ({ status: "TESLIM_EDILDI", pttResult: "TESLIM_EDILDI", deliveredAt: date && new Date(date), pttResultDate: date && new Date(date), ...over });
  const onCard = (date: string | null, serviceStatus = "DELIVERED") => ({ serviceStatus, deliveredAt: date && new Date(date) });

  it("ölçüm: kart düzeltilince ekrandaki kesinleşme günü karttan, kayıtlı yasal süre tebligattan gelmeye devam eder; iki tarih de uyarılır", async () => {
    const t = await world([{}]);
    const [id] = t.ids;
    const result = await http.post(w.u.link, `/tebligat/${id}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-12-15" });
    expect(result.status).toBe(201);
    const entry = await db.icrabotTimelineEntry.findFirstOrThrow({ where: { caseId: t.caseId, type: "SERVICE_OCCURRENCE_RECORDED" } });
    await app.get(ServiceOccurrenceRecordedConsumerService).handle({ timelineEntryId: entry.id }, t.caseId, { actionId: "a", tenantId: w.tA, actionType: "t" } as never);
    const snapshot = () => db.legalDeadlineSnapshot.findFirstOrThrow({ where: { sourceTebligatId: id } });
    const stored = await snapshot();
    const notice = await db.tebligat.findUniqueOrThrow({ where: { id } });
    expect(stored.legalServiceDate).toEqual(day("2026-12-15"));
    expect((await t.card()).serviceDateConflict).toBeUndefined();

    const saved = await put(`${t.cardPath}/service`, { status: "DELIVERED", deliveredAt: "2026-12-14", directEntry: true });
    expect(saved.status).toBe(200);
    const text = "Tebliğ tarihi iki kayıtta farklı: borçlu kartında 14.12.2026, tebligat kaydında 15.12.2026. Yasal süre tebligat kaydından, borçlu kartındaki kesinleşme geri sayımı ise kart tarihinden hesaplanır. Evrakı inceleyip doğru günü belirleyin; bu uyarı hiçbir kaydı ve hesabı değiştirmez.";
    expect(saved.body.serviceDateConflict).toEqual({ cardDay: "2026-12-14", tebligatDay: "2026-12-15", tebligatId: id, text });
    expect(saved.body.finalizationDate).toBe("2026-12-21T00:00:00.000Z"); // kart günü + 7: bugünkü hesap değişmedi
    expect(saved.body.finalizationRequestEligibleDate).toBe("2026-12-21T00:00:00.000Z");
    expect((await t.card()).serviceDateConflict.text).toBe(text);
    expect((await t.debtorRow()).serviceDateConflict.text).toBe(text);
    expect((await t.listed()).map((row) => row.serviceDateConflict?.text)).toEqual([text]);
    const single = await http.get(w.u.link, `/tebligat/case-debtor/${t.caseDebtorId}`);
    expect(single.body[0].serviceDateConflict.text).toBe(text);

    // Uyarı hiçbir şeyi değiştirmez: kayıtlı süre ve tebligat aynen durur.
    expect(await snapshot()).toEqual(stored);
    expect(await db.tebligat.findUniqueOrThrow({ where: { id } })).toEqual(notice);
    expect(await db.legalDeadlineSnapshot.count({ where: { caseId: t.caseId } })).toBe(1);

    // Kanonik hesap açılırsa talep günü de tebligattan gelir; metin buna göre değişir.
    process.env.LEGAL_TIME_CUTOVER = "true";
    const cutover = await t.card();
    expect(cutover.finalizationEligibilitySource).not.toBe("LEGACY");
    expect(cutover.serviceDateConflict.text).toMatch(/Yasal süre tebligat kaydından hesaplanır; borçlu kartındaki tarih süreyi değiştirmez\./);
    delete process.env.LEGAL_TIME_CUTOVER;

    expect((await put(`${t.cardPath}/service`, { status: "DELIVERED", deliveredAt: "2026-12-15", directEntry: true })).body.serviceDateConflict).toBeUndefined();
    expect((await t.listed())[0].serviceDateConflict).toBeUndefined();
  });

  describe("yanlış uyarı verilmez", () => {
    it.each<[string, Fields[], Fields]>([
      ["kartta tarih yok", [delivered("2026-12-15")], onCard(null)],
      ["kart tebliğ edilmiş durumda değil", [delivered("2026-12-15")], onCard("2026-12-14", "RETURNED")],
      ["tebligat kaydı yok", [], onCard("2026-12-14")],
      ["tebligatta tarih yok", [delivered(null)], onCard("2026-12-14")],
      ["tebligat iptal edilmiş", [delivered("2026-12-15", { status: "IPTAL" })], onCard("2026-12-14")],
      ["tebligat iade gelmiş", [delivered("2026-12-15", { status: "IADE_GELDI" })], onCard("2026-12-14")],
      ["sonuç inceleme bekliyor", [{ status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", muhtarlikDate: day("2026-12-15") }], onCard("2026-12-14")],
      ["aynı takvim günü, farklı saat", [delivered("2026-12-15T14:30:00.000Z")], onCard("2026-12-15")],
      ["Türkiye'de aynı gün, UTC'de önceki gün", [delivered("2026-12-14T21:30:00.000Z", { channel: "UETS", pttResult: null })], onCard("2026-12-15")],
      ["eski kural: kartta tebligatın +15 günlü eski tebliğ sayılma günü", [{ status: "TEBLIG_EDILMIS_SAYILDI", tk21Type: "TK_21_2", ilanDate: day("2026-11-01"), tebligSayilmaDate: day("2026-11-16") }], onCard("2026-11-16", "MUHTAR")],
      ["TK 20: tebliğ günü tebligat satırından belirlenemiyor", [{ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_20", ilanDate: day("2026-12-01"), tebligSayilmaDate: day("2026-12-16") }], onCard("2026-12-01", "MUHTAR")],
      ["TK 21/1: kartta posta sonuç günü, tebligatta muhtara bırakılma günü", [{ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_1", muhtarlikDate: day("2026-12-14"), pttResultDate: day("2026-12-15") }], onCard("2026-12-15", "MUHTAR")],
      ["elektronik tebligat: kartta teslim günü", [delivered("2026-12-10", { channel: "UETS", pttResult: null })], onCard("2026-12-10")],
      ["elektronik tebligat: kartta teslimden beş gün sonrası", [delivered("2026-12-10", { channel: "UETS", pttResult: null })], onCard("2026-12-15")],
      ["iki evraktan biriyle aynı gün", [delivered("2026-12-15"), delivered("2026-12-18", { tebligatType: "SATIS_ILANI" })], onCard("2026-12-15")],
      ["yalnız üçüncü kişiye çıkan ihbarname farklı", [delivered("2026-12-18", { tebligatType: "HACIZ_IHBARNAMESI_89_1" })], onCard("2026-12-15")],
    ])("%s", async (_ad, tebligatlar, card) => {
      const t = await world(tebligatlar, card);
      expect((await t.card()).serviceDateConflict).toBeUndefined();
      expect((await t.debtorRow()).serviceDateConflict).toBeUndefined();
      expect((await t.listed()).filter((row) => row.serviceDateConflict)).toEqual([]);
    });
  });

  it.each<[string, Fields[], Fields, string, number]>([
    ["TK 21/1 muhtara bırakılma günü", [{ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_1", muhtarlikDate: day("2026-12-15") }], onCard("2026-12-14", "MUHTAR"), "tebligat kaydında 15.12.2026", 0],
    ["ilanda yayım günü", [{ channel: "ILANEN", status: "TEBLIG_EDILMIS_SAYILDI", ilanDate: day("2026-12-01") }], onCard("2026-12-05", "ANNOUNCEMENT"), "tebligat kaydında 01.12.2026", 0],
    ["saat dilimi: UTC'de aynı, Türkiye'de ertesi gün", [delivered("2026-12-14T21:30:00.000Z", { channel: "KEP", pttResult: null })], onCard("2026-12-14"), "tebligat kaydında 15.12.2026", 0],
    ["birden çok evrakta en son çıkarılan gösterilir ve yalnız onun satırında uyarı durur", [delivered("2026-12-15"), delivered("2026-12-18")], onCard("2026-12-14"), "tebligat kaydında 18.12.2026", 1],
  ])("gerçek fark uyarılır: %s", async (_ad, tebligatlar, card, part, index) => {
    const t = await world(tebligatlar, card);
    expect((await t.card()).serviceDateConflict.text).toContain(part);
    expect((await t.listed()).filter((row) => row.serviceDateConflict).map((row) => row.id)).toEqual([t.ids[index]]);
  });
});
