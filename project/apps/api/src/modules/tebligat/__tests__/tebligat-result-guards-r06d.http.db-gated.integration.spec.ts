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
      const res = await http.post(w.u.link, `/tebligat/${tebligatId}/ptt-result`, body);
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
});
