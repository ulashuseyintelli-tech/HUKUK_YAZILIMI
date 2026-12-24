import { PrismaClient } from "@prisma/client";
import { randomUUID } from "crypto";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { recordAddressHistory } from "../../debtor/address-edit";
import { AggregateVersionAllocator } from "../../icrabot/domain-event-ingest/aggregate-version-allocator";
import { DomainEventIngestService } from "../../icrabot/domain-event-ingest/domain-event-ingest.service";
import { ServiceOccurrenceService } from "../service-occurrence/service-occurrence.service";
import { TebligatService } from "../tebligat.service";

/**
 * FINAL R04 ADR-3 ikinci tur — adres için kayıtlı "TK 21/2 uygulanamaz" kararı varken posta sonucu bu rejimle ve tarihle sessizce
 * yazılmaz, insan incelemesine düşer. Karar YOKKEN davranış K7 owner kararıdır ve değişmez. Bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("TK 21/2 decision (R04) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R04 ADR-3 — TK 21/2 'uygulanamaz' kararı ile posta sonucu (tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(60_000);
  let db: PrismaClient;
  const REFUSED = { tk21_2Eligibility: "NOT_APPLICABLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedAt: new Date("2026-07-01") };
  const TEXT = "Sentetik Tebliğ Sk. 7, Ankara";

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  const world = async (tebligat: object = {}) => {
    const tenantId = `test-r04-tk212-${randomUUID().slice(0, 8)}`;
    await db.tenant.create({ data: { id: tenantId, name: "Sentetik", slug: tenantId } });
    const client = await db.client.create({ data: { tenantId, displayName: "Sentetik", type: "INDIVIDUAL" } });
    const file = await db.case.create({
      data: { tenantId, clientId: client.id, fileNumber: tenantId, type: "GENERAL_EXECUTION", caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER" } as never,
    });
    const debtor = await db.debtor.create({ data: { tenantId, type: "INDIVIDUAL", name: "Sentetik Borçlu" } });
    const caseDebtor = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id } });
    const address = (extra: object = {}) =>
      db.debtorAddress.create({ data: { debtorId: debtor.id, street: "Sentetik Tebliğ Sk. 7", city: "Ankara", type: "MERNIS", source: "MERNIS", canApply21_2: true, ...extra } as never });
    const send = (extra: object = {}) =>
      db.tebligat.create({
        data: { tenantId, caseId: file.id, caseDebtorId: caseDebtor.id, tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: TEXT, recipientName: "Sentetik Borçlu", channel: "PTT", ...tebligat, ...extra } as never,
      });
    const debtorService = {
      syncServiceStatusInTx: jest.fn(async (tx: any, args: any) => {
        await tx.caseDebtor.update({ where: { id: args.caseDebtorId }, data: { serviceStatus: args.newStatus, deliveredAt: args.actionDate } });
        return { debtorId: debtor.id, addressId: args.addressId, newStatus: args.newStatus, channel: args.channel, returnReason: args.returnReason };
      }),
      runServiceResultIntelligence: jest.fn().mockResolvedValue(undefined),
    };
    const service = new TebligatService(
      db as any, debtorService as any, {} as any, { assertActiveByCaseDebtorId: jest.fn() } as any,
      new ServiceOccurrenceService(db as any), new DomainEventIngestService(new AggregateVersionAllocator()),
    );
    const left = (id: string, extra: object = {}) =>
      service.recordPttResult(tenantId, id, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-20", ilanDate: "2026-07-20", ...extra } as any, "actor-1") as Promise<any>;
    const state = async (id: string) => ({
      tebligat: await db.tebligat.findUniqueOrThrow({ where: { id } }),
      occurrence: await db.serviceOccurrence.findFirstOrThrow({ where: { sourceTebligatId: id } }),
      caseDebtor: await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtor.id } }),
    });
    return { tenantId, address, send, left, state, service, debtorService };
  };
  type W = Awaited<ReturnType<typeof world>>;

  /** Olgu yazılır (posta sonucu, muhtara bırakıldı); hukuki sonuç yazılmaz ve kayıt inceleme listesindedir. */
  const expectReview = async (w: W, id: string, response: any) => {
    const { tebligat, occurrence, caseDebtor } = await w.state(id);
    expect(tebligat).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: null, tebligSayilmaDate: null, nextAction: null });
    expect(occurrence).toMatchObject({ sourceCode: "MUHTARLIGA_BIRAKILDI", serviceRegimeCode: null, serviceDateRole: null });
    expect(caseDebtor).toMatchObject({ serviceStatus: "NOT_STARTED", deliveredAt: null });
    expect([response.reviewRequired, response.message]).toEqual([true, expect.stringContaining("TK 21/2")]);
    expect((await w.service.getPendingActions(w.tenantId)).map((row: any) => row.id)).toContain(id);
    expect((await w.service.checkTk212Deadlines(w.tenantId)).map((row: any) => row.id)).not.toContain(id);
  };

  it("tebligat adrese bağlıysa o adresin kararı geçerlidir", async () => {
    const w = await world();
    const { id } = await w.send({ addressId: (await w.address(REFUSED)).id });
    await expectReview(w, id, await w.left(id));
  });

  it.each([
    ["metni aynı adres", {}],
    ["borçlunun başka metinle yazılmış MERNİS adresi", { street: "Sentetik Tebliğ Sokağı No: 7" }],
  ])("tebligat adrese bağlı değilse borçlunun kararı aranır: %s", async (_label, extra) => {
    const w = await world();
    await w.address({ ...REFUSED, ...extra });
    const { id } = await w.send();
    await expectReview(w, id, await w.left(id));
  });

  it("karar verildikten sonra adres silinse de karar geçerlidir", async () => {
    const w = await world();
    const address = await w.address(REFUSED);
    const { id } = await w.send({ addressId: address.id });
    await db.$transaction(async (tx) => {
      await recordAddressHistory(tx, w.tenantId, address, "DELETED" as never, false);
      await tx.debtorAddress.delete({ where: { id: address.id } });
    });
    await expectReview(w, id, await w.left(id));
  });

  it("yeniden girilen sonuç önceki 21/2 tarihini bırakmaz", async () => {
    const w = await world();
    const address = await w.address();
    const { id } = await w.send({ addressId: address.id });
    await w.left(id);
    await db.debtorAddress.update({ where: { id: address.id }, data: REFUSED });
    await w.left(id);
    const { tebligat } = await w.state(id);
    expect([tebligat.tk21Type, tebligat.tebligSayilmaDate, tebligat.nextAction]).toEqual([null, null, null]);
  });

  it.each([
    ["karar yok", undefined],
    ["karar 'uygulanabilir'", { tk21_2Eligibility: "APPLICABLE" }],
    ["yalnız elverişsizlik kararı var, TK 21/2 kararı yok", { serviceEligibility: "NOT_ELIGIBLE" }],
  ])("%s → bugünkü davranış aynen sürer (K7)", async (_label, decision) => {
    const w = await world();
    const { id } = await w.send({ addressId: (await w.address(decision)).id });
    const response = await w.left(id);
    const { tebligat, occurrence } = await w.state(id);
    expect(tebligat).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-20"), nextAction: "BEKLE" });
    expect(occurrence).toMatchObject({ serviceRegimeCode: "TK_21_2", serviceDateRole: "MUHTAR_DELIVERY" });
    expect(w.debtorService.syncServiceStatusInTx).toHaveBeenCalledTimes(1);
    expect(response.reviewRequired).toBeUndefined();
  });

  it("karar başka büronun ya da başka borçlunun adresindeyse etkilemez; bağlı adresin kendi kararı öteki adresten önce gelir", async () => {
    const other = await world();
    await other.address(REFUSED);
    const w = await world();
    const own = await w.address();
    await w.address({ ...REFUSED, street: "Sentetik Öteki Sk. 9" });
    const { id } = await w.send({ addressId: own.id });
    await w.left(id);
    expect((await w.state(id)).tebligat.tk21Type).toBe("TK_21_2");
  });

  it("karar TK 21/2 dışındaki sonuçları etkilemez: teslim ve operatörün açıkça seçtiği TK 20", async () => {
    const w = await world();
    const addressId = (await w.address(REFUSED)).id;
    const [delivered, article20] = [await w.send({ addressId }), await w.send({ addressId })];
    await w.left(delivered.id, { pttResult: "TESLIM_EDILDI" });
    await w.left(article20.id, { tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-07-20" });
    expect((await w.state(delivered.id)).tebligat.status).toBe("TESLIM_EDILDI");
    expect((await w.state(article20.id)).tebligat.tk21Type).toBe("TK_20");
  });
});
