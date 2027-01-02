import { assertNotOffboardingInTx } from "../../office-lifecycle/access-state";
// F02 K-A1 — hesabı kişi kartına bağlama (owner kararı 31.10.2026; karar listesi R04 §B B-1 seçenek (b): dar ürün ucu).
// Paket A E-2 önkoşulu: geçiş öncesi KARTSIZ AKTİF hesaplar kimlik bayrağı açılınca duyarlı onaylarda 403 alır; bu uç
// mevcut OWN-01 bağ modelini (Lawyer.userId / StaffMember.userId @unique) kullanır — yeni kimlik mimarisi AÇILMAZ.
// Kurallar: ADMIN (controller: JwtAuthGuard + ViewerWriteDenyGuard + AdminGuard); aynı kiracı; hesap AKTİF ve BAĞSIZ; kart AKTİF ve
// BAĞSIZ; TAM BİR kart. Yarış: hesap satırı FOR UPDATE ile kilitlenir (aynı hesaba eşzamanlı iki bağlama serileşir), kart bağlama
// WHERE userId IS NULL koşullu updateMany (count 0 → 409, transaction geri alınır). Audit AYNI transaction'da; kişisel veri yazılmaz.
// Hesabın ad / soyad / rol / parola / isActive alanları DEĞİŞMEZ; e-posta GÖNDERİLMEZ; env bayrağına bağlı DEĞİL.
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@/prisma/prisma.service";
import { assertManagerContinuityInTx, lockManagerScopeInTx } from "../../person-availability/manager-continuity";
import { AuditService } from "../../audit/audit.service";
import { APPROVAL_IDENTITY_LINK_PROTECTED, assertApprovalIdentityManageable, assertFinanceAccountManageable } from "../../work-scope-permission/finance-authority-protection";
import { isValidTckn } from "../../../common/identity-validation.util";
import { LinkAccountToCardDto } from "./dto/account-card-link.dto";

type LinkCard = { id: string; officeId: string | null; userId: string | null };

export type AccountCardType = "LAWYER" | "STAFF";

export interface AccountCardLinkResult {
  userId: string;
  cardType: AccountCardType;
  cardId: string;
  /** Kartta geçerli TCKN var mı → approval-identity yüklemi bu hesabı KANITLI sayar (K-A1 sınır bayrağı açılınca 403 almaz). */
  identityProofReady: boolean;
}

export interface UnlinkedUserRow {
  id: string;
  email: string;
  name: string;
  surname: string;
  role: string;
  /** passwordHash null = parola belirlenmemiş (bekleyen / süresi geçmiş davet) — ayrı işlenir, hash DÖNMEZ. */
  pendingInvite: boolean;
}

export const ACCOUNT_CARD_LINK_AUDIT_ACTION = "USER_CARD_LINKED";

@Injectable()
export class AccountCardLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Eşleme adayları: aynı kiracıda AKTİF ve hiçbir karta bağlı olmayan hesaplar (ADMIN). Parola hash'i dönmez. */
  async listUnlinkedUsers(actor: { tenantId: string }): Promise<UnlinkedUserRow[]> {
    const rows = await this.prisma.user.findMany({
      where: { tenantId: actor.tenantId, isActive: true, lawyer: { is: null }, staffMember: { is: null } },
      select: { id: true, email: true, name: true, surname: true, role: true, passwordHash: true },
      orderBy: [{ surname: "asc" }, { name: "asc" }],
    });
    return rows.map((r) => ({ id: r.id, email: r.email, name: r.name, surname: r.surname, role: String(r.role), pendingInvite: r.passwordHash === null }));
  }

  /** Çağrıldığı yerler: AccountCardLinkController.link → POST /auth/account-card-links. */
  async link(actor: { id: string; tenantId: string }, dto: LinkAccountToCardDto): Promise<AccountCardLinkResult> {
    if (!actor.id || !actor.tenantId) throw new ForbiddenException("Yönetici doğrulanamadı");
    if (dto.lawyerId && dto.staffMemberId) throw new BadRequestException("lawyerId ve staffMemberId aynı anda verilemez");
    if (!dto.lawyerId && !dto.staffMemberId) throw new BadRequestException("Bağlanacak kişi kartı zorunludur: lawyerId ya da staffMemberId");
    if (!dto.userId) throw new BadRequestException("userId zorunludur");

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockManagerScopeInTx(tx, actor.tenantId);
      // Hesapla birlikte bağlanacak kartı ve mevcut kart bağlarını aynı sırada kilitle.
      const ids = Prisma.join([...new Set([actor.id, dto.userId])]);
      const lawyers = await tx.$queryRaw<LinkCard[]>`
        SELECT "id", "officeId", "userId" FROM "Lawyer" WHERE "tenantId" = ${actor.tenantId}
          AND ("id" = ${dto.lawyerId || null} OR "userId" IN (${ids})) ORDER BY "id" FOR UPDATE`;
      const staff = await tx.$queryRaw<LinkCard[]>`
        SELECT "id", "officeId", "userId" FROM "StaffMember" WHERE "tenantId" = ${actor.tenantId}
          AND ("id" = ${dto.staffMemberId || null} OR "userId" IN (${ids})) ORDER BY "id" FOR UPDATE`;
      const accounts = await tx.$queryRaw<{ id: string; role: string; isActive: boolean }[]>`
        SELECT "id", "role", "isActive" FROM "User" WHERE "tenantId" = ${actor.tenantId}
          AND "id" IN (${ids}) ORDER BY "id" FOR UPDATE`;
      // Kart → hesap FK'sı tenant içermiyor. User kilidini beklerken tamamlanmış veya
      // başka kiracıdaki bağları "kartsız" saymadan yalnız bağ varlığını yeniden ölç.
      const links = await tx.$queryRaw<{ id: string; hasLawyer: boolean; hasStaff: boolean }[]>`
        SELECT u."id",
          EXISTS (SELECT 1 FROM "Lawyer" WHERE "userId" = u."id") AS "hasLawyer",
          EXISTS (SELECT 1 FROM "StaffMember" WHERE "userId" = u."id") AS "hasStaff"
        FROM "User" u WHERE u."tenantId" = ${actor.tenantId} AND u."id" IN (${ids})`;
      const matchesLockedCards = (id: string) => links.some(link =>
        link.id === id && link.hasLawyer === lawyers.some(c => c.userId === id) &&
        link.hasStaff === staff.some(c => c.userId === id));
      const cards = [...lawyers, ...staff];
      const office = cards.some(c => c.officeId !== null)
        ? await tx.office.findUnique({ where: { tenantId: actor.tenantId }, select: { id: true } })
        : null;
      const inOffice = (card: LinkCard) => card.officeId === null || card.officeId === office?.id;
      if (!accounts.some(u => u.id === actor.id && u.isActive && u.role === "ADMIN") ||
          !matchesLockedCards(actor.id) || cards.some(c => c.userId === actor.id && !inOffice(c))) {
        throw new ForbiddenException("Bu işlem için aktif ADMIN yetkisi gerekir");
      }
      const user = accounts.find(u => u.id === dto.userId);
      if (!user || !matchesLockedCards(user.id)) throw new NotFoundException("Hesap bulunamadı ya da kiracı dışı");
      if (!user.isActive) throw new ConflictException("Pasif hesap kişi kartına bağlanmaz");
      if (cards.some(c => c.userId === user.id)) throw new ConflictException("Hesap zaten bir kişi kartına bağlı");
      // Owner kararı 27.12.2026, soru 51 (B): kart, onay ayrılığının dayandığı kişi kimliğini taşır. Mali yetki sahibinin ve ikinci
      // mali yetkilinin hesabına kartı başkası bağlayamaz; yoksa yönetici bu hesapların kim sayılacağını belirlerdi.
      // S39 (owner 31.12.2026): bağlayan yalnız mali yetki sahibidir; ikinci mali yetkili kendi hesabına da bağlayamaz.
      await assertFinanceAccountManageable(tx, actor.tenantId, actor.id, user.id);

      // Kimlikli kartı (geçerli TCKN) yalnız mali yetki sahibi bağlar: kartsız yönetici kendi hesabına başka TCKN'li kart bağlayıp
      // kendi talebini öteki hesabıyla onaylayamaz. TCKN'siz kartı yönetici bağlar; o hesap kanıtsız kalır, TCKN'yi sahip doldurur.
      const assertCardIdentity = (cardTckn: string | null) =>
        assertApprovalIdentityManageable(tx, actor.tenantId, actor.id, user.id, null, cardTckn, APPROVAL_IDENTITY_LINK_PROTECTED);

      const candidate = dto.lawyerId
        ? lawyers.find(c => c.id === dto.lawyerId)
        : staff.find(c => c.id === dto.staffMemberId);

      let cardType: AccountCardType;
      let cardId: string;
      let tckn: string | null;
      if (dto.lawyerId) {
        const card = await tx.lawyer.findFirst({
          where: { id: dto.lawyerId, tenantId: actor.tenantId, isActive: true },
          select: { id: true, userId: true, tckn: true },
        });
        if (!card || !candidate || !inOffice(candidate)) throw new NotFoundException("Avukat kartı bulunamadı, kiracı dışı ya da pasif");
        if (card.userId) throw new ConflictException("Bu avukat kartı zaten bir hesaba bağlı");
        await assertCardIdentity(card.tckn);
        // Yarış güvenliği: WHERE userId IS NULL — eşzamanlı iki bağlama denemesinden yalnız biri satırı günceller.
        await assertNotOffboardingInTx(tx, actor.tenantId, "LAWYER", card.id);
        const linked = await tx.lawyer.updateMany({ where: { id: card.id, tenantId: actor.tenantId, isActive: true, userId: null }, data: { userId: user.id } });
        if (linked.count !== 1) throw new ConflictException("Avukat kartı eşzamanlı olarak başka bir hesaba bağlandı");
        cardType = "LAWYER"; cardId = card.id; tckn = card.tckn;
      } else {
        const card = await tx.staffMember.findFirst({
          where: { id: dto.staffMemberId, tenantId: actor.tenantId, isActive: true },
          select: { id: true, userId: true, tckn: true },
        });
        if (!card || !candidate || !inOffice(candidate)) throw new NotFoundException("Personel kartı bulunamadı, kiracı dışı ya da pasif");
        if (card.userId) throw new ConflictException("Bu personel kartı zaten bir hesaba bağlı");
        await assertCardIdentity(card.tckn);
        await assertManagerContinuityInTx(tx, actor.tenantId, user.id, "STAFF_LINK");
        await assertNotOffboardingInTx(tx, actor.tenantId, "STAFF", card.id);
        const linked = await tx.staffMember.updateMany({ where: { id: card.id, tenantId: actor.tenantId, isActive: true, userId: null }, data: { userId: user.id } });
        if (linked.count !== 1) throw new ConflictException("Personel kartı eşzamanlı olarak başka bir hesaba bağlandı");
        cardType = "STAFF"; cardId = card.id; tckn = card.tckn;
      }
      const identityProofReady = isValidTckn(tckn);
      // Kişisel veri YOK: e-posta / ad / TCKN yazılmaz; yalnız kimlikler + boolean.
      await this.audit.logInTransaction(tx, {
        tenantId: actor.tenantId,
        action: ACCOUNT_CARD_LINK_AUDIT_ACTION,
        entityType: "USER",
        entityId: user.id,
        userId: actor.id,
        metadata: { targetUserId: user.id, cardType, cardId, identityProofReady, source: "ACCOUNT_CARD_LINK" },
      });
      return { userId: user.id, cardType, cardId, identityProofReady };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}
