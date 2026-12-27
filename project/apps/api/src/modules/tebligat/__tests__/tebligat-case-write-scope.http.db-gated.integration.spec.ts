// TebligatModule grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import {
  A_CASE_KEYS,
  buildScopeApp,
  CASE_NOT_FOUND,
  CaseKey,
  createScopeWorld,
  expectHiddenResponse,
  scopeFlag,
  scopeHttp,
  ScopeWorld,
} from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { TebligatModule } from "../tebligat.module";
import { UetsService } from "../uets.service";

/**
 * K-EK-09 (owner 23.12.2026): "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı" — tebligat YAZIM uçları. Gerçek HTTP
 * (TebligatModule + ValidationPipe) + tek kullanımlık PostgreSQL; JWT yerine DB kimliği.
 *
 *  - `POST /tebligat` → dosya gövdeden; `PUT :id` ve altı `POST :id/...` ucu → dosya SUNUCUDAKİ tebligat satırından çözülür.
 *  - Kapsam dışı = var olmayan = AYNI 404 gövdesi; hiçbir satır yazılmaz, elektronik gönderim hiç çağrılmaz.
 *  - PTT / elektronik sonuç borçlunun dosya kaydına (CaseDebtor.serviceStatus) da yazar: tebligatın dosyası görünür ama borçlu
 *    satırı görünmeyen bir dosyaya aitse yazım yine kapalıdır (iki alan arasında DB kısıtı yok).
 *  - VIEWER yazma reddi (403) kapsamdan ÖNCE ve ayrıca korunur. Bayrak kapalı: bugünkü davranış aynen.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Tebligat case write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

const TEBLIGAT_NOT_FOUND = { statusCode: 404, message: "Tebligat bulunamadı", error: "Not Found" } as const;

describeDb("K-EK-09 — tebligat yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const put = (actor: string, path: string, body: object) => request(app.getHttpServer()).put(path).set("x-test-user-id", actor).send(body);
  const cd = {} as Record<CaseKey, string>;
  let uets: { send: jest.SpyInstance; kep: jest.SpyInstance; status: jest.SpyInstance };
  let seq = 0;

  /** Her deneme kendi satırıyla koşar (önceki denemenin yazdığı durum sonucu etkilemez). */
  const tebligat = async (caseKey: CaseKey, over: Record<string, unknown> = {}) => {
    seq += 1;
    return (
      await db.tebligat.create({
        data: {
          tenantId: caseKey === "b1" ? w.tB : w.tA,
          caseId: w.c[caseKey],
          caseDebtorId: cd[caseKey],
          tebligatType: "ODEME_EMRI",
          addressType: "BILINEN",
          addressText: `ADR-${caseKey}-${w.suffix}-${seq}`,
          recipientName: `ALICI-${caseKey}-${w.suffix}`,
          channel: "PTT",
          ...over,
        } as never,
      })
    ).id;
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [TebligatModule]);
    w = await createScopeWorld(db, "tebyaz");
    for (const k of [...A_CASE_KEYS, "b1"] as CaseKey[]) {
      const tenantId = k === "b1" ? w.tB : w.tA;
      const debtor = await db.debtor.create({ data: { tenantId, type: "INDIVIDUAL", name: `Borclu-${k}-${w.suffix}` } as never });
      cd[k] = (await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor.id } as never })).id;
    }
    const service = app.get(UetsService, { strict: false });
    uets = {
      send: jest.spyOn(service, "sendViaUets").mockResolvedValue({ success: true, uetsNo: "SENTETIK-UETS" } as never),
      kep: jest.spyOn(service, "sendViaKep").mockResolvedValue({ success: true, kepNo: "SENTETIK-KEP" } as never),
      status: jest.spyOn(service, "checkDeliveryStatus").mockResolvedValue({ uetsNo: "SENTETIK", status: "TESLIM_EDILDI", deliveredAt: "2026-12-01T00:00:00.000Z" } as never),
    };
  });

  beforeEach(() => {
    for (const spy of Object.values(uets)) spy.mockClear();
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.serviceHistory.deleteMany({ where: { caseDebtor: { case: { tenantId } } } }).catch(() => undefined);
        await db.tebligat.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.caseDebtor.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
        await db.debtor.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await db?.$disconnect();
  });

  type Write = { name: string; seed?: Record<string, unknown>; call: (actor: string, id: string) => request.Test };
  /** Kendi kimliğiyle yazan sekiz uç; `seed`: işlemin geçerli olması için satırın başlangıç hâli. */
  const WRITES: Write[] = [
    { name: "PUT :id", call: (a, id) => put(a, `/tebligat/${id}`, { notes: "degisti" }) },
    { name: "POST :id/send", call: (a, id) => http.post(a, `/tebligat/${id}/send`, { barcodeNo: "SENTETIK-1" }) },
    { name: "POST :id/ptt-result", call: (a, id) => http.post(a, `/tebligat/${id}/ptt-result`, { pttResult: "TESLIM_EDILDI", pttResultDate: "2026-12-01" }) },
    { name: "POST :id/service-date", seed: { channel: "ILANEN" }, call: (a, id) => http.post(a, `/tebligat/${id}/service-date`, { ilanDate: "2026-12-01" }) }, // elektronikte ayrıca görevli avukat aranır
    { name: "POST :id/electronic-result", seed: { channel: "UETS", barcodeNo: "SENTETIK-2" }, call: (a, id) => http.post(a, `/tebligat/${id}/electronic-result`) },
    {
      name: "POST :id/create-mernis",
      seed: { nextAction: "MERNIS_TEBLIGAT", pttResult: "ADRESTE_BULUNAMADI" },
      call: (a, id) => http.post(a, `/tebligat/${id}/create-mernis`, { mernisAddress: "SENTETIK MERNIS" }),
    },
    { name: "POST :id/send-uets", call: (a, id) => http.post(a, `/tebligat/${id}/send-uets`, { subject: "s", content: "c" }) },
    { name: "POST :id/send-kep", call: (a, id) => http.post(a, `/tebligat/${id}/send-kep`, { subject: "s", content: "c" }) },
  ];
  const byName = (name: string) => WRITES.find((x) => x.name === name)!;
  const ROUTE_NAMES = WRITES.map((x) => [x.name] as const);

  const createBody = (caseId: string, over: object = {}) => ({
    caseId,
    tebligatType: "ODEME_EMRI",
    addressType: "BILINEN",
    addressText: "SENTETIK ADRES",
    recipientName: "SENTETIK ALICI",
    channel: "PTT",
    ...over,
  });

  /** Dosyanın yazımdan etkilenebilecek bütün izleri (tebligat, borçlu durumu, geçmiş, tebliğ kaydı, olay kutusu). */
  const footprint = async (caseKey: CaseKey) => ({
    tebligat: await db.tebligat.findMany({ where: { caseId: w.c[caseKey] }, orderBy: { id: "asc" } }),
    debtor: await db.caseDebtor.findMany({ where: { caseId: w.c[caseKey] }, orderBy: { id: "asc" } }),
    history: await db.serviceHistory.count({ where: { caseDebtor: { caseId: w.c[caseKey] } } }),
    occurrences: await db.serviceOccurrence.count({ where: { sourceTebligat: { caseId: w.c[caseKey] } } as never }),
  });

  describe("bayrak KAPALI (varsayılan) — bugünkü davranış (karakterizasyon)", () => {
    beforeAll(() => flag.off());

    it.each(ROUTE_NAMES)("%s: ilişkisiz kişi C6 tebligatına yazar (kapı yok)", async (name) => {
      const route = byName(name);
      const id = await tebligat("c6", route.seed);
      const res = await route.call(w.u.nobody, id);
      expect([name, res.status < 300]).toEqual([name, true]);
    });

    it("POST /tebligat: ilişkisiz kişi C6'da tebligat oluşturur; olmayan dosya 404", async () => {
      expect((await http.post(w.u.nobody, "/tebligat", createBody(w.c.c6))).status).toBe(201);
      const missing = await http.post(w.u.nobody, "/tebligat", createBody(w.missing));
      expect([missing.status, missing.body]).toEqual([404, CASE_NOT_FOUND]);
    });
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it.each(ROUTE_NAMES)("%s: kapsam dışı tebligat var olmayanla aynı 404'ü alır; satır / borçlu durumu / geçmiş değişmez, gönderim çağrılmaz", async (name) => {
      const route = byName(name);
      const id = await tebligat("c6", route.seed);
      const before = await footprint("c6");
      for (const actor of [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin]) {
        expectHiddenResponse(await route.call(actor, id), TEBLIGAT_NOT_FOUND, [w.fileNo("c6"), w.c.c6, `ALICI-c6-${w.suffix}`]);
      }
      const missing = await route.call(w.u.allow, w.missing);
      expect([missing.status, missing.body]).toEqual([404, TEBLIGAT_NOT_FOUND]);
      expect(await footprint("c6")).toEqual(before);
      for (const spy of Object.values(uets)) expect(spy).not.toHaveBeenCalled();
    });

    it.each(ROUTE_NAMES)("%s: dosyayı gören herkes yazar (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin)", async (name) => {
      const route = byName(name);
      for (const [actor, k] of [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>) {
        const res = await route.call(actor, await tebligat(k, route.seed));
        expect([name, k, res.status < 300]).toEqual([name, k, true]);
      }
    });

    it("POST /tebligat: kapsam dışı dosya = olmayan dosya = aynı 404; satır oluşmaz; görünür dosyada 201", async () => {
      const before = await footprint("c6");
      expectHiddenResponse(await http.post(w.u.link, "/tebligat", createBody(w.c.c6)), CASE_NOT_FOUND, [w.fileNo("c6"), w.c.c6]);
      expect((await http.post(w.u.link, "/tebligat", createBody(w.missing))).body).toEqual(CASE_NOT_FOUND);
      expect(await footprint("c6")).toEqual(before);
      const own = await http.post(w.u.link, "/tebligat", createBody(w.c.c4, { caseDebtorId: cd.c4 }));
      expect([own.status, own.body.caseId]).toEqual([201, w.c.c4]);
    });

    it("POST /tebligat: görünür dosyaya kapsam dışı dosyanın borçlusu bağlanamaz (mevcut 400); satır oluşmaz", async () => {
      const before = await db.tebligat.count({ where: { tenantId: w.tA } });
      const res = await http.post(w.u.link, "/tebligat", createBody(w.c.c4, { caseDebtorId: cd.c6 }));
      expect([res.status, res.body.message]).toEqual([400, "Tebligat borçlu bağlantısı geçersiz"]);
      expect(await db.tebligat.count({ where: { tenantId: w.tA } })).toBe(before);
    });

    it.each([["POST :id/ptt-result"], ["POST :id/service-date"], ["POST :id/electronic-result"]])(
      "%s: tebligat görünür dosyada ama borçlu satırı kapsam dışı dosyada → aynı 404; kapsam dışı borçlunun tebligat durumu değişmez",
      async (name) => {
        const route = byName(name);
        const id = await tebligat("c4", { ...route.seed, caseDebtorId: cd.c5 }); // dosya C4, borçlu C5
        const before = await footprint("c5");
        const own = await db.tebligat.findUnique({ where: { id } });
        expectHiddenResponse(await route.call(w.u.link, id), TEBLIGAT_NOT_FOUND, [w.c.c5, w.fileNo("c5")]);
        expect(await footprint("c5")).toEqual(before);
        expect(await db.tebligat.findUnique({ where: { id } })).toEqual(own);
      },
    );

    it("iki büro: büro B'nin büro geneli yetkilisi büro A tebligatına yazamaz; kendi tebligatına yazar", async () => {
      for (const route of WRITES) {
        const before = await footprint("c4");
        expectHiddenResponse(await route.call(w.v.allow, (before.tebligat[0] as { id: string }).id), TEBLIGAT_NOT_FOUND, [w.c.c4]);
        expect(await footprint("c4")).toEqual(before);
      }
      expectHiddenResponse(await http.post(w.v.allow, "/tebligat", createBody(w.c.c4)), CASE_NOT_FOUND, [w.c.c4]);
      expect((await put(w.v.allow, `/tebligat/${await tebligat("b1")}`, { notes: "b" })).status).toBe(200);
    });

    it("ilişki–dosya uyuşmazlığı: büro A kartının büro B dosyasındaki CaseLawyer satırı yazma yetkisi üretmez", async () => {
      const id = await tebligat("b1");
      const before = await footprint("b1");
      for (const route of WRITES) expectHiddenResponse(await route.call(w.u.link, id), TEBLIGAT_NOT_FOUND, [w.c.b1]);
      expect(await footprint("b1")).toEqual(before);
    });

    it("işlem yetkisi ayrıca korunur: VIEWER ilişkili olduğu dosyada da yazamaz (403); kapsam dışında da 403 (varlık sızmaz)", async () => {
      const before = await footprint("c4");
      const inScope = (before.tebligat[0] as { id: string }).id;
      for (const route of WRITES) {
        for (const id of [inScope, w.missing]) {
          const res = await route.call(w.u.viewer, id);
          expect([route.name, res.status, res.body.code]).toEqual([route.name, 403, "VIEWER_WRITE_DENIED"]);
        }
      }
      const create = await http.post(w.u.viewer, "/tebligat", createBody(w.c.c4));
      expect([create.status, create.body.code]).toEqual([403, "VIEWER_WRITE_DENIED"]);
      expect(await footprint("c4")).toEqual(before);
    });
  });
});
