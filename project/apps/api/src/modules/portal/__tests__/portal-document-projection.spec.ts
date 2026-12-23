/**
 * CLIENT-P2-U03-I02 — getDocuments()/uploadDocument() explicit projection (POL-D §21/BP-06 §23).
 *
 * Yapısal kanıt Prisma çağrısındaki EXACT `select` şeklinden gelir (mock'a "fazladan alan"
 * besleyip sonra "filtrelendiğini" test etmek YANLIŞTIR — gerçek Prisma zaten select'te
 * olmayanı hiç döndürmez). Testler: (a) select'in tam olarak onaylı şekilde olduğunu,
 * (b) service'in Prisma'dan gelen bounded satırı OLDUĞU GİBİ döndürdüğünü doğrular.
 *
 * getDocument()/deleteDocument() — internal download/delete helper — bu sabiti KULLANMAZ; bu
 * spec onların select'siz/raw davranışının DEĞİŞMEDİĞİNİ de ayrıca kanıtlar (regresyon).
 *
 * F09 R03 PR-6 (paket §4 PR-6) — BİLİNÇLİ SÖZLEŞME DEĞİŞİKLİĞİ: getPendingDocuments() (büro
 * inceleme listesi) artık raw DEĞİLDİR; kendi açık alan seçimini kullanır ve müvekkil adı +
 * dosya numarası ekler. [17] eski "raw DEĞİŞMEDİ" beklentisinden yeni sözleşmeye çevrildi.
 */
import { NotFoundException } from "@nestjs/common";
import { PortalService } from "../portal.service";
import { mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLIENT_ID = "client-1";
const TENANT_ID = "tenant-1";

const PORTAL_DOCUMENT_CLIENT_SELECT_SHAPE = {
  id: true,
  type: true,
  title: true,
  description: true,
  fileName: true,
  fileSize: true,
  mimeType: true,
  status: true,
  createdAt: true,
};

const BOUNDED_DOCUMENT_ROW = {
  id: "doc-1",
  type: "VEKALET",
  title: "Vekaletname",
  description: "Açıklama",
  fileName: "vekalet.pdf",
  fileSize: 1024,
  mimeType: "application/pdf",
  status: "PENDING",
  createdAt: new Date("2026-01-01"),
};

const RAW_DOCUMENT_ROW = {
  id: "doc-1",
  clientId: CLIENT_ID,
  tenantId: TENANT_ID,
  caseId: null,
  type: "VEKALET",
  title: "Vekaletname",
  description: "Açıklama",
  fileName: "vekalet.pdf",
  filePath: "/data/portal-documents/doc-1.pdf",
  fileSize: 1024,
  mimeType: "application/pdf",
  status: "PENDING",
  reviewedAt: null,
  reviewedBy: null,
  reviewNote: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

const UPLOAD_INPUT = {
  clientId: CLIENT_ID,
  tenantId: TENANT_ID,
  caseId: "case-1",
  type: "VEKALET",
  title: "Vekaletname",
  description: "Açıklama",
  fileName: "vekalet.pdf",
  filePath: "/data/portal-documents/doc-1.pdf",
  fileSize: 1024,
  mimeType: "application/pdf",
};

function buildService(over: any = {}) {
  const prisma = {
    clientLegalHold: { findFirst: jest.fn().mockResolvedValue(null) },
    // CLIENT-K1: caseId referansı artık sunucuda doğrulanır; bu spec write-contract'ı ölçer → geçerli ilişki döner.
    case: { findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })) },
    portalDocument: {
      findMany: jest.fn().mockResolvedValue(over.findManyResult === undefined ? [BOUNDED_DOCUMENT_ROW] : over.findManyResult),
      create: jest.fn().mockResolvedValue(over.createResult === undefined ? BOUNDED_DOCUMENT_ROW : over.createResult),
      findFirst: jest.fn().mockResolvedValue(over.findFirstResult === undefined ? RAW_DOCUMENT_ROW : over.findFirstResult),
      delete: jest.fn().mockResolvedValue(over.deleteResult === undefined ? RAW_DOCUMENT_ROW : over.deleteResult),
    },
  };
  const svc = new PortalService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  Object.assign(prisma, { $transaction: jest.fn(async (fn: any) => fn(prisma)), $executeRaw: jest.fn().mockResolvedValue(1) });
  return { svc, prisma };
}

describe("PortalService.getDocuments/uploadDocument — CLIENT-P2-U03-I02 explicit projection", () => {
  it("[1] PORTAL_DOCUMENT_CLIENT_SELECT tam olarak onaylı allowlist'tir (getDocuments select üzerinden)", async () => {
    const { svc, prisma } = buildService();
    await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const call = prisma.portalDocument.findMany.mock.calls[0][0];
    expect(call.select).toEqual(PORTAL_DOCUMENT_CLIENT_SELECT_SHAPE);
  });

  it("[2] getDocuments() where/orderBy/select tam olarak onaylı şekildedir", async () => {
    const { svc, prisma } = buildService();
    await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const call = prisma.portalDocument.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ clientId: CLIENT_ID, tenantId: TENANT_ID });
    expect(call.orderBy).toEqual({ createdAt: "desc" });
    expect(call.select).toEqual(PORTAL_DOCUMENT_CLIENT_SELECT_SHAPE);
  });

  it("[3] getDocuments() client response'u yalnız onaylı anahtarları taşır", async () => {
    const { svc } = buildService();
    const result: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    expect(Object.keys(result[0]).sort()).toEqual(
      ["id", "type", "title", "description", "fileName", "fileSize", "mimeType", "status", "createdAt"].sort()
    );
  });

  it("[4] uploadDocument() create data'sı mevcut write-contract'ı korur (DEĞİŞMEDİ)", async () => {
    const { svc, prisma } = buildService();
    await svc.uploadDocument(UPLOAD_INPUT);
    const call = prisma.portalDocument.create.mock.calls[0][0];
    expect(call.data).toEqual({
      clientId: UPLOAD_INPUT.clientId,
      tenantId: UPLOAD_INPUT.tenantId,
      caseId: UPLOAD_INPUT.caseId,
      type: UPLOAD_INPUT.type,
      title: UPLOAD_INPUT.title,
      description: UPLOAD_INPUT.description,
      fileName: UPLOAD_INPUT.fileName,
      filePath: UPLOAD_INPUT.filePath,
      fileSize: UPLOAD_INPUT.fileSize,
      mimeType: UPLOAD_INPUT.mimeType,
    });
  });

  it("[5] uploadDocument() create çağrısı select: PORTAL_DOCUMENT_CLIENT_SELECT kullanır", async () => {
    const { svc, prisma } = buildService();
    await svc.uploadDocument(UPLOAD_INPUT);
    const call = prisma.portalDocument.create.mock.calls[0][0];
    expect(call.select).toEqual(PORTAL_DOCUMENT_CLIENT_SELECT_SHAPE);
  });

  it("[6] upload response'u yalnız onaylı anahtarları taşır", async () => {
    const { svc } = buildService();
    const result: any = await svc.uploadDocument(UPLOAD_INPUT);
    expect(Object.keys(result).sort()).toEqual(
      ["id", "type", "title", "description", "fileName", "fileSize", "mimeType", "status", "createdAt"].sort()
    );
  });

  it("[7] filePath list response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    expect(result[0]).not.toHaveProperty("filePath");
  });

  it("[8] filePath upload response'ta YOK", async () => {
    const { svc } = buildService();
    const result: any = await svc.uploadDocument(UPLOAD_INPUT);
    expect(result).not.toHaveProperty("filePath");
  });

  it("[9] reviewedBy ne list ne upload response'ta VAR", async () => {
    const { svc } = buildService();
    const list: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const upload: any = await svc.uploadDocument(UPLOAD_INPUT);
    expect(list[0]).not.toHaveProperty("reviewedBy");
    expect(upload).not.toHaveProperty("reviewedBy");
  });

  it("[10] reviewedAt ne list ne upload response'ta VAR", async () => {
    const { svc } = buildService();
    const list: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const upload: any = await svc.uploadDocument(UPLOAD_INPUT);
    expect(list[0]).not.toHaveProperty("reviewedAt");
    expect(upload).not.toHaveProperty("reviewedAt");
  });

  it("[11] reviewNote ne list ne upload response'ta VAR", async () => {
    const { svc } = buildService();
    const list: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const upload: any = await svc.uploadDocument(UPLOAD_INPUT);
    expect(list[0]).not.toHaveProperty("reviewNote");
    expect(upload).not.toHaveProperty("reviewNote");
  });

  it("[12] clientId/tenantId ne list ne upload response'ta VAR", async () => {
    const { svc } = buildService();
    const list: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const upload: any = await svc.uploadDocument(UPLOAD_INPUT);
    for (const f of ["clientId", "tenantId"]) {
      expect(list[0]).not.toHaveProperty(f);
      expect(upload).not.toHaveProperty(f);
    }
  });

  it("[13] updatedAt ne list ne upload response'ta VAR", async () => {
    const { svc } = buildService();
    const list: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const upload: any = await svc.uploadDocument(UPLOAD_INPUT);
    expect(list[0]).not.toHaveProperty("updatedAt");
    expect(upload).not.toHaveProperty("updatedAt");
  });

  it("[14] select şekli, mock'a sızdırılan beklenmedik bir alan (caseId) olsa bile SABİT kalır", async () => {
    const { svc, prisma } = buildService({
      findManyResult: [{ ...BOUNDED_DOCUMENT_ROW, caseId: "leaked-case-id" }],
    });
    const result: any = await svc.getDocuments(CLIENT_ID, TENANT_ID);
    const call = prisma.portalDocument.findMany.mock.calls[0][0];
    expect(call.select).toEqual(PORTAL_DOCUMENT_CLIENT_SELECT_SHAPE);
    expect(call.select).not.toHaveProperty("caseId");
    // Not: gerçek Prisma select'te olmayanı hiç döndürmez; bu satır yalnız select'in
    // mock'un döndürdüğü veriye göre GENİŞLEMEDİĞİNİ (sabit kaldığını) kanıtlar.
    void result;
  });

  it("[15] getDocument() (download helper) select'siz/raw davranışı DEĞİŞMEDİ", async () => {
    const { svc, prisma } = buildService();
    const result: any = await svc.getDocument("doc-1", CLIENT_ID);
    const call = prisma.portalDocument.findFirst.mock.calls[0][0];
    expect(call).toEqual({ where: { id: "doc-1", clientId: CLIENT_ID } });
    expect(call.select).toBeUndefined();
    expect(result.filePath).toBe(RAW_DOCUMENT_ROW.filePath);
    expect(result.fileName).toBe(RAW_DOCUMENT_ROW.fileName);
  });

  it("[16] deleteDocument() internal filePath dönüşü (controller'a) DEĞİŞMEDİ", async () => {
    const before = process.env.HUKUK_DATA_ROOT;
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "portal-projection-")));
    const row = { ...RAW_DOCUMENT_ROW, filePath: join(root, "portal-documents", TENANT_ID, "missing.pdf") };
    process.env.HUKUK_DATA_ROOT = root;
    try {
      const { svc, prisma } = buildService({ findFirstResult: row, deleteResult: row });
      const result = await svc.deleteDocument("doc-1", CLIENT_ID, TENANT_ID);
      const findCall = prisma.portalDocument.findFirst.mock.calls[0][0];
      expect(findCall).toEqual({ where: { id: "doc-1", clientId: CLIENT_ID, tenantId: TENANT_ID } });
      expect(findCall.select).toBeUndefined();
      expect(result).toEqual({ success: true, filePath: row.filePath });
    } finally {
      if (before === undefined) delete process.env.HUKUK_DATA_ROOT; else process.env.HUKUK_DATA_ROOT = before;
      rmdirSync(root);
    }
  });

  describe("[17] PR-6: getPendingDocuments() (büro inceleme listesi) açık alan seçimi + müvekkil adı + dosya numarası", () => {
    const STAFF_SELECT_SHAPE = { ...PORTAL_DOCUMENT_CLIENT_SELECT_SHAPE, clientId: true, caseId: true };
    const staffRow = (over: any = {}) => ({ ...BOUNDED_DOCUMENT_ROW, clientId: CLIENT_ID, caseId: null, ...over });
    const ACTOR_ID = "user-1";
    const LABEL_SELECT = { id: true, displayName: true };
    /**
     * F09 R03 K11: liste kullanıcı kimliği alır. Erişim sorgusu (`_count` seçer) ile ad sorgusu ayrı yanıtlanır; varsayılan
     * erişim, belgelerin müvekkillerinde ve dosyalarında görevli kullanıcıdır. `noCase`: hiç dosyası olmayan müvekkiller
     * (satırı yalnız portal yetkilisi görür). Kural gerçek PostgreSQL ile K11 spec'inde ölçülür.
     */
    function buildStaff(rows: any[], clients: any[] = [], cases: any[] = [], over: { access?: any[]; noCase?: string[]; authority?: boolean } = {}) {
      const { svc, prisma } = buildService();
      prisma.portalDocument.findMany.mockResolvedValue(rows);
      const access = over.access ?? [...new Set(rows.map(row => row.clientId))].map(id => (over.noCase ?? []).includes(id)
        ? { id, _count: { caseClients: 0 }, caseClients: [] }
        : { id, _count: { caseClients: 1 }, caseClients: [{ caseId: "gorevli-dosya" }, ...rows.filter(row => row.clientId === id && row.caseId).map(row => ({ caseId: row.caseId }))] });
      (prisma as any).user = { findFirst: jest.fn().mockResolvedValue({ id: ACTOR_ID }) };
      (prisma as any).client = { findMany: jest.fn(async ({ select }: any) => (select._count ? access : clients)) };
      (prisma as any).case = { findMany: jest.fn().mockResolvedValue(cases) };
      (svc as any).officeApproval = { isApproverEligible: jest.fn().mockResolvedValue(over.authority ?? false) };
      return { svc, prisma: prisma as any };
    }

    it("belge sorgusu: where/orderBy DEĞİŞMEDİ, select tam olarak onaylı şekilde (filePath / inceleme alanı YOK)", async () => {
      const { svc, prisma } = buildStaff([]);
      expect(await svc.getPendingDocuments(TENANT_ID, ACTOR_ID)).toEqual([]);
      expect(prisma.portalDocument.findMany.mock.calls[0][0]).toEqual({
        where: { tenantId: TENANT_ID, status: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: STAFF_SELECT_SHAPE,
      });
      for (const key of ["filePath", "reviewedBy", "reviewedAt", "reviewNote", "tenantId", "updatedAt"]) expect(STAFF_SELECT_SHAPE).not.toHaveProperty(key);
      // Boş listede ad / dosya sorgusu atılmaz; yalnız K11 erişim denetimi çalışır (yetkisiz kullanıcı boş listede de reddedilir).
      expect(prisma.client.findMany.mock.calls.filter(([args]: any) => !args.select._count)).toEqual([]);
      expect(prisma.case.findMany).not.toHaveBeenCalled();
    });

    it("müvekkil ve dosya okumaları kiracı süzgeçlidir ve yalnız gereken alanı seçer", async () => {
      const { svc, prisma } = buildStaff(
        [staffRow({ id: "doc-1", caseId: "case-1" }), staffRow({ id: "doc-2", caseId: "case-1" }), staffRow({ id: "doc-3" })],
        [{ id: CLIENT_ID, displayName: "Sentetik Müvekkil" }],
        [{ id: "case-1", fileNumber: "SENTETIK-1", clientId: null, caseClients: [{ clientId: CLIENT_ID }] }],
      );
      const result: any = await svc.getPendingDocuments(TENANT_ID, ACTOR_ID);
      expect(prisma.client.findMany).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID, id: { in: [CLIENT_ID] } }, select: LABEL_SELECT,
      });
      expect(prisma.case.findMany).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID, id: { in: ["case-1"] } },
        select: { id: true, fileNumber: true, clientId: true, caseClients: { where: { clientId: { in: [CLIENT_ID] } }, select: { clientId: true } } },
      });
      expect(result[0]).toEqual({
        ...BOUNDED_DOCUMENT_ROW, id: "doc-1",
        client: { id: CLIENT_ID, displayName: "Sentetik Müvekkil" }, case: { id: "case-1", fileNumber: "SENTETIK-1" }, clientHasCase: true,
      });
      expect(result[2].case).toBeNull();
      for (const row of result) {
        expect(row).not.toHaveProperty("clientId");
        expect(row).not.toHaveProperty("caseId");
        expect(Object.keys(row).sort()).toEqual([...Object.keys(BOUNDED_DOCUMENT_ROW), "client", "case", "clientHasCase"].sort());
      }
    });

    it("dosya doğrudan müvekkile bağlıysa (Case.clientId) numara gösterilir", async () => {
      // Yalnız eski Case.clientId bağı K16'da dosya bağı sayılmaz: satırı portal yetkilisi görür.
      const { svc } = buildStaff([staffRow({ caseId: "case-1" })], [{ id: CLIENT_ID, displayName: "Sentetik Müvekkil" }],
        [{ id: "case-1", fileNumber: "SENTETIK-1", clientId: CLIENT_ID, caseClients: [] }], { noCase: [CLIENT_ID], authority: true });
      expect((await svc.getPendingDocuments(TENANT_ID, ACTOR_ID) as any)[0]).toMatchObject({ case: { id: "case-1", fileNumber: "SENTETIK-1" }, clientHasCase: false });
    });

    it("eşleşmeyen müvekkil / belgenin müvekkiline bağlı olmayan dosya → null (ad ya da numara uydurulmaz)", async () => {
      const { svc } = buildStaff(
        [staffRow({ id: "doc-1", caseId: "case-other" }), staffRow({ id: "doc-2", clientId: "missing-client", caseId: "case-other" }), staffRow({ id: "doc-3", caseId: "case-missing" })],
        [{ id: CLIENT_ID, displayName: "Sentetik Müvekkil" }],
        [{ id: "case-other", fileNumber: "BASKA-1", clientId: "client-2", caseClients: [] }],
        { noCase: [CLIENT_ID, "missing-client"], authority: true },
      );
      const result: any = await svc.getPendingDocuments(TENANT_ID, ACTOR_ID);
      expect(result.map((row: any) => row.case)).toEqual([null, null, null]);
      expect(result[1].client).toBeNull();
      expect(JSON.stringify(result)).not.toContain("BASKA-1");
    });

    it("F09 R03 K11: erişilemeyen müvekkilin, görevli olunmayan dosyanın ve yetkisi olmayana dosyasız müvekkilin belgesi listelenmez", async () => {
      const rows = [staffRow({ id: "doc-1" }), staffRow({ id: "doc-2", caseId: "case-other" }), staffRow({ id: "doc-3", clientId: "client-2" }), staffRow({ id: "doc-4", clientId: "client-3" })];
      const { svc, prisma } = buildStaff(rows, [{ id: CLIENT_ID, displayName: "Sentetik Müvekkil" }], [], { access: [
        { id: CLIENT_ID, _count: { caseClients: 2 }, caseClients: [{ caseId: "case-1" }] },
        { id: "client-3", _count: { caseClients: 0 }, caseClients: [] },
      ] });
      expect((await svc.getPendingDocuments(TENANT_ID, ACTOR_ID) as any[]).map(row => row.id)).toEqual(["doc-1"]);
      // Ad okuması da yalnız görünen satırların müvekkilleri içindir.
      expect(prisma.client.findMany).toHaveBeenLastCalledWith({ where: { tenantId: TENANT_ID, id: { in: [CLIENT_ID] } }, select: LABEL_SELECT });
    });
  });

  it("getDocument() belge bulunamazsa NotFoundException fırlatır (regresyon)", async () => {
    const { svc } = buildService({ findFirstResult: null });
    await expect(svc.getDocument("missing", CLIENT_ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});
