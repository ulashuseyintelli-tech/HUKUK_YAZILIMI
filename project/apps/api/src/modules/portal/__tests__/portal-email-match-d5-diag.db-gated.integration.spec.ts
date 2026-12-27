/**
 * D5-DIAG-R01 — portal e-posta biçim farkı eşleşmesi (GERÇEK Postgres). GATE: describeDb → DATABASE_URL yoksa SKIP.
 *
 * Birim spec (portal-email-match-d5-diag.spec.ts) sahte depoyla mantığı kilitler; bu dosya biçim farkı sorgusunun
 * (veritabanında kırpma + yalnız ASCII küçültme) ve koşullu yazımın gerçek veritabanında fiilen çalıştığını ölçer:
 *  [1] harf/boşluk farkıyla yazılan adres → token KAYITLI hesaba yazılır, e-posta KAYITLI adrese gider
 *  [2] ortam ön koşulu: veritabanının birebir karşılaştırması harf duyarlıdır; sunucu kodlaması UTF8 (servisi çağırmaz)
 *  [3] owner model A: yalnız harf farkıyla ayrışan iki aktif hesap → birebir yazım dahil hiçbirine token yazılmaz;
 *      pasif hesap aday sayılmaz
 *  [4] metin olmayan e-posta alanı → eşleşme yok; dış cevap aynı
 *  [5] harf farkıyla giriş → oturum kayıtlı hesaba; metin olmayan alanla giriş → ret
 *  [6] desen karakterleri (% _ \) düz metindir; ASCII dışı benzer harf eşleşmez; kayıtlı adresteki baş/son boşluk
 *      (sekme, bölünemez boşluk dahil) eşleşmeyi engellemez
 *  [7] hesap açma çakışma kapısı aynı karşılaştırmayı kullanır: başka büronun harf/boşluk varyantı 409 alır, kayıtlı
 *      adres boşluklu olsa da; adresin çözüldüğü hesap sonradan DEĞİŞMEZ (giriş ve sıfırlama ilk hesapta kalır)
 *  [8] eşzamanlı hesap açma / yeniden açma: FARKLI müvekkiller için biçim farkıyla aynı adrese gelen isteklerden yalnız
 *      biri yazar. İstekler transaction içinde bir bariyerde toplanıp birlikte bırakılır (çakışma zamanlamaya bırakılmaz);
 *      eşzamanlı istek sayısı bağlantı havuzunun en küçük varsayılanını (3) aşmaz
 *  [9]-[13] KR-4: adres birebir yazımla birden çok AKTİF hesapla eşleşirse eşleşme yok sayılır. Bu veri ürün yolundan
 *      (çakışma kapısı) açılamaz; ürün dışı / kapı öncesi var olan veri satırlar DOĞRUDAN yazılarak taklit edilir.
 *      [9] aynı büroda iki hesap (iki ekleme sırası; istatistik öncesi ve sonrası) · [10] bürolar arası (aynı adres
 *      kapalı; farklı adreslerde her hesap kendi bürosuna) · [11] üç hesap · [12] aktif + pasif, pasif + pasif ·
 *      [13] tek uygun hesap (birebir ve biçim farkıyla), hiç hesap yok, yalnız biçim farkıyla iki hesap (giriş)
 */
import { describeDb } from "../../../../test/describe-db";
import { Test, TestingModule } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { BadRequestException, ConflictException, Logger, UnauthorizedException } from "@nestjs/common";
import * as bcrypt from "bcrypt";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { OfficeApprovalService } from "../../office-approval/office-approval.service";
import { EmailProviderService } from "../../notification/email-provider.service";
import { PortalService } from "../portal.service";
import { grantClientFinance } from "../../../../test/finance-access";

describeDb("D5-DIAG-R01 — portal e-posta biçim farkı eşleşmesi (integration)", () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let portal: PortalService;
  let sendSpy: jest.SpyInstance;
  const createdTenantIds: string[] = [];
  const PASSWORD = "DogruSifre123";
  const NON_TEXT = [undefined, null, 42, [], {}];
  const DOTTED_CAPITAL_I = String.fromCharCode(0x130);
  const NBSP = String.fromCharCode(0xa0);
  // Yetki kapısı bu dosyanın konusu değildir (kendi spec'lerinde ölçülür): çakışma kapısına ulaşmak için yetkili sayılır.
  // [8]: transaction içindeki yetki adımı bariyer olarak kullanılır — bütün istekler transaction'ı açtıktan sonra birlikte bırakılır.
  let txGate: null | (() => Promise<void>) = null;
  const officeApproval = {
    isApproverEligible: async () => true,
    isApproverEligibleInTx: async () => {
      if (txGate) await txGate();
      return true;
    },
  };
  // Her istek bariyerde bir transaction (= bir havuz bağlantısı) tutar. Prisma'nın varsayılan havuzu çekirdek sayısına bağlıdır
  // (en az 3); eşzamanlı istek sayısı bu yüzden 3'ü aşmaz. Bariyer dolmazsa test asılı kalmaz, açık hata verir.
  const BARRIER_TIMEOUT_MS = 4000;
  function barrier(expected: number) {
    let arrived = 0;
    let release!: () => void;
    let fail!: (e: Error) => void;
    const all = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    all.catch(() => undefined);
    const timer = setTimeout(
      () => fail(new Error(`bariyer dolmadı: ${arrived}/${expected} istek transaction içinde (bağlantı havuzu yetersiz olabilir)`)),
      BARRIER_TIMEOUT_MS,
    );
    return async () => {
      if (++arrived >= expected) {
        clearTimeout(timer);
        release();
      }
      await all;
    };
  }
  const reasonNames = (rejected: PromiseRejectedResult[]) =>
    rejected.map((r) => `${r.reason?.name ?? typeof r.reason}:${r.reason?.message ?? ""}`.slice(0, 120));
  /** Y-18: dosya kapsamı aktörü veritabanından okur; her büronun kendi aktörü vardır, müvekkiller dosyasızdır. */
  const actorOf = (tenantId: string) => ({ userId: `aktor-${tenantId}` });
  const createActor = (tenantId: string) => prisma.user.create({ data: {
    id: actorOf(tenantId).userId, tenantId, email: `${tenantId}@example.test`, role: "ADMIN", name: "Sentetik", surname: "Aktör",
  } });

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), JwtModule.register({ secret: "d5-diag-r01-test-secret" })],
      providers: [
        PortalService,
        PrismaService,
        AuditService,
        EmailProviderService,
        ConfigService,
        { provide: OfficeApprovalService, useValue: officeApproval },
      ],
    }).compile();
    prisma = module.get<PrismaService>(PrismaService);
    portal = module.get<PortalService>(PortalService);
    sendSpy = jest
      .spyOn(module.get<EmailProviderService>(EmailProviderService), "send")
      .mockResolvedValue({ success: true, provider: "mock" } as any);
  });

  afterEach(() => sendSpy.mockClear());

  afterAll(async () => {
    for (const tid of createdTenantIds) {
      await prisma.auditLog.deleteMany({ where: { tenantId: tid } });
      await prisma.clientPortalUser.deleteMany({ where: { client: { tenantId: tid } } });
      await prisma.client.deleteMany({ where: { tenantId: tid } });
      await prisma.permissionGrant.deleteMany({ where: { tenantId: tid } });
      await prisma.user.deleteMany({ where: { tenantId: tid } });
      await prisma.tenant.deleteMany({ where: { id: tid } });
    }
    await module.close();
  });

  const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  async function createClient(label: string) {
    const ts = uniq();
    const tenant = await prisma.tenant.create({
      data: { name: `D5-DIAG-R01 ${label} ${ts}`, slug: `d5-diag-r01-${label}-${ts}`.toLowerCase() },
    });
    createdTenantIds.push(tenant.id);
    await createActor(tenant.id);
    const client = await prisma.client.create({ data: { tenantId: tenant.id, type: "PERSON", displayName: `${label} Müvekkil` } });
    await grantClientFinance(prisma, tenant.id, actorOf(tenant.id).userId, client.id); // Mali izin açıkça verilir (owner kararı 27.12.2026, soru 51-B; R06g Y1/Y2).
    return { tenant, client };
  }
  async function seedPortalUser(label: string, email: string, isActive = true) {
    const { client } = await createClient(label);
    return prisma.clientPortalUser.create({
      data: { clientId: client.id, email, passwordHash: await bcrypt.hash(PASSWORD, 4), isActive },
    });
  }
  const rowOf = (id: string) => prisma.clientPortalUser.findUniqueOrThrow({ where: { id } });
  const tokenOf = async (id: string) => (await rowOf(id)).resetToken;

  it("[1] harf/boşluk farkıyla yazılan adres → token kayıtlı hesaba yazılır, e-posta kayıtlı adrese gider", async () => {
    const stored = `Ali.Veli.${uniq()}@D5-Diag-R01.Test`;
    const user = await seedPortalUser("bicim", stored);
    await expect(portal.createResetToken(`  ${stored.toLowerCase()} `)).resolves.toEqual({ success: true });
    expect(await tokenOf(user.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0].to).toBe(stored);
  });

  it("[2] ortam ön koşulu: veritabanının birebir karşılaştırması harf duyarlıdır; sunucu kodlaması UTF8 (servisi çağırmaz)", async () => {
    const [{ server_encoding }] = await prisma.$queryRaw<Array<{ server_encoding: string }>>`SHOW server_encoding`;
    expect(server_encoding).toBe("UTF8"); // biçim farkı sorgusunun kırpma kümesi parametresi için ön koşul
    const stored = `Ayse.Kaya.${uniq()}@D5-Diag-R01.Test`;
    await seedPortalUser("birebir", stored);
    expect(await prisma.clientPortalUser.findFirst({ where: { email: stored.toLowerCase(), isActive: true } })).toBeNull();
    expect((await prisma.clientPortalUser.findFirst({ where: { email: stored, isActive: true } }))?.email).toBe(stored);
  });

  it("[3] iki aktif varyant → birebir yazımlar dahil hiçbirine token yok; pasif hesap aday sayılmaz", async () => {
    const base = `cift.${uniq()}@d5-diag-r01.test`;
    const a = await seedPortalUser("cift-a", base.replace("cift", "Cift"));
    const b = await seedPortalUser("cift-b", base.replace("cift", "CIFT"));
    await expect(portal.createResetToken(base)).resolves.toEqual({ success: true });
    expect(await tokenOf(a.id)).toBeNull();
    expect(await tokenOf(b.id)).toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();
    for (const typed of [a.email, b.email, ' ' + base.toUpperCase() + ' ']) {
      await portal.createResetToken(typed);
      expect(await tokenOf(a.id)).toBeNull();
      expect(await tokenOf(b.id)).toBeNull();
      expect(sendSpy).not.toHaveBeenCalled();
    }
    // pasif varyant aday değildir: tek aktif hesap kalınca üçüncü yazım ona çözülür
    await prisma.clientPortalUser.update({ where: { id: b.id }, data: { isActive: false, resetToken: null, resetTokenExp: null } });
    await portal.createResetToken(base);
    expect(await tokenOf(a.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(await tokenOf(b.id)).toBeNull();
  });

  it("[4] metin olmayan e-posta alanı → eşleşme yok; dış cevap aynı", async () => {
    const user = await seedPortalUser("alan", `alan.${uniq()}@d5-diag-r01.test`);
    for (const bad of NON_TEXT) {
      await expect(portal.createResetToken(bad as any)).resolves.toEqual({ success: true });
    }
    expect(await tokenOf(user.id)).toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("[5] harf farkıyla giriş → oturum kayıtlı hesaba; metin olmayan alanla giriş → ret", async () => {
    const stored = `Giris.${uniq()}@D5-Diag-R01.Test`;
    const user = await seedPortalUser("giris", stored);
    const res: any = await portal.login(stored.toUpperCase(), PASSWORD);
    expect(typeof res.token).toBe("string");
    expect(res.user.clientId).toBe(user.clientId);
    expect((await rowOf(user.id)).loginCount).toBe(1);
    for (const bad of NON_TEXT) {
      await expect(portal.login(bad as any, PASSWORD)).rejects.toBeInstanceOf(UnauthorizedException);
    }
    await expect(portal.login(stored, undefined as any)).rejects.toBeInstanceOf(UnauthorizedException);
    expect((await rowOf(user.id)).loginCount).toBe(1);
  });

  it("[6] desen karakterleri düz metindir; ASCII dışı benzer harf eşleşmez; kayıtlı adresteki baş/son boşluk engel değildir", async () => {
    const tag = uniq();
    const stored = `Alt_Cizgi.${tag}@D5-Diag-R01.Test`;
    const user = await seedPortalUser("desen", stored);
    const patterns = [
      `%${tag}@d5-diag-r01.test`,
      `alt_cizgi.${tag}@d5-diag-r01.tes_`,
      `alt%cizgi.${tag}@d5-diag-r01.test`,
      `%${tag}%`,
      `alt\\_cizgi.${tag}@d5-diag-r01.test`,
      `altXcizgi.${tag}@d5-diag-r01.test`,
    ];
    for (const typed of patterns) {
      await expect(portal.createResetToken(typed)).resolves.toEqual({ success: true });
      await expect(portal.login(typed, PASSWORD)).rejects.toBeInstanceOf(UnauthorizedException);
    }
    expect(await tokenOf(user.id)).toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();
    expect((await rowOf(user.id)).loginCount).toBe(0);
    // alt çizgi dahil aynı adres, yalnız harf farkıyla → eşleşir
    await portal.createResetToken(stored.toLowerCase());
    expect(await tokenOf(user.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(sendSpy.mock.calls[0][0].to).toBe(stored);

    // ters bölü ve yüzde içeren kayıtlı adres harf farkıyla eşleşir
    const odd = await seedPortalUser("ters", `Ters\\Bolu%.${tag}@D5-Diag-R01.Test`);
    await portal.createResetToken(odd.email.toLowerCase());
    expect(await tokenOf(odd.id)).toMatch(/^[0-9a-f]{64}$/);

    // ASCII dışı benzer harf FARKLI sayılır. (Yerel ayar bağımsızlığını davranışla ayırt eden [3] ve [7]'dir ve yalnız
    // Türkçe katlayan bir veritabanında; CI veritabanında bunu birim spec'teki sorgu metni çivisi korur.)
    const ascii = await seedPortalUser("ascii", `ilker.${tag}@d5-diag-r01.test`);
    await portal.createResetToken(`${DOTTED_CAPITAL_I}lker.${tag}@d5-diag-r01.test`);
    expect(await tokenOf(ascii.id)).toBeNull();
    await portal.createResetToken(`ILKER.${tag}@D5-DIAG-R01.TEST`);
    expect(await tokenOf(ascii.id)).toMatch(/^[0-9a-f]{64}$/);

    // kayıtlı adresin başında/sonunda boşluk (sekme, bölünemez boşluk) → temiz yazım yine bulur; e-posta kayıtlı adrese gider
    sendSpy.mockClear();
    const spaced = await seedPortalUser("bosluk", `\t${NBSP}Bosluk.${tag}@D5-Diag-R01.Test ${NBSP}`);
    await portal.createResetToken(`bosluk.${tag}@d5-diag-r01.test`);
    expect(await tokenOf(spaced.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(sendSpy.mock.calls[0][0].to).toBe(spaced.email);
  });

  it("[7] hesap açma çakışma kapısı: başka büronun varyantı 409 alır; giriş ve sıfırlama ilk hesapta kalır", async () => {
    const tag = uniq();
    const stored = `Ilk.Hesap.${tag}@D5-Diag-R01.Test`;
    const first = await seedPortalUser("ilk", stored);
    const other = await createClient("diger");
    for (const variant of [stored.toLowerCase(), stored.toUpperCase(), ` ${stored.toLowerCase()} `, `\t${stored}${NBSP}`, stored]) {
      await expect(portal.createPortalUser(other.client.id, variant, "BaskaSifre123", other.tenant.id, actorOf(other.tenant.id))).rejects.toBeInstanceOf(
        ConflictException,
      );
    }
    expect(await prisma.clientPortalUser.count({ where: { clientId: other.client.id } })).toBe(0);

    // kayıtlı adres boşluklu olsa da temiz / harf farklı yazım 409 alır
    const spaced = await seedPortalUser("bosluklu", ` Bosluklu.${tag}@D5-Diag-R01.Test `);
    for (const variant of [spaced.email.trim(), spaced.email.trim().toLowerCase(), spaced.email]) {
      await expect(portal.createPortalUser(other.client.id, variant, "BaskaSifre123", other.tenant.id, actorOf(other.tenant.id))).rejects.toBeInstanceOf(
        ConflictException,
      );
    }
    expect(await prisma.clientPortalUser.count({ where: { clientId: other.client.id } })).toBe(0);

    // adresin çözüldüğü hesap değişmedi: harf farkıyla giriş ve sıfırlama hâlâ İLK hesapta
    const res: any = await portal.login(stored.toLowerCase(), PASSWORD);
    expect(res.user.clientId).toBe(first.clientId);
    expect((await rowOf(first.id)).loginCount).toBe(1);
    await portal.createResetToken(stored.toLowerCase());
    expect(await tokenOf(first.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(sendSpy.mock.calls[0][0].to).toBe(stored);

    // pasif hesaptaki adres çakışma değildir; benzer ama FARKLI adresler (desen karakteri, ASCII dışı harf) çakışma değildir
    await seedPortalUser("pasif", `Pasif.${tag}@D5-Diag-R01.Test`, false);
    await seedPortalUser("benzer", `ilkXhesap.${tag}@d5-diag-r01.test`);
    await seedPortalUser("ascii", `ilker.kapi.${tag}@d5-diag-r01.test`);
    for (const email of [
      `pasif.${tag}@d5-diag-r01.test`,
      `ilk_hesap.${tag}@d5-diag-r01.test`,
      `${DOTTED_CAPITAL_I}lker.kapi.${tag}@d5-diag-r01.test`,
    ]) {
      const fresh = await createClient("yeni");
      const created: any = await portal.createPortalUser(fresh.client.id, email, "BaskaSifre123", fresh.tenant.id, actorOf(fresh.tenant.id));
      expect(created.success).toBe(true);
      expect((await rowOf(created.portalUserId)).email).toBe(email); // adres girildiği biçimde saklanır
    }

    // metin olmayan / boş alan → 400, hesap açılmaz
    const fourth = await createClient("alan");
    for (const bad of [...NON_TEXT, "   "]) {
      await expect(portal.createPortalUser(fourth.client.id, bad as any, "BaskaSifre123", fourth.tenant.id, actorOf(fourth.tenant.id))).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    expect(await prisma.clientPortalUser.count({ where: { clientId: fourth.client.id } })).toBe(0);
  });

  it("[8] EŞZAMANLI hesap açma: biçim farkıyla aynı adrese gelen isteklerden yalnız BİRİ hesap açar, diğerleri 409 alır", async () => {
    const tag = uniq();
    const base = `Yaris.Hesap.${tag}@D5-Diag-R01.Test`;
    // üç biçim (harf · baş/son boşluk · bölünemez boşluk) AYNI ANDA; diğer biçimler [7]'de sırayla ölçülür
    const variants = [base, ` ${base.toLowerCase()} `, `${base.toUpperCase()}${NBSP}`];
    const targets: Array<Awaited<ReturnType<typeof createClient>>> = [];
    for (let i = 0; i < variants.length; i++) targets.push(await createClient(`yaris-${i}`));
    txGate = barrier(variants.length);
    const results = await Promise.allSettled(
      variants.map((email, i) => portal.createPortalUser(targets[i].client.id, email, "BaskaSifre123", targets[i].tenant.id, actorOf(targets[i].tenant.id))),
    ).finally(() => (txGate = null));
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(reasonNames(rejected)).toEqual(rejected.map(() => expect.stringMatching(/^ConflictException:/)));
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(variants.length - 1);
    expect(rejected.every((r) => r.reason instanceof ConflictException)).toBe(true);
    const rows = await prisma.clientPortalUser.findMany({
      where: { clientId: { in: targets.map((t) => t.client.id) } },
      select: { isActive: true },
    });
    expect(rows.filter((r) => r.isActive).length).toBe(1);
    // kazanan hesap tek aday olduğu için harf farkıyla giriş belirsiz değildir
    const login: any = await portal.login(base.toLowerCase(), "BaskaSifre123");
    expect(typeof login.token).toBe("string");
  });

  it("[8b] EŞZAMANLI yeniden açma: pasif hesabı olan iki müvekkil biçim farkıyla aynı adresle açılırsa yalnız BİRİ açılır", async () => {
    const tag = uniq();
    const base = `Yeniden.Acma.${tag}@D5-Diag-R01.Test`;
    const a = await seedPortalUser("yeniden-a", `eski.a.${tag}@d5-diag-r01.test`, false);
    const b = await seedPortalUser("yeniden-b", `eski.b.${tag}@d5-diag-r01.test`, false);
    const tenantOf = async (clientId: string) => (await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).tenantId;
    const tenantA = await tenantOf(a.clientId);
    const tenantB = await tenantOf(b.clientId);
    txGate = barrier(2);
    const results = await Promise.allSettled([
      portal.createPortalUser(a.clientId, base, "BaskaSifre123", tenantA, actorOf(tenantA)),
      portal.createPortalUser(b.clientId, base.toLowerCase(), "BaskaSifre123", tenantB, actorOf(tenantB)),
    ]).finally(() => (txGate = null));
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(reasonNames(rejected)).toEqual(rejected.map(() => expect.stringMatching(/^ConflictException:/)));
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(rejected.every((r) => r.reason instanceof ConflictException)).toBe(true);
    expect((await rowOf(a.id)).isActive !== (await rowOf(b.id)).isActive).toBe(true);
  });

  // ── KR-4 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const PW_A = "ParolaA12345";
  const PW_B = "ParolaB12345";
  const PW_C = "ParolaC12345";
  const KR4_DOMAIN = "KR4-Portal.invalid";
  async function createTenantOnly(label: string) {
    const ts = uniq();
    const tenant = await prisma.tenant.create({ data: { name: `KR-4 ${label} ${ts}`, slug: `kr4-${label}-${ts}`.toLowerCase() } });
    createdTenantIds.push(tenant.id);
    return tenant;
  }
  /** Ürün dışı / kapı öncesi veri taklidi: satır çakışma kapısından geçmeden doğrudan yazılır. */
  async function seedDirect(tenantId: string, label: string, email: string, password: string, isActive = true) {
    const client = await prisma.client.create({ data: { tenantId, type: "PERSON", displayName: `${label} Müvekkil` } });
    return prisma.clientPortalUser.create({
      data: { clientId: client.id, email, passwordHash: await bcrypt.hash(password, 4), isActive },
    });
  }
  /** Giriş / sıfırlama yollarının yazabileceği bütün alanlar. */
  async function stateOf(id: string) {
    const r = await rowOf(id);
    const { lastLoginAt, loginCount, resetToken, resetTokenExp, tokenVersion, passwordHash, isActive, updatedAt } = r;
    return { lastLoginAt, loginCount, resetToken, resetTokenExp, tokenVersion, passwordHash, isActive, updatedAt };
  }
  const statesOf = async (ids: string[]) => Promise.all(ids.map(stateOf));
  const unknownAddress = () => `yok.${uniq()}@${KR4_DOMAIN}`;
  /** Birebir aynı adresli birden çok aktif hesap: giriş her parolayla bilinmeyen adresle AYNI ret; sıfırlama token/e-posta yok. */
  async function expectClosed(email: string, ids: string[], passwords: string[]) {
    const before = await statesOf(ids);
    for (const pw of passwords) {
      const e = await portal.login(email, pw).catch((x) => x);
      const unknown = await portal.login(unknownAddress(), pw).catch((x) => x);
      expect(e).toBeInstanceOf(UnauthorizedException);
      expect(e.message).toBe(unknown.message);
      expect(e.getResponse()).toEqual(unknown.getResponse());
    }
    const logSpy = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    try {
      const res = await portal.createResetToken(email);
      expect(res).toEqual(await portal.createResetToken(unknownAddress()));
      expect(res).toEqual({ success: true });
      const lines = logSpy.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes("(belirsiz)"))).toHaveLength(1);
      expect(lines.join("|").toLowerCase()).not.toContain(email.toLowerCase());
    } finally {
      logSpy.mockRestore();
    }
    expect(sendSpy).not.toHaveBeenCalled();
    expect(await statesOf(ids)).toEqual(before);
  }

  it("[9] KR-4 aynı büroda birebir aynı adresli İKİ aktif hesap (iki ekleme sırası; istatistik öncesi ve sonrası) → kapalı; hiçbir satır değişmez", async () => {
    for (const order of ["AB", "BA"]) {
      const tenant = await createTenantOnly(`ayni-${order}`);
      const email = `Ortak.Adres.${uniq()}@${KR4_DOMAIN}`;
      const ids: Record<string, string> = {};
      for (const l of order.split("")) ids[l] = (await seedDirect(tenant.id, `kr4-${l}`, email, l === "A" ? PW_A : PW_B)).id;
      await expectClosed(email, [ids.A, ids.B], [PW_A, PW_B]);
      await prisma.$executeRawUnsafe(`ANALYZE "ClientPortalUser"`); // satır seçimi sorgu planına bağlı olmamalı
      await expectClosed(email, [ids.A, ids.B], [PW_A, PW_B]);
    }
  });

  it("[10] KR-4 bürolar arası: iki büronun aktif hesabı birebir aynı adreste → kapalı; farklı adreslerde her hesap kendi bürosuna giriş yapar ve token kendi satırına yazılır", async () => {
    const jwt = module.get<JwtService>(JwtService);
    const email = `Kiracilar.Arasi.${uniq()}@${KR4_DOMAIN}`;
    const ta = await createTenantOnly("buro-a");
    const tb = await createTenantOnly("buro-b");
    const ua = await seedDirect(ta.id, "kr4-buro-a", email, PW_A);
    const ub = await seedDirect(tb.id, "kr4-buro-b", email, PW_B);
    await expectClosed(email, [ua.id, ub.id], [PW_A, PW_B]);

    // koruma: farklı adresler → her hesap kendi bürosuna
    const xa = await seedDirect(ta.id, "kr4-x-a", `Buro.A.${uniq()}@${KR4_DOMAIN}`, PW_A);
    const xb = await seedDirect(tb.id, "kr4-x-b", `Buro.B.${uniq()}@${KR4_DOMAIN}`, PW_B);
    for (const [row, pw, tenantId] of [
      [xa, PW_A, ta.id],
      [xb, PW_B, tb.id],
    ] as const) {
      const res: any = await portal.login(row.email, pw);
      const payload: any = jwt.verify(res.token);
      expect(payload).toEqual(expect.objectContaining({ sub: row.id, clientId: row.clientId, tenantId, type: "portal" }));
      expect(res.user.id).toBe(row.id);
      expect((await rowOf(row.id)).loginCount).toBe(1);
    }
    await expect(portal.login(xa.email, PW_B)).rejects.toBeInstanceOf(UnauthorizedException);
    await portal.createResetToken(xb.email);
    expect(await tokenOf(xb.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(await tokenOf(xa.id)).toBeNull();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0].to).toBe(xb.email);
  });

  it("[11] KR-4 ikiden FAZLA (3) birebir aynı aktif hesap → üç parolayla da kapalı; satırlar değişmez", async () => {
    const tenant = await createTenantOnly("uclu");
    const email = `Uclu.${uniq()}@${KR4_DOMAIN}`;
    const ids: string[] = [];
    for (const [l, pw] of [
      ["A", PW_A],
      ["B", PW_B],
      ["C", PW_C],
    ]) {
      ids.push((await seedDirect(tenant.id, `kr4-uc-${l}`, email, pw)).id);
    }
    await expectClosed(email, ids, [PW_A, PW_B, PW_C]);
  });

  it("[12] KR-4 aynı adreste tek AKTİF + PASİF kayıt (iki sıra) → yalnız aktif hesap kullanılır; PASİF + PASİF → eşleşme yok", async () => {
    for (const passiveFirst of [true, false]) {
      sendSpy.mockClear();
      const tenant = await createTenantOnly(`aktif-pasif-${passiveFirst ? "p" : "a"}`);
      const email = `Aktif.Pasif.${uniq()}@${KR4_DOMAIN}`;
      const seeded: Record<string, Awaited<ReturnType<typeof seedDirect>>> = {};
      for (const kind of passiveFirst ? ["pasif", "aktif"] : ["aktif", "pasif"]) {
        seeded[kind] = await seedDirect(tenant.id, `kr4-${kind}`, email, kind === "aktif" ? PW_A : PW_B, kind === "aktif");
      }
      const { aktif: active, pasif: passive } = seeded;
      const passiveBefore = await stateOf(passive.id);
      const res: any = await portal.login(email, PW_A);
      expect(res.user.id).toBe(active.id);
      expect((await rowOf(active.id)).loginCount).toBe(1);
      await expect(portal.login(email, PW_B)).rejects.toBeInstanceOf(UnauthorizedException); // pasif hesabın parolası
      await portal.createResetToken(email);
      expect(await tokenOf(active.id)).toMatch(/^[0-9a-f]{64}$/);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0][0].to).toBe(email);
      expect(await stateOf(passive.id)).toEqual(passiveBefore);
    }

    sendSpy.mockClear();
    const tenant = await createTenantOnly("pasif-pasif");
    const email = `Pasif.Pasif.${uniq()}@${KR4_DOMAIN}`;
    const p1 = await seedDirect(tenant.id, "kr4-p1", email, PW_A, false);
    const p2 = await seedDirect(tenant.id, "kr4-p2", email, PW_B, false);
    const before = await statesOf([p1.id, p2.id]);
    for (const pw of [PW_A, PW_B]) await expect(portal.login(email, pw)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(portal.createResetToken(email)).resolves.toEqual({ success: true });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(await statesOf([p1.id, p2.id])).toEqual(before);
  });

  it("[13] KR-4 koruma: tek uygun hesap birebir ve biçim farkıyla (harf, baş/son boşluk) giriş + sıfırlama; hiç hesap yok → aynı ret; yalnız biçim farkıyla iki aktif hesap → giriş iki parolayla da ret", async () => {
    const jwt = module.get<JwtService>(JwtService);
    const tenant = await createTenantOnly("tek");
    const stored = `Tek.Hesap.${uniq()}@${KR4_DOMAIN}`;
    const single = await seedDirect(tenant.id, "kr4-tek", stored, PW_A);
    const typedForms = [stored, stored.toLowerCase(), `  ${stored.toUpperCase()}\t`];
    for (let i = 0; i < typedForms.length; i++) {
      const res: any = await portal.login(typedForms[i], PW_A);
      expect((jwt.verify(res.token) as any).tenantId).toBe(tenant.id);
      expect(res.user.id).toBe(single.id);
      expect((await rowOf(single.id)).loginCount).toBe(i + 1);
    }
    for (const typed of typedForms) {
      sendSpy.mockClear();
      await prisma.clientPortalUser.update({ where: { id: single.id }, data: { resetToken: null, resetTokenExp: null } });
      await expect(portal.createResetToken(typed)).resolves.toEqual({ success: true });
      expect(await tokenOf(single.id)).toMatch(/^[0-9a-f]{64}$/);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0][0].to).toBe(stored);
    }

    // hiç hesap yok
    sendSpy.mockClear();
    const none = unknownAddress();
    const e = await portal.login(none, PW_A).catch((x) => x);
    expect(e).toBeInstanceOf(UnauthorizedException);
    expect(e.message).toBe("Geçersiz e-posta veya şifre");
    await expect(portal.createResetToken(none)).resolves.toEqual({ success: true });
    expect(sendSpy).not.toHaveBeenCalled();

    // yalnız biçim farkıyla iki aktif hesap (#2884 belirsiz dalı): üçüncü yazımla giriş iki parolayla da ret, satırlar değişmez
    const base = `bicim.${uniq()}@kr4-portal.invalid`;
    const fa = await seedDirect(tenant.id, "kr4-bicim-a", base.replace("bicim", "Bicim"), PW_A);
    const fb = await seedDirect(tenant.id, "kr4-bicim-b", base.replace("bicim", "BICIM"), PW_B);
    const before = await statesOf([fa.id, fb.id]);
    for (const pw of [PW_A, PW_B]) await expect(portal.login(base, pw)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(await statesOf([fa.id, fb.id])).toEqual(before);
  });
});
