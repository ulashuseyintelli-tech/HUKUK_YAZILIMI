import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { approvalIdentityCandidates } from "../../common/approval-identity";
import { revokeApprovalDelegationsInTx } from "../office-approval/approval-delegation-policy";
import { lockWork } from "../office-lifecycle/lifecycle-locks";
import { assertCardOfficeInTx, lockManagerScopeInTx, assertManagerContinuityInTx } from '../person-availability/manager-continuity';
import { Injectable, Optional, NotFoundException, ConflictException, ForbiddenException, BadRequestException } from "@nestjs/common";
import { randomUUID } from 'node:crypto';
import {
  assertApprovalIdentityManageable, assertFinanceAccountManageable, recordApprovalIdentityReplacedInTx, LAWYER_AUTHORITY_FIELDS,
} from '../work-scope-permission/finance-authority-protection';
import { revokePersonAccessInTx } from '../person-availability/revoke-person-access';
import { runDeparture } from '../office-lifecycle/departure-transaction';
import { assertLegacyWorkClearedInTx } from '../office-lifecycle/legacy-deactivation';
import { assertNotOffboardingInTx } from '../office-lifecycle/access-state';
import { PrismaService } from "@/prisma/prisma.service";
import { Lawyer, LawyerRole, LawyerRank, Prisma } from "@prisma/client";
import { normalizePersonName } from "@/common/name-match.util";
import { maskTckn, maskIban } from "@/common/pii-mask.util";
import { AuditService } from "../audit/audit.service";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import type { AuditActor } from "@/modules/client/client.service";
import { toPublicLawyer, toPublicLawyers } from "./lawyer-public-projection";
import { projectF01Lawyer, F01ProjectionAccess } from "../office/office-f01-projection";
import { UpdateLawyerDto, validateLawyerUpdateInput } from "./dto/update-lawyer.dto";
import { assertLawyerReviewAuthority, reactivateLawyerInTx } from "./lawyer-reactivation";
import type { ReactivateLawyerDto } from "./dto/reactivate-lawyer.dto";
import { LAWYER_CREATE_PERSIST_FIELDS } from "./dto/create-lawyer.dto";
import { partyDb, runPartyWrite, type PartyWriteTxContext } from "@/common/party-write-tx";
import { canonicalJson, defaultPermissionsFingerprint } from "./lawyer-default-permissions-fingerprint";
import {
  describeLawyerDefaultPermissionsStatus,
  loadDefaultPermissionManagementBasis,
  type LawyerDefaultPermissionsStatus,
} from "./lawyer-default-permissions-status";

// K1-4b: Office Approval delegation flag'ini (canApproveOfficeActions) değiştirme yetkisi olan aktör.
// H2: aynı actor, yetki/rütbe alanlarını (lawyerRank/defaultPermissions/permissionsLocked/
// canModifyOtherPermissions) değiştirme yetkisi için de kullanılır.
//  - userId: truthful @CurrentUser("id").  role: @CurrentUser("role") (ADMIN kısa-yolu).
//  - Yalnız ADMIN VEYA linkli PARTNER avukat bu alanları değiştirebilir (assertActorIsAdminOrLinkedPartner).
// AK-2: create'te ayrıcalıklı DEĞER atama (PARTNER/MANAGER rütbesi, canModifyOtherPermissions=true,
// permissionsLocked=true) da aynı kurala bağlıdır.
export interface LawyerUpdateActor {
  userId?: string;
  role?: string;
}

// Rol'e göre varsayılan unvan/sıfat
const DEFAULT_TITLES: Record<string, string> = {
  OWNER: "Av.",        // Büro sahibi avukat
  PARTNER: "Av.",      // Ortak avukat
  EMPLOYEE: "Av.",     // Çalışan avukat
  INTERN: "Stj. Av.",  // Stajyer avukat
};

// Avukat için görüntüleme adı oluştur (Unvan Ad Soyad)
// Dilekçeler, evraklar ve listelerde kullanılır
// Örnek: "Av. Ulaş Hüseyin Telli", "Stj. Av. Mehmet Yılmaz"
export function getLawyerDisplayName(lawyer: { 
  name: string; 
  surname: string; 
  title?: string | null;
  role?: LawyerRole | string;
}): string {
  const fullName = `${lawyer.name} ${lawyer.surname}`.trim();
  
  // Önce özel title varsa onu kullan, yoksa role'e göre varsayılan
  const title = lawyer.title || DEFAULT_TITLES[lawyer.role as string] || "Av.";
  
  return `${title} ${fullName}`;
}

// Mevcut unvan seçenekleri (UI'da dropdown için)
export const TITLE_OPTIONS = [
  { value: "Av.", label: "Av. (Avukat)" },
  { value: "Stj. Av.", label: "Stj. Av. (Stajyer Avukat)" },
  { value: "Huk. Müş.", label: "Huk. Müş. (Hukuk Müşaviri)" },
  { value: "İcra Kat.", label: "İcra Kat. (İcra Katibi)" },
  { value: "Sek.", label: "Sek. (Sekreter)" },
  { value: "Muh.", label: "Muh. (Muhasebeci)" },
  { value: "Arş.", label: "Arş. (Arşiv Sorumlusu)" },
  { value: "", label: "(Unvansız)" },
];

// Avukat nesnesine displayName ekle
export function withDisplayName<T extends { name: string; surname: string; title?: string | null; role?: LawyerRole | string }>(lawyer: T): T & { displayName: string } {
  return {
    ...lawyer,
    displayName: getLawyerDisplayName(lawyer),
  };
}

// Avukat listesine displayName ekle
export function withDisplayNames<T extends { name: string; surname: string; title?: string | null; role?: LawyerRole | string }>(lawyers: T[]): (T & { displayName: string })[] {
  return lawyers.map(withDisplayName);
}

/** B11 — `LAWYER_PRIVILEGE_CHANGED` audit'ine giren alanlar (delegation KENDI kaydiyla izlenir, burada YOK). */
type PrivilegedLawyerAuditField = "lawyerRank" | "defaultPermissions" | "permissionsLocked" | "canModifyOtherPermissions";

@Injectable()
export class LawyerService {
  // K1-4b: AuditService @Global (AuditModule) — ek import gerekmez; office-approval delegation değişimini loglar.
  // L1A: OfficeApprovalService deactivate capability-gate için (ClientService.assertCanManageLifecycle ile birebir desen).
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    @Optional() private readonly caseView?: CaseViewScopeService,
  ) {}

  /** F01 response boundary for Lawyer mutation and secondary consumers. */
  private async projectLawyerResponse(
    tenantId: string,
    row: Record<string, unknown>,
    actor?: LawyerUpdateActor,
  ): Promise<Record<string, unknown>> {
    const publicLawyer = toPublicLawyer(row);
    if (!actor?.userId || typeof this.officeApproval?.isF01ActorAuthorized !== "function") {
      return publicLawyer as Record<string, unknown>;
    }

    const targetOfficeId = typeof publicLawyer.officeId === "string" ? publicLawyer.officeId : undefined;
    const authorized = await this.officeApproval.isF01ActorAuthorized(
      actor.userId,
      tenantId,
      targetOfficeId,
    );
    const access: F01ProjectionAccess = authorized ? "AUTHORIZED_S0_S1" : "PUBLIC_S0_ONLY";
    return projectF01Lawyer(publicLawyer as Record<string, unknown>, access) as Record<string, unknown>;
  }

  /**
   * CANDIDATE-F1 (WAVE 3, RATIFIED — Personnel List Masked Default): avukat LİSTE yüzeyinde
   * hassas alanları (tckn, iban, deprecated identityNo) varsayılan maskele. Null/undefined/boş
   * KORUNUR (sentinel üretilmez). Yalnız liste projeksiyonu; detail (findOne), create/update,
   * duplicate-guard sorguları, search WHERE ve response shape/displayName DEĞİŞMEZ.
   */
  private maskListRow<
    T extends { tckn: string | null; iban: string | null; identityNo: string | null },
  >(row: T): T {
    const m = (v: string | null, fn: (s: string) => string) =>
      v == null || v === "" ? v : fn(v);
    return {
      ...row,
      tckn: m(row.tckn, maskTckn),
      iban: m(row.iban, maskIban),
      identityNo: m(row.identityNo, maskTckn),
    };
  }

  // Tüm avukatları getir (displayName ile birlikte)
  async findAll(
    tenantId: string,
    search?: string,
    includeInactive = false,
    actor?: { userId?: string; role?: string },
  ): Promise<any[]> {
    const where: any = { tenantId };

    if (!includeInactive) {
      where.isActive = true;
    }

    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { surname: { contains: search, mode: "insensitive" } },
        { barNumber: { contains: search, mode: "insensitive" } },
        { tckn: { contains: search, mode: "insensitive" } },
      ];
    }

    const lawyers = await this.prisma.lawyer.findMany({
      where,
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });

    // Her avukata displayName ekle (Av. Ad Soyad)
    // P01: credential alanlari (uyapToken/eSignatureSerial) public yanittan CIKARILIR.
    const projected = toPublicLawyers(withDisplayNames(lawyers.map((l) => this.maskListRow(l))));
    if (!actor?.userId) return projected;

    const authorized = await this.officeApproval.isF01ActorAuthorized(actor.userId, tenantId);
    const access: F01ProjectionAccess = authorized ? 'AUTHORIZED_S0_S1' : 'PUBLIC_S0_ONLY';
    return projected.map((row) => projectF01Lawyer(row as Record<string, unknown>, access));
  }

  // Varsayılan avukatları getir (yeni takiplerde otomatik seçilecekler)
  async findDefaults(
    tenantId: string,
    actor?: { userId?: string; role?: string },
  ): Promise<any[]> {
    const lawyers = await this.prisma.lawyer.findMany({
      where: {
        tenantId,
        isActive: true,
        isDefaultForNewCases: true,
      },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });

    // P01: credential alanlari (uyapToken/eSignatureSerial) public yanittan CIKARILIR.
    const projected = toPublicLawyers(withDisplayNames(lawyers.map((l) => this.maskListRow(l))));
    if (!actor?.userId) return projected;

    const authorized = await this.officeApproval.isF01ActorAuthorized(actor.userId, tenantId);
    const access: F01ProjectionAccess = authorized ? 'AUTHORIZED_S0_S1' : 'PUBLIC_S0_ONLY';
    return projected.map((row) => projectF01Lawyer(row as Record<string, unknown>, access));
  }

  /**
   * K3-L KP-9 — büronun avukatlarında varsayılan dosya yetkisinin DURUMU (salt okuma): bugün bu avukatla dosya açılırsa
   * varsayılan dosyaya kopyalanır mı, kopyalanmazsa neden. Karar dosya açılışının kullandığı AYNI saf fonksiyon ve AYNI
   * dayanak sorgusudur (`lawyer-default-permissions-status.ts`). Yazma / denetim kaydı / onay YOKTUR.
   * Erişim: rota `OfficeF01AuthorizationGuard` ile F01 yetkili aktöre açıktır (yönetim kitlesi); tenant süzgeci burada.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - LawyerController.getDefaultPermissionsStatus() → GET /lawyers/default-permissions/status
   * /// </remarks>
   */
  async getDefaultPermissionsStatus(tenantId: string): Promise<LawyerDefaultPermissionsStatus[]> {
    const lawyers = await this.prisma.lawyer.findMany({
      where: { tenantId },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, isActive: true, defaultPermissions: true },
    });
    const basisByLawyer = await loadDefaultPermissionManagementBasis(
      this.prisma,
      tenantId,
      lawyers.map((lawyer) => lawyer.id),
    );
    return lawyers.map((lawyer) => describeLawyerDefaultPermissionsStatus(lawyer, basisByLawyer.get(lawyer.id) ?? null));
  }

  // Tek avukat getir
  async findOne(
    tenantId: string,
    id: string,
    actor?: { userId?: string; role?: string },
  ): Promise<any> {
    const lawyer = await this.prisma.lawyer.findFirst({
      where: { id, tenantId },
    });

    if (!lawyer) {
      throw new NotFoundException("Avukat bulunamadı");
    }

    // F01: HTTP detail okumaları actor-bound projection'dan geçer. Actor
    // verilmemiş legacy/internal çağrılar credential containment ile sınırlı
    // kalır; yeni alanlar sessizce genişletilmez.
    const publicLawyer = toPublicLawyer(withDisplayName(lawyer));
    if (!actor?.userId) return publicLawyer;

    const authorized = await this.officeApproval.isF01ActorAuthorized(
      actor.userId,
      tenantId,
      lawyer.officeId ?? undefined,
    );
    const access: F01ProjectionAccess = authorized ? 'AUTHORIZED_S0_S1' : 'PUBLIC_S0_ONLY';
    return projectF01Lawyer(publicLawyer as Record<string, unknown>, access);
  }

  // Avukat oluştur
  async create(
    tenantId: string,
    data: {
      name: string;
      surname: string;
      tckn?: string;
      gender?: string;
      barNumber?: string;
      barCity?: string;
      tbbNo?: string;
      vergiDairesi?: string;
      vergiNo?: string;
      email?: string;
      phone?: string;
      mobilePhone?: string;
      whatsappPhone?: string;
      fax?: string;
      address?: string;
      city?: string;
      district?: string;
      bankName?: string;
      branchName?: string;
      iban?: string;
      isInHouseCounsel?: boolean;
      isEmployee?: boolean;
      role?: LawyerRole;
      title?: string; // Unvan/Sıfat (Av., Stj. Av., Huk. Müş., vb.)
      canSign?: boolean;
      canAppearInUyap?: boolean;
      canBeResponsible?: boolean;
      isDefaultForNewCases?: boolean;
      // Yeni alanlar
      lawyerRank?: LawyerRank;
      defaultPermissions?: any;
      permissionsLocked?: boolean;
      canModifyOtherPermissions?: boolean;
    },
    actor?: LawyerUpdateActor,
    // AK-2: YALNIZ audit atfı (dosya içi / seed oluşturmada isteği yapan kullanıcı). Yetki (H2) ve
    // yanıt projeksiyonu bundan ETKİLENMEZ — ikisi de yalnız `actor` ile yapılır.
    attribution?: { userId?: string },
    // DAR ATOMİKLİK (owner GO 2026-09-12): POST /cases satır içi avukatı, dosya yazmalarıyla AYNI
    // transaction'a katılır. VERİLMEZSE davranış BİREBİR eskisi gibidir (kendi $transaction'ı).
    txCtx?: PartyWriteTxContext,
  ) {
    // Yazma yolundaki İLGİLİ OKUMALAR da ortak transaction'dan yapılır: aksi hâlde dış transaction'ın
    // henüz commit edilmemiş satırı görülmez ve transaction sürerken havuzdan ikinci bağlantı istenir.
    const db = partyDb(this.prisma, txCtx);

    // AK-2 (owner GO 2026-09-10): ayrıcalıklı DEĞERLE oluşturma, update'in H2 otorite kuralına
    // bağlıdır (ADMIN veya aktif + aynı tenant + bağlı PARTNER). Kontrol HER yazmadan ÖNCE yapılır:
    // mükerrer etkinleştirme ve ofis oluşturma da yazmadır; ret hâlinde hiçbiri gerçekleşmez ve
    // ayrıcalıklı değer SESSİZCE düşürülmez. Ortak transaction'da da AYNEN korunur (owner GO
    // 2026-09-12: "yazma anındaki yetki ve ayrıcalıklı yeniden etkinleştirme denetimleri korunacak").
    if (this.isPrivilegedLawyerCreate(data)) {
      await this.assertCanAssignPrivilegedFieldsOnCreate(actor, tenantId, db);
    }

    const dup = await this.findDuplicateLawyer(tenantId, data, db, actor?.userId);
    if (dup) {
      return this.projectLawyerResponse(tenantId, { ...dup, _existingReturned: true, _reactivated: false }, actor);
    }

    // Sıralama için mevcut en yüksek sortOrder'ı bul
    const maxSort = await db.lawyer.aggregate({
      where: { tenantId },
      _max: { sortOrder: true },
    });

    // OFFICE-FB0105: gövde ARTIK spread EDİLMEZ. Eskiden `...data` en sonda spread ediliyordu;
    // bu hem credential alanlarının (uyapToken/eSignatureSerial/uyapUsername) yazılmasına, hem de
    // güvenilen `tenantId`/`officeId`/`sortOrder` değerlerinin gövdeden EZİLMESİNE izin veriyordu.
    // Allow-list `update` yolundaki `writeData` deseniyle aynıdır ve HTTP dışı çağıranları da
    // (seed.service `as any`, case.service) kapsar.
    const createData: Record<string, unknown> = {};
    for (const field of LAWYER_CREATE_PERSIST_FIELDS) {
      const value = (data as Record<string, unknown>)[field];
      if (value !== undefined) createData[field] = value;
    }

    // AK-2: avukat satırı ve LAWYER_CREATE audit'i AYNI transaction'da yazılır. logInTransaction
    // hata YUTMAZ → audit yazılamazsa transaction geri alınır, avukat kaydı kalıcılaşmaz.
    // AK-2 ARDIL ("ofis oto-oluşturmanın transaction dışında kalması"): ofis kaydı da ARTIK bu
    // transaction içinde alınır/oluşturulur. Eskiden tx DIŞINDA yaratılıyordu; avukat create'i ya da
    // audit yazması düşünce avukat geri alınıyor, yeni açılmış ofis satırı KALICI oluyordu (hiçbir
    // avukatı olmayan artık ofis kaydı). Artık tx geri alınırsa ofis de geri alınır.
    // DAR ATOMİKLİK (owner GO 2026-09-12): ortak transaction verildiyse ofis + avukat + audit
    // satırları DOSYA yazmalarıyla aynı transaction'a katılır; dosya düşerse üçü de geri alınır.
    const lawyer = await runPartyWrite(this.prisma, txCtx, async (tx) => {
      // Office'i al veya oluştur (tx içinde)
      let office = await tx.office.findUnique({
        where: { tenantId },
      });

      if (!office) {
        const tenant = await tx.tenant.findUnique({
          where: { id: tenantId },
        });
        office = await tx.office.create({
          data: {
            tenantId,
            name: tenant?.name || "Hukuk Bürosu",
          },
        });
      }

      const created = await tx.lawyer.create({
        data: {
          ...createData,
          // Sunucu denetimindeki alanlar SONDA: gövde bunları ezemez.
          tenantId,
          officeId: office.id,
          sortOrder: (maxSort._max.sortOrder || 0) + 1,
        } as Prisma.LawyerUncheckedCreateInput,
      });
      const auditUserId = actor?.userId || attribution?.userId || undefined;
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: "LAWYER_CREATE",
        entityType: "LAWYER",
        entityId: created.id,
        userId: auditUserId,
        actorType: auditUserId ? "USER" : "SYSTEM",
        // Yalnız yetki-ilgili alanların KALICI değerleri. Kimlik, iletişim, banka verisi ve
        // gövdenin tamamı audit'e GİRMEZ.
        metadata: {
          lawyerRank: created.lawyerRank,
          canModifyOtherPermissions: created.canModifyOtherPermissions,
          permissionsLocked: created.permissionsLocked,
        },
      });
      return created;
    });

    // P01: credential alanlari public yanittan CIKARILIR.
    return this.projectLawyerResponse(tenantId, withDisplayName(lawyer) as Record<string, unknown>, actor);
  }

  /** Avukat güncelle. Çağıranlar: LawyerController.update (PUT), LawyerController.patch (PATCH). */
  async update(
    tenantId: string,
    id: string,
    data: UpdateLawyerDto,
    actor?: LawyerUpdateActor,
  ) {
    // Avukatın bu tenant'a ait olduğunu kontrol et
    const existing = await this.findOne(tenantId, id);

    // Direct service consumers obey the same runtime DTO contract as HTTP callers.
    data = await validateLawyerUpdateInput(data, UpdateLawyerDto);
    if (data.isActive !== undefined) {
      if (data.isActive !== existing.isActive) {
        throw new BadRequestException({ code: "PROFILE_LIFECYCLE_CHANGE_NOT_ALLOWED", message: "Profil güncellemesi aktiflik durumunu değiştiremez; ayrı lifecycle işlemi gerekir." });
      }
    }
    // CANDIDATE-H1 (RATIFIED): edit-safe IBAN update guard. IBAN alanı ya OMIT edilir (mevcut değer
    // korunur — Prisma undefined-skip) ya da geçerli tam değer girilir. Maskeli ('*') / boş / whitespace /
    // null / non-string REDDEDİLİR (400) — maskeli read-model değerinin round-trip'le gerçek IBAN üstüne
    // yazılması önlenir. Kasıtlı silme desteklenmez; DTO bu alanın ret sözleşmesini burada tutar.
    if (data.iban !== undefined) {
      const ibanValue: unknown = data.iban;
      if (typeof ibanValue !== "string" || ibanValue.trim() === "" || ibanValue.includes("*")) {
        throw new BadRequestException({
          code: "INVALID_IBAN_UPDATE",
          message:
            "IBAN güncellemek için geçerli tam değer girin. Boş, boşluk, maskeli veya null değer kabul edilmez; değiştirmek istemiyorsanız alanı göndermeyin.",
        });
      }
    }

    // FINAL-R01 B14: form, açıldığı andaki kart sürümünü gönderdiyse kart hâlâ o sürümde olmalıdır. Değilse bayat form
    // başka yöneticinin değişikliğini sessizce geri alırdı. Aynı sürüm aşağıda yazımın koşuluna da girer (araya giren
    // eşzamanlı yazım). Alan verilmezse davranış eskisiyle birebir aynıdır.
    const expectsVersion = data.expectedUpdatedAt !== undefined;
    if (expectsVersion && new Date(data.expectedUpdatedAt as string).getTime() !== existing.updatedAt.getTime()) {
      throw new ConflictException({ code: 'LAWYER_REVIEW_STALE', message: 'Avukat kartı değişti. Listeyi yenileyin.' });
    }

    // PR-U1: UPDATE-PATH DUPLICATE GUARD. create guard'ı vardı ama edit yan kapısı açıktı
    // (örn. "Ulaş Telli" açıp sonra "Hüseyin" ekleyerek mükerrer üretmek). Self (id) HARİÇ,
    // yalnız AKTİF diğer kayıtlara bakılır. confirmSimilarNameUpdate yalnız İSİM review'ını geçer
    // (kimlik collision'ı GEÇMEZ). Yalnız ilgili alan GERÇEKTEN değişince tetiklenir.
    const mergedTckn = data.tckn === undefined ? existing.tckn : data.tckn;
    const mergedBar = data.barNumber === undefined ? existing.barNumber : data.barNumber;
    const tcknChanged = data.tckn !== undefined && data.tckn !== existing.tckn;
    const barChanged = data.barNumber !== undefined && data.barNumber !== existing.barNumber;

    if (tcknChanged || barChanged) {
      const others = await this.prisma.lawyer.findMany({
        where: { tenantId, isActive: true, id: { not: id } },
      });
      const idDup = others.find(
        (l) => (mergedTckn && l.tckn === mergedTckn) || (mergedBar && l.barNumber === mergedBar),
      );
      if (idDup) {
        throw new ConflictException({
          code: "DUPLICATE_IDENTITY",
          message: "Bu kimlik/baro numarasına sahip başka bir avukat mevcut",
          existingLawyer: { id: idDup.id, name: `${idDup.name} ${idDup.surname}`.replace(/\s+/g, " ").trim() },
        });
      }
    }

    const wantName = normalizePersonName(data.name ?? existing.name, data.surname ?? existing.surname);
    const nameChanged = wantName !== normalizePersonName(existing.name, existing.surname);
    if (nameChanged && !data.confirmSimilarNameUpdate && wantName) {
      const others = await this.prisma.lawyer.findMany({
        where: { tenantId, isActive: true, id: { not: id } },
      });
      const candidates = others
        .filter((l) => normalizePersonName(l.name, l.surname) === wantName)
        .map((l) => ({ id: l.id, name: `${l.name} ${l.surname}`.replace(/\s+/g, " ").trim() }));
      if (candidates.length > 0) {
        throw new ConflictException({
          code: "SIMILAR_NAME_REVIEW",
          message: "Benzer isimli avukat mevcut. Benzerliğe rağmen bu kaydı güncelleyebilir veya vazgeçebilirsiniz.",
          candidates,
        });
      }
    }

    // Explicit profile allow-map. Identity/relation fields never reach Prisma.
    // isActive is NEVER written here, even for an unchanged echo: a concurrent
    // DELETE must not be undone by a stale form value. confirmSimilarNameUpdate is transient.
    const writeData: Prisma.LawyerUpdateInput = {};
    if (data.name !== undefined) writeData.name = data.name;
    if (data.surname !== undefined) writeData.surname = data.surname;
    if (data.tckn !== undefined) writeData.tckn = data.tckn;
    if (data.gender !== undefined) writeData.gender = data.gender;
    if (data.barNumber !== undefined) writeData.barNumber = data.barNumber;
    if (data.barCity !== undefined) writeData.barCity = data.barCity;
    if (data.tbbNo !== undefined) writeData.tbbNo = data.tbbNo;
    if (data.vergiDairesi !== undefined) writeData.vergiDairesi = data.vergiDairesi;
    if (data.vergiNo !== undefined) writeData.vergiNo = data.vergiNo;
    if (data.email !== undefined) writeData.email = data.email;
    if (data.phone !== undefined) writeData.phone = data.phone;
    if (data.mobilePhone !== undefined) writeData.mobilePhone = data.mobilePhone;
    if (data.whatsappPhone !== undefined) writeData.whatsappPhone = data.whatsappPhone;
    if (data.fax !== undefined) writeData.fax = data.fax;
    if (data.address !== undefined) writeData.address = data.address;
    if (data.city !== undefined) writeData.city = data.city;
    if (data.district !== undefined) writeData.district = data.district;
    if (data.bankName !== undefined) writeData.bankName = data.bankName;
    if (data.branchName !== undefined) writeData.branchName = data.branchName;
    if (data.iban !== undefined) writeData.iban = data.iban;
    if (data.isInHouseCounsel !== undefined) writeData.isInHouseCounsel = data.isInHouseCounsel;
    if (data.isEmployee !== undefined) writeData.isEmployee = data.isEmployee;
    if (data.role !== undefined) writeData.role = data.role;
    if (data.title !== undefined) writeData.title = data.title;
    if (data.canSign !== undefined) writeData.canSign = data.canSign;
    if (data.canAppearInUyap !== undefined) writeData.canAppearInUyap = data.canAppearInUyap;
    if (data.canBeResponsible !== undefined) writeData.canBeResponsible = data.canBeResponsible;
    if (data.isDefaultForNewCases !== undefined) writeData.isDefaultForNewCases = data.isDefaultForNewCases;
    if (data.sortOrder !== undefined) writeData.sortOrder = data.sortOrder;

    // K1-4b: canApproveOfficeActions'ı generic write'tan AYIR; yalnız DEĞİŞİYORSA yetki kontrolü + audit ile yaz.
    // H2: yetki/rütbe alanlarını (lawyerRank/defaultPermissions/permissionsLocked/canModifyOtherPermissions) da
    // AYNI ADMIN/PARTNER kapısına al — önceden bu alanlar generic write'a düz geçip herhangi bir JWT sahibi
    // tarafından değiştirilebiliyordu (yetki yükseltme).
    const {
      canApproveOfficeActions,
      lawyerRank,
      defaultPermissions,
      permissionsLocked,
      canModifyOtherPermissions,
    } = data;

    // H2 GUARD: rütbe/yetki alanlarından biri payload'da VARSA, generic write'a girmeden ADMIN/PARTNER doğrula.
    const wantsPrivilegedFieldChange =
      lawyerRank !== undefined ||
      defaultPermissions !== undefined ||
      permissionsLocked !== undefined ||
      canModifyOtherPermissions !== undefined;

    // B11 (owner karari 2026-09-12): ayricalikli alanlarin GERCEK degisimi audit gerektirir. Yetki kapisi
    // DEGISMEDI (alan VARSA tetiklenir); audit ise yalniz deger GERCEKTEN degisince uretilir (no-op audit YOK).
    // `existing` projeksiyonu (`toPublicLawyer`) yalniz credential alanlarini siler; bu dort alan kiyas icin mevcuttur.
    const privilegedChangedFields: PrivilegedLawyerAuditField[] = [];
    if (wantsPrivilegedFieldChange) {
      await this.assertCanManagePrivilegedFields(actor, tenantId);
      if (lawyerRank !== undefined) {
        writeData.lawyerRank = lawyerRank;
        if (lawyerRank !== existing.lawyerRank) privilegedChangedFields.push("lawyerRank");
      }
      // Preserve the former raw-null write's JSON null (not SQL NULL) semantics.
      if (defaultPermissions !== undefined) {
        writeData.defaultPermissions = defaultPermissions === null ? Prisma.JsonNull : defaultPermissions;
        if (canonicalJson(defaultPermissions) !== canonicalJson(existing.defaultPermissions)) {
          privilegedChangedFields.push("defaultPermissions");
        }
      }
      if (permissionsLocked !== undefined) {
        writeData.permissionsLocked = permissionsLocked;
        if (permissionsLocked !== existing.permissionsLocked) privilegedChangedFields.push("permissionsLocked");
      }
      if (canModifyOtherPermissions !== undefined) {
        writeData.canModifyOtherPermissions = canModifyOtherPermissions;
        if (canModifyOtherPermissions !== existing.canModifyOtherPermissions) {
          privilegedChangedFields.push("canModifyOtherPermissions");
        }
      }
    }

    let delegationChange: { from: boolean; to: boolean } | null = null;
    if (
      canApproveOfficeActions !== undefined &&
      canApproveOfficeActions !== (existing as { canApproveOfficeActions?: boolean }).canApproveOfficeActions
    ) {
      // K1-4b GUARD: office-approval delegation'ı yalnız ADMIN veya linkli PARTNER avukat değiştirebilir.
      await this.assertCanManageOfficeApprovalDelegation(actor, tenantId);
      writeData.canApproveOfficeActions = canApproveOfficeActions;
      delegationChange = {
        from: !!(existing as { canApproveOfficeActions?: boolean }).canApproveOfficeActions,
        to: canApproveOfficeActions,
      };
    }

    // B11 (owner karari 2026-09-12): ayricalikli bir alan ya da delegation GERCEKTEN degistiyse guncelleme ve audit
    // AYNI transaction'da yazilir. `logInTransaction` hata YUTMAZ -> audit yazilamazsa guncelleme GERI ALINIR.
    // (Eskiden delegation audit'i guncellemeden SONRA hata-yutan `audit.log()` ile yaziliyordu: audit dusse bile
    // yetki degisikligi audit'siz kalici oluyordu.) Hicbir ayricalikli degisiklik yoksa yol DEGISMEDI: genel profil
    // alanlari bu kapsamin disindadir ve transaction/audit uretmez.
    const needsPrivilegeAudit = delegationChange !== null || privilegedChangedFields.length > 0;
    // Dönüşten önce okunmuş bir profil, değişmemiş görünen rütbeyi/izinleri geri yazamaz.
    // Yalnız iletişim bilgileri gönderilmişse mevcut eşzamanlı düzenleme davranışı korunur.
    // Bir süreli yetki, eski kimliğe veya stajyerlik öncesi duruma dönüşte canlanamaz.
    const identity = (tckn: string | null) =>
      [...approvalIdentityCandidates({ lawyer: { tenantId, tckn }, staffMember: null }, tenantId)][0];
    const internChanged = (data.role !== undefined && (data.role === "INTERN") !== (existing.role === "INTERN")) ||
      (lawyerRank !== undefined && (lawyerRank === "INTERN") !== (existing.lawyerRank === "INTERN"));
    const revokeFor = internChanged || (tcknChanged && identity(mergedTckn) !== identity(existing.tckn))
      ? existing.userId : null;
    const versioned = ['lawyerRank', 'defaultPermissions', 'permissionsLocked', 'canModifyOtherPermissions',
      'canApproveOfficeActions', 'role', 'canSign', 'canAppearInUyap', 'canBeResponsible',
      'isDefaultForNewCases', 'tckn', 'barNumber'].some(key => Object.prototype.hasOwnProperty.call(writeData, key));
    const where = versioned
      ? { id, tenantId, updatedAt: existing.updatedAt, isActive: existing.isActive, AND: { userId: existing.userId },
          officeId: existing.officeId, role: existing.role, lawyerRank: existing.lawyerRank, tckn: existing.tckn }
      : expectsVersion ? { id, tenantId, updatedAt: existing.updatedAt } : { id, tenantId };
    const write = (db: Prisma.TransactionClient) => db.lawyer.update({ where, data: writeData }).catch(error => {
      if ((versioned || expectsVersion) && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new ConflictException({ code: 'LAWYER_REVIEW_STALE', message: 'Avukat kartı değişti. Listeyi yenileyin.' });
      }
      throw error;
    });
    // S39 (owner 31.12.2026): mali yetkilinin yetki alanlarını yalnız mali yetki sahibi değiştirir; değişmeyen alan ret nedeni değildir.
    const written = writeData as Record<string, unknown>;
    const stored = existing as Record<string, unknown>;
    const authorityChanged = !!existing.userId && LAWYER_AUTHORITY_FIELDS.some((key) =>
      written[key] !== undefined && canonicalJson(data[key] || null) !== canonicalJson(stored[key] || null));
    const lawyer = needsPrivilegeAudit || tcknChanged || barChanged || revokeFor || authorityChanged
      ? await this.prisma.$transaction(async (tx) => {
          if (authorityChanged) await assertFinanceAccountManageable(tx, tenantId, actor?.userId, existing.userId);
          if (tcknChanged) await assertApprovalIdentityManageable(tx, tenantId, actor?.userId, existing.userId, existing.tckn, mergedTckn);
          const demoting = existing.lawyerRank === "PARTNER" && privilegedChangedFields.includes("lawyerRank");
          if (demoting) await lockManagerScopeInTx(tx, tenantId);
          if (tcknChanged || barChanged || revokeFor) {
            // Pasif kart dönüşüyle aynı sırada, başka karta taşınan kimliğin tüm adaylarını kilitle.
            const candidates = await tx.$queryRaw<Array<{ id: string; isActive: boolean; collision: boolean }>>`
              SELECT "id", "isActive", ("tckn" = ${mergedTckn || null} OR "barNumber" = ${mergedBar || null}) AS collision
              FROM "Lawyer" WHERE "tenantId" = ${tenantId} AND ("id" = ${id} OR "userId" = ${actor?.userId ?? null}
                OR "tckn" = ${mergedTckn || null} OR "barNumber" = ${mergedBar || null})
              ORDER BY "id" FOR UPDATE`;
            if ((tcknChanged || barChanged) && candidates.some(row => row.id !== id && row.isActive && row.collision)) {
              throw new ConflictException({ code: 'DUPLICATE_IDENTITY', message: 'Kimlik veya sicil bilgilerini kontrol edin.' });
            }
          }
          if (revokeFor) {
            if (!actor?.userId) throw new ForbiddenException();
            await tx.$queryRaw`SELECT "id" FROM "StaffMember" WHERE "tenantId" = ${tenantId}
              AND "userId" IN (${actor.userId}, ${revokeFor}) ORDER BY "id" FOR UPDATE`;
            await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId}
              AND "id" IN (${actor.userId}, ${revokeFor}) ORDER BY "id" FOR UPDATE`;
          }
          // K4-2 (owner GO 2026-09-28): tx dışındaki kapı ucuz erken-fail; YETKİLİ karar burada, ilk yazmadan ÖNCE.
          if (needsPrivilegeAudit) await this.assertPrivilegeAuthorityInTx(tx, actor, tenantId, id, delegationChange !== null, privilegedChangedFields.length > 0, demoting ? existing.userId : null, !!revokeFor);
          if (demoting || revokeFor) {
            await assertCardOfficeInTx(tx, tenantId, existing.officeId);
            if (!actor?.userId || !await this.officeApproval.isF01ActorAuthorized(actor.userId, tenantId, undefined, { write: true, db: tx })) {
              throw new ForbiddenException("Avukat kartını güncellemek için büro yetkiniz yok.");
            }
          }
          if ((demoting || revokeFor) && existing.userId) {
            const linked = await tx.user.findFirst({
              where: { tenantId, id: existing.userId, lawyer: { tenantId, id } }, select: { id: true },
            });
            if (!linked) throw new NotFoundException("Avukat bulunamadı.");
            if (demoting) await assertManagerContinuityInTx(tx, tenantId, existing.userId, "DEMOTE_PARTNER");
          }
          const updated = await write(tx);
          if (revokeFor && actor?.userId) {
            await tx.$queryRaw`SELECT "id" FROM "ApprovalDelegation" WHERE "tenantId" = ${tenantId}
              AND "revokedAt" IS NULL AND ("delegateUserId" = ${revokeFor} OR "delegatorUserId" = ${revokeFor})
              ORDER BY "id" FOR UPDATE`;
            await revokeApprovalDelegationsInTx(tx, tenantId, revokeFor, actor.userId);
          }
          if (tcknChanged) await recordApprovalIdentityReplacedInTx(this.audit, tx, tenantId, actor?.userId, existing.userId, existing.tckn, mergedTckn);
          // Kart kimliğinin her gerçek değişikliği iz bırakır; eski ve yeni değer ize yazılmaz. İz yazılamazsa kart da değişmez.
          if (tcknChanged && (mergedTckn || null) !== (existing.tckn || null)) {
            await this.audit.logInTransaction(tx, {
              tenantId, action: "LAWYER_IDENTITY_CHANGED", entityType: "LAWYER", entityId: id, userId: actor?.userId, actorType: "USER",
              metadata: { changedFields: ["tckn"] },
            });
          }
          // K1-4b: delegation kaydi MEVCUT eylem ve MEVCUT metadata bicimiyle, TEK kez yazilir (ham PII yok, from/to bool).
          if (delegationChange) {
            await this.audit.logInTransaction(tx, {
              tenantId,
              action: "LAWYER_OFFICE_APPROVAL_DELEGATION_CHANGED",
              entityType: "LAWYER",
              entityId: id,
              userId: actor?.userId, // truthful actor
              metadata: { lawyerId: id, canApproveOfficeActions: delegationChange },
            });
          }
          // B11: diger dort ayricalikli alan icin TEK kayit. `canApproveOfficeActions` BURAYA GIRMEZ — delegation
          // yukaridaki kendi kaydiyla zaten izlenir; iki kayitta ayni alan tekrarlanmaz (mukerrer kayit YOK).
          // Metadata yalniz DEGISEN ALAN ADLARIDIR: tam DTO, eski/yeni degerler ve hassas alanlar KOPYALANMAZ.
          if (privilegedChangedFields.length > 0) {
            await this.audit.logInTransaction(tx, {
              tenantId,
              action: "LAWYER_PRIVILEGE_CHANGED",
              entityType: "LAWYER",
              entityId: id,
              userId: actor?.userId, // assertCanManagePrivilegedFields aktoru DOGRULADI (userId yoksa 403)
              actorType: "USER",
              // K3-A kanit bagi (owner GO 2026-09-30): defaultPermissions degistiyse yazilan degerin PARMAK IZI (deger
              // KOPYALANMAZ). Dosya acilisi varsayilani yalniz en son kayittaki iz GUNCEL degerle eslesirse uygular.
              metadata: privilegedChangedFields.includes("defaultPermissions")
                ? {
                    changedFields: [...privilegedChangedFields],
                    defaultPermissionsFingerprint: defaultPermissionsFingerprint(defaultPermissions),
                  }
                : { changedFields: [...privilegedChangedFields] },
            });
          }
          return updated;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
      : await write(this.prisma);

    // P01: credential alanlari public yanittan CIKARILIR.
    return this.projectLawyerResponse(tenantId, withDisplayName(lawyer) as Record<string, unknown>, actor);
  }

  /**
   * K4-2 (owner GO 2026-09-28) — delegasyon (`canApproveOfficeActions`) ve rütbe/yetki alanı DEĞİŞİKLİĞİNİN yazma
   * transaction'ı içindeki yetkili kontrolü. Çağıran: LawyerService.update(). Hedef ve aktör avukatları → hesap (iptal
   * yollarıyla aynı sıra) ve AYNI kural (ADMIN VEYA aktif + aynı tenant + bağlı PARTNER) GÜNCEL satırdan yeniden
   * değerlendirilir: ADMIN kısa yolu istek anındaki rol beyanıyla değil, kilitli satırdaki rol + aktiflik + tenant
   * ile doğrulanır. Pasifleştirilmekte olan bir PARTNER/ADMIN'in eşzamanlı olarak kalıcı onaylayıcı ataması kapanır.
   */
  private async assertPrivilegeAuthorityInTx(
    tx: Prisma.TransactionClient,
    actor: LawyerUpdateActor | undefined,
    tenantId: string,
    targetId: string,
    delegationChanged: boolean,
    privilegedFieldsChanged: boolean,
    demotedUserId: string | null,
    peopleLocked: boolean,
  ): Promise<void> {
    const message = delegationChanged
      ? "Office approval delegation (canApproveOfficeActions) yalnızca ADMIN veya PARTNER tarafından değiştirilebilir"
      : "Rütbe/yetki alanları (lawyerRank, defaultPermissions, permissionsLocked, canModifyOtherPermissions) yalnızca ADMIN veya PARTNER tarafından değiştirilebilir";
    if (!actor?.userId || (!delegationChanged && !privilegedFieldsChanged)) {
      throw new ForbiddenException(message);
    }
    if (!peopleLocked) {
      // F04: hesap kilidinden sonra hedef avukatı beklemek görev atamasıyla döngü kurar.
      await tx.$queryRaw`SELECT "id" FROM "Lawyer"
        WHERE "tenantId" = ${tenantId} AND ("id" = ${targetId} OR "userId" = ${actor.userId})
        ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId}
        AND ("id" = ${actor.userId} OR "id" = ${demotedUserId}) ORDER BY "id" FOR SHARE`;
    }
    const fresh = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, tenantId: true, isActive: true, lawyer: { select: { lawyerRank: true, tenantId: true, isActive: true } } },
    });
    const authorized =
      !!fresh &&
      fresh.isActive &&
      fresh.tenantId === tenantId && fresh.role !== "VIEWER" &&
      (!fresh.lawyer || (fresh.lawyer.tenantId === tenantId && fresh.lawyer.isActive)) &&
      (fresh.role === "ADMIN" || fresh.lawyer?.lawyerRank === "PARTNER");
    if (!authorized) throw new ForbiddenException(message);
  }

  /**
   * ADMIN VEYA aktif + same-tenant + linkli PARTNER avukat mı? K1-4b (canApproveOfficeActions) ve
   * H2 (lawyerRank/defaultPermissions/permissionsLocked/canModifyOtherPermissions) yetki-alanı
   * guard'larının PAYLAŞTIĞI tek otorite kuralı; hata mesajları çağıran tarafından verilir.
   * AK-2: create'teki ayrıcalıklı değer kontrolü (assertCanAssignPrivilegedFieldsOnCreate) da bunu kullanır.
   */
  private async assertActorIsAdminOrLinkedPartner(
    actor: LawyerUpdateActor | undefined,
    tenantId: string,
    messages: { noActor: string; unauthorized: string },
    // DAR ATOMİKLİK: ortak transaction içinde çağrıldığında yetki okuması da AYNI client'tan yapılır
    // (transaction sürerken ikinci bağlantı istenmez). Verilmezse servisin kendi prisma client'ı.
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (!actor?.userId) {
      throw new ForbiddenException(messages.noActor);
    }
    if (actor.role === "ADMIN") return; // ADMIN kısa-yolu (lawyer zaten tenant-scoped findOne ile alındı)
    const actorUser = await db.user.findUnique({
      where: { id: actor.userId },
      select: { tenantId: true, isActive: true, lawyer: { select: { lawyerRank: true } } },
    });
    if (
      actorUser &&
      actorUser.isActive &&
      actorUser.tenantId === tenantId &&
      actorUser.lawyer?.lawyerRank === "PARTNER"
    ) {
      return;
    }
    throw new ForbiddenException(messages.unauthorized);
  }

  /**
   * K1-4b — Office Approval delegation (canApproveOfficeActions) DEĞİŞTİRME yetkisi.
   * YALNIZ: ADMIN (User.role) VEYA aktif + same-tenant + linkli PARTNER avukat. Diğer herkes (staff/non-PARTNER/linksiz) → 403.
   * NOT: bu YALNIZ flag'i değiştirme yetkisidir; bir avukatın approver GEÇERLİLİĞİ runtime'da
   *      OfficeApprovalService.assertApproverEligible (aktif+linkli+same-tenant+[PARTNER∨canApprove]) ile ayrıca denetlenir.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - LawyerService.update() → canApproveOfficeActions DEĞİŞTİĞİNDE (PUT/PATCH /lawyers/:id; actor=@CurrentUser).
   * /// </remarks>
   */
  private async assertCanManageOfficeApprovalDelegation(
    actor: LawyerUpdateActor | undefined,
    tenantId: string,
  ): Promise<void> {
    return this.assertActorIsAdminOrLinkedPartner(actor, tenantId, {
      noActor: "Office approval delegation değiştirme yetkisi yok (kimlik çözülemedi).",
      unauthorized: "Office approval delegation yalnız PARTNER veya ADMIN tarafından değiştirilebilir.",
    });
  }

  /**
   * H2 — Yetki/rütbe alanları (lawyerRank, defaultPermissions, permissionsLocked,
   * canModifyOtherPermissions) DEĞİŞTİRME yetkisi. YALNIZ: ADMIN (User.role) VEYA aktif +
   * same-tenant + linkli PARTNER avukat — canApproveOfficeActions ile AYNI otorite kuralı
   * (assertActorIsAdminOrLinkedPartner ile paylaşılır).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - LawyerService.update() → lawyerRank/defaultPermissions/permissionsLocked/
   * ///    canModifyOtherPermissions alanlarından biri payload'da VARSA (PUT/PATCH /lawyers/:id;
   * ///    actor=@CurrentUser). Önceden bu alanlar guard'sız generic write'a geçiyordu (H2).
   * /// </remarks>
   */
  private async assertCanManagePrivilegedFields(
    actor: LawyerUpdateActor | undefined,
    tenantId: string,
  ): Promise<void> {
    return this.assertActorIsAdminOrLinkedPartner(actor, tenantId, {
      noActor: "Yetki/rütbe alanlarını değiştirme yetkisi yok (kimlik çözülemedi).",
      unauthorized: "Yetki/rütbe alanları yalnız PARTNER veya ADMIN tarafından değiştirilebilir.",
    });
  }

  /**
   * AK-2 — avukat OLUŞTURMADA ayrıcalıklı DEĞER var mı? Alan gönderilmezse şema varsayılanı
   * (LAWYER / false / false) yazılır ve ayrıcalıksızdır. UI create'te dört alanı HER ZAMAN
   * gönderdiği için update'teki "alan varsa" kuralı burada KULLANILMAZ — yoksa normal şablonlar
   * (Avukat / Yetkili Avukat / Stajyer) da reddedilirdi.
   * `defaultPermissions` kural DIŞIDIR: sunucuda yetki girdisi değildir (dosya yetkisi
   * CaseLawyer.casePermissions'tan okunur). Eski `role` (LawyerRole) de rütbe DEĞİLDİR.
   * Metin "true" ayrıcalıklı sayılmaz ama kalıcılaşamaz da: HTTP'de DTO 400 verir (örtük dönüşüm
   * yok), HTTP dışı çağıranda Prisma boolean sütuna metni reddeder.
   */
  private isPrivilegedLawyerCreate(data: {
    lawyerRank?: LawyerRank;
    permissionsLocked?: boolean;
    canModifyOtherPermissions?: boolean;
  }): boolean {
    return (
      data.lawyerRank === "PARTNER" ||
      data.lawyerRank === "MANAGER" ||
      data.canModifyOtherPermissions === true ||
      data.permissionsLocked === true
    );
  }

  /**
   * AK-2 — ayrıcalıklı değerle avukat OLUŞTURMA yetkisi. Otorite kuralı update'in H2 kuralıyla
   * AYNIDIR (assertActorIsAdminOrLinkedPartner); yalnız mesaj oluşturma bağlamını söyler.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - LawyerService.create() → isPrivilegedLawyerCreate(data) doğruysa, HER yazmadan ÖNCE
   * ///    (POST /lawyers; actor=@CurrentUser). İç çağıranların `attribution`ı yetki SAYILMAZ.
   * /// </remarks>
   */
  private async assertCanAssignPrivilegedFieldsOnCreate(
    actor: LawyerUpdateActor | undefined,
    tenantId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    return this.assertActorIsAdminOrLinkedPartner(actor, tenantId, {
      noActor: "Yetki/rütbe alanlarıyla avukat oluşturma yetkisi yok (kimlik çözülemedi).",
      unauthorized:
        "PARTNER/MANAGER rütbesi, izin değiştirme ve izin kilidi yalnız PARTNER veya ADMIN tarafından atanabilir.",
    }, db);
  }

  /**
   * Çağrıldığı yerler: create ve POST /cases ön kontrolü (assertCreateAuthorized).
   * Salt ad benzerliği veya çelişen numaralar kişi kimliğini belirlemez.
   */
  private async findDuplicateLawyer(
    tenantId: string,
    data: { name: string; surname: string; barNumber?: string | null; tckn?: string | null },
    db: Prisma.TransactionClient,
    reviewActorUserId?: string,
  ) {
    const name = normalizePersonName(data.name, data.surname);
    const all = await db.lawyer.findMany({ where: { tenantId } });
    const exact = all.filter(row => (data.tckn && row.tckn === data.tckn)
      || (data.barNumber && row.barNumber === data.barNumber));
    const matches = exact.length ? exact : all.filter(row => name && normalizePersonName(row.name, row.surname) === name);
    if (!matches.length) return null;
    for (const row of matches) {
      if (row.isActive === false) {
        await assertLawyerReviewAuthority(db, this.officeApproval, tenantId, reviewActorUserId, row);
      }
    }
    const selected = matches[0];
    if (exact.length !== 1 || (data.tckn && selected.tckn && data.tckn !== selected.tckn)
      || (data.barNumber && selected.barNumber && data.barNumber !== selected.barNumber)) {
      throw new ConflictException({
        code: "LAWYER_IDENTITY_REVIEW",
        message: "Kimlik doğrulanamadı. Bilgileri kontrol edin veya doğru avukatı listeden seçin.",
      });
    }
    if (selected.isActive === false) {
      throw new ConflictException({
        code: "LAWYER_REACTIVATION_REVIEW",
        message: "Avukatın dönüşü için büro ayarlarında ayrı bir inceleme gerekiyor.",
      });
    }
    return selected;
  }

  /**
   * AK-1a / AK-2 — create'in YETKİ kararlarını YAZMA YAPMADAN verir: ayrıcalıklı istek değeri (H2) ve mükerrer
   * pasif AYRICALIKLI kayıt (H2). Çok adımlı çağıranlar reddi İLK kalıcı yazmadan önce almak için kullanır;
   * create kendi kontrollerini yine uygular (koşullu yazma dahil).
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - CaseService.resolveInlinePartiesInTx() → POST /cases dosya içi avukat, inline müvekkil yazılmadan ÖNCE.
   * /// </remarks>
   */
  async assertCreateAuthorized(
    tenantId: string,
    data: {
      name: string;
      surname: string;
      barNumber?: string;
      tckn?: string;
      lawyerRank?: LawyerRank;
      permissionsLocked?: boolean;
      canModifyOtherPermissions?: boolean;
    },
    actor?: LawyerUpdateActor,
    // DAR ATOMİKLİK: ön kontrol ortak transaction içinde çağrıldığında yetki okumaları da AYNI
    // client'tan yapılır (AK-1a/AK-2 kararı ile create AYNI snapshot üzerinde konuşur).
    txCtx?: PartyWriteTxContext,
  ): Promise<void> {
    const db = partyDb(this.prisma, txCtx);
    if (this.isPrivilegedLawyerCreate(data)) {
      await this.assertCanAssignPrivilegedFieldsOnCreate(actor, tenantId, db);
    }
    await this.findDuplicateLawyer(tenantId, data, db, actor?.userId);
  }

  /**
   * Çağrıldığı yerler: LawyerController.reactivate → POST /lawyers/:id/reactivate.
   * Kartın dönüşü ve eski izinlerin kapatılması tek işlemde uygulanır.
   */
  async reactivate(tenantId: string, id: string, data: ReactivateLawyerDto, actor: { userId: string; requestId: string }) {
    if (!actor?.userId) throw new ForbiddenException("Bu işlem için yetkiniz yok.");
    const actorUserId = actor.userId;
    return this.prisma.$transaction(tx => reactivateLawyerInTx(
      tx, this.officeApproval, this.audit, { tenantId, id, data, actorUserId, requestId: actor.requestId },
    ));
  }

  /**
   * L1A (owner-locked 2026-07-02) — Lawyer artık kalıcı kimlik: fiziksel silme YOK.
   * ClientService.remove() / DebtorService.assertCanManageDebtorLifecycle ile BİREBİR desen
   * (reuse, yeni altyapı YOK): PARTNER veya canApproveOfficeActions=true delege avukat.
   * CaseLawyer/PowerOfAttorney/Case.responsibleLawyer ilişkilerine DOKUNULMAZ — bu da
   * önceden var olan (geçmişli avukatlarda hard-delete'i FK hatasıyla çökerten) latent
   * hatayı yan etki olarak kapatır.
   */
  private async assertCanManageLawyerLifecycle(userId: string | undefined, tenantId: string, tx?: Prisma.TransactionClient): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId, tx))) {
      throw new ForbiddenException(
        "Avukat kaydını pasifleştirme yetkiniz yok (PARTNER veya yetkilendirilmiş avukat gerekir)"
      );
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - LawyerController.delete() → DELETE /lawyers/:id (userId req.user.id'den; body.replacementLawyerId
  ///   opsiyonel — Task L1A + H1 sorumluluk devri)
  ///
  /// Task L1A: bu artık fiziksel silme DEĞİL, isActive=false pasifleştirmedir. Zaten pasif olan
  /// bir kayıt için idempotent şekilde tekrar uygulanır (ClientService.remove() ile birebir);
  /// ayrı bir "already inactive" dalı YOK — no-op görünümü updateMany'nin doğal sonucu.
  ///
  /// H1: avukat HERHANGİ bir dosyada CaseLawyer.isResponsible=true ise replacementLawyerId ZORUNLUDUR
  /// (aynı tenant + aktif + o dosyalara ZATEN atanmış olmalı — otomatik CaseLawyer ataması YAPILMAZ,
  /// LegalResponsibleLawyerService/WP-1d-5-4 ile AYNI kısıt). Devir + pasifleştirme AYNI transaction'da;
  /// dosya hiçbir anda sorumlusuz kalmaz. LegalResponsibleLawyerService.changeLegalResponsibleLawyer()
  /// BİLEREK çağrılmaz: kendi transaction'ını açıyor (nested-tx sorunu), ADMIN-only guard'ı var (bu akış
  /// PARTNER/delege yetkisiyle çalışır) ve tek-case+reason-zorunlu tasarlanmış (bu akış çoklu-case).
  /// Yerine AYNI state-transition deseni (clear-before-set, isResponsible⇔role coupling) ve AYNI audit
  /// şekli (entityType CASE_LAWYER, newValues.isResponsible, metadata.caseId) tekrarlanır —
  /// responsibility-history.service.ts bu YAPISAL şekle bakar, changeType string'ine değil.
  /// </remarks>
  async delete(tenantId: string, id: string, actor?: AuditActor, replacementLawyerId?: string) {
    const existing = await this.findOne(tenantId, id);

    // L1A: pasifleştirme yetkisi — transaction'dan ÖNCE (yetkisiz aktör hiçbir yazma yapmaz).
    await this.assertCanManageLawyerLifecycle(actor?.userId, tenantId);

    const actorId = actor?.userId;
    if (!actorId) throw new ForbiddenException("Pasifleştirme aktörü eksik.");
    const deactivated = await runDeparture<Lawyer>(this.prisma, {
      tenantId, actorUserId: actorId, cardType: "LAWYER", cardId: id, userId: existing.userId, reason: "OFFBOARDING", replacementLawyerId,
    }, async (tx, unchanged) => {
      const cards = await tx.$queryRaw<Array<{ id: string; userId: string | null }>>`
        SELECT "id", "userId" FROM "Lawyer" WHERE "tenantId" = ${tenantId}
        AND ("id" = ${id} OR "id" = ${replacementLawyerId ?? null} OR "userId" = ${actorId})
        ORDER BY "id" FOR UPDATE`;
      const replacement = cards.find(card => card.id === replacementLawyerId);
      await tx.$queryRaw`SELECT "id" FROM "StaffMember" WHERE "tenantId" = ${tenantId} AND "userId" = ${actorId} FOR SHARE`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "tenantId" = ${tenantId}
        AND ("id" = ${actorId} OR "id" = ${existing.userId ?? null} OR "id" = ${replacement?.userId ?? null})
        ORDER BY "id" FOR UPDATE`;
      const current = await tx.lawyer.findFirst({ where: { id, tenantId } });
      if (!current) throw new NotFoundException("Avukat bulunamadı");
      if (current.userId !== existing.userId || current.updatedAt?.getTime() !== existing.updatedAt?.getTime()) {
        throw new ConflictException("Avukat kartı veya hesap bağlantısı değişti. Listeyi yenileyin.");
      }
      await assertCardOfficeInTx(tx, tenantId, current.officeId);
      await this.assertCanManageLawyerLifecycle(actorId, tenantId, tx);
      if (!await this.officeApproval.isF01ActorAuthorized(actorId, tenantId, undefined, { write: true, db: tx })) {
        throw new ForbiddenException("Pasifleştirme yetkiniz yok.");
      }
      const writer = await tx.user.findFirst({
        where: { tenantId, id: actorId, isActive: true, lawyer: { tenantId, isActive: true } },
        select: { role: true },
      });
      if (!writer || writer.role === "VIEWER") throw new ForbiddenException("Pasifleştirme yetkiniz yok.");
      if (current.userId) await assertManagerContinuityInTx(tx, tenantId, current.userId, "CLOSE_ACCOUNT");
      await assertLegacyWorkClearedInTx(tx, { tenantId, cardType: "LAWYER", cardId: id, userId: current.userId });
      if (!current.isActive && current.userId) {
        const account = await tx.user.findUnique({
          where: { tenantId, id: current.userId }, select: { isActive: true },
        });
        if (!account || account.isActive) throw new ConflictException("Pasif kart ve bağlı hesap uyuşmuyor.");
        if (await tx.caseLawyer.findFirst({
          where: { lawyerId: id, isResponsible: true, case: { tenantId } }, select: { id: true },
        })) throw new ConflictException({
          code: "OPEN_WORK_REMAINS", message: "Hukuki sorumluluk sürüyor. Ayrılış ekranında açık işleri inceleyin.",
          openWorkPath: `/office-lifecycle/people/LAWYER/${id}/open-work`,
        });
        return unchanged(current);
      }


      // H1: son yönetici korunduktan sonra devir planını aynı işlemde doğrula.
      const responsibleCaseLawyers = await tx.caseLawyer.findMany({
        where: { lawyerId: id, isResponsible: true },
        select: { id: true, caseId: true, case: { select: { tenantId: true } } },
      });
      if (responsibleCaseLawyers.some(link => link.case.tenantId !== tenantId)) {
        throw new NotFoundException("Dosya bulunamadı.");
      }

      let transferPlan: { oldCaseLawyerId: string; newCaseLawyerId: string; caseId: string }[] = [];
      if (responsibleCaseLawyers.length > 0) {
        await lockWork(tx, tenantId, responsibleCaseLawyers.map(row => ({
          id: row.id, caseId: row.caseId, kind: "LEGAL", resolution: "TRANSFER",
        })));
        const scope = requireCaseViewScope(this.caseView);
        const ids = responsibleCaseLawyers.map(row => row.caseId);
        if (scope && await tx.case.count({
          where: { tenantId, AND: [{ id: { in: ids } }, await scope.scopeWhere(tenantId, actorId, tx) ?? {}] },
        }) !== ids.length) throw new NotFoundException("Dosya bulunamadı.");
        if (!replacementLawyerId) {
          throw new BadRequestException(
            "Bu avukat bir veya daha fazla dosyada sorumlu; pasifleştirmeden önce yeni sorumlu avukat (replacementLawyerId) seçilmelidir."
          );
        }
        if (replacementLawyerId === id) {
          throw new BadRequestException("Yeni sorumlu avukat, pasifleştirilen avukatın kendisi olamaz.");
        }
        const candidate = await tx.lawyer.findFirst({
          where: { id: replacementLawyerId, tenantId },
          select: {
            id: true, isActive: true, officeId: true, userId: true,
            user: { select: { isActive: true, tenantId: true, staffMember: { select: { id: true } } } },
          },
        });
        if (!candidate) {
          throw new BadRequestException("Yeni sorumlu avukat bulunamadı veya bu tenant'a ait değil.");
        }
        await assertCardOfficeInTx(tx, tenantId, candidate.officeId);
        if (!candidate.isActive) {
          throw new BadRequestException("Yeni sorumlu avukat aktif olmalıdır.");
        }

        if (!replacement || candidate.userId !== replacement.userId ||
          (candidate.userId && (!candidate.user?.isActive || candidate.user.tenantId !== tenantId || candidate.user.staffMember))) {
          throw new ConflictException("Devralan avukatın hesap bağlantısı uygun değil.");
        }
        await assertNotOffboardingInTx(tx, tenantId, "LAWYER", candidate.id);

        const caseIds = responsibleCaseLawyers.map((cl) => cl.caseId);
        const replacementCaseLawyers = await tx.caseLawyer.findMany({
          where: { caseId: { in: caseIds }, lawyerId: replacementLawyerId },
          select: { id: true, caseId: true },
        });
        const replacementByCaseId = new Map(replacementCaseLawyers.map((cl) => [cl.caseId, cl.id]));
        const missingCaseIds = caseIds.filter((caseId) => !replacementByCaseId.has(caseId));
        if (missingCaseIds.length > 0) {
          throw new BadRequestException({
            message: "Yeni sorumlu avukat aşağıdaki dosyalara henüz atanmamış; önce dosyalara ekleyin.",
            code: "REPLACEMENT_NOT_ASSIGNED_TO_CASES",
            caseIds: missingCaseIds,
          });
        }

        transferPlan = responsibleCaseLawyers.map((cl) => ({
          oldCaseLawyerId: cl.id,
          newCaseLawyerId: replacementByCaseId.get(cl.caseId)!,
          caseId: cl.caseId,
        }));
      }

      const { count } = await tx.lawyer.updateMany({
        where: { id, tenantId },
        data: { isActive: false },
      });
      if (count === 0) throw new NotFoundException("Avukat bulunamadı");

      // CANDIDATE-A (OFF/OD-14, WAVE 1 — RATIFIED Contract): bağlı UserAccount varsa AYNI transaction
      // içinde deaktive edilir — mevcut per-request enforcement'ı (auth.service.ts:validateUser())
      // tetikler. Fail-closed + atomic: count!==1 (tenant uyuşmazlığı veya bütünlük sorunu) → TÜM
      // transaction (Lawyer write dahil) rollback edilir; "best-effort" YASAK (ratifikasyon kararı —
      // aksi hâl kapatılmaya çalışılan riski veri bütünlüğü bozulduğunda sessizce yeniden üretirdi).
      if (existing.userId) {
        const userResult = await tx.user.updateMany({
          where: { id: existing.userId, tenantId },
          data: { isActive: false },
        });
        if (userResult.count !== 1) {
          throw new ConflictException(
            "Bağlı kullanıcı hesabı deaktive edilemedi (tenant uyuşmazlığı veya veri bütünlüğü sorunu); pasifleştirme iptal edildi."
          );
        }
        await revokePersonAccessInTx(tx, {
          tenantId, userId: existing.userId, actorUserId: actorId, actorRole: writer.role,
          requestId: randomUUID(), authoritySource: 'OFFICE_APPROVER', source: 'OFFBOARDING',
        }, this.audit);
      }

      for (const t of transferPlan) {
        await tx.caseLawyer.update({
          where: { id: t.oldCaseLawyerId, caseId: t.caseId, lawyerId: id, isResponsible: true },
          data: { isResponsible: false, role: "ASSIGNED" },
        });
        await tx.caseLawyer.update({
          where: { id: t.newCaseLawyerId, caseId: t.caseId, lawyerId: replacementLawyerId, isResponsible: false },
          data: { isResponsible: true, role: "RESPONSIBLE" },
        });
        await this.audit.logInTransaction(tx, {
          tenantId,
          action: "UPDATE",
          entityType: "CASE_LAWYER",
          entityId: t.newCaseLawyerId,
          userId: actor?.userId,
          oldValues: { isResponsible: false, lawyerId: replacementLawyerId },
          newValues: { isResponsible: true, role: "RESPONSIBLE", lawyerId: replacementLawyerId },
          metadata: {
            caseId: t.caseId,
            changeType: "LEGAL_RESPONSIBLE_LAWYER_CHANGED",
            previousLawyerId: id,
            newLawyerId: replacementLawyerId,
            source: "LAWYER_DEACTIVATE_TRANSFER",
          },
        });
      }

      await this.audit.logInTransaction(tx, {
        tenantId,
        action: "LAWYER_DEACTIVATE",
        entityType: "LAWYER",
        entityId: id,
        userId: actor?.userId,
        metadata: {
          softDelete: true,
          oldSnapshot: {
            name: existing.name,
            surname: existing.surname,
            barNumberMasked: existing.barNumber ? `****${String(existing.barNumber).slice(-4)}` : null,
            lawyerRank: existing.lawyerRank,
            wasActive: existing.isActive,
          },
          ...(transferPlan.length > 0
            ? {
                responsibilityTransfer: {
                  replacementLawyerId,
                  caseCount: transferPlan.length,
                  caseIds: transferPlan.map((t) => t.caseId),
                },
              }
            : {}),
        },
      });

      // F01: lifecycle yaniti de actor-bound projection'dan geçer.
      const deactivatedRow = { ...existing, isActive: false };
      return deactivatedRow;
    });

    return this.projectLawyerResponse(
      tenantId,
      deactivated as Record<string, unknown>,
      actor as LawyerUpdateActor,
    );
  }

  // Avukat sıralamasını güncelle
  async updateOrder(tenantId: string, lawyerIds: string[], actor?: LawyerUpdateActor) {
    const updates = lawyerIds.map((id, index) =>
      this.prisma.lawyer.updateMany({
        where: { id, tenantId },
        data: { sortOrder: index },
      })
    );

    await this.prisma.$transaction(updates);

    return this.findAll(tenantId, undefined, false, actor);
  }

  // Varsayılan avukatları ayarla
  async setDefaults(tenantId: string, lawyerIds: string[], actor?: LawyerUpdateActor) {
    // Önce tüm varsayılanları kaldır
    await this.prisma.lawyer.updateMany({
      where: { tenantId },
      data: { isDefaultForNewCases: false },
    });

    // Seçilenleri varsayılan yap
    if (lawyerIds.length > 0) {
      await this.prisma.lawyer.updateMany({
        where: { id: { in: lawyerIds }, tenantId },
        data: { isDefaultForNewCases: true },
      });
    }

    return this.findAll(tenantId, undefined, false, actor);
  }
}
