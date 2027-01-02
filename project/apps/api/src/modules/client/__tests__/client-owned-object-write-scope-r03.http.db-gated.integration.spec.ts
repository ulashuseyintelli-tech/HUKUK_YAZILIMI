// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import * as request from "supertest";
import { ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AddressDiscoveryModule } from "../../address-discovery/address-discovery.module";
import { AuditModule } from "../../audit/audit.module";
import { ClientApprovalModule } from "../../client-approval/client-approval.module";
import { ClientIntakeLinkModule } from "../../client-intake-link/client-intake-link.module";
import { PoaModule } from "../../poa/poa.module";
import { K73_KEYS } from "../client-special-category-access";
import { ClientModule } from "../client.module";
import { proveTestIdentities } from "../../office-approval/__tests__/synthetic-tckn.fixture";
import { grantClientFinance } from "../../../../test/finance-access";

/**
 * FINAL-R03 K-EK-09 (3) — "yazma daima dosya kapsamı + işlem yetkisi ile sınırlı"; "kapsam dışı varlık keşfi varsayılan olarak kapalı".
 *
 * Kendi kimliğiyle değiştirilen müvekkil nesneleri: vekâlet, onay talebi, form bağlantısı, KVKK başvurusu, saklama kaydı,
 * bilgi talebi ve özel veri yetkisi. Ölçütler:
 *  1. Kapsam dışındaki kayıt ile var olmayan kayıt AYNI yanıtı alır (durum + gövde); hiçbir satır ve denetim izi yazılmaz.
 *  2. Dosyayı gören ama işlem yetkisi olmayan kişi 403 alır; hiçbir satır yazılmaz.
 *  3. Dosyayı gören yetkili kişi işlemi yapar.
 * Müvekkil nesne kapsamı (dosya avukatı ya da görüntüleme izinli dosya personeli) bayraksızdır; her zaman uygulanır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client owned-object write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Ids = Record<"poa" | "poaVersion" | "draft" | "sent" | "link" | "dsar" | "hold" | "releaseRequested" | "info", string>;
type Command = {
  name: string;
  notFound: string;
  call: (actor: string, ids: Ids) => request.Test;
  /** Dosyayı gören yetkili kişinin yanıtı; `null` = başarılı yol dış yan etkilidir, mevcut testlerde ölçülür. */
  allowed: number | null;
  /** Dosyayı gören ama işlem yetkisi olmayan kişinin yanıtı; `null` = işlemin ayrı yetki eşiği yok (mevcut kural). */
  denied: 403 | null;
};

describeDb("FINAL-R03 K-EK-09 — kendi kimliğiyle değiştirilen müvekkil nesneleri (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let clientId: string;

  const send = (method: "post" | "put" | "delete", actor: string, path: string, body: object = {}) =>
    request(app.getHttpServer())[method](path).set("x-test-user-id", actor).send(body);

  /** Hepsi aynı müvekkil + c4 dosyasında: c4'ü `link` (PARTNER), `deny` ve salt okuma rolündeki `viewer` görür. */
  async function seed(): Promise<Ids> {
    const own = { tenantId: w.tA, clientId };
    const inCase = { ...own, caseId: w.c.c4 };
    const poa = await db.clientPowerOfAttorney.create({
      data: { ...own, notaryName: `GIZLI-NOTER-${w.suffix}`, dateIssued: new Date("2026-03-02"), status: "ACTIVE", isActive: true, lawyers: { create: [{ lawyerId: w.lawyer.link, isPrimary: true }] } },
    });
    await db.poaCaseLink.create({ data: { ...inCase, poaId: poa.id, sourcePoaUpdatedAt: poa.updatedAt } });
    const approval = (status: "DRAFT" | "SENT") => db.clientApprovalRequest.create({ data: { ...inCase, subjectType: "OPERATION", status, requestedById: w.u.link } });
    const hold = (status: "ACTIVE" | "RELEASE_REQUESTED") =>
      db.clientLegalHold.create({
        data: {
          ...own, scopeType: "CLIENT", status, reason: "Sentetik saklama", placedByUserId: w.u.deny, placedAt: new Date(),
          ...(status === "RELEASE_REQUESTED" ? { releaseReason: "Sentetik talep", releaseRequestedByUserId: w.u.deny, releaseRequestedAt: new Date() } : {}),
        },
      });
    return {
      poa: poa.id,
      poaVersion: poa.updatedAt.toISOString(),
      draft: (await approval("DRAFT")).id,
      sent: (await approval("SENT")).id,
      link: (await db.clientIntakeLink.create({ data: { ...inCase, tokenHash: randomUUID(), createdById: w.u.link, expiresAt: new Date(Date.now() + 86_400_000) } })).id,
      dsar: (await db.clientDataSubjectRequest.create({ data: { ...own, type: "INFORMATION", channel: "WRITTEN", receivedAt: new Date(), dueAt: new Date(Date.now() + 86_400_000) } })).id,
      hold: (await hold("ACTIVE")).id,
      releaseRequested: (await hold("RELEASE_REQUESTED")).id,
      info: (await db.clientInfoRequest.create({ data: { ...inCase, emailTo: "sentetik@example.test", emailSubject: "Sentetik", emailBody: "Sentetik", status: "SENT" } })).id,
    };
  }
  const missingOf = (ids: Ids): Ids => ({ ...(Object.fromEntries(Object.keys(ids).map((key) => [key, w.missing])) as Ids), poaVersion: ids.poaVersion });

  /** Yazmanın dokunabileceği her satır ve denetim izi. */
  async function state() {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    const orderBy = { id: "asc" as const };
    return {
      poas: await db.clientPowerOfAttorney.findMany({ where, orderBy }),
      poaLawyers: await db.poaLawyer.findMany({ where, orderBy }),
      poaCases: await db.poaCaseLink.findMany({ where, orderBy }),
      approvals: await db.clientApprovalRequest.findMany({ where, orderBy, include: { events: true } }),
      links: await db.clientIntakeLink.findMany({ where, orderBy }),
      dsars: await db.clientDataSubjectRequest.findMany({ where, orderBy }),
      holds: await db.clientLegalHold.findMany({ where, orderBy }),
      infos: await db.clientInfoRequest.findMany({ where, orderBy }),
      grants: await db.clientSpecialCategoryGrantScope.findMany({ where, orderBy }),
      audits: await db.auditLog.findMany({ where, orderBy }),
    };
  }

  const POA = "Vekalet bulunamadı", APPROVAL = "Onay talebi bulunamadı", DSAR = "Başvuru bulunamadı", HOLD = "Legal hold bulunamadı", INFO = "Bilgi talebi bulunamadı";
  const COMMANDS: Command[] = [
    { name: "vekâlet güncelle", notFound: POA, allowed: 200, denied: 403, call: (a, i) => send("put", a, `/poa/${i.poa}`, { notaryName: "Yeni Noter" }) },
    { name: "vekâlet iptal", notFound: POA, allowed: 200, denied: 403, call: (a, i) => send("delete", a, `/poa/${i.poa}`) },
    { name: "vekâlete avukat ekle", notFound: POA, allowed: 201, denied: 403, call: (a, i) => send("post", a, `/poa/${i.poa}/lawyers`, { lawyerIds: [w.lawyer.resp] }) },
    { name: "vekâletten avukat çıkar", notFound: POA, allowed: 200, denied: 403, call: (a, i) => send("delete", a, `/poa/${i.poa}/lawyers/${w.lawyer.link}`) },
    {
      name: "vekâlet belgesi yükle", notFound: POA, allowed: null, denied: 403,
      call: (a, i) =>
        request(app.getHttpServer()).post(`/poa/${i.poa}/upload`).set("x-test-user-id", a)
          .attach("file", Buffer.from("%PDF-1.4 sentetik"), { filename: "sentetik.pdf", contentType: "application/pdf" }),
    },
    { name: "vekâlet belgesi sil", notFound: POA, allowed: 200, denied: 403, call: (a, i) => send("delete", a, `/poa/${i.poa}/file`) },
    { name: "vekâleti dosyaya bağla", notFound: POA, allowed: 200, denied: 403, call: (a, i) => send("put", a, `/poa/${i.poa}/cases/${w.c.c4}`, { expectedPoaUpdatedAt: i.poaVersion }) },
    { name: "vekâletin dosya bağını kaldır", notFound: POA, allowed: 200, denied: 403, call: (a, i) => send("delete", a, `/poa/${i.poa}/cases/${w.c.c4}`, { expectedPoaUpdatedAt: i.poaVersion }) },
    { name: "onay talebini gönder", notFound: APPROVAL, allowed: 201, denied: null, call: (a, i) => send("post", a, `/client-approvals/${i.draft}/send`) },
    { name: "onay kararını işle", notFound: APPROVAL, allowed: 201, denied: null, call: (a, i) => send("post", a, `/client-approvals/${i.sent}/decision`, { decision: "APPROVE" }) },
    { name: "onay talebini iptal et", notFound: APPROVAL, allowed: 201, denied: null, call: (a, i) => send("post", a, `/client-approvals/${i.draft}/cancel`) },
    { name: "onay talebinin süresini doldur", notFound: APPROVAL, allowed: 201, denied: null, call: (a, i) => send("post", a, `/client-approvals/${i.sent}/expire`) },
    { name: "form bağlantısını iptal et", notFound: "İntake linki bulunamadı", allowed: 201, denied: 403, call: (a, i) => send("post", a, `/client-intake-links/${i.link}/revoke`) },
    { name: "başvuruyu incelemeye al", notFound: DSAR, allowed: 201, denied: null, call: (a, i) => send("post", a, `/clients/data-subject-requests/${i.dsar}/start-review`) },
    { name: "başvuruyu ata", notFound: DSAR, allowed: 201, denied: 403, call: (a, i) => send("post", a, `/clients/data-subject-requests/${i.dsar}/assign`, { assignedToUserId: w.u.link }) },
    { name: "başvuruyu yanıtla", notFound: DSAR, allowed: 201, denied: 403, call: (a, i) => send("post", a, `/clients/data-subject-requests/${i.dsar}/respond`, { responseNote: "Sentetik yanıt" }) },
    { name: "saklamanın kaldırılmasını iste", notFound: HOLD, allowed: 201, denied: 403, call: (a, i) => send("post", a, `/clients/legal-holds/${i.hold}/request-release`, { releaseReason: "Sentetik gerekçe" }) },
    { name: "saklamanın kaldırılmasını onayla", notFound: HOLD, allowed: 201, denied: 403, call: (a, i) => send("post", a, `/clients/legal-holds/${i.releaseRequested}/approve-release`) },
    { name: "bilgi talebi yanıtlandı", notFound: INFO, allowed: 200, denied: null, call: (a, i) => send("put", a, `/address-discovery/client-info-request/${i.info}/respond`, { notes: "Sentetik" }) },
    { name: "bilgi talebi yanıtsız", notFound: INFO, allowed: 200, denied: null, call: (a, i) => send("put", a, `/address-discovery/client-info-request/${i.info}/no-response`) },
    { name: "bilgi talebi hatırlatması", notFound: INFO, allowed: null, denied: 403, call: (a, i) => send("post", a, `/address-discovery/client-info-request/${i.info}/reminder`) },
  ];
  const ALL = COMMANDS.map((command) => [command.name, command] as const);
  const answer = async (test: request.Test) => {
    const res = await test;
    return [res.status, res.body];
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule, PoaModule, ClientApprovalModule, ClientIntakeLinkModule, AddressDiscoveryModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "nesne-yazim");
    clientId = (await db.client.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `GIZLI-MUVEKKIL-${w.suffix}`, displayName: `GIZLI-MUVEKKIL-${w.suffix}` } })).id;
    await db.caseClient.create({ data: { caseId: w.c.c4, clientId } });
    // Soru 17-B: büro A'nın bütün aktörleri müvekkilde mali izinlidir; ölçülen ret dosya kapsamından, rolden ya da işlem yetkisinden gelir.
    for (const userId of [w.u.link, w.u.resp, w.u.nobody, w.u.admin, w.u.viewer, w.u.deny]) await grantClientFinance(db, w.tA, userId, clientId);
    // İşlem yetkisi (PARTNER kartı): c4'ü gören `link`; c4'ü görmeyen `resp`; büro B'de `v.allow`.
    await db.lawyer.updateMany({ where: { id: { in: [w.lawyer.link, w.lawyer.resp] } }, data: { lawyerRank: "PARTNER" } });
    await db.lawyer.create({ data: { tenantId: w.tB, userId: w.v.allow, name: "Av", surname: "Ortak", lawyerRank: "PARTNER", isActive: true } });
    await proveTestIdentities(db, w.tA, [w.u.link, w.u.resp, w.u.deny]); // saklamanın kaldırılması iki kanıtlı kişi ister (R06 / S34)
  });

  afterAll(async () => {
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.clientSpecialCategoryGrantScope.deleteMany({ where });
      await db.clientInfoRequest.deleteMany({ where });
      await db.clientLegalHold.deleteMany({ where });
      await db.clientDataSubjectRequest.deleteMany({ where });
      await db.clientIntakeLink.deleteMany({ where });
      await db.clientApprovalRequest.deleteMany({ where });
      await db.clientNotification.deleteMany({ where });
      await db.poaCaseLink.deleteMany({ where });
      await db.poaLawyer.deleteMany({ where });
      await db.clientPowerOfAttorney.deleteMany({ where });
      await db.caseClient.deleteMany({ where: { case: where } });
      await db.client.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  it.each(ALL)("%s: kapsam dışındaki kayıt var olmayan kayıtla aynı yanıtı alır, hiçbir satır yazılmaz", async (_name, command) => {
    const ids = await seed();
    const missing = missingOf(ids);
    const before = await state();

    const hidden = await command.call(w.u.resp, ids); // işlem yetkisi var, dosya bağı yok
    expectHiddenResponse(hidden, { statusCode: 404, message: command.notFound, error: "Not Found" }, [w.suffix, clientId, ...Object.values(ids)]);
    const outsiders: Array<[string, string]> = [
      ["ilişkisiz yetkili", w.u.resp],
      ["ilişkisiz sıradan kullanıcı", w.u.nobody],
      ["ADMIN rolü, dosya bağı yok", w.u.admin],
      ["başka büronun yetkilisi", w.v.allow],
      ["salt okuma rolü", w.u.viewer],
    ];
    for (const [who, actor] of outsiders) {
      expect([who, await answer(command.call(actor, ids))]).toEqual([who, await answer(command.call(actor, missing))]);
    }
    expect(await state()).toEqual(before);
  });

  it.each(ALL.filter(([, command]) => command.denied))("%s: dosyayı gören ama işlem yetkisi olmayan kişi 403 alır, hiçbir satır yazılmaz", async (_name, command) => {
    const ids = await seed();
    const before = await state();
    expect((await command.call(w.u.deny, ids)).status).toBe(command.denied);
    expect(await state()).toEqual(before);
  });

  it.each(ALL.filter(([, command]) => command.allowed))("%s: dosyayı gören yetkili kişi işlemi yapar", async (_name, command) => {
    const ids = await seed();
    const before = await state();
    const res = await command.call(w.u.link, ids);
    expect([res.status, res.body?.message]).toEqual([command.allowed, undefined]);
    expect(await state()).not.toEqual(before);
  });

  it("özel veri yetkisini geri alma: yönetici olmayan kişi yetkinin varlığını öğrenemez (var olan = var olmayan, 403)", async () => {
    const permission = await db.permissionGrant.create({
      data: { tenantId: w.tA, subjectUserId: w.u.link, permissionKey: K73_KEYS.READ, effect: "ALLOW", scope: "GLOBAL", validUntil: new Date(Date.now() + 86_400_000), reason: "Sentetik" },
    });
    const grant = await db.clientSpecialCategoryGrantScope.create({ data: { tenantId: w.tA, permissionGrantId: permission.id, clientId } });
    const before = await state();
    const calls: Array<(actor: string, existing: boolean) => request.Test> = [
      (actor, existing) => send("post", actor, `/client-special-category-access/grants/${existing ? grant.id : w.missing}/revoke`, { reason: "Sentetik gerekçe" }),
      (actor, existing) => send("post", actor, `/client-special-category-access/subjects/${existing ? w.u.link : w.missing}/duty-change`, { reason: "Sentetik gerekçe" }),
      (actor, existing) =>
        send("post", actor, "/client-special-category-access/grants", {
          clientId, subjectUserId: existing ? w.u.link : w.missing, operation: "READ", reason: "Sentetik gerekçe",
          validFrom: new Date().toISOString(), validUntil: new Date(Date.now() + 86_400_000).toISOString(),
        }),
    ];
    for (const call of calls) {
      for (const actor of [w.u.resp, w.u.nobody, w.u.deny, w.u.viewer, w.v.allow]) {
        const existing = await answer(call(actor, true));
        expect(existing[0]).toBe(403);
        expect(existing).toEqual(await answer(call(actor, false)));
      }
    }
    expect(await state()).toEqual(before);

    // Yönetici (personel bağlantısı olmayan ADMIN) yetkiyi geri alır; var olmayan yetkide 404 alır.
    expect((await calls[0](w.u.admin, false)).status).toBe(404);
    expect(await answer(calls[0](w.u.admin, true))).toEqual([201, { revoked: true }]);
    expect((await db.clientSpecialCategoryGrantScope.findUniqueOrThrow({ where: { id: grant.id } })).revokedByUserId).toBe(w.u.admin);
  });
});
