import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException, Optional, SetMetadata, UseGuards } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { CLIENT_FINANCE_SCOPE_META } from "../work-scope-permission/client-finance-scope";
import { isCaseViewScopeEnabled } from "./case-view-scope";
import { CaseScopedObjectKind, CaseViewScopeService } from "./case-view-scope.service";

/** Dosya kimliğinin okunacağı yol parametresinin adı (varsayılan `caseId`; P3-D3: case.controller `:id`). */
export const CASE_VIEW_SCOPE_PARAM = "f02:caseViewScopeParam";
/** P3 tarama S1: dosya kimliği yolda değil SORGUDA / GÖVDEDE olan okuma uçları (yoksa kimlik yoldan okunur). */
export const CASE_VIEW_SCOPE_SOURCE = "f02:caseViewScopeSource";
export type CaseViewScopeSource = { from: "query" | "body"; optional: boolean };

/**
 * F02 P3-D2 / P3-D3 (owner kararları 08.11.2026) — dosya kimliği YOLDA olan okuma uçlarının kapısı.
 * Yöntem düzeyinde kullanılır; sınıf düzeyindeki kimlik / VIEWER kapılarından SONRA çalışır (mevcut işlem yetkileri ayrıca
 * korunur) ve handler'dan — yani dosya içeriği, alt kaynak, önizleme ya da indirme üretilmeden — ÖNCE.
 * Kiracı ve aktör yalnız kimliği doğrulanmış kullanıcıdan okunur (gövde / sorgu değil). Kural CaseViewScopeService'tedir.
 *
 * Bayrak kapalı → kapı hiçbir sorgu yapmadan geçirir. Bayrak açık + servis yok → 403 (fail-closed).
 */
@Injectable()
export class CaseViewScopeGuard implements CanActivate {
  constructor(
    @Optional() private readonly scope?: CaseViewScopeService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!isCaseViewScopeEnabled()) return true;
    if (!this.scope) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const param = this.reflector?.get<string>(CASE_VIEW_SCOPE_PARAM, context.getHandler()) ?? "caseId";
    const source = this.reflector?.get<CaseViewScopeSource>(CASE_VIEW_SCOPE_SOURCE, context.getHandler());
    const req = context.switchToHttp().getRequest();
    const caseId = source ? req[source.from]?.[param] : req.params?.[param];
    // `optional`: dosya kimliği verilmeden de anlamlı olan uçlar (dosyasız hesap / büro toplamı) — kimlik YOKSA kapı geçirir,
    // dosyasız dal handler'ın kendi kuralına kalır. Kimlik VERİLMİŞSE her zaman doğrulanır.
    if (source?.optional && (caseId === undefined || caseId === null || caseId === "")) return true;
    await this.scope.assertCaseVisible(req.user?.tenantId, req.user?.id, caseId);
    return true;
  }
}

/**
 * P3-D3: kapıyı dosya kimliği parametresinin adıyla birlikte uygular (ör. `@CaseViewScoped("id")`).
 * Yeni kural değildir; `@UseGuards(CaseViewScopeGuard)` ile aynı kapıdır.
 */
export function CaseViewScoped(param = "caseId") {
  return applyDecorators(SetMetadata(CASE_VIEW_SCOPE_PARAM, param), UseGuards(CaseViewScopeGuard));
}

/**
 * P3 tarama S1: dosya kimliği sorgu dizgesinde ya da gövdede olan OKUMA uçları (ör. `@CaseViewScopedBy("query")`).
 * Yeni kural değildir; aynı kapı, kimliğin okunduğu yer farklı. Kimlik yine GÜVENİLMEZDİR: kiracı + kapsam ile DB'den doğrulanır.
 */
export function CaseViewScopedBy(from: "query" | "body", param = "caseId", options: { optional?: boolean } = {}) {
  const source: CaseViewScopeSource = { from, optional: options.optional === true };
  return applyDecorators(SetMetadata(CASE_VIEW_SCOPE_PARAM, param), SetMetadata(CASE_VIEW_SCOPE_SOURCE, source), UseGuards(CaseViewScopeGuard));
}

/** P3-D3b-2: kendi kimlikli nesne kapısının okuduğu nesne türü + yol parametresi. */
export const CASE_VIEW_SCOPE_OBJECT = "f02:caseViewScopeObject";
export type CaseViewScopeObjectMeta = { kind: CaseScopedObjectKind; param: string };

/**
 * Kapsam dışı / uyuşmaz nesnenin alacağı 404 mesajı = nesnenin KENDİ servisinin "bulunamadı" mesajı (var olmayan nesneyle
 * aynı gövde; varlık sızmaz). Dosya–müvekkil bağı uçlarının servisi bulunamadı vermez (200 boş) → D3b-1 ile aynı "Dosya bulunamadı".
 */
export const CASE_OBJECT_NOT_FOUND: Readonly<Record<CaseScopedObjectKind, string>> = {
  caseCollateral: "Teminat bulunamadi",
  caseInstrument: "Kambiyo senedi bulunamadi",
  caseJudgment: "Ilam bulunamadi",
  caseLease: "Kira sozlesmesi bulunamadi",
  caseFeeAgreement: "Ücret sözleşmesi bulunamadı",
  caseClient: "Dosya bulunamadı",
  tebligat: "Tebligat bulunamadı", // TebligatService.findById ile aynı gövde
  caseDebtor: "Dosya bulunamadı", // borçlu tebligat listesi bulunamadı vermez (200 boş) → caseClient ile aynı
  precautionaryOrder: "İhtiyati haciz kararı bulunamadı", // PrecautionaryOrderService.findOne ile aynı gövde
  clientInfoRequest: "Bilgi talebi bulunamadı", // ClientInfoRequestService.getRequest ile aynı gövde
  uyapQuery: "Sorgu bulunamadı", // UyapQueryService.getQuery ile aynı gövde
  institutionLetter: "Yazı bulunamadı", // InstitutionLetterService.getLetter ile aynı gövde
  assetQuery: "Sorgu bulunamadı", // AssetQueryService.getQueryById ile aynı gövde
  claimItem: "Alacak kalemi bulunamadı", // ClaimItemService.findOne ile aynı gövde
  collection: "Tahsilat bulunamadı", // CollectionService.findById ile aynı gövde
  collectionDisposition: "Dağıtım kaydı bulunamadı", // DistributionRecommendationService.generate ile aynı gövde
  clientPayoutManualReversal: "Manual reversal workflow bulunamadi", // ClientPayoutManualReversalReadService.detail ile aynı gövde
  clientOffset: "Mahsup kaydı bulunamadı", // ClientOffsetService.getOffsetDetail ile aynı gövde
  clientIntelStatement: "İstihbarat beyanı bulunamadı", // ClientIntelStatementService.findOne ile aynı gövde
  clientIntakeSubmission: "Gönderim bulunamadı", // ClientIntakeReviewService.getOne ile aynı gövde
  expenseBlockReason: "Blok gerekçesi bulunamadı", // ExpenseBlockReasonService.findOwned ile aynı gövde
  precautionaryCost: "Masraf kalemi bulunamadı", // PrecautionaryOrderService.updateCost / deleteCost ile aynı gövde
  addressTask: "Adres görevi bulunamadı", // AddressTaskService iletisi kimliği de yazar; kapıda gizli ve olmayan için tek sabit metin
  thirdParty: "Üçüncü şahıs bulunamadı", // ThirdPartyService.update / delete / recordIhbarname ile aynı gövde
  externalCase: "Dış dosya bulunamadı", // ThirdPartyService.updateExternalCase / deleteExternalCase ile aynı gövde
  debtorCrossCaseNotification: "Bildirim bulunamadı", // DebtorCrossCaseNotificationTaskLinkService ile aynı gövde
};

/**
 * F02 P3-D3b-2 (owner kararı 08.11.2026; D2 artefakt emsali) — KENDİ kimliğiyle okunan dosya nesnelerinin kapısı.
 * Dosya kimliği yolda değildir: nesnenin sunucudaki satırından çözülür (CaseViewScopeService.isCaseObjectVisible; kural orada).
 * Sınıf düzeyindeki kimlik / VIEWER kapılarından SONRA, handler'dan ÖNCE çalışır. Bayrak kapalı → sorgu yok, geçer.
 * Bayrak açık + servis ya da nesne meta verisi yok → 403 (fail-closed). Görünmez → nesnenin kendi 404 gövdesi.
 */
@Injectable()
export class CaseObjectViewScopeGuard implements CanActivate {
  constructor(
    @Optional() private readonly scope?: CaseViewScopeService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!isCaseViewScopeEnabled()) return true;
    const meta = this.reflector?.get<CaseViewScopeObjectMeta>(CASE_VIEW_SCOPE_OBJECT, context.getHandler());
    if (!this.scope || !meta || !CASE_OBJECT_NOT_FOUND[meta.kind]) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const req = context.switchToHttp().getRequest();
    if (!(await this.scope.isCaseObjectVisible(req.user?.tenantId, req.user?.id, meta.kind, req.params?.[meta.param]))) {
      // Soru 17 (B): mali uçta 404 yalnız büronun bütün müvekkillerine izinli kişiye verilir; ötekinde olmayan kayıt izinsiz kayıttan ayrılmaz.
      if (this.reflector?.get(CLIENT_FINANCE_SCOPE_META, context.getHandler())) await this.scope.assertOfficeFinanceVisible(req.user?.tenantId, req.user?.id);
      throw new NotFoundException(CASE_OBJECT_NOT_FOUND[meta.kind]);
    }
    return true;
  }
}

/** P3 tarama S3: müvekkil kimliğinin okunacağı yol parametresi. */
export const CLIENT_TOTAL_VIEW_SCOPE_PARAM = "f02:clientTotalViewScopeParam";

/**
 * F02 P3 tarama S3 (owner kararı 09.11.2026) — müvekkilin TÜM hesabını temsil eden mali okuma uçlarının kapısı.
 * Aktör müvekkilin dosyalarından birini bile göremiyorsa 403 (kısmi toplam üretilmez). Kural CaseViewScopeService'tedir.
 * Sınıf düzeyindeki kimlik / VIEWER kapılarından SONRA, handler'dan ÖNCE çalışır. Bayrak kapalı → sorgu yok, geçer.
 * Bayrak açık + servis yok → 403 (fail-closed).
 */
@Injectable()
export class ClientTotalViewScopeGuard implements CanActivate {
  constructor(
    @Optional() private readonly scope?: CaseViewScopeService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!isCaseViewScopeEnabled()) return true;
    if (!this.scope) {
      throw new ForbiddenException({ code: "CASE_VIEW_SCOPE_UNRESOLVED", message: "Dosya görünüm kapsamı çözümlenemedi" });
    }
    const param = this.reflector?.get<string>(CLIENT_TOTAL_VIEW_SCOPE_PARAM, context.getHandler()) ?? "clientId";
    const req = context.switchToHttp().getRequest();
    await this.scope.assertAllClientCasesVisible(req.user?.tenantId, req.user?.id, req.params?.[param]);
    return true;
  }
}

/** P3 tarama S3: ör. `@ClientTotalViewScoped()` — müvekkil düzeyi mali belge; müvekkilin bütün dosyaları görünür olmalı. */
export function ClientTotalViewScoped(param = "clientId") {
  return applyDecorators(SetMetadata(CLIENT_TOTAL_VIEW_SCOPE_PARAM, param), UseGuards(ClientTotalViewScopeGuard));
}

/** P3-D3b-2: ör. `@CaseViewScopedByObject("caseCollateral", "id")`. Yeni kural değildir; dosya nesneden çözülür. */
export function CaseViewScopedByObject(kind: CaseScopedObjectKind, param: string) {
  const meta: CaseViewScopeObjectMeta = { kind, param };
  return applyDecorators(SetMetadata(CASE_VIEW_SCOPE_OBJECT, meta), UseGuards(CaseObjectViewScopeGuard));
}
