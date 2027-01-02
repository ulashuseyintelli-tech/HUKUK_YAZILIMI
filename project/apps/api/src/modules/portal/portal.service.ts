import { Injectable, Logger, UnauthorizedException, BadRequestException, ForbiddenException, NotFoundException, ConflictException, InternalServerErrorException } from "@nestjs/common";
import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { runtimeStoragePaths } from "../../common/storage/runtime-storage-paths";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { DUE_OVERLAY_CLAIM_ITEM_SELECT, DueCanonicalViewUnsafeError, overlayDuesWithCanonicalItems } from "../case/due-canonical-overlay";
import { maskEmail } from "../../common/pii-mask.util";
import { AuditService } from "../audit/audit.service";
import { OfficeApprovalService } from "../office-approval/office-approval.service";
import { EmailProviderService } from "../notification/email-provider.service";
import { PORTAL_PASSWORD_MIN_LENGTH } from "./dto/portal-password.dto";
import { PORTAL_MESSAGE_CONTENT_INVALID, PORTAL_MESSAGE_MAX_LENGTH } from "./dto/portal-message.dto";
import { buildClientFieldDiff, PORTAL_ACCESS_FIELDS } from "../client/client-audit.util";
import { disableClientPortalAccessInTx, lockClientPortalState } from "../client/client-portal-access-state";
import { CLIENT_MASKED_VALUE_REJECTED, findMaskedClientWriteFields } from "../client/client-masked-write-guard";
import { hasActiveClientLegalHold, lockClientLegalHoldState } from "../client/client-legal-hold-state";
import { assertClientObjectScope, clientCaseObjectScope } from "../client/client-object-scope";
import type { AuditActor } from "../client/client.service";
import { generateRawInviteToken, hashInviteToken } from "../auth/invite/user-invite-token.util";
import * as bcrypt from "bcrypt";
import { toCuratedAssetQuery } from "./asset-query-projection";
import {
  assertPortalClientHasCase,
  isPortalRowVisible,
  PORTAL_ACCOUNT_CLIENT_NOT_FOUND,
  portalRowScope,
  readPortalOfficeAccess,
  requirePortalAccountScope,
  requirePortalOfficeAccess,
} from "./portal-office-scope";
import { assertPortalDocumentFinanceVisible, assertPortalMessageFinanceVisible, hidePortalDocumentFinance, hidePortalMessageFinance } from "../work-scope-permission/portal-finance-text";
import { clearPasswordChangeAttempts, takePasswordChangeAttempt } from "./portal-password-change-limit";
import { ACTIVE_TENANT_LIFECYCLE, isLoginableLifecycle } from "../tenant/tenant-lifecycle";
import { CLIENT_REACTIVATION_UNAVAILABLE } from "../client-notification/inactive-client";
import { assertFinanceTextLawyer } from "../work-scope-permission/notification-finance-scope";
import { clientFinanceHiddenInTx, PORTAL_ACCESS_FINANCE_DENIED } from "../work-scope-permission/second-finance-approver";

/**
 * D5-DIAG-R01 — hesap açma / yeniden açma transaction'ı. Adres kilidinden sonraki çakışma ölçümü, kilidi bekleyen isteğin
 * önceki isteğin commit'ini GÖRMESİNE dayanır; bu yüzden yalıtım düzeyi bağlantı varsayılanına bırakılmaz, sabitlenir.
 */
const PORTAL_ACCESS_WRITE_TX = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

const PORTAL_ACCESS_MANAGEMENT_DENIED = "Portal erişimi yönetimi için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir)";

/** D5-DIAG-R01 — biçim farkıyla eşleşmede getirilecek en çok aday; sınır dolarsa sonuç belirsiz sayılır (kapalı yön). */
export const PORTAL_EMAIL_CANDIDATE_LIMIT = 5;

/**
 * D5-DIAG-R01 — `String.prototype.trim` ile AYNI boşluk kümesi (ECMAScript WhiteSpace + LineTerminator). Kayıtlı adres
 * veritabanında bu kümeyle kırpılır; yazılan adres uygulamada `trim()` ile — iki taraf aynı kümeyi kullanır.
 */
export const PORTAL_EMAIL_TRIM_CHARS = String.fromCharCode(
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
);

/**
 * D5-DIAG-R01 — portal e-posta adresinin karşılaştırma biçimi: baştaki/sondaki boşluk atılır, YALNIZ ASCII harfler
 * küçültülür (ASCII dışı benzer harfler eşit sayılmaz). Kayıtlı adresin biçimi değiştirilmez; yalnız karşılaştırılır.
 */
export function foldPortalEmail(value: string): string {
  return value.trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * CLIENT-P2-U03-I01 + CLIENT-P2-U03-TRACK-A-I01 + CLIENT-P2-U03-TRACK-A-I02 +
 * CLIENT-P2-U03-TRACK-A-I03 + CLIENT-P2-U03-TRACK-B-U00: getCaseDetail() client-facing
 * response contract (POL-D §21/BP-06 §23; I06 ratified transparency policy §33.5). Yalnız
 * bu select'in kapsadığı alanlar client'a döner; CaseDebtor.id/debtorLawyerId, dahiliNot,
 * staff/personel referansları, otomasyon/OCR/risk alanları, lifecycleEvents ve
 * description'lar KASITLI olarak DIŞARIDA — bu sabit yalnız getCaseDetail() tarafından
 * kullanılır, başka portal endpoint'ine yayılmaz. `muvekkilNotu` `dahiliNot`'tan yapısal
 * olarak bağımsız, ayrı bir alandır (I06 invariant) — birleştirilmez, aynı semantikte
 * kullanılmaz. `assetVehicle`/`assetRealEstate`/`assetBank`/`assetSgkWage`/
 * `assetLastQueryAt` yalnız `getCaseDetail()` içinde `toCuratedAssetQuery()` ile
 * dönüştürüldükten sonra `debtors[].assetQuery` olarak döner — HAM enum değerleri
 * response'ta HİÇ KALMAZ. `AssetQuery` modeli (staff-only, resultData/errorMessage/
 * requestedBy/reason/idempotencyKey/job status) bu select'e KESİNLİKLE dahil edilmez.
 *
 * TRACK-A-I03: `Due`'nun 14 saklı alanı (Track-A-A03 field-visibility disposition) doğrudan
 * select edilir — hiçbiri hesaplanmaz/dönüştürülmez (KDV/BSMV/KKDF/faiz TUTARI hesaplama
 * BURADA YAPILMAZ, yalnız zaten saklı olan bayrak/oran/tarih değerleri OLDUĞU GİBİ döner).
 * `caseId`/`description`/`interestTypeCode`/`interestDays`/`sourceDocumentId`/
 * `finalizationNote`/`sortOrder`/`createdAt`/`updatedAt` KASITLI olarak DIŞARIDA (`description`
 * ve `finalizationNote` zaten I01 §28.4'te karara bağlanmış, burada yeniden AÇILMADI).
 *
 * TRACK-B-U00: `collections` (Collection.id/date/type/amount) bu select'ten KALDIRILDI —
 * §33.4 Financial Disclosure Gate ile çelişen, onaysız/bildirimsiz ham tahsilat ifşasıydı
 * (owner ruling, 2026-07-24). `principalAmount` (Dosya Alacağı — statik, orijinal hukuki
 * alacak; tahsilat sonrası azalmaz, schema.prisma:1187-1188 "@deprecated denormalize legacy
 * toplam" yorumu ve collection.service.ts'te yalnız OKUNMASI ile doğrulandı) BİLEREK
 * KORUNDU — Track A kapsamında kalır. Hiçbir `Collection`/`CollectionAllocation`/
 * `CollectionDisposition`/`ClientPayout`/`LedgerEntry`/finansal model bu select'e
 * EKLENMEDİ — Track B (financialDisclosures) ayrı, henüz yetkilendirilmemiş bir contract'tır.
 */
const CASE_DETAIL_SELECT = Prisma.validator<Prisma.CaseSelect>()({
  id: true,
  fileNumber: true,
  executionFileNumber: true,
  type: true,
  caseStatus: true,
  workflowStage: true,
  caseDate: true,
  principalAmount: true,
  muvekkilNotu: true,
  debtors: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      role: true,
      debtorLawyerName: true,
      debtorLawyerBarNo: true,
      assetVehicle: true,
      assetRealEstate: true,
      assetBank: true,
      assetSgkWage: true,
      assetLastQueryAt: true,
      debtor: { select: { name: true, type: true } },
    },
  },
  dues: {
    select: {
      id: true,
      type: true,
      amount: true,
      dueDate: true,
      currency: true,
      interestType: true,
      interestRate: true,
      interestStartDate: true,
      interestEndDate: true,
      accruesInterest: true,
      sourceDocumentNo: true,
      hasKdv: true,
      kdvRate: true,
      hasBsmv: true,
      hasKkdf: true,
      requiresFinalization: true,
      isFinalized: true,
      finalizationDate: true,
      isPrimary: true,
    },
  },
});

/**
 * CLIENT-P2-U03-I02: portal document client-facing response contract (POL-D §21/BP-06 §23).
 * getDocuments() ve uploadDocument() ORTAK kullanır. filePath (internal storage location),
 * reviewedBy/reviewedAt/reviewNote (internal review workflow), clientId/tenantId (authorization
 * context) ve updatedAt KASITLI olarak DIŞARIDA — getDocument()/deleteDocument() (internal
 * download/delete helper) ve reviewDocument() bu sabiti kullanmaz, kendi raw doc erişimlerini
 * korur. Büro inceleme listesi (getPendingDocuments) kendi sabitini kullanır:
 * PORTAL_DOCUMENT_STAFF_SELECT.
 */
const PORTAL_DOCUMENT_CLIENT_SELECT = Prisma.validator<Prisma.PortalDocumentSelect>()({
  id: true,
  type: true,
  title: true,
  description: true,
  fileName: true,
  fileSize: true,
  mimeType: true,
  status: true,
  createdAt: true,
});

/**
 * F09 R03 PR-6: büro belge inceleme listesinin (getPendingDocuments) okuduğu sütunlar. Müvekkil sabitinden AYRI
 * tutulur (iki sözleşme bağımsız evrilir). clientId / caseId yalnız müvekkil adı ve dosya numarası eşlemesi için
 * okunur, dış yanıta ham hâliyle çıkmaz. filePath (depolama yolu), reviewedBy / reviewedAt / reviewNote (iç inceleme),
 * tenantId ve updatedAt KASITLI olarak DIŞARIDA.
 */
const PORTAL_DOCUMENT_STAFF_SELECT = Prisma.validator<Prisma.PortalDocumentSelect>()({
  id: true,
  clientId: true,
  caseId: true,
  type: true,
  title: true,
  description: true,
  fileName: true,
  fileSize: true,
  mimeType: true,
  status: true,
  createdAt: true,
});

/**
 * CLIENT-P2-U03-I03: portal message client-facing response contract (POL-D §21/BP-06 §23).
 * getMessages() ve sendMessageFromClient() ORTAK kullanır. senderId (internal technical actor
 * identifier — OFFICE mesajlarında staff User.id, CLIENT mesajlarında clientId), clientId/
 * tenantId (authorization context) ve readAt KASITLI olarak DIŞARIDA. Büro yüzeyi
 * (sendMessageFromOffice()/getClientMessages()) kendi sabitini kullanır: PORTAL_MESSAGE_STAFF_SELECT.
 */
const PORTAL_MESSAGE_CLIENT_SELECT = Prisma.validator<Prisma.PortalMessageSelect>()({
  id: true,
  content: true,
  senderType: true,
  senderName: true,
  isRead: true,
  createdAt: true,
});

/**
 * F09 R03 PR-6: büro mesaj yanıtlarının (sendMessageFromOffice / getClientMessages) açık alan seçimi. Müvekkil
 * sabitinden AYRI tutulur. senderId (personel User.id), clientId / tenantId / caseId ve readAt KASITLI olarak DIŞARIDA.
 */
const PORTAL_MESSAGE_STAFF_SELECT = Prisma.validator<Prisma.PortalMessageSelect>()({
  id: true,
  content: true,
  senderType: true,
  senderName: true,
  isRead: true,
  createdAt: true,
});

/**
 * CLIENT-P2-U03-I04: portal PoA client-facing response contract (POL-D §21/BP-06 §23).
 * getClientPoas() KULLANIR. Alanlar gerçek consumer'a (apps/web/.../portal/poas/page.tsx)
 * göre doğrulanmıştır — brief'in taslak varsayımından KASITLI olarak sapar: `isActive`
 * (şemada var ama sayfa hiç kullanmıyor, WHERE zaten isActive:true dayattığından response'ta
 * hep sabit true olur) ve `scope` (şemanın kendi yorumu: "@deprecated - scopeDescription
 * kullan") select'e DAHIL EDİLMEMİŞTİR; `status`/`isLimited`/`journalNo`/`notaryName`/
 * `notaryCity` ise brief'in taslağında yoktu ama sayfa bunlar OLMADAN render edilemez.
 * `clientId`, `filePath`, `fileSize`, `mimeType`, `scopeType`, `scopeDescription`,
 * `createdAt`, `updatedAt`, deprecated `poaDate` KASITLI olarak DIŞARIDA. Nested
 * `lawyers[].lawyer.barNumber` sayfa tarafından render edilmiyor ama mevcut kodda zaten
 * curated şekilde seçiliydi (I03'teki isRead emsaliyle aynı gerekçeyle korunmuştur).
 * poa.service.ts (staff/admin) bu sabiti kullanmaz.
 */
const PORTAL_POA_CLIENT_SELECT = Prisma.validator<Prisma.ClientPowerOfAttorneySelect>()({
  id: true,
  notaryName: true,
  notaryCity: true,
  journalNo: true,
  poaNumber: true,
  dateIssued: true,
  isLimited: true,
  validUntil: true,
  status: true,
  canCollect: true,
  canWaive: true,
  canSettle: true,
  canRelease: true,
  lawyers: {
    select: {
      lawyer: { select: { name: true, surname: true, barNumber: true } },
    },
  },
});

/**
 * CLIENT-P2-U03-I05: portal notification client-facing response contract (POL-D §21/BP-06 §23).
 * getNotifications() KULLANIR. Alanlar hem şemaya hem gerçek consumer'a (apps/web/.../
 * portal/layout.tsx'in kendi `interface Notification`'ı) göre doğrulanmıştır — bu birimde
 * brief'in taslağı gerçek koda birebir uyuyor, sapma YOK. `clientId`/`caseId` (authorization
 * context) ve `readAt` KASITLI olarak DIŞARIDA. `linkUrl` consumer tarafında yalnız Next.js
 * client-side `router.push()` ile tüketilir; producer tarafında (`createNotification()`)
 * TEK çağrı yeri (`sendMessageFromOffice()`) bu alanı set eder ve değeri her zaman hardcoded
 * literal `"/portal/messages"`dir — kullanıcı girdisinden türetilmez, güvenli. getUnreadCount()/
 * markAsRead()/markAllAsRead()/createNotification() bu sabiti kullanmaz, kendi raw erişimlerini
 * korur.
 */
const PORTAL_NOTIFICATION_CLIENT_SELECT = Prisma.validator<Prisma.PortalNotificationSelect>()({
  id: true,
  type: true,
  title: true,
  message: true,
  linkUrl: true,
  isRead: true,
  createdAt: true,
  clientRejectionReason: true, // Read input only; the existing seven-key public response stays unchanged.
});

const DOCUMENT_REJECTION_TITLE = "Belgeniz Reddedildi";
const DOCUMENT_REJECTION_FALLBACK = "Belge inceleme koşullarını karşılamadığı için uygun bulunmadı. Ayrıntı için büronuzla iletişime geçiniz.";

// Never derive a client reason from reviewNote or a historical notification body.
function clientDocumentRejectionMessage(reason: unknown): string {
  const text = typeof reason === "string" ? reason.trim() : "";
  return `Belgeniz reddedildi. Sebep: ${text.length > 0 && text.length <= 500 ? text : DOCUMENT_REJECTION_FALLBACK}`;
}

/**
 * CLIENT-K1 (İ16 K-1, owner kararı 2026-09-19 — seçenek (a)): portal nesnelerindeki `caseId` referansı
 * sunucuda doğrulanır. Önceki davranış: gövdeden gelen `caseId` hiçbir kontrol olmadan PortalDocument /
 * PortalMessage / PortalNotification satırına yazılıyordu (şemada FK yok) → müvekkil kendi kaydına başka
 * müvekkilin ya da başka tenant'ın dosya id'sini bağlayabiliyordu (okuma/yazma sızıntısı yoktu; bütünlük boşluğu).
 *
 * POL-J §20.7: PORTAL = tenant + bağlı müvekkil + nesne ilişkisi · STAFF = tenant + nesne kapsamı + mevcut aktör
 * uygunluğu. Kural aktör başına AYRI kurulur (getCaseDetail körlemesine kopyalanmaz):
 *   - `client` (portal aktörü): dosya aynı tenant'ta, müvekkile bağlı (Case.clientId veya CaseClient) VE
 *     müvekkile görünür (`showToClient`) olmalı — müvekkilin göremediği dosyayı işaretlemesi kapsam dışıdır.
 *   - `office` (personel → müvekkil mesajı): dosya aynı tenant'ta ve mesajın hedef müvekkiline bağlı olmalı; personel
 *     ayrıca O dosyada görevli olmalıdır (F09 R03 K11, `portal-office-scope.ts`). Görünürlük şartı eklenmez.
 * Ret cevabı nesnenin VARLIĞINI SIZDIRMAZ: yabancı tenant · aynı tenant başka müvekkil · bulunmayan · biçimsiz
 * id → hepsi AYNI 400 "Geçersiz dosya referansı". `caseId` verilmemişse (undefined/null/boş) davranış değişmez.
 */
export const PORTAL_CASE_REFERENCE_INVALID = "Geçersiz dosya referansı";

/**
 * D5-SEC-R01 — sıfırlama parola politikasının (en az 8 karakter, string; sıfırlama sayfasıyla aynı) servis düzeyindeki
 * karşılığı. HTTP'de DTO doğrular; bu kontrol servis doğrudan çağrıldığında da politikayı korur ve token'dan ÖNCE çalışır.
 * resetPassword, changePassword (yeni parola) ve createPortalUser (ilk parola + yeniden açma; F09 R03 tercih 10) kullanır;
 * login mevcut parolaya politika UYGULAMAZ.
 */
function assertPortalPasswordPolicy(value: unknown): void {
  if (typeof value !== "string" || value.length < PORTAL_PASSWORD_MIN_LENGTH) {
    throw new BadRequestException(`Şifre en az ${PORTAL_PASSWORD_MIN_LENGTH} karakter olmalıdır`);
  }
}

/** F09 R03 PR-6 (tercih 11): alıcının portalı kapalıyken büro mesajı reddinin kodu. */
export const PORTAL_MESSAGE_RECIPIENT_CLOSED = "PORTAL_MESSAGE_RECIPIENT_CLOSED";

/**
 * F09 R03 PR-6 — mesaj metni kuralının (metin, tamamı boşluk değil, en fazla PORTAL_MESSAGE_MAX_LENGTH) servis
 * düzeyindeki karşılığı. HTTP'de DTO doğrular; bu kontrol servis doğrudan çağrıldığında da kuralı korur ve her
 * okuma / yazımdan ÖNCE çalışır. İki gönderme yolu (müvekkil, büro) ORTAK kullanır.
 */
function assertPortalMessageContent(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > PORTAL_MESSAGE_MAX_LENGTH) {
    throw new BadRequestException(PORTAL_MESSAGE_CONTENT_INVALID);
  }
}

@Injectable()
export class PortalService {
  private readonly logger = new Logger(PortalService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    private config: ConfigService,
    private emailProvider: EmailProviderService
  ) {}

  /**
   * Task 10-S (owner-locked 2026-07-02) — portal erişimi açma/kapatma mutasyon yetkisi.
   * ClientService.assertCanManageLifecycle (Task 8A) ile BİREBİR desen (reuse, yeni altyapı YOK):
   * PARTNER veya canApproveOfficeActions=true delege avukat. Staff/normal kullanıcı 403.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - PortalService.createPortalUser() → mutasyon/audit'ten ÖNCE
   * /// - PortalService.disablePortalUser() → mutasyon/audit'ten ÖNCE
   * /// </remarks>
   */
  private async assertCanManagePortalAccess(userId: string | undefined, tenantId: string): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligible(userId, tenantId))) {
      throw new ForbiddenException(PORTAL_ACCESS_MANAGEMENT_DENIED);
    }
  }

  /**
   * Y-18: hesap yazımında dosya kapsamı (`portal-office-scope.ts`, 4. madde). Aktör yoksa, pasifse ya da salt okuyucuysa
   * portal yetkisi de yoktur: aynı okunur 403 döner.
   */
  private async assertPortalAccountScope(
    db: Prisma.TransactionClient,
    userId: string | undefined,
    tenantId: string,
    clientId: string,
  ): Promise<void> {
    try {
      await requirePortalAccountScope(db, tenantId, userId ?? "", clientId);
    } catch (error) {
      if (error instanceof ForbiddenException) throw new ForbiddenException(PORTAL_ACCESS_MANAGEMENT_DENIED);
      throw error;
    }
  }

  /** F09 R03 K11: dosyasız müvekkilin mesajını okuyacak kişi, portal erişimini yöneten yetkilidir (aynı yüklem). */
  private portalAuthority(userId: string, tenantId: string, db?: Prisma.TransactionClient) {
    return () => this.officeApproval.isApproverEligible(userId, tenantId, db);
  }

  /**
   * K4-3 (owner GO 2026-09-28) — portal erişimi açma/yeniden açma/kapatma yazısının transaction İÇİNDEKİ yetkili
   * kontrolü: aktör satırları kilitli, AYNI yüklem (`isApproverEligible`). Portal hesabı kalıcı dış erişim ürettiği
   * için yetkisi iptal edilmekte olan bir aktörün eşzamanlı hesap açması kalıcı olamaz. Tx dışı kontrol erken-fail.
   */
  private async assertCanManagePortalAccessInTx(
    tx: Prisma.TransactionClient,
    userId: string | undefined,
    tenantId: string,
  ): Promise<void> {
    if (!userId || !(await this.officeApproval.isApproverEligibleInTx(tx, userId, tenantId))) {
      throw new ForbiddenException(PORTAL_ACCESS_MANAGEMENT_DENIED);
    }
  }

  /** Hesap açma / yeniden açma işleminin İLK işi: aktörün mali izni, izin uçlarıyla aynı kilit altında okunur. Caller: createPortalUser. */
  private async assertPortalFinanceInTx(tx: Prisma.TransactionClient, userId: string | undefined, tenantId: string, clientId: string): Promise<void> {
    if (await clientFinanceHiddenInTx(tx, tenantId, userId, { clientIds: [clientId] })) throw new ForbiddenException(PORTAL_ACCESS_FINANCE_DENIED);
  }

  /**
   * Portal kullanıcısı oluştur
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - PortalController.createPortalUser() → POST /api/portal/admin/create-user (JwtAuthGuard; büro/admin portal hesabı aç/yeniden-aktifle)
   * /// actor: YALNIZ auth context (req.user.id). body/payload'dan ASLA türetilmez.
   * /// C0: client.update (hasPortalAccess/portalUserId) ClientService DIŞI bypass → audit AYNI tx içinde.
   * /// </remarks>
   */
  async createPortalUser(clientId: string, email: string, password: string, tenantId: string, actor?: AuditActor) {
    // D5-DIAG-R01: girdi doğrulaması — alanlar metin değilse ya da e-posta boşsa istek 400 ile reddedilir.
    if (typeof clientId !== "string" || typeof email !== "string" || typeof password !== "string" || !foldPortalEmail(email)) {
      throw new BadRequestException("Müvekkil, e-posta ve şifre alanları gerekli");
    }

    // Y-18: dosya kapsamı her şeyden önce; kapsam dışı müvekkil bulunmayanla aynı 404'ü alır.
    await this.assertPortalAccountScope(this.prisma, actor?.userId, tenantId, clientId);
    const client = await this.prisma.client.findFirst({
      where: { id: clientId, tenantId },
    });

    if (!client) {
      throw new NotFoundException(PORTAL_ACCOUNT_CLIENT_NOT_FOUND);
    }

    // Task 10-S: yetkisiz aktör hiçbir yazma yapmaz (mutasyondan/audit'ten ÖNCE).
    await this.assertCanManagePortalAccess(actor?.userId, tenantId);
    // Owner kararı 27.12.2026, soru 17 (B): parolayı belirleyen kişi portala girebilir; müvekkilin mali iznini ister.
    // İzin aşağıda, iki yazımın da işleminde ilk iş olarak okunur (`assertPortalFinanceInTx`).

    // FINAL-R01 B06-a2 (F08 R03 §3.17 ilkesi): maskeli gösterim değeri portal hesabının giriş adresi olamaz. Büro
    // müvekkil listesi e-postayı maskeli döndürür; o değer geri gelirse hesap açma / yeniden açma reddedilir. Kural
    // müvekkil güncellemesindekiyle AYNI (üç ya da daha çok ardışık yıldız). Yetki kontrolünden SONRA, her yazma ve
    // denetim kaydından ÖNCE; yanıt alan ADINI taşır, değerini taşımaz. Genel e-posta biçim denetimi DEĞİLDİR.
    if (findMaskedClientWriteFields({ email }).length > 0) {
      throw new BadRequestException({
        message: "Maskeli (yıldızlı) e-posta portal hesabına yazılamaz. E-posta adresinin tamamını yazın.",
        reasonCode: CLIENT_MASKED_VALUE_REJECTED,
        fields: ["email"],
      });
    }

    // F09 R03 tercih 10: ilk portal parolası (ve yeniden açmada verilen parola) sıfırlama / değiştirme ile AYNI tek
    // tanıma tabidir. Yetki kontrolünden SONRA, her yazma ve denetim kaydından ÖNCE; HTTP'de ayrıca DTO doğrular.
    assertPortalPasswordPolicy(password);

    if (!client.isActive) {
      throw new ConflictException(`Pasif müvekkile portal erişimi açılamaz; önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`);
    }

    // RFA-013: email collision guard — GLOBAL (login email-global çalışıyor; iki aktif kullanıcı
    // aynı email'de olursa login belirsizleşir = güvenlik kokusu). Başka AKTİF user aynı email → 409.
    const emailDup = await this.prisma.clientPortalUser.findFirst({
      where: { email, isActive: true, clientId: { not: clientId } },
    });
    if (emailDup) {
      throw new ConflictException("Bu e-posta başka bir aktif portal kullanıcısında kayıtlı");
    }
    // D5-DIAG-R01: giriş ve sıfırlama adresi biçim farkıyla (harf/boşluk) da çözdüğü için çakışma kapısı AYNI
    // karşılaştırmayı kullanır — biçim farkıyla aynı adres başka bir müvekkilin AKTİF hesabında varsa 409. Kayıtlı
    // adresin biçimi DEĞİŞTİRİLMEZ (kırpma/küçültme yok). Bu ölçüm erken rettir; yazımdan hemen önce aynı ölçüm
    // transaction içinde, adres kilidi altında yinelenir (`assertNoPortalEmailConflictInTx`).
    const sameAddress = await this.findActivePortalUsersByFoldedEmail(email, clientId);
    if (sameAddress.users.length > 0 || sameAddress.truncated) {
      throw new ConflictException("Bu e-posta başka bir aktif portal kullanıcısında kayıtlı");
    }

    // Şifre hash'le (reactivate'te de yeni şifre → eski şifre geçersiz olur)
    const passwordHash = await bcrypt.hash(password, 10);

    // RFA-013: clientId @unique → disable→tekrar-create eskiden 400 veriyordu (inaktif satır clientId'yi
    // tutuyor). Şimdi: aktif varsa 409; inaktif varsa AYNI id reactivate (yeni şifre + email,
    // resetToken temizle → güvenli); yoksa düz create.
    const existing = await this.prisma.clientPortalUser.findUnique({
      where: { clientId },
    });

    if (existing) {
      if (existing.isActive) {
        throw new ConflictException("Bu müvekkil için portal hesabı zaten mevcut");
      }
      // C0 bypass fix: portalUser reactivate + client erişim-bayrağı + audit AYNI transaction.
      // before/after diff snapshot'ı da tx içinde okunur (atomik boundary, race azaltır); audit
      // yazılamazsa rollback → audit'siz erişim açma kalmaz (C0-a deseni).
      await this.prisma.$transaction(async (tx) => {
        await this.assertPortalFinanceInTx(tx, actor?.userId, tenantId, clientId);
        await this.assertCanManagePortalAccessInTx(tx, actor?.userId, tenantId); // K4-3: ilk yazmadan ÖNCE
        const before = await lockClientPortalState(tx, tenantId, clientId);
        await this.assertPortalAccountScope(tx, actor?.userId, tenantId, clientId); // Y-18: kilit altında, ilk yazmadan ÖNCE
        if (!before.isActive) {
          throw new ConflictException(`Pasif müvekkile portal erişimi açılamaz; önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`);
        }
        await this.assertNoPortalEmailConflictInTx(tx, email, clientId);
        // CLIENT-P2-U02: reaktivasyon öncesi (disable-öncesi) JWT'ler yeniden canlanmasın —
        // aynı update içinde tokenVersion artışı.
        await tx.clientPortalUser.update({
          where: { id: existing.id },
          data: {
            isActive: true,
            email,
            passwordHash,
            resetToken: null,
            resetTokenExp: null,
            tokenVersion: { increment: 1 },
          },
        });
        const after = await tx.client.update({
          where: { id: clientId },
          data: { hasPortalAccess: true, portalUserId: existing.id, version: { increment: 1 } },
        });
        await this.audit.logInTransaction(tx, {
          tenantId,
          action: "CLIENT_PORTAL_ACCESS_ENABLE",
          entityType: "CLIENT",
          entityId: clientId,
          userId: actor?.userId,
          metadata: {
            portalAction: "REACTIVATE",
            portalUserId: existing.id,
            fieldDiff: buildClientFieldDiff(before, after, PORTAL_ACCESS_FIELDS),
          },
        });
      }, PORTAL_ACCESS_WRITE_TX);
      this.logger.log(`Portal kullanıcısı yeniden aktifleştirildi: ${maskEmail(email)} (Client: ${clientId})`);
      return { success: true, portalUserId: existing.id, _reactivated: true };
    }

    // C0 bypass fix: portalUser create + client erişim-bayrağı + audit AYNI transaction.
    const portalUserId = await this.prisma.$transaction(async (tx) => {
      await this.assertPortalFinanceInTx(tx, actor?.userId, tenantId, clientId);
      await this.assertCanManagePortalAccessInTx(tx, actor?.userId, tenantId); // K4-3: ilk yazmadan ÖNCE
      const before = await lockClientPortalState(tx, tenantId, clientId);
      await this.assertPortalAccountScope(tx, actor?.userId, tenantId, clientId); // Y-18: kilit altında, ilk yazmadan ÖNCE
      if (!before.isActive) {
        throw new ConflictException(`Pasif müvekkile portal erişimi açılamaz; önce müvekkili etkinleştirin. ${CLIENT_REACTIVATION_UNAVAILABLE}`);
      }
      await this.assertNoPortalEmailConflictInTx(tx, email, clientId);
      const portalUser = await tx.clientPortalUser.create({
        data: {
          clientId,
          email,
          passwordHash,
        },
      });
      const after = await tx.client.update({
        where: { id: clientId },
        data: { hasPortalAccess: true, portalUserId: portalUser.id, version: { increment: 1 } },
      });
      await this.audit.logInTransaction(tx, {
        tenantId,
        action: "CLIENT_PORTAL_ACCESS_ENABLE",
        entityType: "CLIENT",
        entityId: clientId,
        userId: actor?.userId,
        metadata: {
          portalAction: "CREATE",
          portalUserId: portalUser.id,
          fieldDiff: buildClientFieldDiff(before, after, PORTAL_ACCESS_FIELDS),
        },
      });
      return portalUser.id;
    }, PORTAL_ACCESS_WRITE_TX);

    this.logger.log(`Portal kullanıcısı oluşturuldu: ${maskEmail(email)} (Client: ${clientId})`);

    return { success: true, portalUserId };
  }


  /** CLIENT-K1: `caseId` referansını aktör kapsamına göre doğrular; geçerliyse id'yi, verilmemişse undefined döner. */
  private async resolveCaseReference(
    caseId: unknown,
    scope: { actor: "client" | "office"; clientId: string; tenantId: string },
  ): Promise<string | undefined> {
    if (caseId === undefined || caseId === null || caseId === "") return undefined;
    if (typeof caseId !== "string" || caseId.length > 64) {
      throw new BadRequestException(PORTAL_CASE_REFERENCE_INVALID);
    }
    const found = await this.prisma.case.findFirst({
      where: {
        id: caseId,
        tenantId: scope.tenantId,
        ...(scope.actor === "client" ? { showToClient: true } : {}),
        OR: [{ clientId: scope.clientId }, { caseClients: { some: { clientId: scope.clientId } } }],
      },
      select: { id: true },
    });
    if (!found) throw new BadRequestException(PORTAL_CASE_REFERENCE_INVALID);
    return found.id;
  }

  /**
   * D5-DIAG-R01 — adresi BİÇİM FARKIYLA (baştaki/sondaki boşluk, ASCII harf büyüklüğü) aynı olan AKTİF portal hesapları.
   * İki taraf aynı biçimle karşılaştırılır: kayıtlı adres veritabanında `PORTAL_EMAIL_TRIM_CHARS` ile kırpılır ve "C"
   * harmanlamasıyla küçültülür (yalnız ASCII; veritabanının yerel ayarına bağlı değildir), yazılan adres `foldPortalEmail`
   * ile. Dönen satırlar uygulama tarafında aynı kuralla bir kez daha süzülür. `excludeClientId` verilirse o müvekkilin
   * hesabı sayılmaz. `truncated`: aday sınırı doldu — çağıran sonucu belirsiz sayar (kapalı yön).
   * Ön koşul: sunucu kodlaması UTF8 (kırpma kümesi sorguya parametre olarak gider; DB-kapılı spec ölçer).
   * `db`: sorgunun koşacağı istemci (varsayılan bağlantı; transaction içi ölçüm için `tx`).
   */
  private async findActivePortalUsersByFoldedEmail(
    email: string,
    excludeClientId?: string,
    db: Pick<Prisma.TransactionClient, "$queryRaw"> = this.prisma,
  ): Promise<{ users: Array<{ id: string; email: string }>; truncated: boolean }> {
    const folded = foldPortalEmail(email);
    if (!folded) return { users: [], truncated: false };
    const otherClientOnly = excludeClientId === undefined ? Prisma.empty : Prisma.sql`AND "clientId" <> ${excludeClientId}`;
    const rows = await db.$queryRaw<Array<{ id: string; email: string }>>(Prisma.sql`
      SELECT "id", "email"
      FROM "ClientPortalUser"
      WHERE "isActive" = true
        AND lower(btrim("email", ${PORTAL_EMAIL_TRIM_CHARS}) COLLATE "C") = ${folded}
        ${otherClientOnly}
      LIMIT ${PORTAL_EMAIL_CANDIDATE_LIMIT}`);
    return {
      users: rows.filter((row) => foldPortalEmail(row.email) === folded),
      truncated: rows.length >= PORTAL_EMAIL_CANDIDATE_LIMIT,
    };
  }

  /**
   * D5-DIAG-R01 — hesap açma / yeniden açma yazımından ÖNCE, aynı transaction içinde: adresin karşılaştırma biçimi için
   * işlem ömürlü danışma kilidi alınır ve çakışma kapısı yeniden ölçülür. FARKLI müvekkiller için biçim farkıyla aynı
   * adrese eşzamanlı gelen isteklerden yalnız biri yazar; diğerleri kilidi bekler, ilkinin commit'ini görür (READ COMMITTED;
   * `PORTAL_ACCESS_WRITE_TX`) ve 409 alır. Kilit yalnız bu metodu çağıran yazıcıları sıraya sokar (şema düzeyinde
   * benzersizlik kısıtı değildir). Kapsam dışı: AYNI müvekkile eşzamanlı çift istek (ölçüm kendi müvekkilini dışlar;
   * mevcut davranış sürer). Kilit beklemesi işlem zaman aşımını aşarsa istek 409 yerine genel hatayla biter; yazma olmaz.
   */
  private async assertNoPortalEmailConflictInTx(tx: Prisma.TransactionClient, email: string, clientId: string): Promise<void> {
    const lockKey = `portal-email:${foldPortalEmail(email)}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const sameAddress = await this.findActivePortalUsersByFoldedEmail(email, clientId, tx);
    if (sameAddress.users.length > 0 || sameAddress.truncated) {
      throw new ConflictException("Bu e-posta başka bir aktif portal kullanıcısında kayıtlı");
    }
  }

  /**
   * D5-DIAG-R01 — adresin tek aktif portal hesabına çözülmesi; giriş ve sıfırlamada her yazımda çağrılır.
   * Owner model A: birebir yazım da global normalize tekillik kontrolünü atlayamaz.
   * Kapalı yön: tam olarak BİR aktif hesap varsa onun id'si döner; yoksa `id: null`; birden çok hesap varsa ya da
   * aday sınırı dolduysa `ambiguous: true` — eşleşme yok sayılır. `createPortalUser` çakışma kapısı aynı karşılaştırmayı
   * kullanır; ikisi birlikte değiştirilir.
   */
  private async resolveActivePortalUserByFoldedEmail(email: string): Promise<{ id: string | null; ambiguous: boolean }> {
    const { users, truncated } = await this.findActivePortalUsersByFoldedEmail(email);
    if (truncated || users.length > 1) return { id: null, ambiguous: true };
    return { id: users.length === 1 ? users[0].id : null, ambiguous: false };
  }

  /**
   * Portal girişi
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - PortalController.login() → POST /api/portal/login (müvekkil portal girişi; hız sınırı guard'ı arkasında)
   * /// </remarks>
   */
  async login(email: string, password: string) {
    // D5-DIAG-R01: girdi doğrulaması — e-posta ve parola metin değilse eşleşme yok sayılır (bilinmeyen hesapla aynı ret).
    if (typeof email !== "string" || typeof password !== "string") {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }
    const include = {
      client: {
        select: { id: true, displayName: true, tenantId: true, type: true, isActive: true, tenant: { select: { lifecycle: true } } },
      },
    };
    // Owner model A: eski normalize çakışmada birebir yazım da hesap seçemez.
    // Tam bir aktif aday yoksa parola denenmez, giriş kaydı ve oturum yazılmaz.
    const resolved = await this.resolveActivePortalUserByFoldedEmail(email);
    const portalUser = resolved.id
      ? await this.prisma.clientPortalUser.findFirst({ where: { id: resolved.id, isActive: true }, include })
      : null;

    if (!portalUser) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    const isValid = await bcrypt.compare(password, portalUser.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    // CLIENT-PSUS (owner kararı 2026-09-19): ACTIVE olmayan tenant'ın portal kullanıcısı GİRİŞ YAPAMAZ. Personel
    // `login()` ile aynı yüklem ve aynı sıra: kontrol bcrypt'ten SONRA (personel tarafındaki gerekçeyle aynı kod sırası;
    // süre eşitliği ölçülmüş bir güvence DEĞİLDİR) ve mesaj yanlış-parola dalıyla BİREBİR AYNI. Giriş sayacı/lastLoginAt YAZILMAZ.
    if (!isLoginableLifecycle(portalUser.client?.tenant?.lifecycle)) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    // F09 R03 tercih 9: müvekkil PASİFSE (Client.isActive) giriş reddedilir — hesap satırı açık kalmış olsa da. Kontrol
    // okuma anındadır (veri toplu değiştirilmez); kiracı kapısıyla aynı yerde: bcrypt'ten SONRA, yazımdan ÖNCE, mesaj
    // yanlış-parola dalıyla BİREBİR AYNI. Kapalı yön: alan okunamazsa da ret. Giriş sayacı/lastLoginAt YAZILMAZ.
    if (portalUser.client?.isActive !== true) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    // Giriş bilgilerini güncelle
    await this.prisma.clientPortalUser.update({
      where: { id: portalUser.id },
      data: {
        lastLoginAt: new Date(),
        loginCount: { increment: 1 },
      },
    });

    // JWT token oluştur
    const payload = {
      sub: portalUser.id,
      clientId: portalUser.clientId,
      tenantId: portalUser.client.tenantId,
      type: "portal",
      tokenVersion: portalUser.tokenVersion,
    };

    const token = this.jwtService.sign(payload);

    this.logger.log(`Portal girişi: ${maskEmail(portalUser.email)}`);

    return {
      token,
      user: {
        id: portalUser.id,
        email: portalUser.email,
        clientId: portalUser.clientId,
        clientName: portalUser.client.displayName,
      },
    };
  }

  /**
   * Müvekkilin dosyalarını getir
   *
   * CLIENT-P2-U03-TRACK-B-U00B: `collections` (Collection.amount/date) select'ten TAMAMEN
   * KALDIRILDI — §33.4 Financial Disclosure Gate ile çelişen, onaysız/bildirimsiz ham
   * tahsilat ifşasıydı (owner ruling, 2026-07-24; U00'ın case-detail kapsamındaki aynı
   * kaldırmasının case-list ikizi). `principalAmount` (Dosya Alacağı — statik, orijinal
   * hukuki alacak) BİLEREK KORUNDU; bu metodun gerçek consumer'ı (`apps/web/src/app/portal/
   * cases/page.tsx`) bu alanı doğrudan "Alacak" kolonunda render eder. Hiçbir
   * `Collection`/`CollectionAllocation`/`CollectionDisposition`/`ClientPayout`/`LedgerEntry`/
   * finansal model bu select'e EKLENMEDİ.
   */
  async getClientCases(clientId: string, tenantId: string) {
    return this.prisma.case.findMany({
      where: {
        tenantId,
        showToClient: true,
        OR: [
          { clientId },
          { caseClients: { some: { clientId } } },
        ],
      },
      select: {
        id: true,
        fileNumber: true,
        executionFileNumber: true,
        type: true,
        caseStatus: true,
        caseDate: true,
        principalAmount: true,
        workflowStage: true,
        createdAt: true,
        debtors: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            debtor: { select: { name: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Tek dosya detayı
   *
   * CLIENT-P2-U03-I01 (POL-D §21/BP-06 §23): raw `include` yerine explicit `select`
   * (CASE_DETAIL_SELECT) — internal-only alanlar (dahiliNot, staff/personel referansları,
   * otomasyon/OCR/risk durumu) ve raw lifecycleEvents (internal audit trail) response'a
   * hiç girmez; description alanları (collection/due) mixed-purpose riskiyle dışarıda.
   */
  async getCaseDetail(caseId: string, clientId: string, tenantId: string) {
    const caseData = await this.prisma.case.findFirst({
      where: {
        id: caseId,
        tenantId,
        showToClient: true,
        OR: [
          { clientId },
          { caseClients: { some: { clientId } } },
        ],
      },
      select: CASE_DETAIL_SELECT,
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    // Kalem görünümü onaylı değeri bağlı kanonik kalemden okur (owner 19.11.2026): kalem ekranından onaylanan tutar /
    // vade / faiz Due satırına geri yazılmaz; müvekkile Due'daki eski değer yerine kalemin onaylı değeri gösterilir.
    // Bağlı kalemi onayla iptal / feragat edilmiş Due listelenmez. Yanıt biçimi (alan kümesi) DEĞİŞMEDİ.
    // Onaylı değer güvenle kullanılamıyorsa (owner E4 kararı) müvekkile eski Due değeri GÖSTERİLMEZ: dosya detayı açık
    // uyumsuzluk iletisiyle durur; iç kimlikler / kalem bilgisi müvekkile verilmez (tanılama büro uçlarındadır).
    let dues: typeof caseData.dues;
    try {
      dues = overlayDuesWithCanonicalItems(
        caseData.dues,
        await this.prisma.claimItem.findMany({ where: { caseId, tenantId }, select: DUE_OVERLAY_CLAIM_ITEM_SELECT }),
        { caseId },
      ).dues;
    } catch (error) {
      if (!(error instanceof DueCanonicalViewUnsafeError)) throw error;
      throw new ConflictException({
        code: error.code,
        message:
          "Bu dosyanın tutar bilgileri şu anda doğrulanamadığı için gösterilemiyor. Lütfen büronuzla iletişime geçin.",
      });
    }

    // CLIENT-P2-U03-TRACK-A-I02: ham asset-query alanları curated assetQuery objesine
    // dönüştürülür ve response'tan çıkarılır — assetVehicle/assetRealEstate/assetBank/
    // assetSgkWage/assetLastQueryAt hiçbir koşulda client response'unda KALMAZ.
    return {
      ...caseData,
      dues,
      debtors: caseData.debtors.map((d) => {
        const { assetVehicle, assetRealEstate, assetBank, assetSgkWage, assetLastQueryAt, ...rest } = d;
        return {
          ...rest,
          assetQuery: toCuratedAssetQuery({
            assetVehicle,
            assetRealEstate,
            assetBank,
            assetSgkWage,
            assetLastQueryAt,
          }),
        };
      }),
    };
  }

  /**
   * Müvekkilin vekaletlerini getir
   */
  async getClientPoas(clientId: string) {
    return this.prisma.clientPowerOfAttorney.findMany({
      where: { clientId, isActive: true },
      orderBy: { dateIssued: "desc" },
      select: PORTAL_POA_CLIENT_SELECT,
    });
  }

  /**
   * Şifre değiştir
   */
  async changePassword(portalUserId: string, oldPassword: string, newPassword: string) {
    // D5-SEC-R02: yeni parola sıfırlamayla AYNI politikaya tabi (DB okunmadan önce). Mevcut parola kontrol EDİLMEZ.
    assertPortalPasswordPolicy(newPassword);
    const portalUser = await this.prisma.clientPortalUser.findUnique({
      where: { id: portalUserId },
      include: { client: { select: { tenantId: true } } },
    });

    if (!portalUser) {
      throw new NotFoundException("Kullanıcı bulunamadı");
    }

    takePasswordChangeAttempt(portalUserId); // F09 K19: karşılaştırmadan ÖNCE sayılır; sınır dolduysa 429
    const isValid = await bcrypt.compare(oldPassword, portalUser.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException("Mevcut şifre yanlış");
    }
    clearPasswordChangeAttempts(portalUserId);

    const passwordHash = await bcrypt.hash(newPassword, 10);

    // CLIENT-P2-U02: tokenVersion artışı AYNI atomic write içinde — başarılı şifre
    // değişimi öncesinde verilmiş tüm portal JWT'lerini geçersiz kılar.
    await this.prisma.clientPortalUser.update({
      where: { id: portalUserId },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    });

    await this.audit.log({
      tenantId: portalUser.client.tenantId,
      action: "PORTAL_PASSWORD_CHANGED",
      entityType: "CLIENT_PORTAL_USER",
      entityId: portalUserId,
    });

    return { success: true };
  }

  /**
   * F09 K19 — çıkışta oturum sunucuda da kapanır: sürüm artar, önceki belirteçler sonraki istekte 401 alır.
   *
   * Sürüm hesap başınadır (oturum başına kayıt tutulmaz), bu yüzden çıkış hesabın BÜTÜN cihazlardaki oturumlarını kapatır.
   * Artış, çıkışı isteyen oturumun sürümüne koşulludur: eşzamanlı ikinci istek ya da geciken bir çıkış, sonradan açılmış
   * oturumu düşürmez ve ikinci iz yazmaz.
   */
  async logout(session: { id: string; tenantId: string; tokenVersion: number }) {
    const closed = await this.prisma.clientPortalUser.updateMany({
      where: { id: session.id, tokenVersion: session.tokenVersion },
      data: { tokenVersion: { increment: 1 } },
    });
    if (closed.count > 0) {
      await this.audit.log({
        tenantId: session.tenantId,
        action: "PORTAL_LOGOUT",
        entityType: "CLIENT_PORTAL_USER",
        entityId: session.id,
      });
    }
    return { success: true };
  }

  /**
   * Şifre sıfırlama token'ı oluştur + e-posta gönder
   *
   * CLIENT-P2-CREDENTIAL-RECOVERY-P01: ham token yalnız e-postadaki URL'de görünür;
   * DB'de yalnız sha256 hash saklanır (user-invite-token.util.ts deseniyle aynı).
   * Kullanıcı bulunamasa da AYNI {success:true} döner (enumeration-safe) — e-posta
   * gönderim sonucu bu dış cevabı ASLA değiştirmez.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - PortalController.forgotPassword() → POST /api/portal/forgot-password (müvekkil parola sıfırlama talebi; hız sınırı guard'ı arkasında)
   * /// </remarks>
   */
  async createResetToken(email: string) {
    // D5-DIAG-R01: girdi doğrulaması — e-posta metin değilse eşleşme yok sayılır. Dış cevap AYNI kalır.
    if (typeof email !== "string") {
      this.logger.log("Şifre sıfırlama talebi: e-posta alanı metin değil — token üretilmedi, e-posta gönderilmedi");
      return { success: true };
    }
    const include = { client: { select: { isActive: true, tenant: { select: { lifecycle: true } } } } };
    // Owner model A: girişle aynı global normalize tekillik; birebir yazım istisnası yoktur.
    const resolved = await this.resolveActivePortalUserByFoldedEmail(email);
    const portalUser = resolved.id
      ? await this.prisma.clientPortalUser.findFirst({ where: { id: resolved.id, isActive: true }, include })
      : null;

    // D5-DIAG-R01: sessiz dalların hangisine düşüldüğü iç günlükte AYIRT EDİLİR (adres, token ve URL yazılmaz).
    // Dış cevap bütün dallarda bilinmeyen kullanıcıyla AYNIDIR (enumeration-safe). Boş adres ayrı satırdır: istemcinin
    // alanı boş göndermesi (ör. sayfa devralınmadan önce doldurulan alan) yanlış yazılmış adresten ayırt edilebilsin.
    // Birebir veya biçim farkı çakışmaları aynı normalize belirsizlik olarak kaydedilir.
    if (!portalUser) {
      this.logger.log(
        resolved.ambiguous
          ? "Şifre sıfırlama talebi: adres biçim farkıyla birden çok aktif portal hesabıyla eşleşiyor (belirsiz) — token üretilmedi, e-posta gönderilmedi"
          : foldPortalEmail(email) === ""
            ? "Şifre sıfırlama talebi: e-posta alanı boş — token üretilmedi, e-posta gönderilmedi"
            : "Şifre sıfırlama talebi: eşleşen aktif portal hesabı yok — token üretilmedi, e-posta gönderilmedi"
      );
      return { success: true };
    }

    // CLIENT-PSUS: ACTIVE olmayan tenant'ta sıfırlama token'ı ÜRETİLMEZ ve e-posta GÖNDERİLMEZ (erişim kapalı);
    // dış cevap bilinmeyen kullanıcıyla AYNI kalır (enumeration-safe).
    if (!isLoginableLifecycle((portalUser as any).client?.tenant?.lifecycle)) {
      this.logger.log("Şifre sıfırlama talebi: hesabın tenant'ı erişime kapalı — token üretilmedi, e-posta gönderilmedi");
      // Güvenlik için hata verme (enumeration-safe)
      return { success: true };
    }

    // F09 R03 tercih 9: müvekkil PASİFSE sıfırlama token'ı ÜRETİLMEZ ve e-posta GÖNDERİLMEZ; dış cevap bilinmeyen
    // kullanıcıyla AYNI kalır (enumeration-safe). Kapalı yön: alan okunamazsa da token üretilmez.
    if ((portalUser as any).client?.isActive !== true) {
      this.logger.log("Şifre sıfırlama talebi: müvekkil pasif — token üretilmedi, e-posta gönderilmedi");
      return { success: true };
    }

    const rawToken = generateRawInviteToken();
    const resetToken = hashInviteToken(rawToken);
    const resetTokenExp = new Date(Date.now() + 3600000); // 1 saat

    // D5-SEC-R01: token YALNIZ hesap hâlâ aktifse yazılır (koşullu, atomik). Hesap okunduktan sonra eşzamanlı kapatma
    // commit olduysa WHERE yeniden değerlendirilir → 0 satır: pasif hesaba token YAZILMAZ ve e-posta GÖNDERİLMEZ.
    // Dış cevap aynı kalır (enumeration-safe). Talep önce yazılırsa kapatma aynı update'te token'ı siler.
    // F09 R03 tercih 9: müvekkilin aktifliği de AYNI koşullu yazımdadır (okuma ile yazım arasındaki pasifleşme kapalı yönde).
    const written = await this.prisma.clientPortalUser.updateMany({
      where: { id: portalUser.id, isActive: true, client: { isActive: true } },
      data: { resetToken, resetTokenExp },
    });
    if (written.count !== 1) {
      this.logger.log("Şifre sıfırlama talebi: hesap ya da müvekkil talep sırasında kapandı — token yazılmadı, e-posta gönderilmedi");
      return { success: true };
    }

    // D5-DIAG-R01: e-posta İSTEKTE yazılan metne değil hesabın KAYITLI adresine gönderilir (biçim farkıyla eşleşmede de).
    await this.sendResetEmail(portalUser.email, rawToken);

    this.logger.log(`Şifre sıfırlama token'ı oluşturuldu: ${maskEmail(portalUser.email)}`);

    return { success: true };
  }

  private resetPasswordUrl(rawToken: string): string {
    // MÜVEKKİL YÜZEYİ PERSONEL YÜZEYİNDEN AYRILIR: portal bağlantıları `PUBLIC_PORTAL_BASE_URL`
    // varsa ONU kullanır. Anahtar YOKSA davranış BİREBİR eskisi gibidir (`WEB_BASE_URL` → `APP_BASE_URL`).
    // Gerekçe: portal müvekkilin kendi cihazından açılır; personel daveti ve personel parola
    // sıfırlama ise iç adreste kalır ve `WEB_BASE_URL`'den beslenmeye devam eder (bu metot
    // onları ETKİLEMEZ).
    const base = (
      this.config.get("PUBLIC_PORTAL_BASE_URL") ||
      this.config.get("WEB_BASE_URL") ||
      this.config.get("APP_BASE_URL") ||
      ""
    )
      .toString()
      .replace(/\/+$/, "");
    // CLIENT-SEC-P01: ham token URL FRAGMENT'ında (#) taşınır — query string DEĞİL.
    // Fragment tarayıcı dışına asla gönderilmez: sunucu/proxy/CDN access log'larına yazılmaz,
    // `Referer` header'ına sızmaz, `location.search` okuyan analytics'e görünmez. Query-string
    // fallback BIRAKILMAZ (eski `?token=` linkleri kabul edilmez; kullanıcı yeni link ister).
    // OFFICE emsali: auth/password-reset/password-reset.service.ts resetUrl()
    // (OFFICE-AUTH-P02-HARDENING-R01, PR #1494 / b9916f5b) ile aynı transport modeli.
    return `${base}/portal/reset-password#token=${encodeURIComponent(rawToken)}`;
  }

  private async sendResetEmail(email: string, rawToken: string): Promise<void> {
    const url = this.resetPasswordUrl(rawToken);
    try {
      const result = await this.emailProvider.send({
        to: email,
        subject: "Şifre sıfırlama talebiniz",
        text: `Şifrenizi sıfırlamak için: ${url}\nBu bağlantı 1 saat geçerlidir ve tek kullanımlıktır.`,
        html:
          `<p>Şifrenizi sıfırlamak için aşağıdaki bağlantıya tıklayın:</p>` +
          `<p><a href="${url}">Şifremi sıfırla</a></p>` +
          `<p>Bu bağlantı 1 saat geçerlidir ve tek kullanımlıktır.</p>`,
      });
      // Token/URL log'a YAZILMAZ — yalnız maskeli e-posta + errorCode (teşhis için yeterli).
      if (!result.success) {
        this.logger.warn(`Şifre sıfırlama e-postası gönderilemedi: ${maskEmail(email)} (${result.errorCode})`);
      }
    } catch (err: any) {
      this.logger.warn(`Şifre sıfırlama e-postası gönderilirken hata: ${maskEmail(email)} (${err?.message || "unknown"})`);
    }
  }

  /**
   * Şifre sıfırla
   *
   * CLIENT-P2-CREDENTIAL-RECOVERY-P01: token tüketimi tek bir koşullu `updateMany` ile
   * atomik yapılır (findFirst+update AYRI adımlar DEĞİL) — aynı token'la eşzamanlı iki
   * istek gelirse WHERE koşulu (resetToken=hash) yalnız BİRİNİN update'i tarafından
   * karşılanabilir; ilk update resetToken'ı null'a çektiği an ikinci update'in WHERE'i
   * artık hiçbir satırla eşleşmez (0 satır → ret). user-invite.service.ts'teki
   * race-safe `updateMany(...userId:null)` deseniyle aynı ilke.
   */
  async resetPassword(token: string, newPassword: string) {
    // D5-SEC-R01: API tarafı parola politikası — token TÜKETİLMEDEN önce (geçersiz parola token'ı yakmaz).
    assertPortalPasswordPolicy(newPassword);
    const tokenHash = hashInviteToken(token);
    const passwordHash = await bcrypt.hash(newPassword, 10);

    // CLIENT-P2-U02: tokenVersion artışı AYNI atomic updateMany içinde — başarılı sıfırlama
    // öncesinde verilmiş tüm portal JWT'lerini geçersiz kılar. Ayrı bir ön-okuma EKLENMEZ:
    // findFirst+updateMany iki adıma bölünseydi atomik token-tüketim garantisi bozulurdu
    // (bkz. yukarıdaki tek-updateMany rationale) — bu nedenle bu olay için ayrıca
    // entity-attributed audit satırı YAZILMAZ (mevcut atomic-only tasarım korunur).
    // CLIENT-PSUS: tenant ACTIVE değilse askıdan ÖNCE üretilmiş bir sıfırlama token'ı da KULLANILAMAZ. Yüklem aynı
    // atomik `updateMany`'nin WHERE'ine eklenir (ayrı ön-okuma YOK → atomik tüketim korunur): eşleşme olmaz, parola
    // değişmez, token TÜKETİLMEZ (askıda hiçbir yazma yok) ve cevap geçersiz/süresi dolmuş token ile AYNIDIR.
    const result = await this.prisma.clientPortalUser.updateMany({
      where: {
        resetToken: tokenHash,
        resetTokenExp: { gt: new Date() },
        // D5-SEC-R01: PASİF hesap sıfırlama token'ıyla parola DEĞİŞTİREMEZ. Yüklem aynı atomik WHERE'de (ayrı
        // ön-okuma YOK): eşleşme 0 → geçersiz/süresi dolmuş token ile AYNI 400 (hesap durumu sızdırılmaz).
        isActive: true,
        // F09 R03 tercih 9: müvekkil PASİFSE (hesap satırı açık kalmış olsa da) önceden üretilmiş token KULLANILAMAZ;
        // aynı atomik WHERE, aynı 400, token tüketilmez.
        client: { isActive: true, tenant: { lifecycle: ACTIVE_TENANT_LIFECYCLE } },
      },
      data: {
        passwordHash,
        resetToken: null,
        resetTokenExp: null,
        tokenVersion: { increment: 1 },
      },
    });

    if (result.count === 0) {
      throw new BadRequestException("Geçersiz veya süresi dolmuş token");
    }

    return { success: true };
  }

  /**
   * Portal kullanıcısını devre dışı bırak
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - PortalController.disablePortalUser() → POST /api/portal/admin/disable-user (JwtAuthGuard; büro/admin portal erişimini kapat)
   * /// actor: YALNIZ auth context (req.user.id). body/payload'dan ASLA türetilmez.
   * /// C0: client.update (hasPortalAccess=false) ClientService DIŞI bypass → audit AYNI tx içinde.
   * /// </remarks>
   */
  async disablePortalUser(clientId: string, tenantId: string, actor?: AuditActor) {
    // Y-18: dosya kapsamı her şeyden önce; kapsam dışı müvekkil bulunmayanla aynı 404'ü alır.
    await this.assertPortalAccountScope(this.prisma, actor?.userId, tenantId, clientId);

    // Task 10-S: yetkisiz aktör hiçbir yazma yapmaz (mutasyondan/audit'ten ÖNCE).
    await this.assertCanManagePortalAccess(actor?.userId, tenantId);

    // C0 bypass fix: portal kullanıcıları pasifle + client erişim-bayrağı kapat + audit AYNI transaction.
    await this.prisma.$transaction(async (tx) => {
      await this.assertCanManagePortalAccessInTx(tx, actor?.userId, tenantId); // K4-3: ilk yazmadan ÖNCE
      await lockClientPortalState(tx, tenantId, clientId);
      await this.assertPortalAccountScope(tx, actor?.userId, tenantId, clientId); // Y-18: kilit altında, ilk yazmadan ÖNCE
      await disableClientPortalAccessInTx(tx, this.audit, tenantId, clientId, actor?.userId, 'PORTAL_DISABLE');
    }, PORTAL_ACCESS_WRITE_TX);

    return { success: true };
  }

  // ==================== BİLDİRİMLER ====================

  /**
   * Müvekkilin bildirimlerini getir
   */
  async getNotifications(clientId: string, limit: number = 20) {
    const rows = await this.prisma.portalNotification.findMany({
      where: { clientId },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: PORTAL_NOTIFICATION_CLIENT_SELECT,
    });
    return rows.map(row => {
      // An unclassified historical BELGE row is not evidence of either approval or rejection.
      const unknownDocumentNotice = row.type === "BELGE" && row.title !== DOCUMENT_REJECTION_TITLE && row.title !== "Belgeniz Onaylandı";
      return {
        id: row.id, type: row.type, title: unknownDocumentNotice ? "Belge Bildirimi" : row.title,
        message: unknownDocumentNotice ? "Belge incelemesiyle ilgili bilgi için büronuzla iletişime geçiniz."
          : row.type === "BELGE" && row.title === DOCUMENT_REJECTION_TITLE
            ? clientDocumentRejectionMessage(row.clientRejectionReason) : row.message,
        linkUrl: row.linkUrl, isRead: row.isRead, createdAt: row.createdAt,
      };
    });
  }

  /**
   * Okunmamış bildirim sayısı
   */
  async getUnreadCount(clientId: string) {
    const count = await this.prisma.portalNotification.count({
      where: { clientId, isRead: false },
    });
    return { count };
  }

  /**
   * Bildirimi okundu olarak işaretle
   */
  async markAsRead(notificationId: string, clientId: string) {
    const notification = await this.prisma.portalNotification.findFirst({
      where: { id: notificationId, clientId },
    });

    if (!notification) {
      throw new NotFoundException("Bildirim bulunamadı");
    }

    await this.prisma.portalNotification.update({
      where: { id: notificationId },
      data: { isRead: true, readAt: new Date() },
    });

    return { success: true };
  }

  /**
   * Tüm bildirimleri okundu olarak işaretle
   */
  async markAllAsRead(clientId: string) {
    await this.prisma.portalNotification.updateMany({
      where: { clientId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });

    return { success: true };
  }

  /**
   * Portal bildirimi oluştur (internal - diğer servislerden çağrılır)
   * @remarks Callers: reviewDocument, sendMessageFromOffice (ikisi de kendi transaction'ını verir).
   */
  async createNotification(data: {
    clientId: string;
    caseId?: string;
    type: string;
    title: string;
    message: string;
    linkUrl?: string;
    clientRejectionReason?: string;
  }, db: Pick<Prisma.TransactionClient, "portalNotification"> = this.prisma) {
    // Existing callers keep their own operation; reviewDocument supplies its transaction.
    return db.portalNotification.create({
      data: {
        clientId: data.clientId,
        caseId: data.caseId,
        type: data.type,
        title: data.title,
        message: data.message,
        linkUrl: data.linkUrl,
        ...(data.clientRejectionReason === undefined ? {} : { clientRejectionReason: data.clientRejectionReason }),
      },
    });
  }

  // ==================== BELGELER ====================

  /**
   * Müvekkilin belgelerini getir
   */
  async getDocuments(clientId: string, tenantId: string) {
    return this.prisma.portalDocument.findMany({
      where: { clientId, tenantId },
      orderBy: { createdAt: "desc" },
      select: PORTAL_DOCUMENT_CLIENT_SELECT,
    });
  }

  /**
   * Belge yükle
   */
  async uploadDocument(data: {
    clientId: string;
    tenantId: string;
    caseId?: string;
    type: string;
    title: string;
    description?: string;
    fileName: string;
    filePath: string;
    fileSize: number;
    mimeType: string;
  }) {
    const caseId = await this.resolveCaseReference(data.caseId, { actor: "client", clientId: data.clientId, tenantId: data.tenantId });
    const doc = await this.prisma.portalDocument.create({
      data: {
        clientId: data.clientId,
        tenantId: data.tenantId,
        caseId,
        type: data.type,
        title: data.title,
        description: data.description,
        fileName: data.fileName,
        filePath: data.filePath,
        fileSize: data.fileSize,
        mimeType: data.mimeType,
      },
      select: PORTAL_DOCUMENT_CLIENT_SELECT,
    });

    this.logger.log(`Portal belgesi yüklendi: ${data.fileName} (Client: ${data.clientId})`);
    return doc;
  }

  /**
   * Belge sil
   */
  async deleteDocument(documentId: string, clientId: string, tenantId: string) {
    // Caller: PortalController.deleteDocument. No browser-supplied path or tenant authority.
    let staged: { doc: Prisma.PortalDocumentGetPayload<object>; target: string; temporary: string } | undefined;
    let deleted: Prisma.PortalDocumentGetPayload<object>;
    try {
      deleted = await this.prisma.$transaction(async tx => {
        await lockClientLegalHoldState(tx, tenantId);
        await this.lockDocument(tx, tenantId, documentId);
        const doc = await tx.portalDocument.findFirst({ where: { id: documentId, clientId, tenantId } });
        if (!doc) throw new NotFoundException("Belge bulunamadı");
        if (doc.status !== "PENDING") throw new ConflictException("Yalnız bekleyen belge silinebilir");
        await this.assertDocumentNotHeld(tx, doc);
        // Validate before either DB deletion or file rename. The existing reparse/tenant boundary remains authoritative.
        const paths = runtimeStoragePaths();
        const target = paths.assertContained("PORTAL_DOCUMENTS", doc.filePath, tenantId);
        if (fs.existsSync(target)) {
          if (!fs.lstatSync(target).isFile()) throw new BadRequestException("Belge yolu normal dosya olmalıdır");
          const temporary = paths.assertContained("PORTAL_DOCUMENTS", `${target}.pending-delete-${randomBytes(12).toString("hex")}`, tenantId);
          fs.renameSync(target, temporary);
          staged = { doc, target, temporary };
        }
        return tx.portalDocument.delete({ where: { id: documentId } });
      }, PORTAL_ACCESS_WRITE_TX);
    } catch (error) {
      if (staged) {
        try { this.restoreStagedDocument(staged); }
        catch { throw new InternalServerErrorException({ code: "PORTAL_DOCUMENT_RECOVERY_REQUIRED", message: "Belge silme işlemi tamamlanamadı" }); }
      }
      throw error;
    }
    if (staged) {
      let physicallyRemoved = false;
      let failure: unknown;
      try {
        // A hold may have committed after the metadata transaction. Keep its writers
        // excluded through the final unlink, without nesting transactions or pools.
        failure = await this.prisma.$transaction(async tx => {
          await lockClientLegalHoldState(tx, tenantId);
          await this.lockDocument(tx, tenantId, documentId);
          if (await hasActiveClientLegalHold(tx, tenantId, { clientId: deleted.clientId, caseId: deleted.caseId ?? undefined, recordFamily: "PortalDocument" })) {
            await this.restoreDeletedDocument(tx, staged!);
            return this.documentHoldConflict();
          }
          try {
            fs.unlinkSync(staged!.temporary);
            physicallyRemoved = true;
          } catch (error) {
            await this.restoreDeletedDocument(tx, staged!);
            return error;
          }
        }, PORTAL_ACCESS_WRITE_TX);
      } catch (error) {
        if (physicallyRemoved) {
          // Successful removal has no DB writes in this second transaction. The
          // original DB delete already committed and unlink returned successfully;
          // failure to close this gate-only transaction cannot undo either fact.
          this.logger.warn("Portal document removal completed before read-only hold gate closed");
          return { success: true, filePath: deleted.filePath };
        }
        try {
          await this.prisma.$transaction(async tx => {
            await lockClientLegalHoldState(tx, tenantId);
            await this.lockDocument(tx, tenantId, documentId);
            await this.restoreDeletedDocument(tx, staged!);
          }, PORTAL_ACCESS_WRITE_TX);
        } catch {
          throw new InternalServerErrorException({ code: "PORTAL_DOCUMENT_RECOVERY_REQUIRED", message: "Belge silme işlemi tamamlanamadı" });
        }
        throw error;
      }
      if (failure) throw failure;
    }
    return { success: true, filePath: deleted.filePath };
  }

  private documentHoldConflict() {
    return new ConflictException({ code: "PORTAL_DOCUMENT_LEGAL_HOLD", message: "Belge hukuki saklama nedeniyle silinemiyor" });
  }

  private async assertDocumentNotHeld(tx: Prisma.TransactionClient, doc: Prisma.PortalDocumentGetPayload<object>) {
    if (await hasActiveClientLegalHold(tx, doc.tenantId, { clientId: doc.clientId, caseId: doc.caseId ?? undefined, recordFamily: "PortalDocument" })) {
      throw this.documentHoldConflict();
    }
  }

  private async restoreDeletedDocument(tx: Prisma.TransactionClient, staged: { doc: Prisma.PortalDocumentGetPayload<object>; target: string; temporary: string }) {
    const existing = await tx.portalDocument.findUnique({ where: { id: staged.doc.id } });
    if (existing) throw new ConflictException("Silme telafisinde belge kimliği değişti");
    await tx.portalDocument.create({ data: staged.doc });
    this.restoreStagedDocument(staged);
  }

  /** Callers: deleteDocument, its normal-error compensation, and reviewDocument. */
  private async lockDocument(tx: Prisma.TransactionClient, tenantId: string, documentId: string) {
    // A transaction-scoped identity lock also covers the short row-absent compensation window.
    const key = `portal-document:${tenantId}:${documentId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }

  /** Caller: deleteDocument normal-error paths. Never overwrite a newly occupied original path. */
  private restoreStagedDocument(staged: { target: string; temporary: string }) {
    if (fs.existsSync(staged.target) || !fs.existsSync(staged.temporary)) throw new Error("Portal document restore precondition failed");
    fs.renameSync(staged.temporary, staged.target);
  }

  /**
   * Belge detayı getir
   */
  async getDocument(documentId: string, clientId: string) {
    const doc = await this.prisma.portalDocument.findFirst({
      where: { id: documentId, clientId },
    });

    if (!doc) {
      throw new NotFoundException("Belge bulunamadı");
    }

    return doc;
  }

  // ==================== ADMIN - BELGE YÖNETİMİ ====================

  /**
   * Bekleyen belgeleri getir (büro için)
   *
   * F09 R03 PR-6: yanıt yalnız inceleme için gereken alanları taşır + müvekkil görünen adı + dosya numarası.
   * PortalDocument'ta ilişki yoktur (düz clientId / caseId); ad ve numara iki toplu, kiracı süzgeçli okumayla eşlenir.
   * Dosya numarası yalnız dosya belgenin müvekkiline bağlıysa gösterilir (büro mesajındaki CLIENT-K1 yüklemiyle aynı);
   * eşleşmeyen kayıt için `null` döner, ad / numara uydurulmaz.
   * F09 R03 K11: liste, karar ucuyla aynı müvekkil / dosya kuralına bağlıdır (`portal-office-scope.ts`). `clientHasCase`
   * yalnız dosyasız müvekkilde `false`tur: satır portal yetkilisine görünür, karar dosya açılana kadar verilemez.
   * S40-A: başlığı, açıklaması ya da dosya adı mali olan belgenin adı, mali izni olmayana genel metinle döner (`portal-finance-text.ts`).
   */
  async getPendingDocuments(tenantId: string, actorUserId: string) {
    const pending = await this.prisma.portalDocument.findMany({
      where: { tenantId, status: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: PORTAL_DOCUMENT_STAFF_SELECT,
    });
    const access = await readPortalOfficeAccess(
      this.prisma, tenantId, actorUserId, { id: { in: [...new Set(pending.map(doc => doc.clientId))] } }, this.portalAuthority(actorUserId, tenantId),
    );
    const documents = await hidePortalDocumentFinance(this.prisma, tenantId, actorUserId, pending.flatMap(doc => {
      const scope = access.get(doc.clientId);
      return scope && isPortalRowVisible(scope, doc.caseId) ? [{ ...doc, clientHasCase: scope.hasCase }] : [];
    }));
    const clientIds = [...new Set(documents.map(doc => doc.clientId))];
    const caseIds = [...new Set(documents.flatMap(doc => (doc.caseId ? [doc.caseId] : [])))];
    const clients = clientIds.length === 0 ? [] : await this.prisma.client.findMany({
      where: { tenantId, id: { in: clientIds } },
      select: { id: true, displayName: true },
    });
    const cases = caseIds.length === 0 ? [] : await this.prisma.case.findMany({
      where: { tenantId, id: { in: caseIds } },
      select: {
        id: true,
        fileNumber: true,
        clientId: true,
        caseClients: { where: { clientId: { in: clientIds } }, select: { clientId: true } },
      },
    });
    const clientById = new Map(clients.map(row => [row.id, row]));
    const caseById = new Map(cases.map(row => [row.id, row]));
    return documents.map(({ clientId, caseId, ...doc }) => {
      const client = clientById.get(clientId);
      const linked = caseId && client ? caseById.get(caseId) : undefined;
      const related = linked && (linked.clientId === clientId || linked.caseClients.some(link => link.clientId === clientId));
      return {
        ...doc,
        client: client ? { id: client.id, displayName: client.displayName } : null,
        case: linked && related ? { id: linked.id, fileNumber: linked.fileNumber } : null,
      };
    });
  }

  /**
   * Büro incelemesi için tek belgenin depolama kaydı (F09 R03 PR-9, tercih 13). Caller: PortalController.viewDocumentForOffice.
   *
   * Kiracı + müvekkil nesne kapsamı (`assertClientObjectScope`: dosyanın avukatı ∪ görme yetkili dosya personeli; ADMIN /
   * unvan kısayolu yok, VIEWER reddedilir). Belge bir dosyaya bağlıysa aktör O dosyada olmalıdır.
   *  - Aktör denetimi belge aramasından ÖNCE yapılır: yetkisiz kullanıcı (403) belgenin var / yok olduğunu ayırt edemez.
   *  - Kapsam dışı belge ile bulunmayan belge AYNI 404 yanıtını verir.
   *  - S40-A: listede adı mali izin yüzünden gizlenen belgenin içeriği de açılmaz (403). Kapsamdan SONRA sorulur: liste bu gizliliği zaten gösterir.
   *  - Salt okuma: durum, karar, bildirim ve denetim kaydı değişmez. Dönen yol YALNIZ controller'ın kova içi okumasında
   *    kullanılır; dış yanıta girmez. Saklanan (istemci beyanı) `mimeType` bilerek seçilmez.
   * Müvekkil indirme yardımcısı `getDocument` bu uç için KULLANILMAZ (principal'ı müvekkildir, nesne kapsamı taşımaz).
   */
  async getDocumentForOfficeReview(documentId: string, tenantId: string, actorUserId: string) {
    await clientCaseObjectScope(this.prisma, tenantId, actorUserId);
    // Prisma tanımsız süzgeci düşürür; boş / metin olmayan kimlik hiçbir belgeyle eşleşmemelidir.
    if (typeof documentId !== "string" || !documentId) throw new NotFoundException("Belge bulunamadı");
    const doc = await this.prisma.portalDocument.findFirst({
      where: { id: documentId, tenantId },
      select: { id: true, clientId: true, caseId: true, filePath: true, title: true, description: true, fileName: true },
    });
    if (!doc) throw new NotFoundException("Belge bulunamadı");
    try {
      await assertClientObjectScope(this.prisma, tenantId, actorUserId, doc.clientId, doc.caseId ?? undefined);
    } catch (error) {
      if (error instanceof NotFoundException) throw new NotFoundException("Belge bulunamadı");
      throw error;
    }
    await assertPortalDocumentFinanceVisible(this.prisma, tenantId, actorUserId, doc);
    return { id: doc.id, filePath: doc.filePath };
  }

  /**
   * Belgeyi onayla/reddet (büro için)
   *
   * F09 R03 PR-9: karar, bildirimle AYNI işlemde denetim kaydı yazar (kişi + karar). Denetim yazılamazsa karar da geri
   * alınır. İç not ve müvekkile gösterilen gerekçe METNİ, belge başlığı, dosya adı ve yol denetim kaydına girmez (4c
   * ayrımı korunur; yalnız "var / yok" bayrağı yazılır).
   * F09 R03 K11: karar müvekkil / dosya kapsamı ister (`portal-office-scope.ts`). Kapsam, belgenin durumundan ÖNCE ve
   * yazımla aynı işlemde denetlenir: kapsam dışı kişi "daha önce incelenmiş" bilgisini almaz, bulunmayan belgeyle aynı 404'ü alır.
   */
  async reviewDocument(documentId: string, tenantId: string, userId: string, approved: boolean, note?: string, clientRejectionReason?: string) {
    // Callers: PortalController.approveDocument / rejectDocument; existing JWT access policy is unchanged.
    if (typeof approved !== "boolean" || (note !== undefined && typeof note !== "string")) throw new BadRequestException("Belge inceleme girdisi geçersiz");
    if (clientRejectionReason !== undefined && (approved || typeof clientRejectionReason !== "string" || !clientRejectionReason.trim() || clientRejectionReason.trim().length > 500)) {
      throw new BadRequestException("Müvekkile gösterilecek ret gerekçesi 1–500 karakter olmalıdır");
    }
    const publicReason = clientRejectionReason?.trim();
    return this.prisma.$transaction(async tx => {
      await this.lockDocument(tx, tenantId, documentId);
      const doc = await tx.portalDocument.findFirst({ where: { id: documentId, tenantId } });
      // Yetkisiz kullanıcı (403) belge bulunsa da bulunmasa da burada reddedilir.
      const access = await readPortalOfficeAccess(tx, tenantId, userId, { id: doc?.clientId ?? "" }, this.portalAuthority(userId, tenantId, tx));
      const scope = doc ? access.get(doc.clientId) : undefined;
      if (!doc || !scope || !isPortalRowVisible(scope, doc.caseId)) throw new NotFoundException("Belge bulunamadı");
      assertPortalClientHasCase(scope, "Belgeyi karara bağlamak");
      if (doc.status !== "PENDING") throw new ConflictException("Bu belge daha önce incelenmiş");
      await assertFinanceTextLawyer(tx, tenantId, userId, publicReason); // S34 (A): gerekçe müvekkile gider; iç not gitmez
      const recipient = await tx.client.findFirst({ where: { id: doc.clientId, tenantId }, select: { id: true } });
      if (!recipient) throw new NotFoundException("Belge bulunamadı");
      await tx.portalDocument.update({ where: { id: documentId }, data: {
        status: approved ? "APPROVED" : "REJECTED", reviewedAt: new Date(), reviewedBy: userId, reviewNote: note,
      } });
      await this.createNotification({
        clientId: doc.clientId, type: "BELGE", title: approved ? "Belgeniz Onaylandı" : DOCUMENT_REJECTION_TITLE,
        message: approved ? `"${doc.title}" başlıklı belgeniz onaylandı.` : clientDocumentRejectionMessage(publicReason),
        ...(publicReason === undefined ? {} : { clientRejectionReason: publicReason }),
      }, tx);
      await this.audit.logInTransaction(tx, {
        tenantId, entityType: "PortalDocument", entityId: doc.id, action: approved ? "APPROVE" : "REJECT",
        userId, actorType: "USER", decisionResult: "SUCCESS",
        description: approved ? "Portal belgesi onaylandı" : "Portal belgesi reddedildi",
        oldValues: { status: "PENDING" }, newValues: { status: approved ? "APPROVED" : "REJECTED" },
        metadata: {
          clientId: doc.clientId, ...(doc.caseId ? { caseId: doc.caseId } : {}),
          internalNotePresent: !!note?.trim(), clientRejectionReasonPresent: publicReason !== undefined,
        },
      });
      return { success: true };
    }, PORTAL_ACCESS_WRITE_TX);
  }

  // ==================== MESAJLAŞMA ====================

  /**
   * F09 R03 PR-7 (tercih 12): yazışmanın (kiracı + müvekkil) bir sayfası. EN YENİ `limit` kayıt seçilir ve sayfa
   * artan (eski → yeni) sırada döner; `before` (mesaj kimliği) verilirse o mesajdan ESKİ kayıtlar okunur.
   *  - İmleç satırı kiracı + müvekkil süzgeciyle çözülür; başka müvekkilin / kiracının kimliği "bulunamadı"dan
   *    ayırt edilemez (Prisma `cursor` seçeneği imleci `where` dışında çözdüğü için KULLANILMAZ).
   *  - Sıra (createdAt, id): aynı milisaniyedeki mesajlar sayfa sınırında ne kaybolur ne yinelenir.
   *  - Salt okuma: okundu yalnız alıcının o mesajı açmasıdır (4d); listeleme hiçbir şey yazmaz.
   *  - `rows`: büro okumasının satır süzgeci (K11); imleç ve sayfa aynı süzgeçten geçer, görülmeyen mesaj imleç olamaz.
   */
  private async listConversationPage<S extends Prisma.PortalMessageSelect>(
    clientId: string, tenantId: string, limit: number, before: unknown, select: S, rows?: Prisma.PortalMessageWhereInput,
  ) {
    const visible = rows ? { AND: [rows] } : {};
    let older: Prisma.PortalMessageWhereInput = {};
    if (before !== undefined) {
      if (typeof before !== "string" || !before.trim() || before.length > 200) {
        throw new BadRequestException("Geçersiz mesaj referansı");
      }
      const cursor = await this.prisma.portalMessage.findFirst({
        where: { id: before, clientId, tenantId, ...visible },
        select: { id: true, createdAt: true },
      });
      if (!cursor) throw new NotFoundException("Mesaj bulunamadı");
      older = { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] };
    }
    const newestFirst = await this.prisma.portalMessage.findMany({
      where: { clientId, tenantId, ...older, ...visible },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      select,
    });
    return newestFirst.reverse();
  }

  /**
   * Mesajları getir (müvekkil için) — en yeni sayfa; eski mesajlar `before` ile sayfalanır (F09 R03 PR-7).
   */
  async getMessages(clientId: string, tenantId: string, limit: number = 50, before?: unknown) {
    return this.listConversationPage(clientId, tenantId, limit, before, PORTAL_MESSAGE_CLIENT_SELECT);
  }

  /**
   * Mesaj gönder (müvekkil)
   */
  async sendMessageFromClient(clientId: string, tenantId: string, content: string, senderName: string, caseId?: string) {
    assertPortalMessageContent(content);
    const caseRef = await this.resolveCaseReference(caseId, { actor: "client", clientId, tenantId });
    const message = await this.prisma.portalMessage.create({
      data: {
        clientId,
        tenantId,
        caseId: caseRef,
        content,
        senderType: "CLIENT",
        senderId: clientId,
        senderName,
      },
      select: PORTAL_MESSAGE_CLIENT_SELECT,
    });

    this.logger.log(`Portal mesajı gönderildi (müvekkil): ${clientId}`);
    return message;
  }

  /**
   * Mesaj gönder (büro)
   *
   * F09 R03 PR-6:
   *  - tercih 11: portal erişimi kapalı ya da pasif müvekkile büro mesajı yazılamaz. "Açık" = müvekkil aktif +
   *    `hasPortalAccess` + AKTİF portal hesabı (bayrak açık kalmış ama hesabı kapalı / olmayan tarihsel satırda mesaj
   *    kimseye ulaşmaz → aynı ret). Durum, müvekkil satırı kilitliyken okunur (`lockClientPortalState`; pasifleştirme
   *    ve portal kapatma ile aynı ebeveyn-önce sıra) → kapatma ile yarışta kapanmış portala mesaj yazılamaz.
   *  - mesaj + müvekkil bildirimi TEK işlemdir: bildirim yazılamazsa mesaj da geri alınır (yarım kayıt üzerine
   *    kullanıcının yeniden göndermesiyle oluşan mükerrer mesaj zemini kalmaz).
   *  - yanıt açık alan seçimidir (PORTAL_MESSAGE_STAFF_SELECT).
   * Okuma tarafı (yazışma geçmişi, müvekkil listesi) bu kapıdan ETKİLENMEZ.
   *
   * F09 R03 K11: gönderen, müvekkilin dosyasında (mesaj bir dosyaya işaretliyse O dosyada) görevli olmalıdır
   * (`portal-office-scope.ts`). Kapsam "portal kapalı" bilgisinden önce ve yazımla aynı işlemde yeniden denetlenir.
   */
  async sendMessageFromOffice(clientId: string, tenantId: string, content: string, userId: string, userName: string, caseId?: string) {
    assertPortalMessageContent(content);

    const access = await requirePortalOfficeAccess(this.prisma, tenantId, userId, clientId, this.portalAuthority(userId, tenantId));
    assertPortalClientHasCase(access, "Mesaj göndermek");

    const caseRef = await this.resolveCaseReference(caseId, { actor: "office", clientId, tenantId });
    // Kullanıcının görevli olmadığı dosya, geçersiz dosya referansından ayırt edilemez.
    if (caseRef !== undefined && !access.caseIds.includes(caseRef)) throw new BadRequestException(PORTAL_CASE_REFERENCE_INVALID);
    // S34 (A): kural kanal ayırmaz; para ya da mali işlem anlatan portal iletisini de avukat gönderir.
    await assertFinanceTextLawyer(this.prisma, tenantId, userId, content);
    const message = await this.prisma.$transaction(async (tx) => {
      const state = await lockClientPortalState(tx, tenantId, clientId);
      // Görev, yukarıdaki denetimden sonra geri alınmış olabilir: ilk yazımdan önce aynı işlemde yinelenir.
      await assertClientObjectScope(tx, tenantId, userId, clientId, caseRef);
      const account = state.isActive && state.hasPortalAccess
        ? await tx.clientPortalUser.findFirst({
            where: { clientId, isActive: true, client: { tenantId } },
            select: { id: true },
          })
        : null;
      if (!account) {
        throw new ConflictException({
          code: PORTAL_MESSAGE_RECIPIENT_CLOSED,
          message: "Portal erişimi kapalı ya da pasif müvekkile mesaj gönderilemez",
        });
      }
      const created = await tx.portalMessage.create({
        data: {
          clientId,
          tenantId,
          caseId: caseRef,
          content,
          senderType: "OFFICE",
          senderId: userId,
          senderName: userName,
        },
        select: PORTAL_MESSAGE_STAFF_SELECT,
      });

      // Müvekkile bildirim gönder (aynı işlem)
      await this.createNotification({
        clientId,
        caseId: caseRef,
        type: "MESAJ",
        title: "Yeni Mesaj",
        message: `${userName} size bir mesaj gönderdi.`,
        linkUrl: "/portal/messages",
      }, tx);
      return created;
    }, PORTAL_ACCESS_WRITE_TX);

    this.logger.log(`Portal mesajı gönderildi (büro): ${clientId}`);
    return message;
  }

  /**
   * Okunmamış mesaj sayısı (müvekkil için)
   */
  async getUnreadMessageCount(clientId: string, tenantId: string) {
    const count = await this.prisma.portalMessage.count({
      where: { clientId, tenantId, senderType: "OFFICE", isRead: false },
    });
    return { count };
  }

  /**
   * Mesajları okundu işaretle (müvekkil için)
   */
  async markMessagesAsRead(clientId: string, tenantId: string, messageId?: unknown, portalUserId?: string) {
    return this.markReceivedMessageAsRead(clientId, tenantId, messageId, { type: "CLIENT", id: portalUserId });
  }

  async markClientMessageAsRead(clientId: string, tenantId: string, messageId: unknown, userId: string) {
    return this.markReceivedMessageAsRead(clientId, tenantId, messageId, { type: "OFFICE", id: userId });
  }

  private async markReceivedMessageAsRead(
    clientId: string, tenantId: string, messageId: unknown,
    reader: { type: "CLIENT" | "OFFICE"; id?: string },
  ) {
    // An old empty bulk request cannot acknowledge messages that were never opened.
    if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 200) {
      throw new BadRequestException("Açılan mesaj belirtilmelidir");
    }
    if (typeof clientId !== "string" || !clientId || typeof tenantId !== "string" || !tenantId || typeof reader.id !== "string" || !reader.id) {
      throw new ForbiddenException("Mesaj erişimi reddedildi");
    }
    const readerId = reader.id;
    const senderType = reader.type === "CLIENT" ? "OFFICE" : "CLIENT";
    return this.prisma.$transaction(async tx => {
      // F09 R03 K11: büro kullanıcısı için okuma ile AYNI kural. Müvekkil erişimi mesaj aranmadan önce çözülür: kapsam
      // dışı müvekkil bulunmayan müvekkille, görülmeyen mesaj bulunmayan mesajla aynı yanıtı alır.
      const access = reader.type === "OFFICE"
        ? await requirePortalOfficeAccess(tx, tenantId, readerId, clientId, this.portalAuthority(readerId, tenantId, tx))
        : undefined;
      const where = { id: messageId, clientId, tenantId, senderType };
      const message = await tx.portalMessage.findFirst({ where, select: { id: true, caseId: true, content: true } });
      if (!message || (access && !isPortalRowVisible(access, message.caseId))) throw new NotFoundException("Mesaj bulunamadı");
      // S40-A: metnini göremeyen kişi iletiyi açmış sayılmaz.
      if (reader.type === "OFFICE") await assertPortalMessageFinanceVisible(tx, tenantId, readerId, clientId, message.content);
      if (reader.type === "CLIENT") {
        const account = await tx.clientPortalUser.findFirst({
          where: { id: readerId, clientId, isActive: true, client: { tenantId } }, select: { id: true },
        });
        if (!account) throw new ForbiddenException("Mesaj erişimi reddedildi");
      }
      // Compare-and-set preserves the first timestamp and emits one actor trace even on concurrent opens.
      const changed = await tx.portalMessage.updateMany({
        where: { ...where, isRead: false }, data: { isRead: true, readAt: new Date() },
      });
      if (changed.count) await this.audit.logInTransaction(tx, {
        tenantId, entityType: "PortalMessage", entityId: message.id, action: "READ",
        userId: reader.type === "OFFICE" ? readerId : undefined,
        actorType: reader.type === "OFFICE" ? "USER" : "EXTERNAL", decisionResult: "SUCCESS",
        description: "Alıcı mesajı açtı",
        metadata: { readerType: reader.type, ...(reader.type === "CLIENT" ? { portalUserId: readerId } : {}) },
        oldValues: { isRead: false }, newValues: { isRead: true },
      });
      return { success: true };
    });
  }

  /**
   * Müvekkil listesi (mesajlaşma için - büro)
   *
   * F09 R03 K11: yalnız kullanıcının erişebildiği müvekkiller; okunmamış sayısı ve son mesaj da konuşmayla aynı satır
   * süzgecinden geçer (`portal-office-scope.ts`). `clientHasCase` yalnız dosyasız müvekkilde `false`tur: okunur, yazılmaz.
   *
   * F09 K15: portalı kapanan müvekkil, kullanıcının görebildiği bir yazışması varsa listede kalır ve `portalClosed` ile
   * işaretlenir; geçmişi okunur, yeni mesajı `sendMessageFromOffice` reddeder. Hesap satırı kapatmada silinmez.
   * S40-A: son mesajın mali metni, müvekkile mali izni olmayana önizlemede de gizlidir; okunmamış sayısı ileti sayısıdır, değişmez.
   */
  async getClientsWithMessages(tenantId: string, actorUserId: string) {
    const access = await readPortalOfficeAccess(
      this.prisma, tenantId, actorUserId, { OR: [{ hasPortalAccess: true }, { portalUser: { isNot: null } }] },
      this.portalAuthority(actorUserId, tenantId),
    );
    const clients = await this.prisma.client.findMany({
      where: { tenantId, id: { in: [...access.keys()] } },
      select: {
        id: true,
        displayName: true,
        type: true,
        isActive: true,
        hasPortalAccess: true,
        portalUser: { select: { isActive: true } },
      },
      orderBy: { displayName: "asc" },
    });

    // Her müvekkil için okunmamış mesaj sayısını hesapla
    const result = await Promise.all(
      clients.map(async ({ isActive, hasPortalAccess, portalUser, ...client }) => {
        const scope = access.get(client.id)!; // liste erişim anahtarlarıyla süzüldü
        const rows = portalRowScope(scope);
        const unreadCount = await this.prisma.portalMessage.count({
          where: { clientId: client.id, tenantId, senderType: "CLIENT", isRead: false, ...rows },
        });
        const lastMessage = await this.prisma.portalMessage.findFirst({
          where: { clientId: client.id, tenantId, ...rows },
          orderBy: { createdAt: "desc" },
          select: { content: true, createdAt: true, senderType: true },
        });
        // Okunacak yazışması olmayan kapalı müvekkil listeye girmez (yalnız öteki dosyada yazışma olduğu da sızmaz).
        if (!hasPortalAccess && !lastMessage) return null;
        // `sendMessageFromOffice` içindeki alıcı koşulunun aynısı: işaretli satıra yazma 409 alır.
        const portalClosed = !(isActive && hasPortalAccess && portalUser?.isActive);
        const preview = lastMessage && (await hidePortalMessageFinance(this.prisma, tenantId, actorUserId, client.id, [lastMessage]))[0];
        return { ...client, clientHasCase: scope.hasCase, portalClosed, unreadCount, lastMessage: preview };
      })
    );

    return result.filter(row => row !== null);
  }

  /**
   * Müvekkil mesajlarını getir (büro için) — en yeni sayfa; eski mesajlar `before` ile sayfalanır (F09 R03 PR-7).
   * F09 R03 K11: müvekkil / dosya kapsamı (`portal-office-scope.ts`); görevli olunmayan dosyanın mesajı sayfaya girmez.
   * S40-A: mali metin, müvekkile mali izni olmayana gövdesiz döner (`portal-finance-text.ts`).
   */
  async getClientMessages(clientId: string, tenantId: string, actorUserId: string, limit: number = 50, before?: unknown) {
    const access = await requirePortalOfficeAccess(this.prisma, tenantId, actorUserId, clientId, this.portalAuthority(actorUserId, tenantId));
    // Müvekkil kontrolü — F09 R03 PR-6: yanıta yalnız müvekkil referansı + görünen ad çıkar (kimlik, adres, iç not yok).
    const client = await this.prisma.client.findFirst({
      where: { id: clientId, tenantId },
      select: { id: true, displayName: true },
    });

    if (!client) {
      throw new NotFoundException("Müvekkil bulunamadı");
    }

    // Mesajları getir
    const messages = await this.listConversationPage(clientId, tenantId, limit, before, PORTAL_MESSAGE_STAFF_SELECT, portalRowScope(access));

    return { client, messages: await hidePortalMessageFinance(this.prisma, tenantId, actorUserId, clientId, messages) };
  }
}
