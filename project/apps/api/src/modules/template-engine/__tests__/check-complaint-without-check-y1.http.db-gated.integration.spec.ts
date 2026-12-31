import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { RelatedLawsuitsModule } from "../../related-lawsuits/related-lawsuits.module";
import { TemplateEngineModule } from "../template-engine.module";

/**
 * FINAL-R03 Y-1 — karşılıksız çek şikâyet dilekçesi, dilekçeye konu çeki olmayan dosyada sunucu hatası (500) değil nedenini söyleyen
 * 400 verir. Aynı üretimi kullanan yedi uç birlikte ölçülür; reddedilen indirme uçları dosya başlığı göndermez.
 * Hangi evrakın dilekçeye konu olduğu (dosyanın İLK kıymetli evrakı) DEĞİŞMEDİ; yalnız yanıt düzeltildi.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Check complaint Y-1 requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb("Y-1 — çeksiz dosyada karşılıksız çek dilekçesi (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(120_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const serial = (k: string) => `CEK-${k}-${w.suffix}`;

  const NO_CHECK = { statusCode: 400, message: "Bu dosyada çek bilgisi bulunamadı", error: "Bad Request" };
  const CHECK_NOT_USABLE = {
    statusCode: 400,
    message: "Dosyada çek kaydı var; ancak bu dilekçe yalnız ilk kıymetli evrakı çek olan kambiyo dosyasında otomatik hazırlanır",
    error: "Bad Request",
  };
  /** Dilekçenin zorunlu bilgisi: dayanağı yazılı ibraz günü ve "karşılıksızdır işlemi" (eksiğin reddi: belge-taraf-ve-metin-r06i). */
  const KARSILIKSIZ = { isBounced: true, bounceDate: new Date("2026-01-05T00:00:00.000Z"), presentmentDate: new Date("2026-01-05T00:00:00.000Z"), presentmentDateSource: "Sentetik banka şerhi" };
  const ROUTES = [
    "/related-lawsuits/generate/karsiliksiz-cek/:id",
    "/related-lawsuits/generate/karsiliksiz-cek/:id/preview",
    "/related-lawsuits/generate/karsiliksiz-cek/:id/word",
    "/template-engine/karsiliksiz-cek/case/:id",
    "/template-engine/karsiliksiz-cek/case/:id/preview",
    "/template-engine/karsiliksiz-cek/case/:id/word",
    "/template-engine/karsiliksiz-cek/case/:id/download",
  ];

  beforeAll(async () => {
    flag.off();
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [RelatedLawsuitsModule, TemplateEngineModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "y1");
    const ids = [w.c.c1, w.c.c3, w.c.c4, w.c.c5];
    await db.case.updateMany({ where: { id: { in: ids } }, data: { type: "CHECK" } });
    for (const caseId of [...ids, w.c.c6]) {
      const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "COMPANY", name: `BORCLU-${w.suffix}` } as never });
      await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id, role: "KESIDECI" } as never });
    }
    const instrument = (caseId: string, instrumentType: string, serialNo: string, minute: number) =>
      db.caseInstrument.create({
        data: { tenantId: w.tA, caseId, instrumentType, serialNo, amount: 100, currency: "TRY", bankName: "Sentetik Banka", issueDate: new Date("2026-01-01T00:00:00.000Z"), ...(instrumentType === "CEK" ? KARSILIKSIZ : {}), createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)) } as never,
      });
    await instrument(w.c.c1, "CEK", serial("c1"), 0); // çekli dosya
    await instrument(w.c.c3, "SENET", "SENET-1", 0); // yalnız senet
    // c4: kambiyo dosyası, hiç kıymetli evrak yok
    await instrument(w.c.c5, "SENET", "SENET-2", 0); // önce senet, sonra çek
    await instrument(w.c.c5, "CEK", serial("c5"), 1);
    await instrument(w.c.c6, "CEK", serial("c6"), 0); // kambiyo olmayan dosyada çek kaydı
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      await db.caseInstrument.deleteMany({ where: { tenantId: { in: tenants } } });
      await db.caseDebtor.deleteMany({ where: { case: { tenantId: { in: tenants } } } });
      await db.debtor.deleteMany({ where: { tenantId: { in: tenants } } });
    });
    await db?.$disconnect();
  });

  it.each(ROUTES)("%s: çek yoksa ya da dilekçeye konu değilse nedeni söyleyen 400", async (route) => {
    for (const [caseId, body] of [
      [w.c.c4, NO_CHECK],
      [w.c.c3, NO_CHECK],
      [w.c.c5, CHECK_NOT_USABLE],
      [w.c.c6, CHECK_NOT_USABLE],
    ] as const) {
      const res = await http.get(w.u.nobody, route.replace(":id", caseId));
      expect([res.status, res.body]).toEqual([400, body]);
      expect(res.headers["content-disposition"]).toBeUndefined();
    }
  });

  it.each(ROUTES)("%s: bilgisi tam çekli dosyada dilekçe üretilir (200)", async (route) => {
    expect((await http.get(w.u.nobody, route.replace(":id", w.c.c1))).status).toBe(200);
  });

  it("başka büronun dosyası çek durumunu söylemez: 404", async () => {
    for (const route of ROUTES) {
      const res = await http.get(w.u.nobody, route.replace(":id", w.c.b1));
      expect([route, res.status]).toEqual([route, 404]);
    }
  });
});
