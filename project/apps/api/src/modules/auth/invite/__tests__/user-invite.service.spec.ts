// K1-7: UserInviteService + AdminGuard testleri (mock prisma/audit/email/config).
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ExecutionContext } from "@nestjs/common";
import { UserInviteService } from "../user-invite.service";
import { AdminGuard } from "../../guards/admin.guard";
import { hashInviteToken } from "../user-invite-token.util";

const ACTOR = { id: "admin1", tenantId: "t1", role: "ADMIN" };

function make(opts?: { enabled?: boolean; actor?: { id: string; role: string; isActive: boolean } | null }) {
  const enabled = opts?.enabled ?? true;
  const user = {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: "u9", email: "a@x.com", tenantId: "t1" }),
    update: jest.fn().mockResolvedValue({}),
    // W5-INVITE-LIFECYCLE-I01: orphan pending User devralma yolu (koşullu updateMany).
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const userInvite = {
    create: jest.fn().mockResolvedValue({ id: "inv1" }),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn().mockResolvedValue({}),
    findMany: jest.fn().mockResolvedValue([]),
  };
  // OWN-01: varsayılan olarak hiçbir profil bulunamaz/bağlanmaz (updateMany count:0) — lawyerId/
  // staffMemberId vermeyen mevcut testler davranışsal olarak etkilenmez (regression-safe default).
  // K-A1 (30.10.2026): davet kişi kartından ZORUNLU → varsayılan sahte kartlar "L1" (avukat) ve "S1" (personel): aynı tenant,
  // aktif, bağsız. Başka kimlik → bulunamaz (null) / bağlanamaz (count 0). mockResolvedValueOnce ile tek çağrılık geçersiz kılma sürer.
  const lawyer = {
    update: jest.fn(),
    findFirst: jest.fn(async (args: any): Promise<any> => (args?.where?.id === "L1" ? { id: "L1", userId: null, name: "Kart", surname: "Avukat" } : null)),
    updateMany: jest.fn(async (args: any): Promise<any> => ({ count: args?.where?.id === "L1" ? 1 : 0 })),
  };
  const staffMember = {
    update: jest.fn(),
    findFirst: jest.fn(async (args: any): Promise<any> => (args?.where?.id === "S1" ? { id: "S1", userId: null, firstName: "Kart", lastName: "Personel" } : null)),
    updateMany: jest.fn(async (args: any): Promise<any> => ({ count: args?.where?.id === "S1" ? 1 : 0 })),
  };
  const admin = opts?.actor === undefined ? { ...ACTOR, isActive: true } : opts.actor;
  const office = { findUnique: jest.fn().mockResolvedValue({ id: "own" }) };
  const tx = { office, auditLog: { findFirst: jest.fn().mockResolvedValue(null) }, user, userInvite, lawyer, staffMember, $queryRaw: jest.fn(async (sql: TemplateStringsArray, id: string): Promise<{ id: string; officeId?: string }[]> => {
    if (sql.join("?").includes('FROM "User"')) return admin ? [admin] : [];
    return sql.join("?").includes('WHERE "id"') ? [{ id }] : [];
  }) };
  const prisma = { user, userInvite, lawyer, staffMember, $transaction: jest.fn(async (cb: any) => cb(tx)) } as any;
  const audit = { log: jest.fn().mockResolvedValue(undefined), logInTransaction: jest.fn() } as any;
  audit.logInTransaction.mockImplementation(async (_tx: unknown, input: unknown) => audit.log(input));
  const email = { send: jest.fn().mockResolvedValue({ success: true }) } as any;
  const config = {
    get: jest.fn((k: string) =>
      k === "LOGIN_INVITE_PROVISIONING_ENABLED" ? (enabled ? "true" : "false") : undefined,
    ),
  } as any;
  return {
    svc: new UserInviteService(prisma, audit, email, config),
    prisma, audit, email, user, userInvite, lawyer, staffMember, lock: tx.$queryRaw, lifecycle: tx.auditLog.findFirst,
  };
}

const rawFromEmail = (email: any): string => {
  const text: string = email.send.mock.calls.at(-1)[0].text;
  return decodeURIComponent(text.match(/token=([^\s&]+)/)![1]);
};

describe("UserInviteService", () => {
  it("[5][6] issue pending User oluşturur (isActive=false, passwordHash=null, tenant-bound)", async () => {
    const { svc, user } = make();
    await svc.issue(ACTOR, { lawyerId: "L1", email: "A@x.com", name: "Ad" });
    const data = user.create.mock.calls[0][0].data;
    expect(data.isActive).toBe(false);
    expect(data.passwordHash).toBeNull();
    expect(data.tenantId).toBe("t1");
    expect(data.email).toBe("a@x.com"); // normalize
  });

  it("[7] token DB'de HASH saklanır (raw değil)", async () => {
    const { svc, userInvite, email } = make();
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
    const raw = rawFromEmail(email);
    const data = userInvite.create.mock.calls[0][0].data;
    expect(data.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(data.tokenHash).toBe(hashInviteToken(raw));
    expect(data.tokenHash).not.toBe(raw);
    expect(JSON.stringify(data)).not.toContain(raw); // ham token create payload'ında YOK
  });

  it("[8] issue audit ham token İÇERMEZ + e-posta maskeli", async () => {
    const { svc, audit, email } = make();
    await svc.issue(ACTOR, { lawyerId: "L1", email: "ali@x.com", name: "Ad" });
    const raw = rawFromEmail(email);
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_ISSUED")![0];
    expect(call.userId).toBe("admin1"); // truthful admin
    expect(JSON.stringify(call)).not.toContain(raw);
    expect(call.metadata.emailRedacted).toContain("***");
    expect(JSON.stringify(call)).not.toContain("ali@x.com"); // tam e-posta yok
  });

  // ---- AUTH-01: tenant-scoped email-uniqueness (önceki global "H3" davranışı SUPERSEDED) ----
  it("[AUTH-01] issue email'i TENANT-SCOPED kontrol eder: findFirst({email, tenantId}) — actor.tenantId FİLTRESİ VAR", async () => {
    const { svc, user } = make();
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
    expect(user.findFirst).toHaveBeenCalledWith({ where: { email: "a@x.com", tenantId: ACTOR.tenantId } });
  });

  it("[AUTH-01] email BAŞKA tenant'ta zaten var → ARTIK ENGELLENMEZ (tenant-scoped sorgu bulmaz, invite devam eder)", async () => {
    const { svc, user, userInvite } = make();
    // findFirst({email, tenantId: ACTOR.tenantId}) başka tenant'taki kullanıcıyı hiç görmez → null döner (mock varsayılanı).
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
    expect(user.create).toHaveBeenCalled();
    expect(userInvite.create).toHaveBeenCalled();
  });

  it("[AUTH-01] email AYNI tenant'ta zaten var → 409 (davranış korunur — tenant-scoped kontrol bunu hâlâ yakalar)", async () => {
    const { svc, user } = make();
    user.findFirst.mockResolvedValueOnce({ id: "u-self", email: "a@x.com", tenantId: "t1" });
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" })).rejects.toThrow(ConflictException);
    expect(user.create).not.toHaveBeenCalled();
  });

  it("[21] feature flag OFF iken issue çalışmaz", async () => {
    const { svc, user } = make({ enabled: false });
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(user.create).not.toHaveBeenCalled();
  });

  it("[23] default/random parola ÜRETİLMEZ (issue passwordHash=null, e-postada parola yok)", async () => {
    const { svc, user, email } = make();
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
    expect(user.create.mock.calls[0][0].data.passwordHash).toBeNull();
    const sent = email.send.mock.calls[0][0];
    expect(sent.text.toLowerCase()).not.toMatch(/parola\s*[:=]\s*\S/); // maile parola konmaz (yalnız link)
  });

  it("ayrılışta bekleyen hesapsız karta yeni davet açılamaz", async () => {
    const { svc, user, lifecycle } = make();
    lifecycle.mockResolvedValueOnce({ action: "OFFICE_ACCESS_FROZEN" });
    await expect(svc.issue(ACTOR, { email: "a@x.com", name: "Test", lawyerId: "L1" }))
      .rejects.toMatchObject({ status: 409, response: { code: "OFFBOARDING_IN_PROGRESS" } });
    expect(user.create).not.toHaveBeenCalled();
  });

  // ---- OWN-01: invite → Lawyer/StaffMember deterministik bağlama ----
  it("[OWN-01] issue lawyerId ile verilirse Lawyer.userId race-safe updateMany ile bağlanır + audit'e işlenir", async () => {
    const { svc, lawyer, audit } = make();
    lawyer.findFirst.mockResolvedValueOnce({ id: "law1", userId: null });
    lawyer.updateMany.mockResolvedValueOnce({ count: 1 });
    await svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "law1" });
    expect(lawyer.updateMany).toHaveBeenCalledWith({
      where: { id: "law1", tenantId: "t1", userId: null },
      data: { userId: "u9" },
    });
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_ISSUED")![0];
    expect(call.metadata.linkedLawyerId).toBe("law1");
  });

  it("[OWN-01] issue staffMemberId ile verilirse StaffMember.userId bağlanır", async () => {
    const { svc, staffMember, audit } = make();
    staffMember.findFirst.mockResolvedValueOnce({ id: "staff1", userId: null });
    staffMember.updateMany.mockResolvedValueOnce({ count: 1 });
    await svc.issue(ACTOR, { email: "a@x.com", name: "Ad", staffMemberId: "staff1" });
    expect(staffMember.updateMany).toHaveBeenCalledWith({
      where: { id: "staff1", tenantId: "t1", userId: null },
      data: { userId: "u9" },
    });
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_ISSUED")![0];
    expect(call.metadata.linkedStaffMemberId).toBe("staff1");
  });

  it("[OWN-01] issue lawyerId VE staffMemberId birlikte verilirse BadRequest, transaction hiç başlamaz", async () => {
    const { svc, prisma } = make();
    await expect(
      svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "law1", staffMemberId: "staff1" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("[OWN-01] issue lawyerId bulunamazsa/tenant dışıysa BadRequest, user oluşturulmaz", async () => {
    const { svc, user, lawyer } = make();
    lawyer.findFirst.mockResolvedValueOnce(null);
    await expect(svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "law-yok" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(user.create).not.toHaveBeenCalled();
  });

  it("[OWN-01] issue lawyerId zaten bağlıysa Conflict, user oluşturulmaz (dual-ownership guard)", async () => {
    const { svc, user, lawyer } = make();
    lawyer.findFirst.mockResolvedValueOnce({ id: "law1", userId: "already-linked-user" });
    await expect(svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "law1" })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(user.create).not.toHaveBeenCalled();
  });

  it("[OWN-01] issue eşzamanlı yarış kaybederse (findFirst null gördü, updateMany count 0) Conflict", async () => {
    const { svc, lawyer } = make();
    lawyer.findFirst.mockResolvedValueOnce({ id: "law1", userId: null });
    lawyer.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "law1" })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  // ---- K-A1 davet yolu (owner ek talimatı 30.10.2026): "davet kişi kartından" API'de ZORUNLU ----
  it("[K-A1] kartsız davet → 400; DB sorgusu, user/invite yazımı, kart bağlama, e-posta ve audit YOK (yan etki 0)", async () => {
    const { svc, prisma, user, userInvite, lawyer, staffMember, email, audit } = make();
    await expect(svc.issue(ACTOR, { email: "a@x.com", name: "Ad", surname: "Kartsız" })).rejects.toBeInstanceOf(BadRequestException);
    expect(user.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(user.create).not.toHaveBeenCalled();
    expect(userInvite.create).not.toHaveBeenCalled();
    expect(lawyer.updateMany).not.toHaveBeenCalled();
    expect(staffMember.updateMany).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("[K-A1] kart sorgusu aynı kiracı + AKTİF şartı taşır; başka kiracı / pasif kart bulunamaz → 400; user/invite/e-posta YOK", async () => {
    const { svc, user, userInvite, lawyer, email } = make();
    await expect(svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "baska-kiraci-veya-pasif" })).rejects.toBeInstanceOf(BadRequestException);
    expect(lawyer.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "baska-kiraci-veya-pasif", tenantId: "t1", isActive: true } }));
    expect(user.create).not.toHaveBeenCalled();
    expect(userInvite.create).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it("[K-A1] ad / soyad KARTTAN türetilir; istemci beyanı (name/surname) yok sayılır; audit identitySource LAWYER_CARD", async () => {
    const { svc, user, audit } = make();
    await svc.issue(ACTOR, { email: "a@x.com", name: "Sahte", surname: "Beyan", lawyerId: "L1" });
    const data = user.create.mock.calls[0][0].data;
    expect(data.name).toBe("Kart");
    expect(data.surname).toBe("Avukat");
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_ISSUED")![0];
    expect(call.metadata.identitySource).toBe("LAWYER_CARD");
  });

  it("[K-A1] personel kartı: firstName/lastName karttan; kart bağlanır; audit identitySource STAFF_CARD", async () => {
    const { svc, user, staffMember, audit } = make();
    await svc.issue(ACTOR, { email: "a@x.com", name: "Sahte", staffMemberId: "S1" });
    expect(user.create.mock.calls[0][0].data).toEqual(expect.objectContaining({ name: "Kart", surname: "Personel" }));
    expect(staffMember.updateMany).toHaveBeenCalledWith({ where: { id: "S1", tenantId: "t1", userId: null }, data: { userId: "u9" } });
    expect(audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_ISSUED")![0].metadata.identitySource).toBe("STAFF_CARD");
  });

  // ---- accept ----
  const validInvite = () => ({
    id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com",
    tokenHash: "x", expiresAt: new Date(Date.now() + 3600_000),
    consumedAt: null, revokedAt: null,
    user: { id: "u9", tenantId: "t1", email: "a@x.com", isActive: false, passwordHash: null },
  });

  describe.each(["lawyer", "staffMember"] as const)("F04: %s büro sınırı", kind => {
    it("aynı kiracıda yabancı büroya bağlı kart için davet açmaz", async () => {
      const m = make();
      const id = kind === "lawyer" ? "L1" : "S1";
      m[kind].findFirst.mockResolvedValueOnce({ id, userId: null, officeId: "foreign" });
      await expect(m.svc.issue(ACTOR, { email: "a@x.com", [kind + "Id"]: id })).rejects.toBeInstanceOf(NotFoundException);
      expect(m[kind].findFirst).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ officeId: true }) }));
      expect(m.user.create).not.toHaveBeenCalled();
      expect(m.userInvite.create).not.toHaveBeenCalled();
      expect(m[kind].updateMany).not.toHaveBeenCalled();
      expect(m.email.send).not.toHaveBeenCalled();
      expect(m.audit.log).not.toHaveBeenCalled();
    });

    it.each(["accept", "resend", "revoke"] as const)("%s yabancı büro kartındaki eski daveti değiştirmez", async operation => {
      const m = make();
      m.userInvite.findUnique.mockResolvedValue(validInvite());
      m.userInvite.findFirst.mockResolvedValue(validInvite());
      if (kind === "staffMember") m.lock.mockResolvedValueOnce([]);
      m.lock.mockResolvedValueOnce([{ id: "card", officeId: "foreign" }]);
      m.user.update.mockResolvedValueOnce({ [kind]: { id: "card" } });
      const result = operation === "accept" ? m.svc.accept("raw", "newpassword123") : m.svc[operation](ACTOR, "inv1");
      await expect(result).rejects.toBeInstanceOf(operation === "accept" ? BadRequestException : NotFoundException);
      expect(m.user.update).not.toHaveBeenCalled();
      expect(m.userInvite.update).not.toHaveBeenCalled();
      expect(m[kind].update).not.toHaveBeenCalled();
      expect(m.email.send).not.toHaveBeenCalled();
      expect(m.audit.log).not.toHaveBeenCalled();
    });

    it.each(["accept", "resend"] as const)("%s dondurulmuş kartı eski davetle açmaz", async operation => {
      const m = make();
      m.userInvite.findUnique.mockResolvedValue(validInvite());
      m.userInvite.findFirst.mockResolvedValue(validInvite());
      if (kind === "staffMember") m.lock.mockResolvedValueOnce([]);
      m.lock.mockResolvedValueOnce([{ id: "card", officeId: "own" }]);
      m.lifecycle.mockResolvedValueOnce({ action: "OFFICE_ACCESS_FROZEN" });
      const result = operation === "accept" ? m.svc.accept("raw", "newpassword123") : m.svc.resend(ACTOR, "inv1");
      await expect(result).rejects.toBeInstanceOf(operation === "accept" ? BadRequestException : ConflictException);
      expect(m.user.update).not.toHaveBeenCalled();
      expect(m.userInvite.update).not.toHaveBeenCalled();
      expect(m.email.send).not.toHaveBeenCalled();
    });
  });

  it("[10][11][12] accept geçerli token ile parola set eder, user aktifleşir, consumedAt set", async () => {
    const { svc, prisma, user, userInvite } = make();
    prisma.userInvite.findUnique.mockResolvedValue(validInvite());
    const r = await svc.accept("rawtoken", "newpassword123");
    expect(r).toMatchObject({ ok: true, userId: "u9" });
    const uData = user.update.mock.calls[0][0].data;
    expect(uData.isActive).toBe(true);
    expect(typeof uData.passwordHash).toBe("string");
    expect(uData.passwordHash).not.toBe("newpassword123"); // bcrypt, plaintext değil
    expect(userInvite.update.mock.calls[0][0].data.consumedAt).toBeInstanceOf(Date);
  });

  it("[9] accept audit parola/passwordHash İÇERMEZ + aktifleşen user truthful actor", async () => {
    const { svc, prisma, audit } = make();
    prisma.userInvite.findUnique.mockResolvedValue(validInvite());
    await svc.accept("rawtoken", "newpassword123");
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_ACCEPTED")![0];
    expect(call.userId).toBe("u9"); // aktifleşen kullanıcı
    expect(JSON.stringify(call)).not.toContain("newpassword123");
    expect(JSON.stringify(call).toLowerCase()).not.toContain("passwordhash");
  });

  it("[13] tüketilmiş token tekrar kullanılamaz", async () => {
    const { svc, prisma } = make();
    prisma.userInvite.findUnique.mockResolvedValue({ ...validInvite(), consumedAt: new Date() });
    await expect(svc.accept("r", "newpassword123")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("[14] süresi dolmuş token reddedilir", async () => {
    const { svc, prisma } = make();
    prisma.userInvite.findUnique.mockResolvedValue({ ...validInvite(), expiresAt: new Date(Date.now() - 1000) });
    await expect(svc.accept("r", "newpassword123")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("[15] iptal edilmiş (revoked) token reddedilir", async () => {
    const { svc, prisma } = make();
    prisma.userInvite.findUnique.mockResolvedValue({ ...validInvite(), revokedAt: new Date() });
    await expect(svc.accept("r", "newpassword123")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("[16] yanlış e-posta/tenant binding reddedilir", async () => {
    const a = make();
    a.prisma.userInvite.findUnique.mockResolvedValue({ ...validInvite(), email: "other@x.com" });
    await expect(a.svc.accept("r", "newpassword123")).rejects.toBeInstanceOf(BadRequestException);
    const b = make();
    const inv = validInvite(); inv.user.tenantId = "t2";
    b.prisma.userInvite.findUnique.mockResolvedValue(inv);
    await expect(b.svc.accept("r", "newpassword123")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("[8b] bilinmeyen token reddedilir + tenant'sız AuditLog YAZILMAZ (NOT_FOUND)", async () => {
    const { svc, prisma, audit } = make();
    prisma.userInvite.findUnique.mockResolvedValue(null);
    await expect(svc.accept("badtoken", "newpassword123")).rejects.toBeInstanceOf(BadRequestException);
    // tenant bilinmiyor → tenant-scoped AuditLog'a 'unknown' tenant kaydı YAZILMAZ
    expect(audit.log).not.toHaveBeenCalled();
  });

  describe.each(["issue", "resend", "revoke"] as const)("F04: %s", operation => {
    it.each([
      { id: ACTOR.id, role: "ADMIN", isActive: false },
      { id: ACTOR.id, role: "USER", isActive: true },
      { id: "other", role: "ADMIN", isActive: true },
      null,
    ])("güncel ADMIN yetkisi yoksa yazma ve gönderim yapmaz %#", async actor => {
      const { svc, user, userInvite, lawyer, audit, email } = make({ actor });
      userInvite.findFirst.mockResolvedValue({ id: "inv1", tenantId: ACTOR.tenantId, userId: "u9", email: "a@x.com" });
      const result = operation === "issue" ? svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com" })
        : svc[operation](ACTOR, "inv1");
      await expect(result).rejects.toBeInstanceOf(ForbiddenException);
      for (const write of [user.create, user.update, user.updateMany, lawyer.updateMany, userInvite.create,
        userInvite.update, audit.log, email.send]) expect(write).not.toHaveBeenCalled();
    });
  });

  // ---- resend / revoke ----
  it("[17] resend yeni token üretir (eski tokenHash değişir) + tekrar e-posta", async () => {
    const { svc, prisma, userInvite, email } = make();
    prisma.userInvite.findFirst.mockResolvedValue({ id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com", consumedAt: null, user: { isActive: false } });
    await svc.resend(ACTOR, "inv1");
    const newRaw = rawFromEmail(email);
    const data = userInvite.update.mock.calls[0][0].data;
    expect(data.tokenHash).toBe(hashInviteToken(newRaw));
    expect(data.revokedAt).toBeUndefined(); // revoked state is a CAS precondition, never cleared
    expect(email.send).toHaveBeenCalled();
  });

  it("[18] revoke daveti kullanılamaz yapar (revokedAt set) + audit", async () => {
    const { svc, prisma, userInvite, audit } = make();
    prisma.userInvite.findFirst.mockResolvedValue({ id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com" });
    await svc.revoke(ACTOR, "inv1");
    expect(userInvite.update.mock.calls[0][0].data.revokedAt).toBeInstanceOf(Date);
    expect(audit.log.mock.calls.some((c: any) => c[0].action === "USER_INVITE_REVOKED")).toBe(true);
  });

  it("[OWN-01] revoke bağlı Lawyer'ı unlink eder (userId→null) + audit'e unlinkedLawyer eklenir", async () => {
    const { svc, prisma, lawyer, audit, lock } = make();
    prisma.userInvite.findFirst.mockResolvedValue({ id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com" });
    lock.mockResolvedValueOnce([{ id: "L1" }]);
    prisma.user.update.mockResolvedValueOnce({ lawyer: { id: "L1" } });
    await svc.revoke(ACTOR, "inv1");
    expect(lawyer.update).toHaveBeenCalledWith({ where: { id: "L1", userId: "u9", tenantId: "t1" }, data: { userId: null } });
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_REVOKED")![0];
    expect(call.metadata.unlinkedLawyer).toBe(true);
  });

  it("[OWN-01] revoke bağlı StaffMember'ı unlink eder + audit'e unlinkedStaffMember eklenir", async () => {
    const { svc, prisma, staffMember, audit, lock } = make();
    prisma.userInvite.findFirst.mockResolvedValue({ id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com" });
    lock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "S1" }]);
    prisma.user.update.mockResolvedValueOnce({ staffMember: { id: "S1" } });
    await svc.revoke(ACTOR, "inv1");
    expect(staffMember.update).toHaveBeenCalledWith({ where: { id: "S1", userId: "u9", tenantId: "t1" }, data: { userId: null } });
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_REVOKED")![0];
    expect(call.metadata.unlinkedStaffMember).toBe(true);
  });

  it("[OWN-01] revoke hiçbir profile bağlı değilse unlink metadata YOK (regression)", async () => {
    const { svc, prisma, audit } = make();
    prisma.userInvite.findFirst.mockResolvedValue({ id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com" });
    await svc.revoke(ACTOR, "inv1");
    const call = audit.log.mock.calls.find((c: any) => c[0].action === "USER_INVITE_REVOKED")![0];
    expect(call.metadata.unlinkedLawyer).toBeUndefined();
    expect(call.metadata.unlinkedStaffMember).toBeUndefined();
  });

  it("[21b] flag OFF iken resend çalışmaz", async () => {
    const { svc, userInvite } = make({ enabled: false });
    await expect(svc.resend(ACTOR, "inv1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(userInvite.update).not.toHaveBeenCalled();
  });

  it("[21c] flag OFF iken revoke çalışmaz", async () => {
    const { svc, userInvite } = make({ enabled: false });
    await expect(svc.revoke(ACTOR, "inv1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(userInvite.update).not.toHaveBeenCalled();
  });

  it("[25] accept K1 kimlik köprüsünü (lawyer/staff) BOZMAZ — yalnız passwordHash+isActive günceller", async () => {
    const { svc, prisma, user } = make();
    prisma.userInvite.findUnique.mockResolvedValue(validInvite());
    await svc.accept("rawtoken", "newpassword123");
    const data = user.update.mock.calls[0][0].data;
    expect(Object.keys(data).sort()).toEqual(["isActive", "passwordHash"]);
  });
});

describe("AdminGuard (K1-7) — [19][20]", () => {
  const ctx = (user: any): ExecutionContext =>
    ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;

  it("[20] ADMIN olmayan reddedilir", () => {
    const g = new AdminGuard();
    expect(() => g.canActivate(ctx({ id: "u1", role: "USER" }))).toThrow(ForbiddenException);
  });
  it("[19][20] ADMIN geçer", () => {
    const g = new AdminGuard();
    expect(g.canActivate(ctx({ id: "u1", role: "ADMIN" }))).toBe(true);
  });
});

// ==========================================================================================
// W5-INVITE-LIFECYCLE-I01 — revoke/resend yaşam döngüsü sözleşmesi
//
// Kanıtlanan defekt (2026-08-07 canary'sinde gözlendi): revoke() OWN-01 gereği profil bağını
// çözer; resend() ise daveti (revokedAt=null ile) DİRİLTİR fakat bağı geri kuramaz →
// kullanıcı daveti kabul eder, hesap aktifleşir, profil-türevi yetki SESSİZCE kaybolur.
// Sözleşme: revoke güvenli+audit'li kalır · resend sonrası bağ HER ZAMAN geçerli ·
// silent eligibility loss YOK · tenant/user değişmez · duplicate/replay/cross-tenant RED.
// ==========================================================================================
describe("W5-INVITE-LIFECYCLE-I01 — revoke/resend/issue yaşam döngüsü", () => {
  const pendingUser = (over: any = {}) => ({
    id: "u9", email: "a@x.com", tenantId: "t1", isActive: false, passwordHash: null, ...over,
  });
  /** Adoption değerlendirmesinin okuduğu davet listesi (userInvite.findMany). */
  const invitesOf = (rows: any[]) => rows;

  it("[W5-1] revoke edilmiş davet RESEND EDİLEMEZ (fail-closed; sessiz yetki kaybı önlenir)", async () => {
    const { svc, userInvite, email } = make();
    userInvite.findFirst.mockResolvedValue({
      id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com",
      consumedAt: null, revokedAt: new Date(), user: { isActive: false },
    });
    await expect(svc.resend(ACTOR, "inv1")).rejects.toBeInstanceOf(ConflictException);
    expect(userInvite.update).not.toHaveBeenCalled(); // token diriltilmedi
    expect(email.send).not.toHaveBeenCalled();        // e-posta gönderilmedi
  });

  it("[W5-2] revoke EDİLMEMİŞ davet hâlâ resend edilebilir (regresyon yok)", async () => {
    const { svc, userInvite, email } = make();
    userInvite.findFirst.mockResolvedValue({
      id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com",
      consumedAt: null, revokedAt: null, user: { isActive: false },
    });
    await svc.resend(ACTOR, "inv1");
    expect(userInvite.update).toHaveBeenCalled();
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it("[W5-3] issue(): orphan pending User DEVRALINIR — yeni User açılmaz, profil YENİDEN bağlanır", async () => {
    const { svc, user, lawyer, userInvite, audit } = make();
    user.findFirst.mockResolvedValue(pendingUser());
    userInvite.findMany.mockResolvedValue(invitesOf([{ id: "inv1", consumedAt: null, revokedAt: new Date() }]));
    user.updateMany.mockResolvedValue({ count: 1 });
    lawyer.findFirst.mockResolvedValue({ id: "lw1", userId: null });
    lawyer.updateMany.mockResolvedValue({ count: 1 });

    const res = await svc.issue(ACTOR, { email: "a@x.com", name: "Ad", lawyerId: "lw1" } as any);

    expect(user.create).not.toHaveBeenCalled();                       // duplicate User YOK
    expect(user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "u9", tenantId: "t1", isActive: false, passwordHash: null }) }),
    );
    expect(lawyer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "lw1", tenantId: "t1", userId: null }), data: { userId: "u9" } }),
    );
    expect(userInvite.create).toHaveBeenCalled();                     // taze token
    expect(res.userId).toBe("u9");                                    // AYNI user
    expect(audit.log.mock.calls.at(-1)[0].metadata.adoptedPendingUser).toBe(true);
  });

  it("[W5-4] AKTİF hesap devralınamaz (Conflict) — hesap ele geçirme yolu kapalı", async () => {
    const { svc, user, userInvite } = make();
    user.findFirst.mockResolvedValue(pendingUser({ isActive: true }));
    userInvite.findMany.mockResolvedValue(invitesOf([{ id: "inv1", consumedAt: null, revokedAt: new Date() }]));
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" } as any)).rejects.toBeInstanceOf(ConflictException);
    expect(user.create).not.toHaveBeenCalled();
  });

  it("[W5-5] parolası olan (accept edilmiş) hesap devralınamaz", async () => {
    const { svc, user, userInvite } = make();
    user.findFirst.mockResolvedValue(pendingUser({ passwordHash: "x" }));
    userInvite.findMany.mockResolvedValue(invitesOf([{ id: "inv1", consumedAt: null, revokedAt: new Date() }]));
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" } as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it("[W5-6] consume edilmiş daveti olan pending kayıt devralınamaz (replay koruması)", async () => {
    const { svc, user, userInvite } = make();
    user.findFirst.mockResolvedValue(pendingUser());
    userInvite.findMany.mockResolvedValue(invitesOf([{ id: "inv1", consumedAt: new Date(), revokedAt: null }]));
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" } as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it("[W5-7] revoked daveti OLMAYAN pending kayıt devralınamaz (yalnız orphan senaryosu)", async () => {
    const { svc, user, userInvite } = make();
    user.findFirst.mockResolvedValue(pendingUser());
    userInvite.findMany.mockResolvedValue(invitesOf([{ id: "inv1", consumedAt: null, revokedAt: null }]));
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" } as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it("[W5-8] adoption yarışı: hesap arada aktifleşirse fail-closed (count=0 → Conflict)", async () => {
    const { svc, user, userInvite } = make();
    user.findFirst.mockResolvedValue(pendingUser());
    userInvite.findMany.mockResolvedValue(invitesOf([{ id: "inv1", consumedAt: null, revokedAt: new Date() }]));
    user.updateMany.mockResolvedValue({ count: 0 });
    await expect(svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" } as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it("[W5-9] cross-tenant: sorgu tenant-scoped; devralma başka tenant kaydını GÖREMEZ", async () => {
    const { svc, user, prisma } = make();
    user.findFirst.mockResolvedValue(null);   // farklı tenant → bulunamaz
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" } as any);
    expect(user.findFirst.mock.calls[0][0].where).toEqual(expect.objectContaining({ tenantId: "t1" }));
    expect(user.create).toHaveBeenCalled();   // normal yol: yeni pending User
    expect(prisma.$transaction).toHaveBeenCalled();
  });
});

// ==========================================================================================
// GÜV-01 P3 (DV-201) — davet bağlantısı belirteci adres PARÇASINDA (`#token=`) taşır.
// Sorgu dizesi (`?token=`) sunucu / kenar katmanı erişim günlüklerine ve `Referer` başlığına
// düşebilir; parça tarayıcı dışına gönderilmez. Kabul / tek kullanım / süre davranışı DEĞİŞMEZ.
// ==========================================================================================
describe("GÜV-01 P3 — davet bağlantısı belirteci parçada taşır", () => {
  const BASE = "https://web.example.test";

  /** make() ile aynı sahte bağımlılıklar; yalnız yapılandırmaya WEB_BASE_URL / TTL eklenir. */
  function makeWithConfig(extra: Record<string, string | undefined>) {
    const m = make();
    const config = {
      get: jest.fn((k: string) => (k === "LOGIN_INVITE_PROVISIONING_ENABLED" ? "true" : extra[k])),
    } as any;
    const svc = new UserInviteService(m.prisma, m.audit, m.email, config);
    return { ...m, svc };
  }

  /** E-postadaki bağlantıyı metin VE html gövdesinden çıkarır; ikisi aynı olmalıdır. */
  function linksFromEmail(email: any): { text: URL; html: URL } {
    const sent = email.send.mock.calls.at(-1)[0];
    const textUrl = sent.text.match(/https?:\/\/\S+/)![0];
    const htmlUrl = sent.html.match(/href="([^"]+)"/)![1];
    return { text: new URL(textUrl), html: new URL(htmlUrl) };
  }

  function expectFragmentOnly(url: URL, raw: string) {
    expect(url.origin + url.pathname).toBe(`${BASE}/auth/accept-invite`);
    expect(url.search).toBe("");
    expect(url.searchParams.get("token")).toBeNull();
    expect(url.hash.startsWith("#token=")).toBe(true);
    expect(new URLSearchParams(url.hash.slice(1)).get("token")).toBe(raw);
  }

  it("[P3-1] issue: e-postadaki bağlantı `#token=` taşır, `?token=` / `&token=` TAŞIMAZ (metin + html)", async () => {
    const { svc, email, userInvite } = makeWithConfig({ WEB_BASE_URL: `${BASE}/` });
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
    const raw = rawFromEmail(email);
    expect(userInvite.create.mock.calls[0][0].data.tokenHash).toBe(hashInviteToken(raw));

    const { text, html } = linksFromEmail(email);
    expectFragmentOnly(text, raw);
    expectFragmentOnly(html, raw);
    const sent = email.send.mock.calls.at(-1)[0];
    for (const body of [sent.text, sent.html]) {
      expect(body).not.toMatch(/[?&]token=/);
      expect(body).toContain("/auth/accept-invite#token=");
    }
  });

  it("[P3-2] resend: yeni bağlantı da `#token=` taşır, `?token=` TAŞIMAZ; yeni belirteç özeti kayda yazılır", async () => {
    const { svc, prisma, email, userInvite } = makeWithConfig({ WEB_BASE_URL: BASE });
    prisma.userInvite.findFirst.mockResolvedValue({
      id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com", consumedAt: null, revokedAt: null, user: { isActive: false },
    });
    await svc.resend(ACTOR, "inv1");
    const raw = rawFromEmail(email);
    expect(userInvite.update.mock.calls[0][0].data.tokenHash).toBe(hashInviteToken(raw));
    const { text, html } = linksFromEmail(email);
    expectFragmentOnly(text, raw);
    expectFragmentOnly(html, raw);
  });

  it("[P3-3] süre davranışı DEĞİŞMEZ: varsayılan 72 saat, LOGIN_INVITE_TTL_HOURS verilirse o değer (issue + resend)", async () => {
    const now = new Date("2026-10-16T12:00:00.000Z").getTime();
    const spy = jest.spyOn(Date, "now").mockReturnValue(now);
    try {
      const a = makeWithConfig({ WEB_BASE_URL: BASE });
      const ra = await a.svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
      expect(ra.expiresAt).toBe(new Date(now + 72 * 3600_000).toISOString());
      expect(a.userInvite.create.mock.calls[0][0].data.expiresAt.getTime()).toBe(now + 72 * 3600_000);

      const b = makeWithConfig({ WEB_BASE_URL: BASE, LOGIN_INVITE_TTL_HOURS: "5" });
      const rb = await b.svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
      expect(rb.expiresAt).toBe(new Date(now + 5 * 3600_000).toISOString());

      const c = makeWithConfig({ WEB_BASE_URL: BASE });
      c.prisma.userInvite.findFirst.mockResolvedValue({
        id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com", consumedAt: null, revokedAt: null, user: { isActive: false },
      });
      const rc = await c.svc.resend(ACTOR, "inv1");
      expect(rc.expiresAt).toBe(new Date(now + 72 * 3600_000).toISOString());
    } finally {
      spy.mockRestore();
    }
  });

  it("[P3-4] parçadan alınan belirteç kabulde bir kez geçer; ikinci kullanım ve süresi dolmuş belirteç aynı genel iletiyle reddedilir", async () => {
    const { svc, prisma, email, userInvite, user } = makeWithConfig({ WEB_BASE_URL: BASE });
    await svc.issue(ACTOR, { lawyerId: "L1", email: "a@x.com", name: "Ad" });
    const raw = new URLSearchParams(linksFromEmail(email).text.hash.slice(1)).get("token")!;
    const stored = userInvite.create.mock.calls[0][0].data;
    const row = {
      id: "inv1", tenantId: "t1", userId: "u9", email: "a@x.com", tokenHash: stored.tokenHash,
      expiresAt: stored.expiresAt, consumedAt: null as Date | null, revokedAt: null,
      user: { id: "u9", tenantId: "t1", email: "a@x.com", isActive: false, passwordHash: null },
    };
    // Kayıt yalnız ÖZETLE bulunur: ham belirteç sorguya girmez.
    prisma.userInvite.findUnique.mockImplementation(async (args: any) =>
      args.where.tokenHash === row.tokenHash ? row : null,
    );

    await expect(svc.accept(raw, "newpassword123")).resolves.toMatchObject({ ok: true, userId: "u9" });
    expect(prisma.userInvite.findUnique.mock.calls[0][0]).toEqual({ where: { tokenHash: hashInviteToken(raw) }, include: { user: true } });
    expect(user.update).toHaveBeenCalledTimes(1);

    // Tek kullanım: tüketilmiş kayıt ikinci kez kabul edilmez.
    row.consumedAt = new Date();
    row.user.isActive = true;
    await expect(svc.accept(raw, "newpassword123")).rejects.toThrow("Geçersiz veya süresi dolmuş davet");
    expect(user.update).toHaveBeenCalledTimes(1);

    // Süre: süresi dolmuş kayıt aynı genel iletiyle reddedilir.
    row.consumedAt = null;
    row.user.isActive = false;
    row.expiresAt = new Date(Date.now() - 1000);
    await expect(svc.accept(raw, "newpassword123")).rejects.toThrow("Geçersiz veya süresi dolmuş davet");
    expect(user.update).toHaveBeenCalledTimes(1);
  });
});
