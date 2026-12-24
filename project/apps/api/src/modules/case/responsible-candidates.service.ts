import { assertNotOffboardingInTx } from "../office-lifecycle/access-state";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
  NotFoundException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { lockCaseOrderForChange } from "@/common/case-task-order";
import { CaseViewScopeService, requireCaseViewScope } from "./case-view-scope.service";
import { PrismaService } from "@/prisma/prisma.service";
import { AuditService } from "../audit/audit.service";

// M2-G2: "Dosya Sorumlusu" picker kaynağı. Gerçek kişi adayları = aktif Lawyer + aktif StaffMember.
// İZOLE servis (case.service.ts'e DOKUNULMAZ — paralel LEGACY-READER WIP'i orada). Salt-okuma.
// M2-G3a: + Dosya Sorumlusu atama (assignResponsiblePerson) eklendi — yine İZOLE, case.service.ts'e dokunmadan.

export type ResponsibleCandidateType = "LAWYER" | "STAFF";

export interface ResponsibleCandidate {
  type: ResponsibleCandidateType;
  id: string;
  displayName: string; // "Av. Ulaş Hüseyin Telli" / "Büşra Atmaca"
  subtitle: string; // "Avukat" / "Sekreter"
}

// M2-G3b: dosyanın mevcut Dosya Sorumlusu. isLegacy=true → eski sorumluPersonel (User) fallback'i.
export interface CurrentResponsiblePerson {
  type: "LAWYER" | "STAFF" | "LEGACY_USER";
  id: string;
  displayName: string;
  subtitle: string;
  isLegacy: boolean;
}

// LawyerRank → Türkçe etiket (subtitle)
const LAWYER_RANK_LABEL: Record<string, string> = {
  PARTNER: "Ortak Avukat",
  MANAGER: "Yönetici Avukat",
  AUTHORIZED: "Yetkili Avukat",
  LAWYER: "Avukat",
  INTERN: "Stajyer Avukat",
};

// StaffType → Türkçe etiket (subtitle)
const STAFF_TYPE_LABEL: Record<string, string> = {
  STAJYER_AVUKAT: "Stajyer Avukat",
  OFIS_KATIBI: "Ofis Katibi",
  ADLI_KATIP: "Adli Katip",
  SEKRETER: "Sekreter",
  MUHASEBE: "Muhasebe",
  ARSIV: "Arşiv Sorumlusu",
  DIGER: "Diğer",
};

/** Sihirbazın dosya ekibi avukat seçimi için dar aday: yalnız seçim alanları (kimlik / iletişim / yetki alanı YOK). */
export interface CaseLawyerCandidate {
  id: string;
  name: string;
  surname: string;
  title: string | null;
  lawyerRank: string;
  barNumber: string | null;
  barCity: string | null;
  canSign: boolean;
  isDefaultForNewCases: boolean;
  isActive: boolean;
}

const squish = (s: string) => s.replace(/\s+/g, " ").trim();

// Ortak biçimlendirme — hem aday listesi (G2) hem mevcut-sorumlu okuması (G3b) hem
// personel raporu (G5b: report.service) kullanır → tek-kaynak display, drift yok.
export const formatLawyer = (l: {
  id: string;
  name: string;
  surname: string;
  title: string | null;
  lawyerRank: string;
}): ResponsibleCandidate => {
  const prefix =
    (l.title && l.title.trim()) || (l.lawyerRank === "INTERN" ? "Stj. Av." : "Av.");
  return {
    type: "LAWYER",
    id: l.id,
    displayName: squish(`${prefix} ${l.name} ${l.surname}`),
    subtitle: LAWYER_RANK_LABEL[l.lawyerRank] ?? "Avukat",
  };
};

export const formatStaff = (s: {
  id: string;
  firstName: string;
  lastName: string;
  staffType: string;
}): ResponsibleCandidate => ({
  type: "STAFF",
  id: s.id,
  displayName: squish(`${s.firstName} ${s.lastName}`),
  subtitle: STAFF_TYPE_LABEL[s.staffType] ?? "Personel",
});

/**
 * M2-A3a: Dosya Sorumlusu (gerçek kişi) seçimini doğrular + çözer (DB YAZMAZ).
 * assign (allowNone=false → tam bir) ve create (allowNone=true → en fazla bir) ORTAK kullanır.
 * - both-set → 400 · none + !allowNone → 400 · none + allowNone → {null, null} (sahipsiz, meşru)
 * - lawyer: aktif + canBeResponsible + aynı tenant · staff: aktif + aynı tenant · değilse → 400
 * Cross-tenant/pasif aday: tenant-scoped sorgu eşleşmez → otomatik reddedilir.
 */
export async function validateResponsibleSelection(
  prisma: Pick<Prisma.TransactionClient, "lawyer" | "staffMember">,
  tenantId: string,
  dto: { responsibleLawyerId?: string; responsibleStaffId?: string },
  opts: { allowNone: boolean }
): Promise<{ responsibleLawyerId: string | null; responsibleStaffId: string | null }> {
  const lawyerId = dto.responsibleLawyerId?.trim() || undefined;
  const staffId = dto.responsibleStaffId?.trim() || undefined;

  if (lawyerId && staffId) {
    throw new BadRequestException(
      "Yalnız bir Dosya Sorumlusu tipi seçilebilir (avukat VEYA personel)."
    );
  }
  if (!lawyerId && !staffId) {
    if (opts.allowNone) return { responsibleLawyerId: null, responsibleStaffId: null };
    throw new BadRequestException(
      "Bir Dosya Sorumlusu (avukat veya personel) seçilmelidir."
    );
  }

  if (lawyerId) {
    const lawyer = await prisma.lawyer.findFirst({
      where: { id: lawyerId, tenantId, isActive: true, canBeResponsible: true },
      select: { id: true },
    });
    if (!lawyer) {
      throw new BadRequestException(
        "Geçersiz avukat: aktif ve Dosya Sorumlusu olabilecek bir aday değil."
      );
    }
    return { responsibleLawyerId: lawyerId, responsibleStaffId: null };
  }

  // Buraya yalnızca staffId tanımlıyken gelinir (exactly-one guard'ları + lawyer return).
  // Açık daraltma: tip güvenliği + "id: undefined → herhangi kayıt eşleşir" footgun'unu kapatır.
  if (!staffId) {
    throw new BadRequestException(
      "Bir Dosya Sorumlusu (avukat veya personel) seçilmelidir."
    );
  }
  const staff = await prisma.staffMember.findFirst({
    where: { id: staffId, tenantId, isActive: true },
    select: { id: true },
  });
  if (!staff) {
    throw new BadRequestException("Geçersiz personel: aktif bir aday değil.");
  }
  return { responsibleLawyerId: null, responsibleStaffId: staffId };
}

type Owner = { responsibleLawyerId: string | null; responsibleStaffId: string | null };
type OwnerChoice = { responsibleLawyerId?: string; responsibleStaffId?: string };

const ownerFields = { responsibleLawyerId: true, responsibleStaffId: true } as const;
const sameOwner = (left: Owner, right: Owner) =>
  left.responsibleLawyerId === right.responsibleLawyerId && left.responsibleStaffId === right.responsibleStaffId;

/**
 * Çağrıldığı yerler: CaseService.create ve assignOperationOwnerInTx.
 * Hesapsız aday geçerlidir. Aktörle adayı aynı sorguda, tür içinde artan sırada kilitle.
 * Boş kilit sonucu sonradan eklenen kart için doğrulama sayılmaz.
 */
export async function lockOperationOwnerInTx(
  tx: Prisma.TransactionClient, tenantId: string, userId: string, dto: OwnerChoice
): Promise<Owner> {
  if (!tenantId || !userId) throw new ForbiddenException("Dosya işlemi için aktör doğrulanamadı.");
  const lawyerId = dto.responsibleLawyerId?.trim() || null;
  const staffId = dto.responsibleStaffId?.trim() || null;
  // Diğer dosyanın ekip ve geçiş alanı FK kontrolleri KEY SHARE alır.
  // Kart/hesap güncellemelerini bekletirken bu kontrollerle çakışma.
  const lawyers = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Lawyer" WHERE "tenantId" = ${tenantId}
      AND ("id" = ${lawyerId} OR "userId" = ${userId}) ORDER BY "id" FOR SHARE`;
  const staff = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "StaffMember" WHERE "tenantId" = ${tenantId}
      AND ("id" = ${staffId} OR "userId" = ${userId}) ORDER BY "id" FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId} AND "id" = ${userId} FOR SHARE`;
  const actor = await tx.user.findFirst({
    where: { tenantId, id: userId, isActive: true }, select: { id: true, role: true },
  });
  if (!actor || actor.role === "VIEWER") throw new ForbiddenException("Dosya işlemi için yetkiniz yok.");
  const choice = await validateResponsibleSelection(tx, tenantId, dto, { allowNone: false });
  if ((lawyerId && !lawyers.some(row => row.id === lawyerId)) ||
      (staffId && !staff.some(row => row.id === staffId))) {
    throw new ConflictException("Sorumlu adayı değişti. Listeyi yenileyin.");
  }
  if (lawyerId) await assertNotOffboardingInTx(tx, tenantId, "LAWYER", lawyerId);
  if (staffId) await assertNotOffboardingInTx(tx, tenantId, "STAFF", staffId);
  return choice;
}

@Injectable()
export class ResponsibleCandidatesService {
  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    @Optional() private readonly caseView?: CaseViewScopeService
  ) {}

  /**
   * Bir tenant'taki Dosya Sorumlusu adayları: aktif avukatlar (canBeResponsible) + aktif personel.
   * Soft-delete edilenler (isActive=false) otomatik dışarıda kalır.
   */
  /**
   * Yeni dosya sihirbazında dosya ekibine avukat SEÇMEK için dar aday listesi (owner talimatı 2026-11-18).
   *
   * Neden ayrı uç: `GET /lawyers` büro yönetimi kapısındadır (F01; yönetici olmayan / delege olmayan avukat 403 alır) ve
   * kimlik, iletişim ve yetki alanları taşır. Dosya açabilen her kullanıcı (`POST /cases` yalnız kimlik + yazma
   * kapısındadır) ekibe avukat seçebilmelidir; bunun için yalnız SEÇİM ALANLARI yeter. Genel yetki genişletilmez:
   * `GET /lawyers` ve kapısı değişmez; bu uç TCKN, e-posta, telefon, adres, banka, varsayılan yetki, onay yetkisi ve
   * hesap bağı DÖNDÜRMEZ. Yalnız aynı büronun (kiracı) etkin avukatları listelenir.
   *
   * <remarks>
   * Cagrildigi yerler:
   * - CaseController.getLawyerCandidates() → GET /cases/lawyer-candidates
   * </remarks>
   */
  async getCaseLawyerCandidates(tenantId: string): Promise<CaseLawyerCandidate[]> {
    return this.prisma.lawyer.findMany({
      where: { tenantId, isActive: true },
      select: {
        id: true,
        name: true,
        surname: true,
        title: true,
        lawyerRank: true,
        barNumber: true,
        barCity: true,
        canSign: true,
        isDefaultForNewCases: true,
        isActive: true,
      },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }, { id: "asc" }],
    });
  }

  async getResponsibleCandidates(tenantId: string): Promise<ResponsibleCandidate[]> {
    const [lawyers, staff] = await Promise.all([
      this.prisma.lawyer.findMany({
        where: { tenantId, isActive: true, canBeResponsible: true },
        select: { id: true, name: true, surname: true, title: true, lawyerRank: true },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
      this.prisma.staffMember.findMany({
        where: { tenantId, isActive: true },
        select: { id: true, firstName: true, lastName: true, staffType: true },
        orderBy: [{ sortOrder: "asc" }, { firstName: "asc" }],
      }),
    ]);

    return [...lawyers.map(formatLawyer), ...staff.map(formatStaff)];
  }

  /**
   * M2-G3b: Dosyanın MEVCUT Dosya Sorumlusu (gerçek kişi). responsibleLawyer/Staff öncelikli;
   * yoksa legacy `sorumluPersonel` (User) fallback (isLegacy=true). Hiçbiri yoksa null.
   * case.service.ts'e DOKUNULMADAN prisma.case'ten doğrudan okunur (yine İZOLE).
   */
  async getCaseResponsiblePerson(
    tenantId: string,
    caseId: string
  ): Promise<CurrentResponsiblePerson | null> {
    const kase = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: {
        responsibleLawyer: {
          select: { id: true, name: true, surname: true, title: true, lawyerRank: true },
        },
        responsibleStaff: {
          select: { id: true, firstName: true, lastName: true, staffType: true },
        },
        sorumluPersonel: { select: { id: true, name: true, surname: true } },
      },
    });
    if (!kase) throw new NotFoundException("Dosya bulunamadı.");
    if (kase.responsibleLawyer) {
      return { ...formatLawyer(kase.responsibleLawyer), isLegacy: false };
    }
    if (kase.responsibleStaff) {
      return { ...formatStaff(kase.responsibleStaff), isLegacy: false };
    }
    if (kase.sorumluPersonel) {
      return {
        type: "LEGACY_USER",
        id: kase.sorumluPersonel.id,
        displayName: squish(
          `${kase.sorumluPersonel.name} ${kase.sorumluPersonel.surname}`
        ),
        subtitle: "Eski sorumlu (kullanıcı hesabı)",
        isLegacy: true,
      };
    }
    return null;
  }

  /**
   * M2-G3a: Dosya Sorumlusu (gerçek kişi) atar. responsibleLawyerId XOR responsibleStaffId.
   * Kurallar: exactly-one (her ikisi/hiçbiri → 400); aday aktif + aynı tenant olmalı; diğer alan null'lanır.
   * `sorumluPersonelId`'e DOKUNULMAZ (geçiş alanı). DB CHECK backstop.
   *
   * WP-1a (Responsibility Audit Hardening): gerçek-kişi Dosya Operasyon Sorumlusu (K2) değişimi
   * `AuditLog`'a yazılır (old→new + actor `userId` + tenant). AuditLog TEK otorite — ayrı
   * OwnerChangeHistory tablosu YOK. `userId` actor ZORUNLU (kim değiştirdi).
   */
  async assignResponsiblePerson(
    tenantId: string,
    caseId: string,
    dto: { responsibleLawyerId?: string; responsibleStaffId?: string },
    userId: string
  ): Promise<{ responsibleLawyerId: string | null; responsibleStaffId: string | null }> {
    return this.prisma.$transaction(tx =>
      this.assignOperationOwnerInTx(tx, tenantId, caseId, dto, userId)
    );
  }

  /**
   * Çağrıldığı yerler: assignResponsiblePerson (PATCH /cases/:id/responsible-person), applyTransfers.
   * Dosya kapsamı, eski değer ve zorunlu iz çağıranın işlemi içinde doğrulanır.
   */
  async assignOperationOwnerInTx(
    tx: Prisma.TransactionClient, tenantId: string, caseId: string, dto: OwnerChoice, userId: string,
    expected?: Owner, source: "PATCH /cases/:id/responsible-person" | "OFFICE_LIFECYCLE_TRANSFER" = "PATCH /cases/:id/responsible-person",
    requestId?: string,
  ): Promise<Owner> {
    if (!tenantId || !caseId || !userId) throw new NotFoundException("Dosya bulunamadı.");
    const view = requireCaseViewScope(this.caseView);
    const before = await tx.case.findFirst({
      where: { tenantId, id: caseId, ...await view?.scopeWhere(tenantId, userId, tx) },
      select: ownerFields,
    });
    if (!before) throw new NotFoundException("Dosya bulunamadı.");
    const next = await lockOperationOwnerInTx(tx, tenantId, userId, dto);
    await lockCaseOrderForChange(tx, [caseId]);
    await tx.$queryRaw`SELECT "id" FROM "Case" WHERE "tenantId" = ${tenantId} AND "id" = ${caseId} FOR UPDATE`;
    if (view) {
      await tx.$queryRaw`
        SELECT cl."id" FROM "CaseLawyer" cl JOIN "Lawyer" l ON l."id" = cl."lawyerId"
        WHERE cl."caseId" = ${caseId} AND l."tenantId" = ${tenantId} AND l."userId" = ${userId}
        ORDER BY cl."id" FOR SHARE OF cl`;
      await tx.$queryRaw`
        SELECT cs."id" FROM "CaseStaff" cs JOIN "StaffMember" s ON s."id" = cs."staffMemberId"
        WHERE cs."caseId" = ${caseId} AND s."tenantId" = ${tenantId} AND s."userId" = ${userId}
        ORDER BY cs."id" FOR SHARE OF cs`;
    }
    const where = { tenantId, id: caseId, ...await view?.scopeWhere(tenantId, userId, tx) };
    const old = await tx.case.findFirst({ where, select: ownerFields });
    if (!old) throw new NotFoundException("Dosya bulunamadı.");
    if (!sameOwner(old, before) || (expected && !sameOwner(old, expected))) {
      throw new ConflictException("Dosya sorumlusu değişti. Dosyayı yenileyin.");
    }
    if (sameOwner(old, next)) return next;
    const updated = await tx.case.updateMany({ where: { ...where, ...old }, data: next });
    if (updated.count !== 1) throw new ConflictException("Dosya sorumlusu değişti. Dosyayı yenileyin.");
    await this.auditService.logInTransaction(tx, {
      tenantId, action: "UPDATE", entityType: "CASE", entityId: caseId, userId,
      oldValues: old, newValues: next,
      ...(requestId ? { requestId, correlationId: requestId } : {}),
      metadata: { changeType: "OPERATION_OWNER", source },
    });
    return next;
  }
}
