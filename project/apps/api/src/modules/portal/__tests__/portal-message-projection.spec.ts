/**
 * CLIENT-P2-U03-I03 — getMessages()/sendMessageFromClient() explicit projection (POL-D §21/BP-06 §23).
 *
 * Yapısal kanıt Prisma çağrısındaki EXACT `select` şeklinden gelir (mock'a "fazladan alan"
 * besleyip sonra "filtrelendiğini" test etmek YANLIŞTIR — gerçek Prisma zaten select'te
 * olmayanı hiç döndürmez). Testler: (a) select'in tam olarak onaylı şekilde olduğunu,
 * (b) service'in Prisma'dan gelen bounded satırı OLDUĞU GİBİ döndürdüğünü doğrular.
 *
 * F09 R03 PR-6 (paket §4 PR-6, tercih 11) — BİLİNÇLİ SÖZLEŞME DEĞİŞİKLİĞİ: büro yüzeyi
 * (sendMessageFromOffice()/getClientMessages()) artık raw DEĞİLDİR; kendi açık alan seçimini
 * (PORTAL_MESSAGE_STAFF_SELECT) kullanır, müvekkil satırından yalnız id + displayName okur,
 * büro mesajı + bildirim tek işlemde ve müvekkil satırı kilidi altında yazılır. [16] ve [17]
 * eski "raw DEĞİŞMEDİ" beklentisinden yeni sözleşmeye çevrildi; [20]+ PR-6 ile eklendi.
 * getUnreadMessageCount()/markMessagesAsRead() davranışı DEĞİŞMEDİ.
 */
import { PortalService, PORTAL_MESSAGE_RECIPIENT_CLOSED } from "../portal.service";
import { PORTAL_MESSAGE_MAX_LENGTH, PortalSendMessageDto } from "../dto/portal-message.dto";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";

const CLIENT_ID = "client-1";
const TENANT_ID = "tenant-1";

const PORTAL_MESSAGE_CLIENT_SELECT_SHAPE = {
  id: true,
  content: true,
  senderType: true,
  senderName: true,
  isRead: true,
  createdAt: true,
};

const BOUNDED_MESSAGE_ROW = {
  id: "msg-1",
  content: "Merhaba, dosyam hakkında bilgi alabilir miyim?",
  senderType: "CLIENT",
  senderName: "Müvekkil",
  isRead: false,
  createdAt: new Date("2026-01-01"),
};

const RAW_MESSAGE_ROW = {
  id: "msg-1",
  clientId: CLIENT_ID,
  tenantId: TENANT_ID,
  caseId: null,
  content: "Merhaba, dosyam hakkında bilgi alabilir miyim?",
  senderType: "CLIENT",
  senderId: CLIENT_ID,
  senderName: "Müvekkil",
  isRead: false,
  readAt: null,
  createdAt: new Date("2026-01-01"),
};

const PORTAL_MESSAGE_STAFF_SELECT_SHAPE = { ...PORTAL_MESSAGE_CLIENT_SELECT_SHAPE };
const OPEN_PORTAL_STATE = { id: CLIENT_ID, isActive: true, hasPortalAccess: true, portalUserId: "portal-user-1" };

function buildService(over: any = {}) {
  const prisma: any = {
    // F09 R03 PR-6: büro mesajı tek işlemde yazılır; sahte işlem aynı sahte istemciyi verir.
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
    // lockClientPortalState: müvekkil satırı FOR UPDATE ile okunur.
    $queryRaw: jest.fn().mockResolvedValue(over.portalState === undefined ? [OPEN_PORTAL_STATE] : over.portalState),
    clientPortalUser: {
      findFirst: jest.fn().mockResolvedValue(over.portalAccount === undefined ? { id: "portal-user-1" } : over.portalAccount),
    },
    // CLIENT-K1: caseId referansı artık sunucuda doğrulanır; bu spec write-contract'ı ölçer → geçerli ilişki döner.
    case: { findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })) },
    portalMessage: {
      findMany: jest.fn().mockResolvedValue(over.findManyResult === undefined ? [BOUNDED_MESSAGE_ROW] : over.findManyResult),
      create: jest.fn().mockResolvedValue(over.createResult === undefined ? BOUNDED_MESSAGE_ROW : over.createResult),
      count: jest.fn().mockResolvedValue(over.countResult === undefined ? 0 : over.countResult),
      updateMany: jest.fn().mockResolvedValue(over.updateManyResult === undefined ? { count: 0 } : over.updateManyResult),
    },
    client: {
      findFirst: jest.fn().mockResolvedValue(over.clientFindFirstResult === undefined ? { id: CLIENT_ID, displayName: "Sentetik Müvekkil" } : over.clientFindFirstResult),
    },
    portalNotification: {
      create: jest.fn().mockResolvedValue({}),
    },
  };
  const svc = new PortalService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { svc, prisma };
}

describe("PortalService.getMessages/sendMessageFromClient — CLIENT-P2-U03-I03 explicit projection", () => {
  it("[1] PORTAL_MESSAGE_CLIENT_SELECT tam olarak onaylı allowlist'tir (getMessages select üzerinden)", async () => {
    const { svc, prisma } = buildService();
    await svc.getMessages(CLIENT_ID, TENANT_ID);
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.select).toEqual(PORTAL_MESSAGE_CLIENT_SELECT_SHAPE);
  });

  it("[2] getMessages() where/orderBy/take/select tam olarak onaylı şekildedir", async () => {
    const { svc, prisma } = buildService();
    await svc.getMessages(CLIENT_ID, TENANT_ID, 25);
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ clientId: CLIENT_ID, tenantId: TENANT_ID });
    expect(call.orderBy).toEqual({ createdAt: "asc" });
    expect(call.take).toBe(25);
    expect(call.select).toEqual(PORTAL_MESSAGE_CLIENT_SELECT_SHAPE);
  });

  it("[3] getMessages() client response'u yalnız onaylı anahtarları taşır", async () => {
    const { svc } = buildService();
    const result: any = await svc.getMessages(CLIENT_ID, TENANT_ID);
    expect(Object.keys(result[0]).sort()).toEqual(
      ["id", "content", "senderType", "senderName", "isRead", "createdAt"].sort()
    );
  });

  it("[4] senderId list response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.getMessages(CLIENT_ID, TENANT_ID);
    expect(result[0]).not.toHaveProperty("senderId");
  });

  it("[5] clientId list response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.getMessages(CLIENT_ID, TENANT_ID);
    expect(result[0]).not.toHaveProperty("clientId");
  });

  it("[6] tenantId list response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.getMessages(CLIENT_ID, TENANT_ID);
    expect(result[0]).not.toHaveProperty("tenantId");
  });

  it("[7] caseId list response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.getMessages(CLIENT_ID, TENANT_ID);
    expect(result[0]).not.toHaveProperty("caseId");
  });

  it("[8] readAt list response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.getMessages(CLIENT_ID, TENANT_ID);
    expect(result[0]).not.toHaveProperty("readAt");
  });

  it("[9] select şekli, mock'a sızdırılan beklenmedik bir alan (senderId) olsa bile SABİT kalır", async () => {
    const { svc, prisma } = buildService({
      findManyResult: [{ ...BOUNDED_MESSAGE_ROW, senderId: "leaked-sender-id" }],
    });
    await svc.getMessages(CLIENT_ID, TENANT_ID);
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.select).toEqual(PORTAL_MESSAGE_CLIENT_SELECT_SHAPE);
    expect(call.select).not.toHaveProperty("senderId");
  });

  it("[10] sendMessageFromClient() create data'sı mevcut write-contract'ı korur (DEĞİŞMEDİ)", async () => {
    const { svc, prisma } = buildService();
    await svc.sendMessageFromClient(CLIENT_ID, TENANT_ID, "Merhaba", "Müvekkil", "case-1");
    const call = prisma.portalMessage.create.mock.calls[0][0];
    expect(call.data).toEqual({
      clientId: CLIENT_ID,
      tenantId: TENANT_ID,
      caseId: "case-1",
      content: "Merhaba",
      senderType: "CLIENT",
      senderId: CLIENT_ID,
      senderName: "Müvekkil",
    });
  });

  it("[11] sendMessageFromClient() create çağrısı select: PORTAL_MESSAGE_CLIENT_SELECT kullanır", async () => {
    const { svc, prisma } = buildService();
    await svc.sendMessageFromClient(CLIENT_ID, TENANT_ID, "Merhaba", "Müvekkil");
    const call = prisma.portalMessage.create.mock.calls[0][0];
    expect(call.select).toEqual(PORTAL_MESSAGE_CLIENT_SELECT_SHAPE);
  });

  it("[12] send response'u yalnız onaylı anahtarları taşır", async () => {
    const { svc } = buildService();
    const result: any = await svc.sendMessageFromClient(CLIENT_ID, TENANT_ID, "Merhaba", "Müvekkil");
    expect(Object.keys(result).sort()).toEqual(
      ["id", "content", "senderType", "senderName", "isRead", "createdAt"].sort()
    );
  });

  it("[13] senderId send response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.sendMessageFromClient(CLIENT_ID, TENANT_ID, "Merhaba", "Müvekkil");
    expect(result).not.toHaveProperty("senderId");
  });

  it("[14] getMessages() tenant/client filtreleri DEĞİŞMEDİ", async () => {
    const { svc, prisma } = buildService();
    await svc.getMessages("other-client", "other-tenant");
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ clientId: "other-client", tenantId: "other-tenant" });
  });

  it("[15] default limit 50 olarak DEĞİŞMEDİ", async () => {
    const { svc, prisma } = buildService();
    await svc.getMessages(CLIENT_ID, TENANT_ID);
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.take).toBe(50);
  });

  it("[16] PR-6: sendMessageFromOffice() açık alan seçimiyle yazar; write-contract (data) DEĞİŞMEDİ", async () => {
    const { svc, prisma } = buildService({ createResult: { ...BOUNDED_MESSAGE_ROW, senderType: "OFFICE" } });
    const result: any = await svc.sendMessageFromOffice(CLIENT_ID, TENANT_ID, "Merhaba", "user-1", "Av. Test");
    const clientCall = prisma.client.findFirst.mock.calls[0][0];
    expect(clientCall).toEqual({ where: { id: CLIENT_ID, tenantId: TENANT_ID }, select: { id: true } });
    const createCall = prisma.portalMessage.create.mock.calls[0][0];
    expect(createCall.select).toEqual(PORTAL_MESSAGE_STAFF_SELECT_SHAPE);
    expect(createCall.data).toEqual({
      clientId: CLIENT_ID,
      tenantId: TENANT_ID,
      caseId: undefined,
      content: "Merhaba",
      senderType: "OFFICE",
      senderId: "user-1",
      senderName: "Av. Test",
    });
    expect(Object.keys(result).sort()).toEqual(Object.keys(PORTAL_MESSAGE_STAFF_SELECT_SHAPE).sort());
    expect(result).not.toHaveProperty("senderId");
    // Mesaj + bildirim tek işlem; durum müvekkil satırı kilidi altında okunur.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.clientPortalUser.findFirst).toHaveBeenCalledWith({
      where: { clientId: CLIENT_ID, isActive: true, client: { tenantId: TENANT_ID } }, select: { id: true },
    });
    expect(prisma.portalNotification.create).toHaveBeenCalledTimes(1);
  });

  it("[17] PR-6: getClientMessages() (staff) açık alan seçimi kullanır; müvekkilden yalnız id + displayName; okuma yazmaz", async () => {
    const { svc, prisma } = buildService();
    const result: any = await svc.getClientMessages(CLIENT_ID, TENANT_ID);
    expect(prisma.client.findFirst.mock.calls[0][0]).toEqual({
      where: { id: CLIENT_ID, tenantId: TENANT_ID }, select: { id: true, displayName: true },
    });
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ clientId: CLIENT_ID, tenantId: TENANT_ID });
    expect(call.orderBy).toEqual({ createdAt: "asc" });
    expect(call.take).toBe(50);
    expect(call.select).toEqual(PORTAL_MESSAGE_STAFF_SELECT_SHAPE);
    expect(call.select).not.toHaveProperty("senderId");
    expect(result).toEqual({ client: { id: CLIENT_ID, displayName: "Sentetik Müvekkil" }, messages: [BOUNDED_MESSAGE_ROW] });
    expect(prisma.portalMessage.updateMany).not.toHaveBeenCalled();
  });

  it("[18] getUnreadMessageCount() davranışı DEĞİŞMEDİ", async () => {
    const { svc, prisma } = buildService({ countResult: 3 });
    const result = await svc.getUnreadMessageCount(CLIENT_ID, TENANT_ID);
    const call = prisma.portalMessage.count.mock.calls[0][0];
    expect(call).toEqual({ where: { clientId: CLIENT_ID, tenantId: TENANT_ID, senderType: "OFFICE", isRead: false } });
    expect(result).toEqual({ count: 3 });
  });

  it("[19] 4d legacy bodyless bulk mark fails closed", async () => {
    const { svc, prisma } = buildService();
    await expect(svc.markMessagesAsRead(CLIENT_ID, TENANT_ID)).rejects.toMatchObject({ status: 400 });
    expect(prisma.portalMessage.updateMany).not.toHaveBeenCalled();
  });
});

describe("F09 R03 PR-6 — mesaj metni doğrulaması ve tercih 11 (servis düzeyi)", () => {
  const INVALID: Array<[string, unknown]> = [
    ["undefined", undefined], ["null", null], ["sayı", 42], ["nesne", { text: "x" }], ["dizi", ["x"]],
    ["boş metin", ""], ["yalnız boşluk", " \n\t "], ["üst sınır + 1", "x".repeat(PORTAL_MESSAGE_MAX_LENGTH + 1)],
  ];

  it.each(INVALID)("[20] sendMessageFromClient() geçersiz içerik (%s) → 400; okuma / yazım YOK", async (_label, content) => {
    const { svc, prisma } = buildService();
    await expect(svc.sendMessageFromClient(CLIENT_ID, TENANT_ID, content as any, "Müvekkil", "case-1")).rejects.toMatchObject({ status: 400 });
    expect(prisma.case.findFirst).not.toHaveBeenCalled();
    expect(prisma.portalMessage.create).not.toHaveBeenCalled();
  });

  it.each(INVALID)("[21] sendMessageFromOffice() geçersiz içerik (%s) → 400; okuma / yazım / işlem YOK", async (_label, content) => {
    const { svc, prisma } = buildService();
    await expect(svc.sendMessageFromOffice(CLIENT_ID, TENANT_ID, content as any, "user-1", "Av. Test", "case-1")).rejects.toMatchObject({ status: 400 });
    expect(prisma.client.findFirst).not.toHaveBeenCalled();
    expect(prisma.case.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.portalMessage.create).not.toHaveBeenCalled();
    expect(prisma.portalNotification.create).not.toHaveBeenCalled();
  });

  it("[22] tam üst sınır uzunluğu kabul edilir ve içerik OLDUĞU GİBİ (kırpılmadan) yazılır", async () => {
    const { svc, prisma } = buildService();
    const content = `  ${"x".repeat(PORTAL_MESSAGE_MAX_LENGTH - 4)}  `;
    await svc.sendMessageFromClient(CLIENT_ID, TENANT_ID, content, "Müvekkil");
    await svc.sendMessageFromOffice(CLIENT_ID, TENANT_ID, content, "user-1", "Av. Test");
    expect(prisma.portalMessage.create.mock.calls.map((call: any) => call[0].data.content)).toEqual([content, content]);
  });

  it.each([
    ["portal erişimi kapalı", { portalState: [{ ...OPEN_PORTAL_STATE, hasPortalAccess: false }] }, false],
    ["müvekkil pasif", { portalState: [{ ...OPEN_PORTAL_STATE, isActive: false }] }, false],
    ["aktif portal hesabı yok", { portalAccount: null }, true],
  ] as Array<[string, any, boolean]>)("[23] tercih 11 — %s → 409 kodlu ret; mesaj ve bildirim YAZILMAZ", async (_label, over, accountRead) => {
    const { svc, prisma } = buildService(over);
    await expect(svc.sendMessageFromOffice(CLIENT_ID, TENANT_ID, "Merhaba", "user-1", "Av. Test")).rejects.toMatchObject({
      status: 409, response: { code: PORTAL_MESSAGE_RECIPIENT_CLOSED },
    });
    expect(prisma.clientPortalUser.findFirst).toHaveBeenCalledTimes(accountRead ? 1 : 0);
    expect(prisma.portalMessage.create).not.toHaveBeenCalled();
    expect(prisma.portalNotification.create).not.toHaveBeenCalled();
  });

  it("[24] kilit altında müvekkil bulunamazsa (araya giren silme) 404; yazım YOK", async () => {
    const { svc, prisma } = buildService({ portalState: [] });
    await expect(svc.sendMessageFromOffice(CLIENT_ID, TENANT_ID, "Merhaba", "user-1", "Av. Test")).rejects.toMatchObject({ status: 404 });
    expect(prisma.portalMessage.create).not.toHaveBeenCalled();
  });

  it("[25] bildirim, mesajla AYNI işlem istemcisine yazılır", async () => {
    const { svc, prisma } = buildService();
    const tx: any = { ...prisma, portalMessage: { create: jest.fn().mockResolvedValue(BOUNDED_MESSAGE_ROW) }, portalNotification: { create: jest.fn().mockResolvedValue({}) } };
    prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
    await svc.sendMessageFromOffice(CLIENT_ID, TENANT_ID, "Merhaba", "user-1", "Av. Test");
    expect(tx.portalMessage.create).toHaveBeenCalledTimes(1);
    expect(tx.portalNotification.create).toHaveBeenCalledTimes(1);
    expect(prisma.portalMessage.create).not.toHaveBeenCalled();
    expect(prisma.portalNotification.create).not.toHaveBeenCalled();
  });

  describe("[26] PortalSendMessageDto (HTTP gövdesi)", () => {
    const errors = (body: unknown) => validate(plainToInstance(PortalSendMessageDto, body), { whitelist: true, forbidNonWhitelisted: true });
    it.each(INVALID.filter(([label]) => label !== "undefined"))("geçersiz içerik (%s) reddedilir", async (_label, content) => {
      expect((await errors({ content })).map(e => e.property)).toEqual(["content"]);
    });
    it("alan yok ve fazladan alan reddedilir", async () => {
      expect((await errors({})).map(e => e.property)).toEqual(["content"]);
      expect((await errors({ content: "Merhaba", senderId: "x" })).map(e => e.property)).toEqual(["senderId"]);
    });
    it("geçerli içerik (+ isteğe bağlı caseId) kabul edilir", async () => {
      expect(await errors({ content: "Merhaba" })).toEqual([]);
      expect(await errors({ content: "x".repeat(PORTAL_MESSAGE_MAX_LENGTH), caseId: "case-1" })).toEqual([]);
    });
  });
});
