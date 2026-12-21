// K1-7: Güvenli login provisioning servisi (Option C: pending User + UserInvite).
// Gerçek kullanıcı yaratma/davet gönderme YALNIZ admin çağrısıyla + feature flag ON iken olur.
// Bu PR otomatik provisioning YAPMAZ. Ham token/parola asla DB/audit'e yazılmaz.
import {
  Injectable, Logger, BadRequestException, ConflictException,
  ForbiddenException, NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma, UserRole } from "@prisma/client";
import * as bcrypt from "bcrypt";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { EmailProviderService } from "../../notification/email-provider.service";
import { CreateInviteDto } from "./dto/user-invite.dto";
import { generateRawInviteToken, hashInviteToken, redactEmail } from "./user-invite-token.util";
import { ACTIVE_TENANT_LIFECYCLE } from "../../tenant/tenant-lifecycle";

interface InviteActor {
  id: string;
  tenantId: string;
  role?: string;
}

@Injectable()
export class UserInviteService {
  private readonly logger = new Logger(UserInviteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly email: EmailProviderService,
    private readonly config: ConfigService,
  ) {}

  /** Admin write akışı feature flag arkasında (default kapalı → canlı risk yok). */
  private enabled(): boolean {
    return String(this.config.get("LOGIN_INVITE_PROVISIONING_ENABLED") ?? "").toLowerCase() === "true";
  }

  private ttlHours(): number {
    const n = Number.parseInt(String(this.config.get("LOGIN_INVITE_TTL_HOURS") ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : 72;
  }

  /**
   * GÜV-01 P3 (DV-201): ham belirteç adres PARÇASINDA (`#token=`) taşınır, sorgu dizesinde DEĞİL.
   * Parça tarayıcı dışına gönderilmez → sunucu / kenar katmanı erişim günlüklerine ve `Referer`
   * başlığına düşmez. Kabul sayfası belirteci okuyup adresten temizler (accept-invite/page.tsx).
   * Eski `?token=` bağlantıları kendi geçerlilik süreleri boyunca sayfa tarafında desteklenir;
   * süre (`expiresAt`, TTL) ve yeniden gönderim davranışı bu değişiklikle DEĞİŞMEZ.
   * Çağıran: sendInviteEmail (issue + resend).
   */
  private acceptUrl(rawToken: string): string {
    const base = (this.config.get("WEB_BASE_URL") || this.config.get("APP_BASE_URL") || "")
      .toString()
      .replace(/\/+$/, "");
    return `${base}/auth/accept-invite#token=${encodeURIComponent(rawToken)}`;
  }

  /**
   * Admin: gerçek kişi için pending User + invite oluşturur, e-posta gönderir.
   * OWN-01: `dto.lawyerId` veya `dto.staffMemberId` verilirse (karşılıklı dışlayıcı), yeni User
   * AYNI transaction içinde o profile deterministik bağlanır (Lawyer.userId/StaffMember.userId).
   * Fuzzy/email-eşleştirme YOK — bağlam admin'in hangi kişi kartından davet açtığından gelir.
   * K-A1 (owner ek talimatı 30.10.2026): kart ZORUNLU (tam biri); kart aynı kiracıda, AKTİF ve bağsız olmalı; kişi kimliği
   * (ad / soyad) karttan türetilir — istemci beyanı yok sayılır. Kartsız / çift kartlı / yabancı / pasif / bağlı kart denemeleri
   * hesap, davet, bağ, audit ya da e-posta yan etkisi üretmez (kart kontrolü transaction içinde, ilk yazmadan önce).
   * Cagrildigi yerler:
   * - UserInviteController.create() -> POST /auth/invites
   * - office-cap02-identity-binding-invite-issue.ts -> onaylı kart daveti
   */
  async issue(actor: InviteActor, dto: CreateInviteDto) {
    if (!this.enabled()) throw new ForbiddenException("Login invite provisioning devre dışı");
    const email = dto.email.trim().toLowerCase();
    const role = (dto.role ?? "USER") as UserRole;

    if (dto.lawyerId && dto.staffMemberId) {
      throw new BadRequestException("lawyerId ve staffMemberId aynı anda verilemez");
    }
    // K-A1: kartsız davet YOK — hiçbir DB sorgusu / yazma / e-posta bu kontrolden önce yapılmaz (yan etki 0).
    if (!dto.lawyerId && !dto.staffMemberId) {
      throw new BadRequestException("Davet kişi kartından açılır: lawyerId ya da staffMemberId zorunludur");
    }

    // AUTH-01: tenant-scoped email-uniqueness kontrolü. Önceden global (H3) idi; artık
    // AuthService.register()/login() ile hizalı — aynı e-posta farklı tenant'ta zaten var
    // olabilir (@@unique([tenantId,email]) buna izin verir), yalnız AYNI tenant içinde ikinci
    // bir User aynı e-postayla oluşturulamaz.
    const existing = await this.prisma.user.findFirst({
      where: { email, tenantId: actor.tenantId },
    });
    // Adoption değerlendirmesi yalnız çakışma yolunda ek sorgu yapar; yukarıdaki tenant-scoped
    // uniqueness sorgusunun şekli (AUTH-01 sözleşmesi) DEĞİŞMEZ.
    const existingInvites = existing
      ? await this.prisma.userInvite.findMany({
          where: { userId: existing.id, tenantId: actor.tenantId },
          select: { id: true, consumedAt: true, revokedAt: true },
        })
      : [];
    // W5-INVITE-LIFECYCLE-I01: iptal edilmiş davetin ORPHAN pending User'ı, aynı e-postayla
    // yeni davet açılmasını kalıcı biçimde bloklardı (tenant-scoped e-posta tekilliği) ve
    // profil bağı yeniden kurulamadığı için hesap ölü kalırdı. ADOPTION koşulu DAR:
    // aynı tenant · hiç aktifleşmemiş (isActive=false, passwordHash=null) · TÜM davetleri
    // consume edilmemiş ve en az biri revoked. Aktif/parolası olan hesap ASLA devralınmaz.
    const adoptable =
      !!existing &&
      existing.isActive === false &&
      existing.passwordHash === null &&
      existingInvites.length > 0 &&
      existingInvites.every((i) => i.consumedAt === null) &&
      existingInvites.some((i) => i.revokedAt !== null);
    if (existing && !adoptable) throw new ConflictException("Bu e-posta adresi zaten kullanılıyor");

    const raw = generateRawInviteToken();
    const tokenHash = hashInviteToken(raw);
    const expiresAt = new Date(Date.now() + this.ttlHours() * 3600_000);

    const created = await this.prisma.$transaction(async (tx) => {
      // Pasifleştirme ve iptalle aynı sıra: bağlı hesap açılmadan veya devralınmadan önce
      // kart kilitlenir. Bekleme sonrası aktiflik ve hesap bağı güncel satırdan okunur.
      // K-A1: kart aynı kiracıda, AKTİF (davete uygun) ve henüz bir hesaba bağlı değil; ad / soyad KARTTAN.
      let person: { name: string; surname: string; source: "LAWYER_CARD" | "STAFF_CARD" } | null = null;
      if (dto.lawyerId) {
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Lawyer" WHERE "id" = ${dto.lawyerId} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
        const lawyer = await tx.lawyer.findFirst({
          where: { id: dto.lawyerId, tenantId: actor.tenantId, isActive: true },
          select: { id: true, userId: true, name: true, surname: true },
        });
        if (!lawyer || locked.length !== 1) throw new BadRequestException("Avukat bulunamadı, tenant dışı ya da pasif");
        if (lawyer.userId) throw new ConflictException("Bu avukat zaten bir kullanıcıya bağlı");
        person = { name: lawyer.name, surname: lawyer.surname, source: "LAWYER_CARD" };
      }
      if (dto.staffMemberId) {
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "StaffMember" WHERE "id" = ${dto.staffMemberId} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
        const staff = await tx.staffMember.findFirst({
          where: { id: dto.staffMemberId, tenantId: actor.tenantId, isActive: true },
          select: { id: true, userId: true, firstName: true, lastName: true },
        });
        if (!staff || locked.length !== 1) throw new BadRequestException("Personel bulunamadı, tenant dışı ya da pasif");
        if (staff.userId) throw new ConflictException("Bu personel zaten bir kullanıcıya bağlı");
        person = { name: staff.firstName, surname: staff.lastName, source: "STAFF_CARD" };
      }
      if (!person) throw new BadRequestException("Davet kişi kartından açılır: lawyerId ya da staffMemberId zorunludur");

      // W5-INVITE-LIFECYCLE-I01: adoptable orphan pending User varsa YENİ user AÇILMAZ —
      // aynı kayıt devralınır (tenant/e-posta DEĞİŞMEZ; pending durum korunur). Aksi hâlde
      // yeni pending User oluşturulur. Race-guard: adoption yalnız hâlâ pending olan satırı
      // günceller; başka bir akış hesabı aktive ettiyse count=0 → fail-closed.
      let user: { id: string };
      if (adoptable && existing) {
        // İki farklı kartın aynı hesabı devralma yarışında her biri kendi kartını tutar.
        // User kilidinden sonraki ayrı sorgu, beklerken commit edilen diğer kart bağını görür.
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${existing.id} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
        const claimed = await tx.user.updateMany({
          where: {
            id: existing.id, tenantId: actor.tenantId, email, isActive: false, passwordHash: null,
            lawyer: null, staffMember: null,
            userInvites: {
              some: { tenantId: actor.tenantId, revokedAt: { not: null } },
              none: { tenantId: actor.tenantId, consumedAt: { not: null } },
            },
          },
          data: { name: person.name, surname: person.surname, role }, // K-A1: karttan
        });
        if (claimed.count === 0) {
          throw new ConflictException("Bu e-posta adresi zaten kullanılıyor");
        }
        user = { id: existing.id };
      } else {
        user = await tx.user.create({
          data: {
            tenantId: actor.tenantId,
            email,
            passwordHash: null, // pending: parola kullanıcı tarafından accept'te belirlenir
            name: person.name, // K-A1: karttan (istemci beyanı yok sayılır)
            surname: person.surname,
            role,
            isActive: false, // pending: login() + validate() bunu reddeder
          },
        });
      }

      // Race-safe bağlama: WHERE userId:null koşulu, eşzamanlı iki davetin aynı profile
      // yarışmasını engeller (disposition-posting.service.ts'teki updateMany deseniyle aynı).
      if (dto.lawyerId) {
        const linked = await tx.lawyer.updateMany({
          where: { id: dto.lawyerId, tenantId: actor.tenantId, userId: null },
          data: { userId: user.id },
        });
        if (linked.count === 0) throw new ConflictException("Avukat eşzamanlı olarak başka bir kullanıcıya bağlandı");
      }
      if (dto.staffMemberId) {
        const linked = await tx.staffMember.updateMany({
          where: { id: dto.staffMemberId, tenantId: actor.tenantId, userId: null },
          data: { userId: user.id },
        });
        if (linked.count === 0) throw new ConflictException("Personel eşzamanlı olarak başka bir kullanıcıya bağlandı");
      }

      const invite = await tx.userInvite.create({
        data: { tenantId: actor.tenantId, userId: user.id, email, tokenHash, expiresAt, invitedById: actor.id },
      });
      return { user, invite, person };
    });

    await this.sendInviteEmail(email, raw);
    await this.writeAudit("USER_INVITE_ISSUED", actor.tenantId, actor.id, {
      inviteId: created.invite.id, userId: created.user.id,
      emailRedacted: redactEmail(email), expiresAt: expiresAt.toISOString(), result: "ISSUED",
      // W5-INVITE-LIFECYCLE-I01: orphan pending User devralındıysa iz bırak (yeni User AÇILMADI).
      ...(adoptable ? { adoptedPendingUser: true } : {}),
      identitySource: created.person.source, // K-A1: kimlik kaynağı kart
      ...(dto.lawyerId ? { linkedLawyerId: dto.lawyerId } : {}),
      ...(dto.staffMemberId ? { linkedStaffMemberId: dto.staffMemberId } : {}),
    });
    return { inviteId: created.invite.id, userId: created.user.id, email: redactEmail(email), expiresAt: expiresAt.toISOString() };
  }

  /** Admin: yeni token üret (eski token aynı kaydı güncelleyerek GEÇERSİZ olur), tekrar e-posta. */
  async resend(actor: InviteActor, inviteId: string) {
    if (!this.enabled()) throw new ForbiddenException("Login invite provisioning devre dışı");
    const invite = await this.prisma.userInvite.findFirst({
      where: { id: inviteId, tenantId: actor.tenantId },
      include: { user: true },
    });
    if (!invite) throw new NotFoundException("Davet bulunamadı");
    if (invite.consumedAt) throw new ConflictException("Davet zaten kabul edilmiş");
    if (invite.user?.isActive) throw new ConflictException("Kullanıcı zaten aktif");
    // W5-INVITE-LIFECYCLE-I01: revoke() OWN-01 gereği hedef User'a bağlı Lawyer/StaffMember
    // profilini AYNI transaction'da çözer. resend() ise yalnız token/expiry yeniler — profil
    // bağını GERİ KURAMAZ (davet kaydı hangi profile bağlıydı bilgisini taşımaz). Bu yüzden
    // iptal edilmiş bir daveti resend ile "diriltmek" bağı kopuk bir pending User üretirdi:
    // kullanıcı daveti kabul eder, hesap aktifleşir, fakat profil bağı — dolayısıyla
    // profil-türevi yetki (ör. approver eligibility) — SESSİZCE kaybolurdu.
    // Fail-closed: iptal edilmiş davet resend EDİLEMEZ; yeniden davet issue() ile açılır
    // (issue orphan pending User'ı devralır ve profili yeniden bağlar).
    if (invite.revokedAt) {
      throw new ConflictException(
        "İptal edilmiş davet yeniden gönderilemez; yeni davet oluşturun (profil bağı yeniden kurulmalıdır).",
      );
    }

    const raw = generateRawInviteToken();
    const tokenHash = hashInviteToken(raw);
    const expiresAt = new Date(Date.now() + this.ttlHours() * 3600_000);
    try {
      await this.prisma.$transaction(async tx => {
        await tx.user.update({ where: this.pendingUserWhere(invite), data: { isActive: false } });
        await tx.userInvite.update({
          where: { id: invite.id, tenantId: actor.tenantId, tokenHash: invite.tokenHash, consumedAt: null, revokedAt: null },
          data: { tokenHash, expiresAt },
        });
        await this.writeAudit("USER_INVITE_RESENT", actor.tenantId, actor.id, {
          inviteId: invite.id, userId: invite.userId, emailRedacted: redactEmail(invite.email),
          expiresAt: expiresAt.toISOString(), result: "RESENT",
        }, tx);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new ConflictException("Davet veya kullanıcı durumu değişti; yeniden gönderilmedi");
      }
      throw error;
    }

    await this.sendInviteEmail(invite.email, raw);
    return { inviteId: invite.id, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Admin: daveti iptal et (token kullanılamaz olur). User pending kalır (silinmez).
   * OWN-01: bu invite'ın hedef User'ına issue() sırasında bağlanmış bir Lawyer/StaffMember varsa
   * (userId eşleşmesiyle, deterministik), bağlantı da AYNI transaction'da çözülür — aksi halde
   * profil kalıcı biçimde ölü bir pending kullanıcıya kilitli kalır ve yeni davet açılamaz.
   * Cagrildigi yerler:
   * - UserInviteController.revoke() -> POST /auth/invites/:id/revoke
   */
  async revoke(actor: InviteActor, inviteId: string) {
    if (!this.enabled()) throw new ForbiddenException("Login invite provisioning devre dışı");
    const invite = await this.prisma.userInvite.findFirst({
      where: { id: inviteId, tenantId: actor.tenantId },
      include: { user: true },
    });
    if (!invite) throw new NotFoundException("Davet bulunamadı");

    if (invite.consumedAt) throw new ConflictException("Davet zaten kabul edilmiş");
    if (invite.revokedAt) return { inviteId: invite.id, revoked: true };

    try {
      await this.prisma.$transaction(async (tx) => {
        // Match deactivation and assignment: Lawyer → StaffMember → User.
        const [lawyer] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Lawyer" WHERE "userId" = ${invite.userId} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
        const [staff] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "StaffMember" WHERE "userId" = ${invite.userId} AND "tenantId" = ${actor.tenantId} FOR UPDATE`;
        const current = await tx.user.update({
          where: this.pendingUserWhere(invite), data: { isActive: false },
          select: { lawyer: { select: { id: true } }, staffMember: { select: { id: true } } },
        });
        // Boş kilit sonucu yeni bağı engellemez. Yalnız kilitlenmiş kartları çöz.
        if (current.lawyer?.id !== lawyer?.id || current.staffMember?.id !== staff?.id) {
          throw new ConflictException("Davetin kişi bağlantısı değişti; iptal edilmedi");
        }
        await tx.userInvite.update({
          where: { id: invite.id, tenantId: actor.tenantId, tokenHash: invite.tokenHash, consumedAt: null, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        const link = { userId: invite.userId, tenantId: actor.tenantId };
        if (lawyer) await tx.lawyer.update({ where: { id: lawyer.id, ...link }, data: { userId: null } });
        if (staff) await tx.staffMember.update({ where: { id: staff.id, ...link }, data: { userId: null } });
        await this.writeAudit("USER_INVITE_REVOKED", actor.tenantId, actor.id, {
          inviteId: invite.id, userId: invite.userId, result: "REVOKED",
          ...(lawyer ? { unlinkedLawyer: true } : {}),
          ...(staff ? { unlinkedStaffMember: true } : {}),
        }, tx);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new ConflictException("Davet veya kullanıcı durumu değişti; iptal edilmedi");
      }
      throw error;
    }
    return { inviteId: invite.id, revoked: true };
  }

  /** Admin: bekleyen davetleri listele (maskeli e-posta). */
  async list(actor: InviteActor, status?: string) {
    const where: Record<string, unknown> = { tenantId: actor.tenantId };
    if (!status || status === "pending") {
      where.consumedAt = null;
      where.revokedAt = null;
      where.expiresAt = { gt: new Date() };
    }
    const invites = await this.prisma.userInvite.findMany({
      where, orderBy: { createdAt: "desc" }, take: 200,
      select: { id: true, userId: true, email: true, expiresAt: true, createdAt: true, consumedAt: true, revokedAt: true },
    });
    return invites.map((i) => ({
      inviteId: i.id, userId: i.userId, email: redactEmail(i.email),
      expiresAt: i.expiresAt, createdAt: i.createdAt,
      consumed: !!i.consumedAt, revoked: !!i.revokedAt,
    }));
  }

  /** Public: ham token + kullanıcının belirlediği parola → User aktifleşir. */
  async accept(rawToken: string, password: string) {
    if (!rawToken || !password) throw new BadRequestException("Token ve parola zorunludur");
    const tokenHash = hashInviteToken(rawToken);
    const invite = await this.prisma.userInvite.findUnique({ where: { tokenHash }, include: { user: true } });

    if (!invite) {
      // Token bulunamadı (geçersiz/forged): tenant BİLİNMİYOR. AuditLog tenant-scoped olduğu için
      // sahte 'unknown' tenant'a kayıt YAZMAYIZ (tenant-isolation'ı bozar + enumeration gürültüsü).
      // Yalnız best-effort log (PII/token YOK).
      this.logger.warn("Geçersiz invite token denemesi (NOT_FOUND)");
      throw new BadRequestException("Geçersiz veya süresi dolmuş davet");
    }
    const fail = async (reasonCode: string) => {
      await this.writeAudit("USER_INVITE_FAILED", invite.tenantId, invite.userId ?? null, {
        inviteId: invite.id, result: "FAILED", reasonCode,
      });
      throw new BadRequestException("Geçersiz veya süresi dolmuş davet");
    };
    if (invite.revokedAt) return fail("REVOKED");
    if (invite.consumedAt) return fail("CONSUMED");
    if (invite.expiresAt.getTime() < Date.now()) return fail("EXPIRED");
    if (!invite.user) return fail("USER_MISSING");
    if (invite.user.isActive) return fail("ALREADY_ACTIVE");
    if (invite.user.passwordHash !== null) return fail("NOT_PENDING");
    if (invite.email !== invite.user.email) return fail("EMAIL_MISMATCH");
    if (invite.tenantId !== invite.user.tenantId) return fail("TENANT_MISMATCH");

    const passwordHash = await bcrypt.hash(password, 10);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.user.update({ where: this.pendingUserWhere(invite, true), data: { passwordHash, isActive: true } });
        await tx.userInvite.update({
          where: { id: invite.id, tenantId: invite.tenantId, userId: invite.userId, tokenHash, consumedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
          data: { consumedAt: new Date() },
        });
        await this.writeAudit("USER_INVITE_ACCEPTED", invite.tenantId, invite.userId, {
          inviteId: invite.id, userId: invite.userId, result: "ACCEPTED",
        }, tx);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new BadRequestException("Geçersiz veya süresi dolmuş davet");
      }
      throw error;
    }
    return { ok: true, userId: invite.userId };
  }

  private async sendInviteEmail(email: string, rawToken: string) {
    const url = this.acceptUrl(rawToken);
    const r = await this.email.send({
      to: email,
      subject: "Hesap davetiniz — parolanızı belirleyin",
      text: `Hesabınız oluşturuldu. Parolanızı belirlemek için: ${url}\nBu bağlantı tek kullanımlıktır ve kısa süre sonra geçersiz olur.`,
      html: `<p>Hesabınız oluşturuldu. Parolanızı belirlemek için aşağıdaki bağlantıya tıklayın:</p>` +
        `<p><a href="${url}">Parola belirle</a></p>` +
        `<p>Bu bağlantı tek kullanımlıktır ve kısa süre sonra geçersiz olur.</p>`,
    });
    // Log'a e-posta (maskeli bile olsa) yazma → CI-2 PII log gate. errorCode teşhis için yeterli.
    if (!r.success) this.logger.warn(`Invite e-postası gönderilemedi: ${r.errorCode}`);
  }

  /** Callers: accept/resend/revoke. Pending snapshots cannot reactivate a changed account/profile. */
  private pendingUserWhere(invite: { userId: string; tenantId: string; email: string; user?: { updatedAt?: Date } | null }, activation = false): Prisma.UserWhereUniqueInput {
    return {
      id: invite.userId, tenantId: invite.tenantId, email: invite.email,
      isActive: false, passwordHash: null, updatedAt: invite.user?.updatedAt,
      // Revocation must remain possible for an inactive tenant/profile; only activation checks these states.
      ...(activation ? { tenant: { lifecycle: ACTIVE_TENANT_LIFECYCLE } } : {}),
      AND: activation ? [
        { OR: [{ lawyer: null }, { lawyer: { tenantId: invite.tenantId, isActive: true } }] },
        { OR: [{ staffMember: null }, { staffMember: { tenantId: invite.tenantId, isActive: true } }] },
      ] : undefined,
    };
  }

  private async writeAudit(action: string, tenantId: string, userId: string | null, metadata: Record<string, any>, tx?: Prisma.TransactionClient) {
    // Ham token / parola / passwordHash ASLA metadata'ya yazılmaz.
    const input = {
      tenantId, action, entityType: "USER_INVITE",
      entityId: typeof metadata.inviteId === "string" ? metadata.inviteId : undefined,
      userId: userId ?? undefined,
      metadata,
    };
    if (tx) await this.audit.logInTransaction(tx, input);
    else await this.audit.log(input);
  }
}
