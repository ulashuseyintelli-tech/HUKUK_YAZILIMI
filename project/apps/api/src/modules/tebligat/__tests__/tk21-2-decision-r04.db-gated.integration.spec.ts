import { ConflictException } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "crypto";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryController } from "../../address-discovery/address-discovery.controller";
import { AddressDiscoveryService } from "../../address-discovery/address-discovery.service";
import { ConfidenceScoreService } from "../../address-discovery/confidence-score.service";
import { CrossFileService } from "../../address-discovery/cross-file.service";
import { deleteDebtorAddress, recordAddressHistory } from "../../debtor/address-edit";
import { AddressService } from "../../debtor/address.service";
import { DebtorService } from "../../debtor/debtor.service";
import { lockServiceStatus, TEBLIGAT_SYNC_NOTE } from "../../debtor/service-status-history";
import { AggregateVersionAllocator } from "../../icrabot/domain-event-ingest/aggregate-version-allocator";
import { DomainEventIngestService } from "../../icrabot/domain-event-ingest/domain-event-ingest.service";
import { ActingLawyerResolverService } from "../../lawyer/acting-lawyer-resolver.service";
import { ServiceOccurrenceService } from "../service-occurrence/service-occurrence.service";
import { TebligatService } from "../tebligat.service";

/**
 * FINAL R04 ADR-3 ikinci tur — adres için kayıtlı "TK 21/2 uygulanamaz" kararı varken posta sonucu bu rejimle ve tarihle sessizce
 * yazılmaz, insan incelemesine düşer. R06b S21 K7: karar yokken de yazılmaz; rejim ve tarih yalnız "uygulanabilir" kararıyla yazılır.
 * Bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("TK 21/2 decision (R04) requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("FINAL R04 ADR-3 — TK 21/2 'uygulanamaz' kararı ile posta sonucu (tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(60_000);
  let db: PrismaClient;
  const REFUSED = { tk21_2Eligibility: "NOT_APPLICABLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedAt: new Date("2026-07-01") };
  const TEXT = "Sentetik Tebliğ Sk. 7, Ankara";
  /** "Sentetik Öteki Sk. 9" adresine çıkarılan evrakın metni: karar yalnız kendi metni için geçerlidir (R06d). */
  const OTHER_TEXT = "Sentetik Öteki Sk. 9, Ankara";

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
    /** Kesin 21/2 yazımı "uygulanabilir" kararı istediği için adres bu kararla açılır; kararsız vaka alanı açıkça boşaltır. */
    const address = (extra: object = {}) =>
      db.debtorAddress.create({ data: { debtorId: debtor.id, street: "Sentetik Tebliğ Sk. 7", city: "Ankara", type: "MERNIS", source: "MERNIS", canApply21_2: true, tk21_2Eligibility: "APPLICABLE", ...extra } as never });
    const send = (extra: object = {}) =>
      db.tebligat.create({
        data: { tenantId, caseId: file.id, caseDebtorId: caseDebtor.id, tebligatType: "ODEME_EMRI", addressType: "MERNIS", addressText: TEXT, recipientName: "Sentetik Borçlu", channel: "PTT", ...tebligat, ...extra } as never,
      });
    // Borçlu senkronu gerçektir (yalnız verilen işlemi kullanır); çağrı sayısı için izlenir.
    const debtorService = Object.create(DebtorService.prototype) as DebtorService;
    jest.spyOn(debtorService, "syncServiceStatusInTx");
    jest.spyOn(debtorService, "runServiceResultIntelligence").mockResolvedValue(undefined);
    const service = new TebligatService(
      db as any, debtorService as any, { checkDeliveryStatus: async () => ({ status: "TESLIM_EDILDI", deliveredAt: "2026-07-20" }) } as any, { assertActiveByCaseDebtorId: jest.fn() } as any,
      new ServiceOccurrenceService(db as any), new DomainEventIngestService(new AggregateVersionAllocator()),
    );
    const left = (id: string, extra: object = {}) =>
      service.recordPttResult(tenantId, id, { pttResult: "MUHTARLIGA_BIRAKILDI", pttResultDate: "2026-07-20", ilanDate: "2026-07-20", pttResultNote: "Sentetik gerekçe", ...extra } as any, "actor-1") as Promise<any>;
    const state = async (id: string) => ({
      tebligat: await db.tebligat.findUniqueOrThrow({ where: { id } }),
      occurrence: await db.serviceOccurrence.findFirstOrThrow({ where: { sourceTebligatId: id } }),
      caseDebtor: await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtor.id } }),
    });
    const listed = async (id: string) => ((await service.findByCaseId(tenantId, file.id)) as any[]).find((row) => row.id === id);
    const owned = async () => {
      const { serviceStatus, deliveredAt } = await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtor.id } });
      return [serviceStatus, deliveredAt?.toISOString().slice(0, 10) ?? null];
    };
    /** Elle durum yazan gerçek uç metotları (yaşam döngüsü kapısı ve ekran yanıtı taklit). */
    Object.assign(debtorService, { prisma: db, caseDebtorLifecycleGuard: { assertActiveByCaseDebtorId: jest.fn() } });
    jest.spyOn(debtorService, "getCaseDebtorDetail").mockResolvedValue({} as any);
    const manual = (data: object) => debtorService.updateServiceStatus(tenantId, file.id, caseDebtor.id, "actor-1", { directEntry: true, ...data } as any);
    /** Kart evrakı izlemeden önce karttan elle yazılmış tebliğ kaydı (R06g soru 71): uç artık yazmaz, eski kayıtlar durur. */
    const oldManual = (data: { status: "DELIVERED" | "MUHTAR"; sentAt?: string; deliveredAt?: string }) =>
      db.$transaction(async (tx) => {
        const fromStatus = await lockServiceStatus(tx, caseDebtor.id);
        const deliveredAt = data.deliveredAt ? new Date(data.deliveredAt) : undefined;
        await tx.caseDebtor.update({ where: { id: caseDebtor.id }, data: { serviceStatus: data.status, sentAt: data.sentAt && new Date(data.sentAt), deliveredAt } });
        await tx.serviceHistory.create({ data: { caseDebtorId: caseDebtor.id, fromStatus, toStatus: data.status, actionDate: deliveredAt ?? new Date(), createdBy: "actor-1" } });
      });
    const retry = () => debtorService.startNewServiceAttempt(tenantId, file.id, caseDebtor.id, "actor-1");
    /** Dosya sorumlusu avukatın kullanıcısı; ilk çağrıda açılır. */
    const lawyerUser = async (): Promise<string> => {
      const { responsibleLawyer } = await db.case.findUniqueOrThrow({ where: { id: file.id }, include: { responsibleLawyer: true } });
      if (responsibleLawyer?.userId) return responsibleLawyer.userId;
      const user = await db.user.create({ data: { tenantId, email: `${tenantId}@example.test`, name: "Sentetik", surname: "Avukat" } });
      await db.case.update({ where: { id: file.id }, data: { responsibleLawyer: { create: { tenantId, userId: user.id, name: "Sentetik", surname: "Avukat" } } } });
      return user.id;
    };
    const history = () => db.serviceHistory.findMany({ where: { caseDebtorId: caseDebtor.id }, orderBy: { createdAt: "asc" } });
    return { tenantId, address, send, left, state, service, debtorService, listed, owned, manual, oldManual, retry, history, lawyerUser, caseDebtorId: caseDebtor.id, debtorId: debtor.id, caseId: file.id, clientId: client.id };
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
    expect((await w.listed(id)).tk21_2ReviewRequired).toBe(true); // ekran sonucu yeniden girdirmeyi buna göre açar
  };

  describe("R06b S21 K8 — tereke ve kamu borçlusunda posta sonucu ayrı incelemeye düşer", () => {
    const LEAD = { ESTATE: "tereke borçlusunun", PUBLIC_INSTITUTION: "kamu kurumu borçlunun" } as const;
    it.each([["ESTATE", true], ["PUBLIC_INSTITUTION", true], ["ESTATE", false], ["PUBLIC_INSTITUTION", false]] as const)(
      "%s (borçlu bağı: %s): 'uygulanabilir' kararı bulunsa da TK 21/2 ve tarih yazılmaz", async (type, linked) => {
        const w = await world();
        await db.debtor.update({ where: { id: w.debtorId }, data: { type } });
        await w.address({ ...REFUSED, tk21_2Eligibility: "APPLICABLE" });
        const { id } = await w.send(linked ? {} : { caseDebtorId: null });
        const response = await w.left(id);
        await expectReview(w, id, response);
        expect(response.message).toContain(`${LEAD[type]} tebligatı ayrı inceleme gerektirir`);
      });

    it("iade sonucu yazılır ama MERNİS / ilan önerilmez", async () => {
      const w = await world({ addressType: "BILINEN" });
      await db.debtor.update({ where: { id: w.debtorId }, data: { type: "PUBLIC_INSTITUTION" } });
      const { id } = await w.send();
      const response = await w.left(id, { pttResult: "TASINMIS", ilanDate: undefined });
      expect((await w.state(id)).tebligat.status).toBe("IADE_GELDI");
      expect(response.message).toBe("Sonuç kaydedildi. Kamu kurumu borçlunun tebligatı ayrı inceleme gerektirir; sonraki adımı görevli avukat belirlesin.");
    });
  });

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

  describe("adres metni sonradan değişince eski metne çıkarılmış tebligat o metnin kararına bağlı kalır", () => {
    const NEW = { street: "Sentetik Yeni Sk. 5" };
    const addresses = new AddressService(db as any, {} as any, {} as any, {} as any);
    beforeAll(() => {
      Object.assign(addresses, { prisma: db, actingLawyer: new ActingLawyerResolverService(db as any), audit: { log: jest.fn(), logInTransaction: jest.fn() }, crossCaseNotification: { notifyFieldGroupChanges: jest.fn() } });
    });
    /** Gerçek düzenleme ve karar yolları; karar satırdan düşer, geçmişte kalır. */
    const edit = (w: W, id: string, dto: object) => addresses.update(w.tenantId, id, dto as any, { userId: "actor-1" } as any);
    const decide = async (w: W, id: string, tk21_2Eligibility: string) => {
      const { updatedAt } = await db.debtorAddress.findUniqueOrThrow({ where: { id } });
      return addresses.decideEligibility(w.tenantId, id, { tk21_2Eligibility, basis: "Sentetik gerekçe", expectedUpdatedAt: updatedAt.toISOString() } as any, await w.lawyerUser());
    };
    const LINKS = [["adrese bağlı", true], ["adrese bağlı değil", false]] as const;
    const sent = async (linked: boolean) => {
      const w = await world();
      const address = await w.address({ tk21_2Eligibility: null });
      return { w, address, id: (await w.send(linked ? { addressId: address.id } : {})).id };
    };
    const expectWritten = async (w: W, id: string) => {
      const response = await w.left(id);
      expect([(await w.state(id)).tebligat.tk21Type, response.reviewRequired, (await w.listed(id)).tk21_2ReviewRequired]).toEqual(["TK_21_2", undefined, false]);
    };

    it.each(LINKS)("%s: metin düzenlendikten sonra girilen sonuç incelemeye düşer", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await decide(w, address.id, "NOT_APPLICABLE");
      await edit(w, address.id, NEW);
      expect((await db.debtorAddress.findUniqueOrThrow({ where: { id: address.id } })).tk21_2Eligibility).toBeNull();
      await expectReview(w, id, await w.left(id));
    });

    it.each(LINKS)("%s: düzenlemeden sonra adres silinse de eski metnin kararı bulunur", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await decide(w, address.id, "NOT_APPLICABLE");
      await edit(w, address.id, NEW);
      await deleteDebtorAddress(db as any, w.tenantId, address.id, "actor-1");
      await expectReview(w, id, await w.left(id));
    });

    it.each(LINKS)("%s: çelişki işareti adres düzenlenince kaybolmaz", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await decide(w, address.id, "APPLICABLE");
      await w.left(id);
      await decide(w, address.id, "NOT_APPLICABLE");
      expect((await w.listed(id)).tk21_2ReviewRequired).toBe(true);
      await edit(w, address.id, NEW);
      expect((await w.listed(id)).tk21_2ReviewRequired).toBe(true);
    });

    it.each(LINKS)("%s: kullanıcının açıkça kaldırdığı karar düzenlemeden önce de sonra da karar sayılmaz, sonuç incelemede kalır", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await decide(w, address.id, "APPLICABLE");
      await decide(w, address.id, "UNDETERMINED");
      await expectReview(w, id, await w.left(id));
      await edit(w, address.id, NEW);
      const response = await w.left(id);
      await expectReview(w, id, response);
      expect(response.message).toContain("TK 21/2 kararı yok.");
    });

    it.each(LINKS)("%s: aynı metnin en son kararı geçerlidir", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await decide(w, address.id, "NOT_APPLICABLE");
      await edit(w, address.id, NEW);
      await edit(w, address.id, { street: address.street });
      await decide(w, address.id, "APPLICABLE");
      await edit(w, address.id, NEW);
      await decide(w, address.id, "NOT_APPLICABLE"); // yeni metnin kararı, eski metin için verilmiş kararın yerine geçmez
      await expectWritten(w, id);
    });

    it.each(LINKS)("%s: karar yokken düzenleme sonucu değiştirmez, sonuç incelemede kalır (K7)", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await edit(w, address.id, NEW);
      await expectReview(w, id, await w.left(id));
    });

    it.each(LINKS)("%s: düzenlemeden sonra yeni metin için verilen 'uygulanabilir' kararı eski metne çıkan evrakta yetmez (K7)", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await edit(w, address.id, NEW);
      await decide(w, address.id, "APPLICABLE");
      const response = await w.left(id);
      await expectReview(w, id, response);
      expect(response.message).toContain("TK 21/2 uygulanabilir kararı tebligattaki adres metni için verilmemiş.");
      await edit(w, address.id, { street: address.street });
      await decide(w, address.id, "APPLICABLE");
      await expectWritten(w, id);
    });

    it.each(LINKS)("%s: adres eski metnine dönünce önceki 'uygulanabilir' kararı canlanmaz; sonuç yeniden değerlendirme ister (R06b S22)", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await decide(w, address.id, "APPLICABLE");
      await edit(w, address.id, NEW);
      await edit(w, address.id, { street: address.street });
      const response = await w.left(id);
      await expectReview(w, id, response);
      expect(response.message).toContain("TK 21/2 kararı yok. Bu adres metninin önceki kararı kendiliğinden geçerli olmaz; gerekçesi adres kartındadır.");
      await decide(w, address.id, "APPLICABLE");
      await expectWritten(w, id);
    });

    it("adres karar verilmeden silinmişse aynı metinle yeniden eklenen adresin kararı geçerlidir (K7)", async () => {
      const { w, address, id } = await sent(true);
      await deleteDebtorAddress(db as any, w.tenantId, address.id, "actor-1");
      await expectReview(w, id, await w.left(id));
      await w.address();
      await expectWritten(w, id);
    });

    it.each(LINKS)("%s: eski metin için hiç karar yoksa adresin bugünkü 'uygulanamaz' kararı incelemeye düşürmeyi sürdürür", async (_label, linked) => {
      const { w, address, id } = await sent(linked);
      await edit(w, address.id, NEW);
      await decide(w, address.id, "NOT_APPLICABLE");
      await expectReview(w, id, await w.left(id));
    });

    it("metni elle farklı yazılmış tebligatta bağlı adresin 'uygulanabilir' kararı yetmez: karar o metin için verilmemiştir (R06d)", async () => {
      const w = await world();
      const { id } = await w.send({ addressId: (await w.address()).id, addressText: "Sentetik Tebliğ Sokağı No: 7 Ankara" });
      const response = await w.left(id);
      await expectReview(w, id, response);
      expect(response.message).toContain("tebligattaki adres metni için verilmemiş");
    });

    it("tebligatın metni hiçbir kayıtla eşleşmiyorsa bağlı adresin kararı geçerli kalır", async () => {
      const w = await world();
      const address = await w.address(REFUSED);
      const { id } = await w.send({ addressId: address.id, addressText: "Sentetik Tebliğ Sokağı No: 7 Ankara" });
      await expectReview(w, id, await w.left(id));
    });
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

  describe("karar sonradan değişince sonuç yeniden girilir", () => {
    const decide = (id: string, data: object) => db.debtorAddress.update({ where: { id }, data });
    const muhtarHistory = (w: W) =>
      db.serviceHistory.findMany({ where: { caseDebtorId: w.caseDebtorId }, orderBy: { createdAt: "asc" } }).then((rows) => rows.map((row) => [row.fromStatus, row.toStatus]));

    it("önce 21/2 yazılmış sonuç 'uygulanamaz' kararından sonra inceleme ister; yeniden girilince borçludaki tebliğ durumu ve tarihi de kalkar", async () => {
      const w = await world();
      const address = await w.address();
      const { id } = await w.send({ addressId: address.id });
      await w.left(id);
      expect([await w.owned(), (await w.listed(id)).tk21_2ReviewRequired]).toEqual([["MUHTAR", "2026-07-20"], false]);
      await decide(address.id, REFUSED);
      expect((await w.listed(id)).tk21_2ReviewRequired).toBe(true);
      const response = await w.left(id);
      expect(await w.owned()).toEqual(["NOT_STARTED", null]);
      expect(await muhtarHistory(w)).toEqual([["NOT_STARTED", "MUHTAR"], ["MUHTAR", "NOT_STARTED"]]); // ilk giriş geçmişten silinmez
      expect(response.message).toContain("borçlunun önceki tebliğ durumu ve tarihi geri alındı");
      await decide(address.id, { tk21_2Eligibility: "APPLICABLE" });
      await w.left(id, { pttResultDate: "2026-07-21", ilanDate: "2026-07-21" });
      expect([await w.owned(), (await w.listed(id)).tk21_2ReviewRequired]).toEqual([["MUHTAR", "2026-07-21"], false]);
    });

    it("aynı sonuç iki kez girilmişse ikisi de geri alınır", async () => {
      const w = await world();
      const address = await w.address();
      const { id } = await w.send({ addressId: address.id });
      await w.left(id);
      await w.left(id, { pttResultDate: "2026-07-22" });
      await decide(address.id, REFUSED);
      await w.left(id);
      expect(await w.owned()).toEqual(["NOT_STARTED", null]);
    });

    it("başka tebligatın sonucuna dokunulmaz: sonradan gelen kalır, önceki geri gelir", async () => {
      const w = await world();
      const [refusedAddress, own] = [await w.address(), await w.address({ street: "Sentetik Öteki Sk. 9" })];
      const [later, first] = [await w.send({ addressId: own.id, addressText: OTHER_TEXT }), await w.send({ addressId: refusedAddress.id })];
      await w.left(first.id);
      await w.left(later.id, { pttResultDate: "2026-07-25", ilanDate: "2026-07-25" });
      await decide(refusedAddress.id, REFUSED);
      const response = await w.left(first.id);
      expect([await w.owned(), response.message.includes("geri alındı")]).toEqual([["MUHTAR", "2026-07-25"], false]);

      const v = await world();
      const [vRefused, vOwn] = [await v.address(), await v.address({ street: "Sentetik Öteki Sk. 9" })];
      const [before, last] = [await v.send({ addressId: vOwn.id, addressText: OTHER_TEXT }), await v.send({ addressId: vRefused.id })];
      await v.left(before.id, { pttResultDate: "2026-07-10", ilanDate: "2026-07-10" });
      await v.left(last.id);
      await decide(vRefused.id, REFUSED);
      await v.left(last.id);
      expect(await v.owned()).toEqual(["MUHTAR", "2026-07-10"]);
    });
  });

  describe("aynı borçluya birden çok tebligat (dördüncü tur)", () => {
    const decide = (id: string, data: object = REFUSED) => db.debtorAddress.update({ where: { id }, data });
    const on = (date: string, extra: object = {}) => ({ pttResultDate: date, ilanDate: date, ...extra });
    const returned = (date: string) => ({ pttResult: "TASINMIS", pttResultDate: date, ilanDate: undefined });
    const chain = async (w: W) => {
      const { debtorId } = await db.caseDebtor.findUniqueOrThrow({ where: { id: w.caseDebtorId } });
      return new AddressService(db as any, {} as any, {} as any, {} as any).getNotificationChain(w.tenantId, debtorId);
    };
    /** a: 10.07, b: 20.07 — ikisi de MERNİS adresine muhtara bırakıldı. */
    const two = async (sameAddress = true) => {
      const w = await world();
      const first = await w.address();
      const second = sameAddress ? first : await w.address({ street: "Sentetik Öteki Sk. 9" });
      const [a, b] = [(await w.send({ addressId: first.id })).id, (await w.send({ addressId: second.id, ...(!sameAddress && { addressText: OTHER_TEXT }) })).id];
      await w.left(a, on("2026-07-10"));
      await w.left(b);
      return { w, first, second, ids: { a, b } };
    };

    it.each([
      ["aynı adres", true, "b,a"], ["aynı adres", true, "a,b"], ["aynı adres", true, "a,b,a"], ["aynı adres", true, "b,a,b"],
      ["iki ayrı adres", false, "b,a"], ["iki ayrı adres", false, "a,b"],
    ])("%s (aynı mı: %s), giriş sırası %s → iki sonuç da yeniden girilince borçluda muhtar durumu ve tarihi kalmaz", async (_label, same, order) => {
      const { w, first, second, ids } = await two(same);
      expect(await w.owned()).toEqual(["MUHTAR", "2026-07-20"]);
      await decide(first.id);
      await decide(second.id);
      for (const key of order.split(",") as ("a" | "b")[]) await w.left(ids[key]);
      expect(await w.owned()).toEqual(["NOT_STARTED", null]);
      expect((await chain(w)).chainStatus).not.toBe("DELIVERED"); // geri alınan muhtar satırı "tebligat tamamlandı" saymaz
    });

    it("adres kartı geri alınan muhtar sonucunu o adresin son tebligatı diye göstermez", async () => {
      const { w, first, second, ids } = await two(false);
      await decide(second.id);
      await w.left(ids.b); // borçlu a'nın sonucuna döner
      const shown = (await chain(w)).addresses.map(({ address }) => [address.id, address.lastNotificationResult?.status]);
      expect(Object.fromEntries(shown)).toEqual({ [first.id]: "MUHTAR", [second.id]: undefined });
    });

    it("mesaj borçluda ne kaldığını söyler", async () => {
      const { w, first, ids } = await two();
      await decide(first.id);
      const kept = await w.left(ids.a);
      expect(kept.message).toMatch(/borçludaki tebliğ durumu \(Muhtara — 20 Tem 2026\) bu sonuca bağlı olmadığı için değişmedi/);
      const cleared = await w.left(ids.b);
      expect(cleared.message).toContain("borçlunun önceki tebliğ durumu ve tarihi geri alındı");
      expect(cleared.message).not.toContain("önceki kayda dayanan");

      const other = await two(); // ters sıra: ilk geri alma öteki, henüz yeniden girilmemiş sonuca döner
      await decide(other.first.id);
      const fallback = await other.w.left(other.ids.b);
      expect(await other.w.owned()).toEqual(["MUHTAR", "2026-07-10"]);
      expect(fallback.message).toContain("borçluda önceki kayda dayanan durum var: Muhtara — 10 Tem 2026");
    });

    it("kararı değişen tebligat yeniden 21/2 yazılınca, öteki geri alındığında yalnız yeni girişi geçerlidir", async () => {
      const { w, first, second, ids } = await two(false);
      await decide(first.id);
      await decide(second.id);
      await w.left(ids.a);
      await decide(first.id, { tk21_2Eligibility: "APPLICABLE" });
      await w.left(ids.a, on("2026-07-12"));
      expect(await w.owned()).toEqual(["MUHTAR", "2026-07-12"]);
      await w.left(ids.b);
      expect(await w.owned()).toEqual(["MUHTAR", "2026-07-12"]);
    });

    it("sonraki tebligat iade geldiyse durum iade kalır, geri alınan sonucun tebliğ tarihi kalmaz", async () => {
      const { w, first, second, ids } = await two(false);
      await w.left(ids.b, returned("2026-07-25"));
      expect(await w.owned()).toEqual(["RETURNED", "2026-07-10"]);
      await decide(first.id);
      const response = await w.left(ids.a);
      expect([await w.owned(), response.message.includes("geri alındı"), second.id !== first.id]).toEqual([["RETURNED", null], true, true]);
    });

    it("elle yazılmış durum korunur: önceki elle teslim geri gelir, sonraki elle kayda dokunulmaz", async () => {
      const manual = (w: W, fromStatus: string, toStatus: string, date: string) =>
        db.$transaction([
          db.caseDebtor.update({ where: { id: w.caseDebtorId }, data: { serviceStatus: toStatus as never, deliveredAt: new Date(date) } }),
          db.serviceHistory.create({ data: { caseDebtorId: w.caseDebtorId, fromStatus: fromStatus as never, toStatus: toStatus as never, actionDate: new Date(date) } }),
        ]);
      const w = await world();
      const address = await w.address();
      const { id } = await w.send({ addressId: address.id });
      await manual(w, "NOT_STARTED", "DELIVERED", "2026-07-01");
      await w.left(id);
      await decide(address.id);
      await w.left(id);
      expect(await w.owned()).toEqual(["DELIVERED", "2026-07-01"]);

      const v = await world();
      const vAddress = await v.address();
      const sent = await v.send({ addressId: vAddress.id });
      await v.left(sent.id);
      await manual(v, "MUHTAR", "DELIVERED", "2026-07-30");
      await decide(vAddress.id);
      const response = await v.left(sent.id);
      expect([await v.owned(), response.message.includes("geri alındı")]).toEqual([["DELIVERED", "2026-07-30"], false]);

      const u = await world(); // geçmiş satırı yazılamamış elle teslim (updateServiceStatus geçmiş hatasını yutar)
      const uAddress = await u.address();
      const unrecorded = await u.send({ addressId: uAddress.id });
      await u.left(unrecorded.id);
      await db.caseDebtor.update({ where: { id: u.caseDebtorId }, data: { serviceStatus: "DELIVERED", deliveredAt: new Date("2026-07-30") } });
      await decide(uAddress.id);
      await u.left(unrecorded.id);
      expect(await u.owned()).toEqual(["DELIVERED", "2026-07-30"]);
    });

    it("geçmişte karşılığı bulunmayan durum uydurulmaz: dokunulmaz ve söylenir", async () => {
      const w = await world();
      const address = await w.address();
      const { id } = await w.send({ addressId: address.id });
      await db.caseDebtor.update({ where: { id: w.caseDebtorId }, data: { serviceStatus: "MUHTAR", deliveredAt: new Date("2026-06-15") } });
      await decide(address.id);
      const response = await w.left(id);
      expect([await w.owned(), response.message]).toEqual([["MUHTAR", "2026-06-15"], expect.stringContaining("(Muhtara — 15 Haz 2026) bu sonuca bağlı olmadığı için değişmedi")]);
    });

    it("iki sonuç aynı anda yeniden girilse de borçluda eski durum kalmaz", async () => {
      for (let round = 0; round < 5; round++) {
        const { w, first, ids } = await two();
        await decide(first.id);
        await Promise.all([w.left(ids.a), w.left(ids.b)]);
        expect(await w.owned()).toEqual(["NOT_STARTED", null]);
      }
    });

    describe("21/2 yazılmış tebligata başka sonuç girilir", () => {
      it.each([["karar 'uygulanamaz'", REFUSED], ["karar yok", undefined]])("%s: iade girilince 21/2 rejimi, tarihi ve borçludaki tebliğ tarihi kalmaz", async (_label, decision) => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await w.left(id);
        if (decision) await decide(address.id, decision);
        const response = await w.left(id, returned("2026-07-21"));
        const { tebligat, caseDebtor } = await w.state(id);
        expect(tebligat).toMatchObject({ status: "IADE_GELDI", tk21Type: null, tebligSayilmaDate: null, returnedAt: new Date("2026-07-21") });
        expect(await w.owned()).toEqual(["RETURNED", null]);
        expect(caseDebtor).toMatchObject({ returnedAt: new Date("2026-07-21"), returnReason: "MOVED" });
        expect(response.message).toContain("Önceki TK 21/2 sonucu ve tarihi geri alındı.");
        expect((await w.listed(id)).tk21_2ReviewRequired).toBe(false);
      });

      it("inceleme bekleyen sonuçta da iade olağan yazılır", async () => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await w.left(id);
        await decide(address.id);
        await w.left(id);
        await w.left(id, returned("2026-07-21"));
        expect([await w.owned(), (await w.listed(id)).tk21_2ReviewRequired]).toEqual([["RETURNED", null], false]);
      });

      it("teslim girilince yeni teslim tarihi geçerlidir; TK 20 seçilince kendi rejimi ve tarihi yazılır", async () => {
        const w = await world();
        const address = await w.address();
        const [a, b] = [(await w.send({ addressId: address.id })).id, (await w.send({ addressId: address.id })).id];
        await w.left(a);
        await w.left(a, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-21", ilanDate: undefined });
        const delivered = (await w.state(a)).tebligat;
        expect([delivered.tk21Type, delivered.tebligSayilmaDate, await w.owned()]).toEqual([null, null, ["DELIVERED", "2026-07-21"]]);
        await w.left(b);
        await w.left(b, on("2026-07-22", { tk21Type: "TK_20", tk20CompletionMode: "NOTICE_POSTED", tk20CompletionDate: "2026-07-22" }));
        const article20 = (await w.state(b)).tebligat;
        expect([article20.tk21Type, article20.tebligSayilmaDate, await w.owned()]).toEqual(["TK_20", new Date("2026-08-06"), ["MUHTAR", "2026-08-06"]]);
      });

      it("başka tebligatın teslim tarihi korunur", async () => {
        const w = await world();
        const address = await w.address();
        const [a, b] = [(await w.send({ addressId: address.id })).id, (await w.send({ addressId: address.id })).id];
        await w.left(a, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-05", ilanDate: undefined });
        await w.left(b);
        await w.left(b, returned("2026-07-21"));
        expect(await w.owned()).toEqual(["RETURNED", "2026-07-05"]);
      });
    });
  });

  describe("beşinci tur", () => {
    const decide = (id: string) => db.debtorAddress.update({ where: { id }, data: REFUSED });
    const on = (date: string) => ({ pttResultDate: date, ilanDate: date });
    const delivered = (date: string) => ({ pttResult: "TESLIM_EDILDI", pttResultDate: date, ilanDate: undefined });
    const returned = (date: string) => ({ pttResult: "TASINMIS", pttResultDate: date, ilanDate: undefined });

    describe("eşzamanlı yazımda geçmişin önceki durumu bayat kalmaz", () => {
      /** Her satırın `fromStatus` alanı bir önceki satırın sonucudur ve son satır borçludaki durumdur. */
      const expectChain = async (w: W) => {
        const rows = await w.history();
        expect(rows.map((row) => row.fromStatus)).toEqual(["NOT_STARTED", ...rows.slice(0, -1).map((row) => row.toStatus)]);
        expect((await w.owned())[0]).toBe(rows[rows.length - 1].toStatus);
      };

      it("iki tebligatın ilk sonuçları aynı anda girilir, sonra biri geri alınır: öteki geçerli tebligatın durumu ve tarihi kalır", async () => {
        for (let round = 0; round < 10; round++) {
          const w = await world();
          const adr = { "2026-07-10": await w.address(), "2026-07-20": await w.address({ street: "Sentetik Öteki Sk. 9" }) };
          const sent = { "2026-07-10": (await w.send({ addressId: adr["2026-07-10"].id })).id, "2026-07-20": (await w.send({ addressId: adr["2026-07-20"].id, addressText: OTHER_TEXT })).id };
          const dates = ["2026-07-10", "2026-07-20"] as const;
          await Promise.all(dates.map((date) => w.left(sent[date], on(date))));
          await expectChain(w);
          const last = (await w.owned())[1] as (typeof dates)[number];
          await decide(adr[last].id);
          await w.left(sent[last], on(last));
          expect(await w.owned()).toEqual(["MUHTAR", dates.find((date) => date !== last)]);
        }
      });

      it("posta sonucu ile elle durum yazımı aynı anda gelir", async () => {
        for (let round = 0; round < 10; round++) {
          const w = await world();
          const [a, b] = [(await w.send({ addressId: (await w.address()).id })).id, (await w.send()).id];
          await Promise.all([w.left(a, on("2026-07-10")), w.oldManual({ status: "DELIVERED", deliveredAt: "2026-07-15" }), w.left(b, returned("2026-07-25"))]);
          await expectChain(w);
        }
      });

      it("yeni deneme başlatılırken gelen sonuç: iki yazım da geçmişte sıralıdır, geçersizleşen deneme reddedilir", async () => {
        for (let round = 0; round < 10; round++) {
          const w = await world();
          await w.manual({ status: "RETURNED", returnedAt: "2026-07-01" });
          const { id } = await w.send();
          const [attempt] = await Promise.allSettled([w.retry(), w.left(id, delivered("2026-07-10"))]);
          await expectChain(w);
          if (attempt.status === "rejected") expect(attempt.reason.message).toContain("sadece iade veya başarısız");
          const [status, date] = await w.owned();
          expect([status, date]).toEqual(["DELIVERED", "2026-07-10"]); // teslim, "hazır" yazımının altında kalmaz
        }
      });

      it("aynı tebligata 21/2 ve teslim aynı anda girilirse teslim edilmiş kayıtta 21/2 rejimi ve tarihi kalmaz", async () => {
        for (let round = 0; round < 12; round++) {
          const w = await world();
          const { id } = await w.send({ addressId: (await w.address()).id });
          const later = new Promise((resolve) => setTimeout(resolve, round * 2)); // teslim, 21/2 yazılmadan okuyup ondan sonra yazabilsin
          await Promise.all([w.left(id), later.then(() => w.left(id, delivered("2026-07-21")))]);
          const { tebligat } = await w.state(id);
          expect([tebligat.status, tebligat.tk21Type, tebligat.tebligSayilmaDate]).toEqual(
            tebligat.status === "TESLIM_EDILDI" ? ["TESLIM_EDILDI", null, null] : ["MUHTARLIGA_BIRAKILDI", "TK_21_2", new Date("2026-07-20")],
          );
          await expectChain(w);
        }
      });
    });

    describe("geri alma satırı tebligat denemesi sayılmaz", () => {
      /** Aynı kişinin başka dosyadaki kaydı; öteki dosya adresleri buradan okunur. */
      const otherFile = async (w: W) => {
        await db.debtor.update({ where: { id: w.debtorId }, data: { tckn: "10000000146" } });
        const debtor = await db.debtor.create({ data: { tenantId: w.tenantId, type: "INDIVIDUAL", name: "Sentetik Borçlu", tckn: "10000000146" } });
        const file = await db.case.create({ data: { tenantId: w.tenantId, clientId: w.clientId, fileNumber: `${w.tenantId}-2`, type: "GENERAL_EXECUTION", caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER" } as never });
        await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id } });
        return async () => (await new CrossFileService(db as any).getAddressesFromOtherCases(w.tenantId, debtor.id, file.id)).map((row) => [row.lastUsedAt?.toISOString().slice(0, 10), row.notificationSuccess]);
      };
      const scores = new ConfidenceScoreService(null as any);
      const read = async (w: W, addressId: string) => {
        (scores as any).prisma = db;
        const controller = Object.assign(Object.create(AddressDiscoveryController.prototype), { confidenceScoreService: scores }) as AddressDiscoveryController;
        const breakdown = (await controller.getConfidenceScoreBreakdown({ user: { tenantId: w.tenantId, id: "actor-1" } }, addressId)) as any;
        return { score: await scores.computeAddressScore(w.tenantId, addressId), breakdown: [breakdown.total, breakdown.factors.successRate] };
      };

      it("21/2 yerine teslim girilir: güven puanı, dökümü ve öteki dosya adresi yalnız geçerli teslimi sayar", async () => {
        const w = await world();
        const { id: addressId } = await w.address();
        const others = await otherFile(w);
        const { id } = await w.send({ addressId });
        await w.left(id);
        await w.left(id, delivered("2026-07-21"));
        const seen = { ...(await read(w, addressId)), others: await others() };

        const plain = await world(); // karşılaştırma: baştan doğru girilmiş aynı teslim
        const { id: plainAddress } = await plain.address();
        await plain.left((await plain.send({ addressId: plainAddress })).id, delivered("2026-07-21"));
        expect(seen).toEqual({ ...(await read(plain, plainAddress)), others: [["2026-07-21", true]] });
      });

      it("yalnız geri alma satırı ve geçersiz sonuç kalan adres hiç denenmemiş sayılır", async () => {
        const w = await world();
        const { id: addressId } = await w.address();
        const others = await otherFile(w);
        const untouched = await read(w, addressId);
        const { id } = await w.send({ addressId });
        await w.left(id);
        await decide(addressId);
        await w.left(id);
        expect({ ...(await read(w, addressId)), others: await others() }).toEqual({ ...untouched, others: [[undefined, false]] });
      });

      it("borçlu iade durumuna döndüğünde geri alma satırı araştırmadaki başarısız tebligat sayısını artırmaz", async () => {
        const w = await world();
        const [first, second] = [await w.address(), await w.address({ street: "Sentetik Öteki Sk. 9" })];
        const [a, b] = [(await w.send({ addressId: first.id })).id, (await w.send({ addressId: second.id, addressText: OTHER_TEXT })).id];
        await w.left(a, returned("2026-07-10"));
        await w.left(b);
        await decide(second.id);
        await w.left(b);
        expect((await w.owned())[0]).toBe("RETURNED");
        const research = new AddressDiscoveryService(db as any, {} as any, { getCrossFileAddressCount: async () => 0 } as any, { assertActiveByCaseDebtorId: jest.fn() } as any);
        expect((await research.getResearchStatus(w.tenantId, w.caseDebtorId)).statistics.failedNotifications).toBe(1);
      });
    });

    describe("21/2 yerine başka sonuç girilince mesaj borçluda kalan tebliğ tarihini söyler", () => {
      it("tarih elle değiştirilmişse kalır ve söylenir", async () => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await w.left(id);
        await w.oldManual({ status: "MUHTAR", deliveredAt: "2026-07-22" });
        await decide(address.id);
        const { message } = await w.left(id, returned("2026-07-25"));
        expect([await w.owned(), message]).toEqual([["RETURNED", "2026-07-22"], expect.stringMatching(/geri alındı\. Borçluda bu tebligata bağlı olmayan tebliğ tarihi duruyor: 22 Tem 2026\./)]);
      });

      it("öteki geçerli tebligatın tarihi söylenir; tarih kalmadıysa ya da yeni teslim yazıldıysa ek bilgi yoktur", async () => {
        const w = await world();
        const address = await w.address();
        const [a, b, c] = [await w.send({ addressId: address.id }), await w.send({ addressId: address.id }), await w.send({ addressId: address.id })];
        await w.left(a.id, delivered("2026-07-05"));
        await w.left(b.id);
        expect((await w.left(b.id, returned("2026-07-21"))).message).toContain("duruyor: 05 Tem 2026.");
        await w.left(c.id);
        expect((await w.left(c.id, delivered("2026-07-23"))).message).not.toContain("duruyor");

        const v = await world();
        const { id } = await v.send({ addressId: (await v.address()).id });
        await v.left(id);
        expect((await v.left(id, returned("2026-07-21"))).message).toMatch(/Önceki TK 21\/2 sonucu ve tarihi geri alındı\.$/);
      });
    });

    describe("borçludaki tarihin hangi kayda dayandığı doğrulanamıyorsa bağ iddia edilmez", () => {
      const UNKNOWN = /borçludaki tebliğ (tarihinin|durumunun) \([^)]*20 Tem 2026\) hangi kayda dayandığı doğrulanamadı/;
      /** Olgu kaydı tutulmadan önce girilmiş 21/2 sonucu: tebligat, geçmiş satırı ve borçlu yazılıdır, olgu kaydı yoktur. */
      const legacy = async (tebligat: object = {}) => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id, tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-20"), status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", ...tebligat });
        await db.caseDebtor.update({ where: { id: w.caseDebtorId }, data: { serviceStatus: "MUHTAR", deliveredAt: new Date("2026-07-20") } });
        await db.serviceHistory.create({ data: { caseDebtorId: w.caseDebtorId, fromStatus: "NOT_STARTED", toStatus: "MUHTAR", channel: "NORMAL", actionDate: new Date("2026-07-20"), note: TEBLIGAT_SYNC_NOTE } });
        return { w, address, id };
      };

      it.each([["posta sonucu yazılı", {}], ["posta sonucu alanı boş", { pttResult: null }]])("olgu kaydı olmayan eski 21/2 yerine iade girilir (%s)", async (_label, tebligat) => {
        const { w, id } = await legacy(tebligat);
        const { message } = await w.left(id, returned("2026-07-25"));
        expect(await w.owned()).toEqual(["RETURNED", "2026-07-20"]);
        expect(message).toMatch(UNKNOWN);
        expect(message).toContain("Tebligattaki önceki TK 21/2 sonucu ve tarihi geri alındı");
        expect(message).not.toContain("bağlı olma");
      });

      it("olgu kaydı olmayan eski 21/2, 'uygulanamaz' kararından sonra incelemeye düşer", async () => {
        const { w, address, id } = await legacy();
        await decide(address.id);
        const { message } = await w.left(id);
        expect(await w.owned()).toEqual(["MUHTAR", "2026-07-20"]);
        expect(message).toMatch(UNKNOWN);
        expect(message).not.toContain("bağlı olma");
      });

      it("yeni girilen 21/2 geri alınınca borçlu olgu kaydı olmayan eski satıra döner", async () => {
        const { w, address, id } = await legacy();
        await w.left(id, { pttResultDate: "2026-07-22" });
        const reentered = await w.left(id, returned("2026-07-25"));
        expect(await w.owned()).toEqual(["RETURNED", "2026-07-20"]);
        expect(reentered.message).toMatch(UNKNOWN);
        expect(reentered.message).not.toContain("bağlı olma");

        const other = await legacy();
        await other.w.left(other.id, { pttResultDate: "2026-07-22" });
        await decide(other.address.id);
        const review = await other.w.left(other.id);
        expect(await other.w.owned()).toEqual(["MUHTAR", "2026-07-20"]);
        expect(review.message).toMatch(UNKNOWN);
        expect(review.message).not.toContain("önceki kayda dayanan");
        expect(address.id).not.toBe(other.address.id);
      });

      it("eski 21/2 aynı tarihle yeniden girildikten sonra da borçluda duran tarihin kaynağı bilinmez", async () => {
        const { w, id } = await legacy();
        await w.left(id);
        const { message } = await w.left(id, returned("2026-07-25"));
        expect(await w.owned()).toEqual(["RETURNED", "2026-07-20"]);
        expect(message).toMatch(UNKNOWN);
        expect(message).not.toContain("bağlı olma");

        const other = await legacy();
        await other.w.left(other.id);
        await decide(other.address.id);
        const review = await other.w.left(other.id);
        expect(await other.w.owned()).toEqual(["MUHTAR", "2026-07-20"]);
        expect(review.message).toMatch(UNKNOWN);
        expect(review.message).not.toContain("bağlı olma");
      });

      it("borçludaki durum geçmişten çıkmıyorsa, daha önce sonuç girilmiş tebligat için de kaynak bilinmez", async () => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await w.left(id, on("2026-07-10"));
        await db.caseDebtor.update({ where: { id: w.caseDebtorId }, data: { deliveredAt: new Date("2026-07-20") } }); // satırı yok
        await decide(address.id);
        const { message } = await w.left(id);
        expect(await w.owned()).toEqual(["MUHTAR", "2026-07-20"]);
        expect(message).toMatch(UNKNOWN);
        expect(message).not.toContain("bağlı olma");
      });
    });

    describe("tebliğ tarihi girilmemiş elle kayıt geri almada tarih üretmez", () => {
      it.each([
        ["tarihsiz", {}],
        ["yalnız gönderim tarihi girilmiş", { sentAt: "2026-07-02" }],
      ])("elle teslim (%s), sonra 21/2 geri alınır: durum döner, tarih boş kalır", async (_label, dates) => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await w.oldManual({ status: "DELIVERED", ...dates });
        expect(await w.owned()).toEqual(["DELIVERED", null]);
        await w.left(id);
        await decide(address.id);
        const { message } = await w.left(id);
        expect([await w.owned(), message.includes("2026")]).toEqual([["DELIVERED", null], false]);
      });

      it("önceki sürümün yazdığı tarihsiz satır (işlem tarihi = kayıt anı) da tarih sayılmaz", async () => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await db.caseDebtor.update({ where: { id: w.caseDebtorId }, data: { serviceStatus: "DELIVERED" } });
        await db.serviceHistory.create({ data: { caseDebtorId: w.caseDebtorId, fromStatus: "NOT_STARTED", toStatus: "DELIVERED", actionDate: new Date() } });
        await w.left(id);
        await decide(address.id);
        await w.left(id);
        expect(await w.owned()).toEqual(["DELIVERED", null]);
      });

      it("elle girilen tarih korunur: gönderimle aynı gün ve kayıt günü girilmiş teslim de", async () => {
        const today = new Date().toISOString().slice(0, 10);
        for (const dates of [{ sentAt: "2026-07-02", deliveredAt: "2026-07-02" }, { deliveredAt: today }]) {
          const w = await world();
          const address = await w.address();
          const { id } = await w.send({ addressId: address.id });
          await w.oldManual({ status: "DELIVERED", ...dates });
          await w.left(id);
          await decide(address.id);
          await w.left(id);
          expect(await w.owned()).toEqual(["DELIVERED", dates.deliveredAt]);
        }
      });

      it("21/2'den sonra tarihsiz elle teslim yazılmışsa 21/2'nin tarihi geri alınır, elle durum kalır", async () => {
        const w = await world();
        const address = await w.address();
        const { id } = await w.send({ addressId: address.id });
        await w.left(id);
        await w.oldManual({ status: "DELIVERED" });
        expect(await w.owned()).toEqual(["DELIVERED", "2026-07-20"]);
        await decide(address.id);
        await w.left(id);
        expect(await w.owned()).toEqual(["DELIVERED", null]);
      });
    });
  });

  describe("tebligatın adresi silinmişse de sonuç kaydedilir", () => {
    /** Borçluda seçili başka bir adres vardır; tebligatın kendi adresi silinmiştir. */
    const removed = async (tebligat: object = {}) => {
      const w = await world(tebligat);
      const [own, selected] = [await w.address(), await w.address({ street: "Sentetik Öteki Sk. 9" })];
      await db.caseDebtor.update({ where: { id: w.caseDebtorId }, data: { selectedAddressId: selected.id } });
      const { id } = await w.send({ addressId: own.id });
      const remove = () => deleteDebtorAddress(db as any, w.tenantId, own.id, "actor-1");
      return { w, id, own, remove };
    };

    it.each([
      ["teslim", { pttResult: "TESLIM_EDILDI" }, "DELIVERED"],
      ["iade", { pttResult: "TASINMIS" }, "RETURNED"],
      ["muhtara bırakıldı", {}, "MUHTAR"],
    ])("%s: geçmiş satırı adrese bağlanmaz, metni tebligattan gelir; seçili öteki adrese yazılmaz", async (_label, result, status) => {
      const { w, id, remove } = await removed();
      await remove();
      await w.left(id, result);
      expect((await w.owned())[0]).toBe(status);
      expect(await w.history()).toMatchObject([{ toStatus: status, addressId: null, addressType: null, addressText: TEXT }]);
      expect(w.debtorService.runServiceResultIntelligence).toHaveBeenCalledWith(w.tenantId, w.debtorId, null, status, "NORMAL", status === "RETURNED" ? "MOVED" : null);
    });

    it("UETS teslimi", async () => {
      const { w, id, remove } = await removed({ channel: "UETS", barcodeNo: "SENTETIK-1" });
      await remove();
      expect(await w.service.recordElectronicResult(w.tenantId, id)).toMatchObject({ synced: true });
      expect(await w.owned()).toEqual(["DELIVERED", "2026-07-25"]); // ulaşma gününü izleyen beşinci gün (TK 7/a, R06g)
      expect(await w.history()).toMatchObject([{ toStatus: "DELIVERED", channel: "UETS", addressId: null, addressText: TEXT }]);
    });

    it("incelemeye düşen sonuçtan sonra 'sonucu yeniden girin' adımı çalışır", async () => {
      const { w, id, own, remove } = await removed();
      await w.left(id);
      await db.debtorAddress.update({ where: { id: own.id }, data: REFUSED });
      await remove();
      expect((await w.left(id)).reviewRequired).toBe(true);
      await w.left(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-21", ilanDate: undefined });
      expect(await w.owned()).toEqual(["DELIVERED", "2026-07-21"]);
    });

    it("adres, sonuç / geri alma / elle durum yazılırken silinirse hiçbiri düşmez", async () => {
      const failures: string[] = [];
      for (let round = 0; round < 12; round++) {
        const { w, id, own, remove } = await removed();
        await w.left(id);
        const settled = await Promise.allSettled([
          w.left(id, { pttResult: "TASINMIS", pttResultDate: "2026-07-21", ilanDate: undefined }),
          w.manual({ status: "RETURNED", returnedAt: "2026-07-22", addressId: own.id }),
          remove(),
          w.left(id, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-07-23", ilanDate: undefined }),
        ]);
        // Tebliğ edilmiş evrakı olan kart elle iadeye çevrilmez (409, R06g soru 71); aranan hata silinen adresin yazımı düşürmesidir.
        settled.forEach((result, index) => result.status === "rejected" && !(result.reason instanceof ConflictException) && failures.push(`${index}: ${result.reason.code ?? result.reason.message}`));
        expect((await w.history()).filter((row) => row.addressId === own.id)).toEqual([]);
      }
      expect(failures).toEqual([]);
    });
  });

  it.each([
    ["karar yok", { tk21_2Eligibility: null }],
    ["yalnız elverişsizlik kararı var, TK 21/2 kararı yok", { tk21_2Eligibility: null, serviceEligibility: "NOT_ELIGIBLE" }],
  ])("%s → rejim ve tarih yazılmaz, olgular saklanır (K7)", async (_label, decision) => {
    const w = await world();
    const { id } = await w.send({ addressId: (await w.address(decision)).id });
    const response = await w.left(id, { muhtarlikDate: "2026-07-21" });
    await expectReview(w, id, response);
    expect(response.message).toContain("TK 21/2 kararı yok.");
    expect((await w.state(id)).tebligat).toMatchObject({ pttResultDate: new Date("2026-07-20"), muhtarlikDate: new Date("2026-07-21"), ilanDate: new Date("2026-07-20") });
    expect(w.debtorService.syncServiceStatusInTx).not.toHaveBeenCalled();
  });

  it("borçluda hiç adres kaydı yoksa da yazılmaz (K7)", async () => {
    const w = await world();
    const { id } = await w.send();
    await expectReview(w, id, await w.left(id));
  });

  it("karar 'uygulanabilir' ama ihbar tarihi yoksa bugünün tarihi yazılmaz; tarih girilince yazılır (K7)", async () => {
    const w = await world();
    const { id } = await w.send({ addressId: (await w.address()).id });
    const response = await w.left(id, { ilanDate: undefined });
    await expectReview(w, id, response);
    expect(response.message).toContain("kapıya yapıştırıldığı gün girilmemiş");
    await w.left(id);
    expect((await w.state(id)).tebligat).toMatchObject({ tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-20") });
    await w.left(id, { ilanDate: undefined }); // ihbar tarihi önceki girişte kayıtlı
    expect((await w.state(id)).tebligat).toMatchObject({ tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-20") });
  });

  it("önceden kararsız yazılmış 21/2 satırı kendiliğinden değişmez ve inceleme istemez (K7)", async () => {
    const w = await world();
    const old = await w.send({
      addressId: (await w.address({ tk21_2Eligibility: null })).id, status: "MUHTARLIGA_BIRAKILDI", pttResult: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-01"),
    });
    expect((await w.listed(old.id)).tk21_2ReviewRequired).toBe(false);
    expect(await db.tebligat.findUniqueOrThrow({ where: { id: old.id } })).toEqual(old);
  });

  it("karar 'uygulanabilir' → rejim, tarih ve borçlu durumu yazılır", async () => {
    const w = await world();
    const { id } = await w.send({ addressId: (await w.address()).id });
    const response = await w.left(id);
    const { tebligat, occurrence } = await w.state(id);
    expect(tebligat).toMatchObject({ status: "MUHTARLIGA_BIRAKILDI", tk21Type: "TK_21_2", tebligSayilmaDate: new Date("2026-07-20"), nextAction: "BEKLE" });
    expect(occurrence).toMatchObject({ serviceRegimeCode: "TK_21_2", serviceDateRole: "MUHTAR_DELIVERY" });
    expect(w.debtorService.syncServiceStatusInTx).toHaveBeenCalledTimes(1);
    expect([response.reviewRequired, (await w.listed(id)).tk21_2ReviewRequired]).toEqual([undefined, false]);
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
