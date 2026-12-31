// DebtorModule grafiği `pdf-poppler`'ı yükleyebilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { buildScopeApp, CaseKey, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp, ScopeWorld } from "../../../../test/p3-scope-world";
import { bindScopeWorldClients } from "../../../../test/scope-world-finance";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { GuidedOpenObserveService } from "../../permission-diagnostics/guided-open-observe.service";
import { AddressService } from "../address.service";
import { DebtorCommunicationService } from "../communication.service";
import { DebtorModule } from "../debtor.module";

/**
 * K-EK-09 (owner 23.12.2026): borçlu tarafının YAZIM uçları dosya kapsamı ister. Gerçek HTTP + tek kullanımlık PostgreSQL.
 *  - dosya yolda → dosyanın kendisi; dosya borçlusu / üçüncü şahıs / dış dosya / çapraz dosya bildirimi → dosya SATIRDAN çözülür;
 *  - borçlu ana kaydı ve adresi → borçlunun görünen EN AZ BİR dosyası aranır; hiç dosyası olmayan borçlu büro ana kaydıdır;
 *  - gövdedeki `caseId` / `sourceCaseId` verilmişse ayrıca doğrulanır.
 * Kapsam dışı = var olmayan = AYNI 404; hiçbir satır, gözlem ya da ileti oluşmaz. SMS / e-posta ve adres doğrulama servisleri
 * casusludur: gönderim ve rastgele sonuç üretilmez, yalnız kapıdan geçip geçmediği ölçülür.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Debtor write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Verb = "post" | "put" | "delete";
/** Bir dosyanın borçlu tarafı: borçlu + iki adres + dosya borçlusu + üçüncü şahıs + dış dosya; `free` hiç dosyası olmayan, dosyayı gören aktörlerin açtığı borçlu. */
/** `noticed`: 89/1 günü kayıtlı ikinci üçüncü şahıs. */
type Side = { caseId: string; debtor: string; address: string; spare: string; cd: string; third: string; noticed: string; external: string; free: string };
/** `open`: bugün (bayrak kapalı) ilişkisiz kişinin aldığı yanıt — 403 olanlar kapsamdan bağımsız işlem yetkisi ister. */
type Op = readonly [name: string, verb: Verb, path: (s: Side) => string, body: (s: Side) => object | undefined, open: number];

describeDb("K-EK-09 — borçlu yazım uçları dosya görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)", () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const spies = {} as Record<"observe" | "sms" | "email" | "mernis" | "mersis" | "verifyAll", jest.SpyInstance>;
  const send = (actor: string, verb: Verb, path: string, body?: object) => request(app.getHttpServer())[verb](path).set("x-test-user-id", actor).send(body);
  const run = (actor: string, op: Op, s: Side) => send(actor, op[1], op[2](s), op[3](s));
  const nothing = () => undefined;

  const GROUPS: ReadonlyArray<readonly [label: string, notFound: string, ops: readonly Op[]]> = [
    ["dosya kimlikli", "Dosya bulunamadı", [
      ["not", "put", (s) => `/debtors/case/${s.caseId}/${s.cd}/note`, () => ({ text: "Sentetik not" }), 200],
      ["tebligat durumu", "put", (s) => `/debtors/case/${s.caseId}/${s.cd}/service`, () => ({ status: "RETURNED", returnedAt: "2026-12-01", directEntry: true }), 200],
      ["yeni tebligat denemesi", "post", (s) => `/debtors/case/${s.caseId}/${s.cd}/service/retry`, () => ({}), 201],
      ["dosyaya borçlu ekleme", "post", (s) => `/cases/${s.caseId}/debtors`, (s) => ({ debtorId: s.free }), 201],
      ["dosyaya toplu borçlu ekleme", "post", (s) => `/cases/${s.caseId}/debtors/bulk`, (s) => [{ debtorId: s.free }], 201],
    ]],
    ["dosya borçlusu kimlikli", "Dosya bulunamadı", [
      ["dosya borçlusu güncelleme", "put", (s) => `/case-debtors/${s.cd}`, () => ({ caseNote: "Sentetik" }), 200],
      ["dosya borçlusunu pasifleştirme", "delete", (s) => `/case-debtors/${s.cd}`, nothing, 403],
      ["seçili adres", "post", (s) => `/case-debtors/${s.cd}/active-address`, (s) => ({ addressId: s.spare }), 201],
      ["üçüncü şahıs ekleme", "post", (s) => `/case-debtors/${s.cd}/third-parties`, () => ({ type: "BANKA", name: "Sentetik Banka", address: "Sentetik" }), 201],
      ["dış dosya ekleme", "post", (s) => `/case-debtors/${s.cd}/external-cases`, () => ({ externalOffice: "Sentetik İcra", externalCaseNo: "2026/2", counterpartyName: "Sentetik", claimAmount: 10 }), 201],
    ]],
    ["üçüncü şahıs kimlikli", "Üçüncü şahıs bulunamadı", [
      ["üçüncü şahıs güncelleme", "put", (s) => `/third-parties/${s.third}`, () => ({ name: "Yeni ad" }), 200],
      ["üçüncü şahıs silme", "delete", (s) => `/third-parties/${s.third}`, nothing, 200],
      ["ihbarname kaydı", "post", (s) => `/third-parties/${s.third}/ihbarname`, () => ({ ihbarnameType: "89_1", date: "2026-12-01" }), 201],
      ["ihbarname cevabı", "post", (s) => `/third-parties/${s.noticed}/response`, () => ({ responseDate: "2026-12-02", responseContent: "Sentetik cevap" }), 201],
      ["sonraki ihbarname", "post", (s) => `/third-parties/${s.third}/send-next`, () => ({}), 201],
    ]],
    ["dış dosya kimlikli", "Dış dosya bulunamadı", [
      ["dış dosya güncelleme", "put", (s) => `/external-cases/${s.external}`, () => ({ notes: "Sentetik" }), 200],
      ["dış dosya silme", "delete", (s) => `/external-cases/${s.external}`, nothing, 200],
      ["dış dosya durumu", "post", (s) => `/external-cases/${s.external}/transition-status`, () => ({ expectedStatus: "HACIZ_TALEP", targetStatus: "CEVAP_BEKLENIYOR", externalReference: "S-1" }), 403],
      ["dış dosya kapatma", "post", (s) => `/external-cases/${s.external}/close`, () => ({ expectedStatus: "HACIZ_TALEP", closureReason: "DUPLICATE_RECORD", externalReference: "S-1" }), 403],
      ["dış dosya tahsilatı", "post", (s) => `/external-cases/${s.external}/collection`, () => ({ amount: 5, receivedAt: "2026-12-01" }), 403],
    ]],
    ["borçlu ana kaydı", "Borçlu bulunamadı", [
      ["borçlu güncelleme", "put", (s) => `/debtors/${s.debtor}`, () => ({ notes: "Sentetik" }), 200],
      ["borçlu silme", "delete", (s) => `/debtors/${s.debtor}`, nothing, 403],
      ["istihbarat", "post", (s) => `/debtors/${s.debtor}/intelligence`, () => ({ intelType: "ACTIVITY_CHECK", result: "IN_FIELD" }), 201],
      ["adres ekleme", "post", (s) => `/debtors/${s.debtor}/addresses`, () => ({ addressType: "EV", street: "Yeni Sk. 1", city: "Ankara" }), 201],
      ["adres güncelleme (borçlu yolu)", "put", (s) => `/debtors/${s.debtor}/addresses/${s.spare}`, () => ({ district: "Yeni" }), 200],
      ["adres silme (borçlu yolu)", "delete", (s) => `/debtors/${s.debtor}/addresses/${s.spare}`, nothing, 200],
      ["birincil adres", "post", (s) => `/debtors/${s.debtor}/addresses/${s.spare}/set-primary`, () => ({}), 201],
      ["toplu adres doğrulama", "post", (s) => `/debtors/${s.debtor}/addresses/verify-all`, () => ({}), 201],
      ["SMS", "post", (s) => `/debtors/${s.debtor}/communications/sms`, () => ({ content: "Sentetik ileti" }), 201],
      ["e-posta", "post", (s) => `/debtors/${s.debtor}/communications/email`, () => ({ subject: "Sentetik", content: "Sentetik ileti" }), 201],
      ["telefon görüşmesi", "post", (s) => `/debtors/${s.debtor}/communications/call`, () => ({ callNotes: "Sentetik görüşme" }), 201],
    ]],
    ["adres kimlikli", "Adres bulunamadı", [
      ["adres güncelleme", "put", (s) => `/addresses/${s.spare}`, () => ({ notes: "Sentetik" }), 200],
      ["adres silme", "delete", (s) => `/addresses/${s.spare}`, nothing, 200],
      ["risk işareti ekleme", "post", (s) => `/addresses/${s.spare}/risk-flags`, () => ({ flag: "MOVED" }), 201],
      ["risk işareti kaldırma", "delete", (s) => `/addresses/${s.spare}/risk-flags/CLOSED`, nothing, 200],
      ["TK 21/2 kaydı", "post", (s) => `/addresses/${s.spare}/tk21-2`, () => ({ muhtarDeliveryDate: "2026-12-01", doorPostingDate: "2026-12-01", noticeDate: "2026-12-02" }), 201],
      ["MERNİS doğrulama", "post", (s) => `/addresses/${s.spare}/verify/mernis`, () => ({ tckn: "10000000146" }), 201],
      ["MERSİS doğrulama", "post", (s) => `/addresses/${s.spare}/verify/mersis`, () => ({ vkn: "1234567890" }), 201],
      ["sıradaki adres", "post", (s) => `/addresses/${s.spare}/suggest-next`, (s) => ({ debtorId: s.debtor, returnReason: "MOVED" }), 201],
    ]],
  ];
  const SEES = () => [[w.u.resp, "c1"], [w.u.creator, "c3"], [w.u.link, "c4"], [w.u.staff, "c5"], [w.u.deny, "c4"], [w.u.allow, "c6"]] as Array<[string, CaseKey]>;

  let sequence = 0;
  const debtorData = (tenantId: string, label: string) =>
    ({ tenantId, type: "INDIVIDUAL", name: `BORCLU-${label}-${++sequence}-${w.suffix}`, phone: "5550000000", email: "borclu@ornek.test" }) as never;
  const addressData = (debtorId: string, street: string, extra: object = {}) =>
    ({ debtorId, street, city: "Ankara", canApply21_2: true, riskFlags: ["CLOSED"], ...extra }) as never;
  /** Yeni ve bağımsız borçlu tarafı. `rowTenant`: satırların kiracısı (uyuşmaz satır üretmek için). */
  const side = async (k: CaseKey, rowTenant: string = k === "b1" ? w.tB : w.tA): Promise<Side> => {
    const debtor = (await db.debtor.create({ data: debtorData(rowTenant, k) })).id;
    const address = (await db.debtorAddress.create({ data: addressData(debtor, `Bir Sk. ${sequence}`, { isPrimary: true }) })).id;
    const spare = (await db.debtorAddress.create({ data: addressData(debtor, `İki Sk. ${sequence}`, { type: "MERNIS", tk21_2Eligibility: "APPLICABLE" }) })).id;
    const cd = (await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor, serviceStatus: "RETURNED", selectedAddressId: address } as never })).id;
    const third = (await db.thirdParty.create({ data: { tenantId: rowTenant, caseDebtorId: cd, type: "BANKA", name: `UCUNCU-${k}-${w.suffix}`, address: "Sentetik" } as never })).id;
    // Cevap ancak ihbarname günü kayıtlı kişiye yazılır
    const noticed = (await db.thirdParty.create({ data: { tenantId: rowTenant, caseDebtorId: cd, type: "BANKA", name: `IHBARNAMELI-${k}-${w.suffix}`, address: "Sentetik", ihbarname89_1_date: new Date("2026-12-01T00:00:00.000Z") } as never })).id;
    const external = (await db.externalCase.create({ data: { tenantId: rowTenant, caseDebtorId: cd, externalOffice: "Sentetik İcra", externalCaseNo: `2026/${sequence}`, counterpartyName: `KARSI-${k}-${w.suffix}`, claimAmount: 100 } as never })).id;
    const free = (await db.debtor.create({ data: debtorData(rowTenant, "serbest") })).id;
    // R06b S25: dosyasız borçlu yalnız kaydı açana (ve yetkili yöneticiye) açıktır; açan, denetim izinden okunur.
    await db.auditLog.createMany({ data: SEES().map(([userId]) => ({ tenantId: rowTenant, action: "DEBTOR_CREATE", entityType: "DEBTOR", entityId: free, userId })) });
    return { caseId: w.c[k], debtor, address, spare, cd, third, noticed, external, free };
  };
  const missingSide = (): Side => ({ caseId: w.missing, debtor: w.missing, address: w.missing, spare: w.missing, cd: w.missing, third: w.missing, noticed: w.missing, external: w.missing, free: w.missing });
  const notice = async (s: Side, recipientUserId: string, tenantId = w.tA) =>
    (await db.debtorCrossCaseNotification.create({
      data: {
        tenantId, debtorId: s.debtor, affectedCaseId: s.caseId, affectedCaseDebtorId: s.cd, fieldGroup: "ADDRESS", severity: "CRITICAL", changeSummary: `BILDIRIM-${w.suffix}`,
        recipientUserId, recipientSource: "RESPONSIBLE_LAWYER", dedupeKey: randomUUID(), expiresAt: new Date(Date.now() + 86_400_000),
      },
    })).id;
  const footprint = async () => {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    const orderBy = { id: "asc" } as const;
    return {
      debtors: await db.debtor.findMany({ where, orderBy }),
      addresses: await db.debtorAddress.findMany({ where: { debtor: where }, orderBy }),
      links: await db.caseDebtor.findMany({ where: { debtor: where }, orderBy }),
      thirdParties: await db.thirdParty.findMany({ where, orderBy }),
      externalCases: await db.externalCase.findMany({ where, orderBy }),
      notices: await db.debtorCrossCaseNotification.findMany({ where, orderBy }),
      counts: [
        await db.serviceHistory.count({ where: { caseDebtor: { debtor: where } } }), await db.debtorCommunication.count({ where }), await db.debtorIntelligence.count({ where }),
        await db.task.count({ where }), await db.auditLog.count({ where }), await db.collection.count({ where }),
      ],
      calls: Object.values(spies).map((spy) => spy.mock.calls.length),
    };
  };
  /** Kapsamı olmayan aktörler: ilişkisiz, başka dosyada CaseLawyer (biri büro onay yetkili), DENY, canView=false, ADMIN rolü, başka büro. */
  const outsiders = () => [w.u.nobody, w.u.link, w.u.deny, w.u.noView, w.u.admin, w.v.allow];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [DebtorModule]);
    w = await createScopeWorld(db, "borcluyazim");
    // Dış dosya kaydı tahsil edilen tutarı taşır (soru 61-A); ölçülen kişiler görme iznini taşır, 404 yalnız kapsamdan gelir.
    await bindScopeWorldClients(db, w, [w.u.resp, w.u.creator, w.u.link, w.u.staff, w.u.deny, w.u.allow, w.u.nobody, w.u.noView, w.u.admin, w.v.allow]);
    // `link` büro onay yetkilidir: borçluyu pasifleştirme / silme yetkisi VAR, C6 ile ilişkisi YOK → kapsam ölçümü işlem yetkisine gizlenmez.
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { canApproveOfficeActions: true } });
    const service = <T>(type: new (...args: never[]) => T) => app.get(type as never, { strict: false }) as T & object;
    spies.observe = jest.spyOn(service(GuidedOpenObserveService), "observe");
    spies.sms = jest.spyOn(service(DebtorCommunicationService), "sendSms").mockResolvedValue({ status: "SENT" } as never);
    spies.email = jest.spyOn(service(DebtorCommunicationService), "sendEmail").mockResolvedValue({ status: "SENT" } as never);
    spies.mernis = jest.spyOn(service(AddressService), "verifyViaMernis").mockResolvedValue({ verified: false } as never);
    spies.mersis = jest.spyOn(service(AddressService), "verifyViaMersis").mockResolvedValue({ verified: false } as never);
    spies.verifyAll = jest.spyOn(service(AddressService), "verifyAllAddresses").mockResolvedValue({ results: [] } as never);
  });

  afterAll(async () => {
    flag.restore();
    jest.restoreAllMocks();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      const ofDebtor = { debtor: where };
      for (const remove of [
        () => db.debtorCrossCaseNotification.deleteMany({ where }), () => db.task.deleteMany({ where }), () => db.debtorIntelligence.deleteMany({ where }),
        () => db.debtorCommunication.deleteMany({ where }), () => db.externalCase.deleteMany({ where }), () => db.thirdParty.deleteMany({ where }),
        () => db.serviceHistory.deleteMany({ where: { caseDebtor: ofDebtor } }), () => db.caseDebtor.deleteMany({ where: ofDebtor }),
        () => db.debtorAddress.deleteMany({ where: ofDebtor }), () => db.debtor.deleteMany({ where }),
      ]) await remove().catch(() => undefined);
    });
    await db?.$disconnect();
  });

  it("bayrak KAPALI (varsayılan): ilişkisiz kişi C6'nın borçlu tarafına yazar; yalnız işlem yetkisi isteyen uçlar 403 verir", async () => {
    flag.off();
    for (const [label, , ops] of GROUPS) for (const op of ops) expect([label, op[0], (await run(w.u.nobody, op, await side("c6"))).status]).toEqual([label, op[0], op[4]]);
    // Büro onay yetkilisi, hiç ilişkisi olmayan dosyanın borçlusunu bugün pasifleştirir.
    const s = await side("c6");
    expect((await send(w.u.link, "delete", `/case-debtors/${s.cd}`)).body.lifecycleStatus).toBe("PASSIVE");
    // Olmayan bildirim bugün: "gördüm" sessiz false, görev açma 404.
    expect((await http.post(w.u.nobody, `/debtors/cross-case-notifications/${w.missing}/acknowledge`)).body).toEqual({ acknowledged: false });
    expect((await http.post(w.u.nobody, `/debtors/cross-case-notifications/${w.missing}/create-task`)).body.message).toBe("Bildirim bulunamadı");
    // Alıcı, artık göremediği dosyanın bildirimini okur, görür ve görev açar.
    const own = await notice(s, w.u.nobody);
    expect((await http.get(w.u.nobody, "/debtors/cross-case-notifications")).body.map((row: { id: string }) => row.id)).toEqual([own]);
    expect((await http.post(w.u.nobody, `/debtors/cross-case-notifications/${own}/create-task`)).body.debtorId).toBe(s.debtor);
    expect((await http.post(w.u.nobody, `/debtors/cross-case-notifications/${own}/acknowledge`)).body).toEqual({ acknowledged: true });
  });

  describe("bayrak AÇIK — yazım dosya kapsamı ister", () => {
    beforeAll(() => flag.on());

    it.each(GROUPS.map(([label, notFound, ops]) => [label, notFound, ops] as const))(
      "%s uçlar: görünmeyen dosya = başka büro = uyuşmaz satır = olmayan kayıt = aynı 404 (%s); hiçbir satır, gözlem ve ileti oluşmaz",
      async (_label, notFound, ops) => {
        const [hidden, foreign, mismatch] = [await side("c6"), await side("b1"), await side("b1", w.tA)]; // uyuşmaz: satırlar büro A'da, dosya büro B'de
        const targets: Array<[string, Side]> = outsiders().map((actor) => [actor, hidden]);
        targets.push([w.u.link, foreign], [w.u.allow, foreign], [w.u.link, mismatch], [w.u.allow, mismatch], [w.u.allow, missingSide()]);
        const before = await footprint();
        for (const [actor, target] of targets) {
          for (const op of ops) {
            const ids = [w.fileNo("c6"), w.fileNo("b1"), w.c.c6, w.c.b1, "BORCLU-", "UCUNCU-", "KARSI-"];
            expectHiddenResponse(await run(actor, op, target), { statusCode: 404, message: notFound, error: "Not Found" }, ids);
          }
        }
        expect(await footprint()).toEqual(before);
      },
    );

    it("dosyayı gören aynı uçları bugünkü gibi kullanır (Dosya Sorumlusu / oluşturan / CaseLawyer / CaseStaff / DENY + ilişki / büro geneli izin); başka dosyanın satırı değişmez", async () => {
      const bystander = await side("c6");
      const rowsOf = async () => [await db.debtor.findUnique({ where: { id: bystander.debtor }, include: { debtorAddresses: true, caseDebtors: { include: { thirdParties: true, externalCases: true } } } })];
      const before = await rowsOf();
      for (const [actor, k] of SEES()) {
        for (const [, , ops] of GROUPS) {
          for (const op of ops) {
            flag.off();
            const today = (await run(actor, op, await side(k))).status;
            flag.on();
            const scoped = (await run(actor, op, await side(k))).status;
            expect([k, op[0], scoped]).toEqual([k, op[0], today]);
            // İşlem yetkisi kapsamdan bağımsız sürer: yetki istemeyen uç yazar, yetki isteyen uç bugünkü yanıtını verir.
            expect([k, op[0], op[4] === 403 ? scoped !== 404 : scoped]).toEqual([k, op[0], op[4] === 403 ? true : op[4]]);
          }
        }
      }
      expect(await rowsOf()).toEqual(before);
      const own = await side("c4"); // büro onay yetkilisi + CaseLawyer: yetki isteyen uçlar da kapıdan geçer
      expect((await send(w.u.link, "delete", `/case-debtors/${own.cd}`)).body.lifecycleStatus).toBe("PASSIVE");
      expect((await run(w.u.link, GROUPS[3][2][2], await side("c4"))).body.status).toBe("TRANSITIONED");
      expect((await send(w.u.link, "delete", `/debtors/${own.debtor}`)).body.message).toContain("Dosya bağlantısı veya tarihçe varken borçlu silinemez");
    });

    it("borçlu ana kaydı: görünen EN AZ BİR dosya yeter; dosyasız borçlu yalnız kaydı açana açıktır; görünmeyen borçlu numarasıyla da bağlanmaz", async () => {
      const [shared, hidden, visible] = [await side("c6"), await side("c6"), await side("c4")];
      await db.caseDebtor.create({ data: { caseId: w.c.c4, debtorId: shared.debtor } as never }); // C4 (görünen) + C6 (görünmeyen)
      const note = (actor: string, id: string) => send(actor, "put", `/debtors/${id}`, { notes: `not-${actor}` });
      expect((await note(w.u.link, shared.debtor)).status).toBe(200);
      expect((await send(w.u.link, "put", `/addresses/${shared.spare}`, { notes: "ortak" })).status).toBe(200);
      expect((await note(w.u.staff, shared.debtor)).status).toBe(404); // yalnız C5'i görür
      expect((await note(w.u.nobody, hidden.free)).body.message).toBe("Borçlu bulunamadı"); // R06b S25: başkasının açtığı dosyasız borçlu
      expect((await note(w.u.link, hidden.free)).status).toBe(200); // sihirbaz borçluyu dosyadan önce açar ve düzeltir
      const opened = await http.post(w.u.nobody, "/debtors", { type: "COMPANY", companyName: `Yeni Borçlu ${w.suffix}` });
      expect([opened.status, (await note(w.u.nobody, opened.body.id)).status]).toEqual([201, 200]);
      expect((await http.post(w.u.nobody, "/debtors/check-duplicate", { type: "COMPANY", vkn: "1234567890" })).status).toBe(201);
      // Yalnız görünmeyen dosyanın borçlusu: kart kapalı; aktör onu id'si ve kimlik numarasıyla da KENDİ dosyasına ekleyemez (R06b S25).
      expect((await note(w.u.link, hidden.debtor)).body.message).toBe("Borçlu bulunamadı");
      const bind = (extra: object) => http.post(w.u.link, `/cases/${visible.caseId}/debtors`, { debtorId: hidden.debtor, ...extra });
      expect((await bind({})).body.message).toBe("Borçlu bulunamadı");
      const { identityNo } = await db.debtor.update({ where: { id: hidden.debtor }, data: { identityNo: "SENTETIK-KIMLIK-1" } });
      expect((await bind({ identityNo })).body.message).toBe("Borçlu bulunamadı");
      expect((await note(w.u.link, hidden.debtor)).status).toBe(404);
    });

    it("gövdedeki dosya kimliği ayrıca doğrulanır: görünmeyen / başka büro / olmayan / bozuk kimlik 404 ve satır yok; görünen dosya geçer", async () => {
      const own = await side("c4");
      const ops: Array<[Verb, string, string, object]> = [
        ["post", `/debtors/${own.debtor}/intelligence`, "caseId", { intelType: "ACTIVITY_CHECK", result: "IN_FIELD" }],
        ["post", `/debtors/${own.debtor}/communications/sms`, "caseId", { content: "Sentetik" }],
        ["post", `/debtors/${own.debtor}/communications/email`, "caseId", { subject: "Sentetik", content: "Sentetik" }],
        ["post", `/debtors/${own.debtor}/communications/call`, "caseId", { callNotes: "Sentetik" }],
        ["put", `/debtors/${own.debtor}`, "sourceCaseId", { notes: "Sentetik" }],
        ["post", `/debtors/${own.debtor}/addresses`, "sourceCaseId", { addressType: "EV", street: "Üç Sk. 3", city: "Ankara" }],
        ["put", `/debtors/${own.debtor}/addresses/${own.spare}`, "sourceCaseId", { district: "Sentetik" }],
        ["put", `/addresses/${own.spare}`, "sourceCaseId", { notes: "Sentetik" }],
      ];
      const before = await footprint();
      for (const [verb, path, field, body] of ops) {
        for (const caseId of [w.c.c6, w.c.b1, w.missing, { not: "" }, [w.c.c4]]) {
          expectHiddenResponse(await send(w.u.link, verb, path, { ...body, [field]: caseId }), { statusCode: 404, message: "Dosya bulunamadı", error: "Not Found" }, [w.c.c6, w.c.b1]);
        }
      }
      expect(await footprint()).toEqual(before);
      for (const [verb, path, field, body] of ops) expect([path, (await send(w.u.link, verb, path, { ...body, [field]: w.c.c4 })).status]).toEqual([path, verb === "put" ? 200 : 201]);
      expect(await db.debtorCommunication.findMany({ where: { debtorId: own.debtor }, select: { caseId: true } })).toEqual([{ caseId: w.c.c4 }]);
    });

    it("adres güncellemesi satırı başka borçluya taşıyamaz: gövdedeki borçlu / ilişki alanları yazılmaz", async () => {
      const [own, hidden, foreign] = [await side("c4"), await side("c6"), await side("b1")];
      for (const body of [{ debtorId: hidden.debtor }, { debtorId: foreign.debtor }, { debtor: { connect: { id: hidden.debtor } } }, { debtor: { update: { notes: "sizinti" } } }]) {
        const res = await send(w.u.link, "put", `/addresses/${own.spare}`, { notes: "Sentetik", ...body });
        expect([res.status, (await db.debtorAddress.findUniqueOrThrow({ where: { id: own.spare }, select: { debtorId: true, debtor: { select: { notes: true } } } }))]).toEqual([200, { debtorId: own.debtor, debtor: { notes: null } }]);
      }
      for (const s of [hidden, foreign]) expect(await db.debtorAddress.count({ where: { debtorId: s.debtor } })).toBe(2);
    });

    it("çapraz dosya bildirimi: alıcı göremediği dosyanın bildirimini listede görmez, işaretleyemez ve görev açamaz (= olmayan bildirim)", async () => {
      const NOT_FOUND = { statusCode: 404, message: "Bildirim bulunamadı", error: "Not Found" };
      const list = async (actor: string): Promise<Array<{ id: string; affectedCaseId: string }>> => (await http.get(actor, "/debtors/cross-case-notifications")).body;
      const [hidden, visible, mismatch] = [await side("c6"), await side("c4"), await side("b1", w.tA)];
      for (const actor of [w.u.link, w.u.deny]) {
        const [closed, open, broken] = [await notice(hidden, actor), await notice(visible, actor), await notice(mismatch, actor)];
        const before = await footprint();
        for (const id of [closed, broken, w.missing]) for (const step of ["acknowledge", "create-task"]) expectHiddenResponse(await http.post(actor, `/debtors/cross-case-notifications/${id}/${step}`), NOT_FOUND, [w.c.c6, w.c.b1, "BILDIRIM-"]);
        expect(await footprint()).toEqual(before);
        const listed = await list(actor); // önceki testlerin gerçek bildirimleri de listede olabilir: hepsi görünen dosyadan
        expect([listed.filter((row) => [closed, open, broken].includes(row.id)).map((row) => row.id), [...new Set(listed.map((row) => row.affectedCaseId))]]).toEqual([[open], [w.c.c4]]);
        expect((await http.post(actor, `/debtors/cross-case-notifications/${open}/create-task`)).body).toMatchObject({ debtorId: visible.debtor, assigneeId: actor });
        expect((await http.post(actor, `/debtors/cross-case-notifications/${open}/acknowledge`)).body).toEqual({ acknowledged: true });
        // Görünen dosyada BAŞKASININ bildirimi: bugünkü alıcı kuralı sürer.
        const other = await notice(visible, w.u.resp);
        expect((await http.post(actor, `/debtors/cross-case-notifications/${other}/acknowledge`)).body).toEqual({ acknowledged: false });
        expect((await http.post(actor, `/debtors/cross-case-notifications/${other}/create-task`)).status).toBe(404);
      }
    });

    it("VIEWER yazma reddi kapsamdan ÖNCE: ilişkili dosyada, kapsam dışında ve olmayan kimlikte aynı 403", async () => {
      const targets = [await side("c4"), await side("c6"), missingSide()];
      const before = await footprint();
      for (const target of targets) for (const [, , ops] of GROUPS) for (const op of ops) expect([op[0], (await run(w.u.viewer, op, target)).body.code]).toEqual([op[0], "VIEWER_WRITE_DENIED"]);
      for (const step of ["acknowledge", "create-task"]) expect((await http.post(w.u.viewer, `/debtors/cross-case-notifications/${w.missing}/${step}`)).body.code).toBe("VIEWER_WRITE_DENIED");
      expect(await footprint()).toEqual(before);
    });
  });
});
