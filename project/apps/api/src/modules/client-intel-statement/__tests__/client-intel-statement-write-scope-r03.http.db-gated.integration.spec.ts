// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock("pdf-poppler", () => ({
  convert: async () => {
    throw new Error("pdf-poppler is stubbed in unit tests");
  },
}));

import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import * as request from "supertest";
import { CaseKey, ScopeWorld, buildScopeApp, createScopeWorld, expectHiddenResponse, scopeFlag, scopeHttp } from "../../../../test/p3-scope-world";
import { resolveTestDatabaseUrl } from "../../../../test/test-db-env";
import { AuditModule } from "../../audit/audit.module";
import { ClientIntelStatementModule } from "../client-intel-statement.module";

/**
 * FINAL-R03 K-EK-09 (3) — müvekkil istihbarat beyanında yazma, okuma ile aynı dosya görünüm kapsamındadır.
 *
 * Ölçütler: (1) kapsam ayarı açıkken işlem yetkisi olan ama dosyayı görmeyen kişi 404 alır, hiçbir satır yazılmaz;
 * (2) kapsam dışı = var olmayan = başka büronun kaydı (aynı yanıt); (3) dosyayı gören yetkili kişi işlemi yapar;
 * (4) dosyayı gören ama işlem yetkisi olmayan kişi durum değiştiremez (403); (5) ayar kapalıyken davranış değişmez.
 * Yeni beyan girişinin ayrı bir işlem yetkisi yoktur (mevcut owner kararı I1A); bu dilim yetki eklemez.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün veri sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error("Client intel statement write scope requires TEST_DATABASE_URL in CI.");
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Target = { caseId: string; id: string };
type Command = { name: string; notFound: string; needsAuthority: boolean; call: (actor: string, target: Target) => request.Test };

describeDb("FINAL-R03 K-EK-09 — istihbarat beyanı yazma kapsamı (gerçek HTTP + PostgreSQL)", () => {
  jest.setTimeout(240_000);
  const flag = scopeFlag();
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const http = scopeHttp(() => app);
  const debtor = {} as Record<string, string>;
  const secret = (k: CaseKey) => `GIZLI-BEYAN-${k}-${w.suffix}`;
  const tenantOf = (k: CaseKey) => (k === "b1" ? w.tB : w.tA);

  const target = async (k: CaseKey): Promise<Target> => ({
    caseId: w.c[k],
    id: (
      await db.clientIntelStatement.create({
        data: { tenantId: tenantOf(k), caseId: w.c[k], debtorId: debtor[tenantOf(k)], category: "INCOME_SOURCE", value: secret(k), createdById: k === "b1" ? w.v.allow : w.u.admin },
      })
    ).id,
  });
  const missing = (): Target => ({ caseId: w.missing, id: w.missing });

  /** Yazımın dokunabileceği her satır. */
  async function state() {
    const where = { tenantId: { in: [w.tA, w.tB] } };
    const orderBy = { id: "asc" as const };
    return { statements: await db.clientIntelStatement.findMany({ where, orderBy }), audits: await db.auditLog.findMany({ where, orderBy }) };
  }

  const STATEMENT = "İstihbarat beyanı bulunamadı";
  const COMMANDS: Command[] = [
    {
      name: "beyan ekle", notFound: "Dosya bulunamadı", needsAuthority: false,
      call: (a, t) => http.post(a, `/client-intel-statements/case/${t.caseId}`, { debtorId: debtor[w.tA], category: "STRATEGY", value: "Sentetik beyan" }),
    },
    { name: "beyanı geri al", notFound: STATEMENT, needsAuthority: true, call: (a, t) => http.post(a, `/client-intel-statements/${t.id}/retract`, { note: "Sentetik" }) },
    { name: "beyan yanlış çıktı", notFound: STATEMENT, needsAuthority: true, call: (a, t) => http.post(a, `/client-intel-statements/${t.id}/false-positive`, { note: "Sentetik" }) },
    { name: "beyanı düzelt", notFound: STATEMENT, needsAuthority: true, call: (a, t) => http.post(a, `/client-intel-statements/${t.id}/supersede`, { value: "Sentetik düzeltme" }) },
  ];
  const ALL = COMMANDS.map((command) => [command.name, command] as const);
  const hidden = (message: string) => ({ statusCode: 404, message, error: "Not Found" });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientIntelStatementModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, "istihbarat-yazim");
    for (const tenantId of [w.tA, w.tB]) debtor[tenantId] = (await db.debtor.create({ data: { tenantId, type: "COMPANY", name: `Sentetik Borçlu ${w.suffix}` } })).id;
    // R06b S25: beyanın borçlusu dosyanın borçlusudur (dosyasız borçlu yalnız kaydı açana ve yetkili yöneticiye açıktır).
    for (const [k, tenantId] of [["c4", w.tA], ["c6", w.tA], ["b1", w.tB]] as const) await db.caseDebtor.create({ data: { caseId: w.c[k], debtorId: debtor[tenantId] } });
    // İşlem yetkisi (PARTNER kartı): c4'ü gören `link`; hiçbir dosyayı görmeyen `nobody`; büro geneli `allow`; büro B'de `v.allow`.
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { lawyerRank: "PARTNER" } });
    for (const [tenantId, userId] of [[w.tA, w.u.nobody], [w.tA, w.u.allow], [w.tB, w.v.allow]]) {
      await db.lawyer.create({ data: { tenantId, userId, name: "Av", surname: "Ortak", lawyerRank: "PARTNER", isActive: true } });
    }
  });

  afterEach(() => flag.off());

  afterAll(async () => {
    flag.restore();
    await w?.cleanup(async (tenants) => {
      const where = { tenantId: { in: tenants } };
      await db.clientIntelStatement.deleteMany({ where });
      await db.caseDebtor.deleteMany({ where: { case: where } });
      await db.debtor.deleteMany({ where });
    });
    await app?.close();
    await db?.$disconnect();
  });

  it.each(ALL)("%s: kapsam ayarı açıkken yetkili ama kapsam dışı kişi 404 alır, yazım 0", async (_name, command) => {
    const outside = await target("c6");
    const before = await state();
    flag.on();
    expectHiddenResponse(await command.call(w.u.nobody, outside), hidden(command.notFound), [secret("c6"), w.fileNo("c6"), outside.id]);
    expect(await state()).toEqual(before);
  });

  it.each(ALL)("%s: kapsam dışı = var olmayan = başka büronun kaydı (yetkili ya da yetkisiz, aynı yanıt)", async (_name, command) => {
    const outside = await target("c6");
    const foreign = await target("b1");
    const before = await state();
    flag.on();
    const answers: Array<[number, unknown]> = [];
    for (const [actor, at] of [
      [w.u.nobody, outside],
      [w.u.nobody, missing()],
      [w.u.deny, outside], // işlem yetkisi yok: 403 değil, aynı 404
      [w.u.allow, foreign], // büro geneli görünüm başka büroya geçmez
      [w.u.link, foreign], // başka büronun dosyasındaki yetim avukat satırı kapsam üretmez
      [w.v.allow, outside],
    ] as Array<[string, Target]>) {
      const res = await command.call(actor, at);
      answers.push([res.status, res.body]);
    }
    expect(answers).toEqual(answers.map(() => [404, hidden(command.notFound)]));
    expect(await state()).toEqual(before);
  });

  it.each(ALL)("%s: dosyayı gören yetkili kişi ve büro geneli görünüm izni olan yetkili işlemi yapar", async (_name, command) => {
    for (const actor of [w.u.link, w.u.allow]) {
      const inside = await target("c4");
      const before = await state();
      flag.on();
      expect([command.name, (await command.call(actor, inside)).status]).toEqual([command.name, 201]);
      expect(await state()).not.toEqual(before);
    }
  });

  it.each(ALL.filter(([, command]) => command.needsAuthority))("%s: dosyayı gören ama işlem yetkisi olmayan kişi ve salt okuma rolü 403 alır, yazım 0", async (_name, command) => {
    const inside = await target("c4");
    const before = await state();
    flag.on();
    for (const actor of [w.u.deny, w.u.viewer]) expect((await command.call(actor, inside)).status).toBe(403);
    expect(await state()).toEqual(before);
  });

  it.each(ALL)("%s: kapsam ayarı kapalıyken davranış değişmez (yetkili kişi işlemi yapar)", async (_name, command) => {
    const outside = await target("c6");
    flag.off();
    expect([command.name, (await command.call(w.u.nobody, outside)).status]).toEqual([command.name, 201]);
  });
});
