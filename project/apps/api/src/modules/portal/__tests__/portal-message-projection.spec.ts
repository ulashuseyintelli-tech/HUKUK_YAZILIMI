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
 *
 * F09 R03 PR-7 (paket §3 tercih 12, §4 PR-7) — BİLİNÇLİ SÖZLEŞME DEĞİŞİKLİĞİ: iki mesaj listesi artık EN ESKİ
 * değil EN YENİ `limit` kaydı seçer (azalan + kararlı ikincil anahtar `id`) ve sayfayı artan sırada döndürür;
 * eski mesajlar `before` (mesaj kimliği) ile sayfalanır. [2] ve [17]'deki `orderBy: { createdAt: "asc" }`
 * beklentisi bu yüzden güncellendi (eski beklenti 51+ mesajlı yazışmada en yeni mesajı erişilmez kılıyordu).
 * Açık alan seçimi, kiracı + müvekkil süzgeci ve varsayılan sayfa boyu (50) DEĞİŞMEDİ; [27]+ PR-7 ile eklendi.
 *
 * F09 R03 K11 — BİLİNÇLİ SÖZLEŞME DEĞİŞİKLİĞİ: büro okuması ve yazması kullanıcı kimliği alır; müvekkil erişimi K16 ile
 * çözülür, sayfa ve imleç kullanıcının görevli olduğu dosyalarla süzülür (`portal-office-scope.ts`). Sahte istemci burada
 * "kullanıcı müvekkilin case-1 dosyasında görevli" sonucunu verir; kuralın kendisi gerçek PostgreSQL ile
 * `portal-office-object-scope-k11.http.db-gated.integration.spec.ts` içinde ölçülür. Müvekkil tarafı DEĞİŞMEDİ.
 */
import { PortalService, PORTAL_MESSAGE_RECIPIENT_CLOSED } from "../portal.service";
import { PORTAL_MESSAGE_MAX_LENGTH, PortalSendMessageDto } from "../dto/portal-message.dto";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";

const CLIENT_ID = "client-1";
const TENANT_ID = "tenant-1";
const ACTOR_ID = "user-1";
const CASE_ID = "case-1";
/** K11 satır süzgeci: dosyasız mesaj ∪ kullanıcının görevli olduğu dosyaların mesajları. */
const OFFICE_ROW_SCOPE = { AND: [{ OR: [{ caseId: null }, { caseId: { in: [CASE_ID] } }] }] };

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
// F09 R03 PR-7 (tercih 12): en yeni kayıtlar seçilir; `id` aynı milisaniyedeki mesajlar için kararlı ikincil anahtardır.
const NEWEST_FIRST_ORDER = [{ createdAt: "desc" }, { id: "desc" }];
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
      // F09 R03 PR-7: `before` imleç satırı kiracı + müvekkil süzgeciyle okunur.
      findFirst: jest.fn().mockResolvedValue(over.cursorResult === undefined ? null : over.cursorResult),
      findMany: jest.fn().mockResolvedValue(over.findManyResult === undefined ? [BOUNDED_MESSAGE_ROW] : over.findManyResult),
      create: jest.fn().mockResolvedValue(over.createResult === undefined ? BOUNDED_MESSAGE_ROW : over.createResult),
      count: jest.fn().mockResolvedValue(over.countResult === undefined ? 0 : over.countResult),
      updateMany: jest.fn().mockResolvedValue(over.updateManyResult === undefined ? { count: 0 } : over.updateManyResult),
    },
    // F09 R03 K11: aktör + müvekkil erişimi (dosya bağı olan müvekkil; kullanıcı case-1'de görevli).
    user: { findFirst: jest.fn().mockResolvedValue({ id: ACTOR_ID }) },
    client: {
      findFirst: jest.fn().mockResolvedValue({ id: CLIENT_ID, displayName: "Sentetik Müvekkil" }),
      findMany: jest.fn().mockResolvedValue(over.officeAccess === undefined
        ? [{ id: CLIENT_ID, _count: { caseClients: 1 }, caseClients: [{ caseId: CASE_ID }] }] : over.officeAccess),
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

  // F09 R03 PR-7 (tercih 12) — bilinçli güncelleme: seçim en yeni kayıtlardır (eski beklenti: { createdAt: "asc" }).
  it("[2] getMessages() where/orderBy/take/select tam olarak onaylı şekildedir", async () => {
    const { svc, prisma } = buildService();
    await svc.getMessages(CLIENT_ID, TENANT_ID, 25);
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ clientId: CLIENT_ID, tenantId: TENANT_ID });
    expect(call.orderBy).toEqual(NEWEST_FIRST_ORDER);
    expect(prisma.portalMessage.findFirst).not.toHaveBeenCalled();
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
    // K11: müvekkil okuması yalnız kimlik alır ve K16 dosya ilişkisini taşır (kiracı + müvekkil süzgeci korunur).
    const clientCall = prisma.client.findFirst.mock.calls[0][0];
    expect(clientCall).toEqual({
      where: { id: CLIENT_ID, tenantId: TENANT_ID, AND: [{ caseClients: { some: { case: expect.objectContaining({ tenantId: TENANT_ID }) } } }] },
      select: { id: true },
    });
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
    const result: any = await svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID);
    expect(prisma.client.findFirst.mock.calls[0][0]).toEqual({
      where: { id: CLIENT_ID, tenantId: TENANT_ID }, select: { id: true, displayName: true },
    });
    const call = prisma.portalMessage.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ clientId: CLIENT_ID, tenantId: TENANT_ID, ...OFFICE_ROW_SCOPE });
    // F09 R03 PR-7 (tercih 12) — bilinçli güncelleme: büro listesi de en yeni kayıtları seçer.
    expect(call.orderBy).toEqual(NEWEST_FIRST_ORDER);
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
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.client.findFirst).not.toHaveBeenCalled();
    expect(prisma.client.findMany).not.toHaveBeenCalled();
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

describe("F09 R03 PR-7 — en yeni sayfa ve `before` sayfalaması (servis düzeyi)", () => {
  const row = (id: string, at: string) => ({ ...BOUNDED_MESSAGE_ROW, id, createdAt: new Date(at) });
  const NEWEST_FIRST = [row("msg-3", "2026-01-03"), row("msg-2", "2026-01-02"), row("msg-1", "2026-01-01")];
  const CURSOR = { id: "msg-9", createdAt: new Date("2026-02-01T10:00:00.000Z") };
  const CURSOR_WHERE = {
    clientId: CLIENT_ID, tenantId: TENANT_ID,
    OR: [{ createdAt: { lt: CURSOR.createdAt } }, { createdAt: CURSOR.createdAt, id: { lt: CURSOR.id } }],
  };

  it("[27] iki liste de azalan seçilen sayfayı ARTAN (eski → yeni) döndürür", async () => {
    const client = buildService({ findManyResult: [...NEWEST_FIRST] });
    expect((await client.svc.getMessages(CLIENT_ID, TENANT_ID) as any[]).map(m => m.id)).toEqual(["msg-1", "msg-2", "msg-3"]);
    const staff = buildService({ findManyResult: [...NEWEST_FIRST] });
    expect((await staff.svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID)).messages.map((m: any) => m.id)).toEqual(["msg-1", "msg-2", "msg-3"]);
  });

  it("[28] before: imleç kiracı + müvekkil süzgeciyle okunur; sayfa anahtar kümesiyle (createdAt, id) sınırlanır", async () => {
    for (const [read, rowScope] of [
      [(svc: PortalService) => svc.getMessages(CLIENT_ID, TENANT_ID, undefined, CURSOR.id), {}],
      [(svc: PortalService) => svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID, undefined, CURSOR.id), OFFICE_ROW_SCOPE],
    ] as Array<[(svc: PortalService) => Promise<unknown>, object]>) {
      const { svc, prisma } = buildService({ cursorResult: CURSOR });
      await read(svc);
      expect(prisma.portalMessage.findFirst).toHaveBeenCalledWith({
        where: { id: CURSOR.id, clientId: CLIENT_ID, tenantId: TENANT_ID, ...rowScope }, select: { id: true, createdAt: true },
      });
      const call = prisma.portalMessage.findMany.mock.calls[0][0];
      expect(call.where).toEqual({ ...CURSOR_WHERE, ...rowScope });
      expect(call.orderBy).toEqual(NEWEST_FIRST_ORDER);
      expect(call.take).toBe(50);
      expect(call).not.toHaveProperty("cursor");
      expect(call).not.toHaveProperty("skip");
    }
  });

  it("[29] before bulunamazsa (başka müvekkil / kiracı / yok) 404; sayfa sorgusu ÇALIŞMAZ", async () => {
    const client = buildService({ cursorResult: null });
    await expect(client.svc.getMessages(CLIENT_ID, TENANT_ID, undefined, "msg-x")).rejects.toMatchObject({ status: 404 });
    expect(client.prisma.portalMessage.findMany).not.toHaveBeenCalled();
    const staff = buildService({ cursorResult: null });
    await expect(staff.svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID, undefined, "msg-x")).rejects.toMatchObject({ status: 404 });
    expect(staff.prisma.portalMessage.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["null", null], ["boş metin", ""], ["yalnız boşluk", " \t"], ["201 karakter", "x".repeat(201)], ["sayı", 7],
    ["dizi", ["a", "b"]], ["ORM biçimli nesne", { not: "x" }],
  ] as Array<[string, unknown]>)("[30] geçersiz before (%s) → 400; hiçbir mesaj sorgusu ÇALIŞMAZ", async (_label, before) => {
    const client = buildService();
    await expect(client.svc.getMessages(CLIENT_ID, TENANT_ID, undefined, before)).rejects.toMatchObject({ status: 400 });
    const staff = buildService();
    await expect(staff.svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID, undefined, before)).rejects.toMatchObject({ status: 400 });
    for (const { prisma } of [client, staff]) {
      expect(prisma.portalMessage.findFirst).not.toHaveBeenCalled();
      expect(prisma.portalMessage.findMany).not.toHaveBeenCalled();
    }
  });

  it("[31] büro listesinde müvekkile erişim yoksa (bulunamadı ya da kapsam dışı) 404 imleç okumasından ÖNCE verilir", async () => {
    const { svc, prisma } = buildService({ officeAccess: [], cursorResult: CURSOR });
    await expect(svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID, undefined, CURSOR.id)).rejects.toMatchObject({ status: 404 });
    expect(prisma.portalMessage.findFirst).not.toHaveBeenCalled();
    expect(prisma.portalMessage.findMany).not.toHaveBeenCalled();
  });

  it("[32] listeleme (before ile de) hiçbir şey yazmaz (4d: okundu yalnız açılışta)", async () => {
    const { svc, prisma } = buildService({ cursorResult: CURSOR });
    await svc.getMessages(CLIENT_ID, TENANT_ID, undefined, CURSOR.id);
    await svc.getClientMessages(CLIENT_ID, TENANT_ID, ACTOR_ID, undefined, CURSOR.id);
    expect(prisma.portalMessage.updateMany).not.toHaveBeenCalled();
    expect(prisma.portalMessage.create).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
