import { Injectable, Logger, BadRequestException, ForbiddenException, Inject, forwardRef, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PoaService, POA_SCOPE_NOT_EVALUATED, type PoaScopeAssessment } from '../poa/poa.service';
import { CasePolicyEngine } from '../policy-engine/case-policy-engine.service';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { maskIdentity } from '../../common/pii-mask.util';
import { ValidationGateService } from '../validation-gate/validation-gate.service'; // PR-D4e-6: karar-anı risk snapshot
import { IntegrationErrorReporter } from '../error-log/integration-error-reporter'; // PR-3: UYAP hataları → ErrorLog
// P05C-P04: dormant operation/attempt + link writer'larını CPE akışına bağlayan orchestrator.
import {
  UyapEvidenceAction,
  UyapOperationEvidenceOrchestrator,
} from './operation-writer/uyap-operation-evidence.orchestrator';
// UYAP-AUTHORITY-FRESHNESS-TX-I01: Phase 1 authority snapshot + TX-1 tazelik ihlali tipi.
import { UyapAuthoritySnapshotService } from './authority/uyap-authority-snapshot.service';
import { UyapAuthorityStaleError } from './authority/uyap-authority-stale.error';
// I15-D1: TRIGGER_HACIZ icin actor-specific authority (acting-lawyer + case-assignment +
// own-POA-scope-coverage + explicit PermissionGrant). assertUyapLegalAuthority (asagida)
// yalniz case-seviyesi bir on-kosuldur, actor-specific authority SAYILMAZ.
import { TriggerHacizAuthorizationService } from './authority/trigger-haciz-authorization.service';
import { UyapAuthorityFactProvider, UYAP_AUTHORITY_FACT_KEYS } from './authority/uyap-authority-fact.provider';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service'; // K-EK-09

/**
 * UYAP Entegrasyon Servisi
 * 
 * Bu servis UYAP (Ulusal Yargı Ağı Platformu) ile entegrasyon için
 * hazırlanmış stub metodları içerir. Gerçek UYAP API'si açıldığında
 * bu metodlar implement edilecektir.
 * 
 * UYAP Entegrasyonu SOAP/WebService tabanlıdır.
 * Tüm işlemler UyapRequestLog tablosuna kaydedilir.
 * 
 * Policy Engine Entegrasyonu:
 * - Tüm UYAP işlemleri CPE gate kontrolünden geçer
 * - HIGH risk aksiyonlar için CPE onayı zorunludur
 * @see ARCHITECTURE.md
 */

export interface UyapResponse<T = any> {
  success: boolean;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
  evkNo?: string; // Evrak Kayıt Numarası
  requestId: string;
  /** CPE decision trace ID for audit */
  cpeTraceId?: string;
}

export interface PaymentOrderRequest {
  caseId: string;
  executionOfficeCode: string;
  creditor: {
    id?: string; // Client ID - vekalet kontrolü için
    name: string;
    identityNo?: string;
    address?: string;
  };
  debtor: {
    name: string;
    identityNo?: string;
    address?: string;
  };
  lawyerId?: string; // Vekalet kontrolü için
  tenantId?: string; // Vekalet kontrolü için
  amount: number;
  currency: string;
  interestType?: string;
  interestStartDate?: Date;
  // UYAP-LEGACY-POA-FLAG-DEPRECATION-I01: `skipPoaCheck` KALDIRILDI. Hiçbir kod yolu
  // tarafından okunmuyordu (ölü alan) ama adı "vekalet kontrolü atlanabilir" izlenimi
  // veriyordu. Canonical kural: UYAP_SEND için POA/acting-lawyer authority bypass'ı YOKTUR.
}

export interface TebligatStatus {
  tebligatId: string;
  status: 'PENDING' | 'SENT' | 'DELIVERED' | 'RETURNED' | 'FAILED';
  deliveryDate?: Date;
  returnReason?: string;
}

export interface HacizRequest {
  caseId: string;
  // I15-D1-R1: owner-ratified TRIGGER_HACIZ_CASE_DEBTOR_TARGET_UNBOUND düzeltmesi —
  // hangi TAM CaseDebtor hedeflendiği artık zorunlu ve açık. Controller bunu
  // PushHacizRequestDto'dan (client-supplied, class-validator ile doğrulanmış) alır;
  // TriggerHacizAuthorizationService bunu tenant+case+lifecycle ile CANONICAL olarak
  // doğrular (bkz. authority/trigger-haciz-authorization.service.ts).
  caseDebtorId: string;
  targetType: 'BANK' | 'VEHICLE' | 'PROPERTY' | 'SALARY';
  targetDetails: Record<string, any>;
  amount: number;
  // tenantId/userId: client-supplied DEĞİLDİR — controller bunları yalnız trusted
  // execution context'ten (tenantId param + req.user.id) doldurur. clientId/lawyerId
  // I15-D1-R1 ile kaldırıldı: bu path'te hiçbir zaman authority girdisi değildi ve
  // fiilen kullanılmıyordu (owner: "mümkünse request contract'tan kaldır").
  tenantId?: string; // yalnız payloadTenantId tutarlılık kontrolü için (authority DEĞİL)
  userId?: string; // PR-D4e-6: karar-anı audit aktörü (yoksa sistem/otomasyon)
  // UYAP-LEGACY-POA-FLAG-DEPRECATION-I01: `skipPoaCheck` KALDIRILDI. DEBTOR-IDOR-04'ten
  // beri hiçbir etkisi yoktu (yetki kapısı koşulsuz); alan yalnız yanıltıcı bir bypass
  // sözleşmesi görüntüsü üretiyordu. UYAP_SEND için authority bypass'ı YOKTUR.
}

export interface PoaValidationResult extends PoaScopeAssessment {
  isValid: boolean;
  message: string;
  daysRemaining?: number;
  poaId?: string;
}

/**
 * TRANSPORT-CONTAIN-01: gerçek transport bulunmayan (REAL-TRANSPORT=0) tüm stub-success
 * yollarının ortak doğruluk sözleşmesi. Yerel simülasyon başarısı; provider kabulü veya
 * hukuki sonuç ASLA iddia edilmez. `evkNo` bu yollarda hiç doldurulmaz (gelecekte gerçek
 * provider cevabı için ayrılır); yerine izlenebilir yerel referans `stubReference` kullanılır.
 */
const STUB_TRANSPORT_TRUTH = {
  simulated: true,
  dispatched: false,
  providerAccepted: false,
  legalEffectConfirmed: false,
} as const;

/**
 * Güvenlik paketi 01 P1 (owner Ek 91 B3-iii): haciz talebi evrak ucundan gönderilemez. Haciz YALNIZ `POST /uyap/haciz`
 * yolundadır (borçlu hedef bağı + aktöre özel yetki zinciri orada). Bu kod o yolun aşama sözlüğünü / yetkisini DEĞİŞTİRMEZ.
 */
export const UYAP_HACIZ_TALEBI_ENDPOINT_REQUIRED = 'UYAP_HACIZ_TALEBI_ENDPOINT_REQUIRED';

/**
 * Güvenlik paketi 01 P5 (owner Ek 94, karar b2): takip talebi `POST /uyap/document/submit` (UYAP_DOCUMENT_SUBMIT)
 * üzerinden gönderilemez; yalnız `POST /uyap/xml/submit/:caseId` yolundadır (iç çağrı UYAP_SEND; aşama kısıtı — yalnız
 * INITIAL — ve politika koşulları aynen). Bu ret, evrak ucunun aşamadan bağımsız kodu üzerinden takip talebinin aşama
 * kısıtını atlamasını kapatır. Dosya başına tek gönderim garantisi DEĞİLDİR (böyle bir garanti doğrulanmadı).
 * Web yürütücüsü bu kod adını kullanır — DEĞİŞTİRME.
 */
export const UYAP_TAKIP_TALEBI_XML_SUBMIT_REQUIRED = 'UYAP_TAKIP_TALEBI_XML_SUBMIT_REQUIRED';

/**
 * Güvenlik paketi 01 P5 (owner Ek 102, K2 kararı A): onaylanan gönderim uçlarında (document/submit, xml/submit,
 * lawsuit/criminal, lawsuit/civil) politika kararından SONRA, işlemden (istek kaydı + yerel simülasyon yanıtı) ÖNCE yapılan
 * son yetki doğrulaması başarısız. Dış ileti tek tiptir (hangi koşulun düştüğü dışarıya ayrıştırılmaz).
 */
export const UYAP_SUBMIT_AUTHORITY_REVALIDATION_FAILED = 'UYAP_SUBMIT_AUTHORITY_REVALIDATION_FAILED';

/** Son doğrulamada HEPSİ `true` olması gereken olgular (politika kapılarıyla aynı kaynak: UyapAuthorityFactProvider). */
const SUBMIT_REVALIDATION_REQUIRED_FACTS: readonly string[] = [
  UYAP_AUTHORITY_FACT_KEYS.actorIsCanonicalLawyer,
  UYAP_AUTHORITY_FACT_KEYS.actorHasMatchingPoa,
  UYAP_AUTHORITY_FACT_KEYS.poaEffective,
  UYAP_AUTHORITY_FACT_KEYS.poaCoversOperation,
  UYAP_AUTHORITY_FACT_KEYS.authorityUnambiguous,
  UYAP_AUTHORITY_FACT_KEYS.actorAssignedToCase,
];

/**
 * Güvenlik paketi 01 P1: `submitDocument`'ın değerlendirebileceği politika eylemleri (kapalı küme).
 * - UYAP_DOCUMENT_SUBMIT: `POST /uyap/document/submit` (aşamadan bağımsız; kapıları UYAP_SEND ile aynı).
 * - UYAP_SEND: `POST /uyap/xml/submit/:caseId` (owner Ek 91 B2-a: aşama kısıtı KORUNUR; kapı bu çağrıda TEK kez değerlendirilir).
 */
export type UyapDocumentPolicyAction = ActionCode.UYAP_DOCUMENT_SUBMIT | ActionCode.UYAP_SEND;
const UYAP_DOCUMENT_POLICY_ACTIONS: ReadonlySet<ActionCode> = new Set([ActionCode.UYAP_DOCUMENT_SUBMIT, ActionCode.UYAP_SEND]);

@Injectable()
export class UyapService {
  private readonly logger = new Logger(UyapService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(forwardRef(() => PoaService))
    private poaService: PoaService,
    private validationGate: ValidationGateService, // PR-D4e-6: haciz karar-anı risk snapshot audit
    private readonly errorReporter: IntegrationErrorReporter, // PR-3: UYAP hataları → ErrorLog (source=UYAP)
    @Optional() @Inject(forwardRef(() => CasePolicyEngine))
    private casePolicyEngine?: CasePolicyEngine,
    // P05C-P04: opsiyonel — yoksa/flag OFF ise mevcut legacy davranış BİREBİR korunur.
    @Optional() private readonly evidenceOrchestrator?: UyapOperationEvidenceOrchestrator,
    // UYAP-AUTHORITY-FRESHNESS-TX-I01: Phase 1 snapshot üreticisi. Evidence flag ON iken
    // ZORUNLUDUR; yokluğunda fail-closed (aşağıda kontrol edilir).
    @Optional() private readonly authoritySnapshots?: UyapAuthoritySnapshotService,
    // I15-D1: pushHacizRequest() için ZORUNLU actor-specific authority orchestration.
    // @Optional() yalnız bu servisin mevcut 11 dosyalık doğrudan-constructor-çağrı
    // yüzeyini (new UyapService(...)) kırmamak içindir — production Nest DI'da her zaman
    // gerçek bir örnek enjekte edilir (UyapModule.providers). Eksikse pushHacizRequest
    // fail-closed reddeder (aşağıda kontrol edilir); sessizce atlanmaz.
    @Optional() private readonly triggerHacizAuthorization?: TriggerHacizAuthorizationService,
    // Güvenlik paketi 01 P5 (owner Ek 102, K2 kararı A): onaylanan gönderim uçlarında işlem ÖNCESİ son yetki doğrulaması
    // (vekalet + geçerli avukat ataması). @Optional yalnız doğrudan-constructor test yüzeyi içindir; production DI'da
    // UyapModule.providers her zaman verir. Yoksa gönderim fail-closed reddedilir (assertSubmitAuthorityStillValid).
    @Optional() private readonly submitAuthorityFacts?: UyapAuthorityFactProvider,
    // K-EK-09: dosya görünüm kapsamı (sayaçlar + müvekkil düzeyi vekâlet sorusu). Bayrak açık + servis yok → 403 (fail-closed).
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * P05C-P04: CPE allowed sonrası, dispatch/logRequest ÖNCESİNDE flag-gated evidence kaydı.
   * Flag OFF / not-allowlisted → no-op (legacy parity). Flag ON → Idempotency-Key + actorUserId +
   * cpeDecisionId zorunlu; eksik/geçersiz veya TX-1 hatası → dispatch başlamadan FAIL-CLOSED throw.
   * <remarks>
   * Çağrıldığı yerler:
   * - UyapService.sendPaymentOrder() → CPE allowed sonrası (UYAP_SEND)
   * - UyapService.pushHacizRequest() → CPE allowed sonrası (TRIGGER_HACIZ)
   * </remarks>
   */
  private async recordOperationEvidenceIfEnabled(params: {
    action: UyapEvidenceAction;
    tenantId: string;
    caseId: string;
    actorUserId?: string;
    idempotencyToken?: string;
    cpeDecisionId?: string;
  }): Promise<void> {
    const { action, tenantId, caseId, actorUserId, idempotencyToken, cpeDecisionId } = params;
    if (!this.evidenceOrchestrator || !this.evidenceOrchestrator.isEnabled(tenantId, action)) {
      return; // legacy parity — evidence yazılmaz
    }
    // Flag ON + allowlisted: aşağıdakiler ZORUNLU; eksikse fail-closed (dispatch başlamaz).
    if (!idempotencyToken) {
      throw new BadRequestException({
        code: 'UYAP_IDEMPOTENCY_KEY_REQUIRED',
        message: 'UYAP işlemi yapılamaz: Idempotency-Key başlığı zorunludur',
        details: 'Evidence aktifken retry-stable Idempotency-Key başlığı gereklidir',
      });
    }
    if (!actorUserId || !cpeDecisionId) {
      // Sunucu-tarafı beklenmeyen durum; fail-closed.
      throw new BadRequestException({
        code: 'UYAP_EVIDENCE_CONTEXT_MISSING',
        message: 'UYAP işlemi yapılamaz: evidence bağlamı eksik',
        details: 'actorUserId (authenticated) ve CPE decision bağlamı zorunludur',
      });
    }

    // UYAP-AUTHORITY-FRESHNESS-TX-I01 — PHASE 1 SNAPSHOT.
    //
    // CPE "allowed" dedi; ancak bu sonuç TX-1 commit authority'si DEĞİLDİR (FR-01).
    // Bütün mutable authority kaynakları burada SERVER-SIDE fotoğraflanır; TX-1 içinde
    // aynı kaynaklar yeniden okunup karşılaştırılır. Snapshot istemciden ALINMAZ (FR-05/06).
    if (!this.authoritySnapshots) {
      throw new BadRequestException({
        code: 'UYAP_EVIDENCE_CONTEXT_MISSING',
        message: 'UYAP işlemi yapılamaz: evidence bağlamı eksik',
        details: 'Authority snapshot servisi kullanılamıyor; güvenlik nedeniyle işlem engellendi',
      });
    }

    const snapshotResult = await this.authoritySnapshots.build({
      tenantId,
      authenticatedUserId: actorUserId,
      caseId,
      actionCode: action,
      evaluatedAt: new Date(),
    });

    if (!snapshotResult.ok) {
      // Phase 1 ile CPE arasında dahi değişmiş olabilir → fail-closed, dispatch başlamaz.
      this.logger.error(
        `UYAP authority snapshot üretilemedi (${action}): ${snapshotResult.failureCode}`,
      );
      throw new BadRequestException({
        code: 'UYAP_AUTHORITY_SNAPSHOT_FAILED',
        message: 'UYAP işlemi yapılamaz: yetki doğrulanamadı',
        details: 'İşlem yetkisi güvenli biçimde fotoğraflanamadı',
      });
    }

    try {
      await this.evidenceOrchestrator.recordEvidence({
        action,
        tenantId,
        caseId,
        actorUserId,
        idempotencyToken,
        cpeDecisionLogId: cpeDecisionId,
        authoritySnapshot: snapshotResult.snapshot,
      });
    } catch (error: any) {
      // TX-1 tazelik ihlali: yetki Phase 1'den sonra değişti → operation/attempt/link 0 satır.
      // Dış mesaj GENERIC'tir; changedSources yalnız internal log'da kalır (enumeration önlenir).
      if (error instanceof UyapAuthorityStaleError) {
        this.logger.warn(
          `UYAP yetki tazeliği ihlali (${action}): ${error.failureCode} ` +
            `[${error.changedSources.join(',')}]${
              error.revalidationFailureCode ? ` (${error.revalidationFailureCode})` : ''
            }`,
        );
        throw new BadRequestException({
          code: error.failureCode,
          message: 'UYAP işlemi yapılamaz: işlem yetkisi bu sırada değişti',
          details: 'Yetki bağlamı güncel değil; işlem güvenli tarafta durduruldu',
        });
      }
      // Diğer TX-1 hataları → dispatch/logRequest başlamaz (fail-closed). RAW token loglanmaz.
      this.logger.error(`UYAP evidence kaydı başarısız (${action}), işlem engellendi: ${error?.name ?? 'error'}`);
      throw new BadRequestException({
        code: 'UYAP_EVIDENCE_WRITE_FAILED',
        message: 'UYAP işlemi yapılamaz: işlem kanıtı yazılamadı',
        details: 'Operation/attempt/link kaydı başarısız; güvenlik nedeniyle işlem engellendi',
      });
    }
  }

  /**
   * Vekalet geçerliliğini kontrol et (UYAP işlemlerinden önce)
   * PoaService'i kullanır
   */
  async validatePowerOfAttorney(clientId: string, lawyerId: string, tenantId: string): Promise<PoaValidationResult> {
    if (!clientId || !lawyerId) {
      return {
        ...POA_SCOPE_NOT_EVALUATED,
        isValid: false,
        message: 'Müvekkil veya avukat bilgisi eksik',
      };
    }

    const result = await this.poaService.checkValidPoa(clientId, lawyerId, tenantId);

    if (!result.isValid) {
      // CLIENT-SEC-H1 (S1): PII-safe error handling. Kimlik-enrichment lookup'ları kaldırıldı; her
      // geçersiz durumda AYNI generic mesaj döner — kayıt-varlığı veya kimlik (PII) ifşası yok.
      return {
        ...POA_SCOPE_NOT_EVALUATED,
        isValid: false,
        message: 'Geçerli vekalet bulunamadı',
      };
    }

    return {
      ...POA_SCOPE_NOT_EVALUATED,
      isValid: true,
      message: 'Etkin vekalet kaydı bulundu.',
      daysRemaining: result.daysRemaining,
      poaId: result.poa?.id,
    };
  }

  /**
   * K-EK-09: `GET /uyap/poa/validate` — vekâlet sorusu müvekkil düzeyindedir. Dosya görünüm kapsamı açıkken yalnız aktörün
   * gördüğü bir dosyanın müvekkili için yanıtlanır; aksi hâlde var olmayan müvekkille AYNI yanıt döner (vekâlet varlığı, kalan
   * gün ve kayıt kimliği sızmaz). Büro geneli izin ve kapalı bayrak → bugünkü davranış. Gönderim kapıları bunu kullanmaz.
   * @remarks Çağıran: UyapController.validatePoa().
   */
  async validatePowerOfAttorneyForActor(clientId: string, lawyerId: string, tenantId: string, actorUserId?: string): Promise<PoaValidationResult> {
    const scope = await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId);
    if (scope && clientId && lawyerId) {
      const visible = await this.prisma.case.findFirst({
        where: { tenantId, caseClients: { some: { clientId } }, AND: [scope] },
        select: { id: true },
      });
      if (!visible) return { ...POA_SCOPE_NOT_EVALUATED, isValid: false, message: 'Geçerli vekalet bulunamadı' };
    }
    return this.validatePowerOfAttorney(clientId, lawyerId, tenantId);
  }

  /**
   * DEBTOR-UYAP-HACIZ-TENANT-GUARD-P1-I02 (bulgular: DEBTOR-IDOR-03, DEBTOR-IDOR-04)
   *
   * UYAP'a hukuki sonuc doguran gonderim yapan TUM operasyonlarin ONUNDEKI tek kapi.
   *
   * Kapattigi acik:
   *  - DEBTOR-IDOR-03: `caseId` istemci govdesinden geliyordu ve dogrulanmis tenant'a
   *    ait olup olmadigi HIC kontrol edilmiyordu. Ceza/hukuk davasi gonderimlerinde
   *    hicbir sahiplik kontrolu yoktu.
   *  - DEBTOR-IDOR-04: vekalet kontrolu `if (!skipPoaCheck && clientId && lawyerId &&
   *    request.tenantId)` kosuluna baglanmisti — dort kosuldan biri bile dususe POA
   *    HIC degerlendirilmiyordu (fail-open by omission). Ustelik authority olarak
   *    ISTEMCI KONTROLUNDEKI `request.tenantId` (DTO alani) kullaniliyordu.
   *
   * Tasarim:
   *  - Tenant otoritesi YALNIZ dogrulanmis principal'dan gelen `tenantId` parametresidir.
   *    DTO/govde/query icindeki `tenantId` authority DEGILDIR; yalnizca consistency
   *    assertion olarak kullanilir ve uyusmazlik fail-closed'dir.
   *  - Case sahipligi ve vekalet TEK kanonik cozucuden gecer: `validateCasePoaForUyap`
   *    case'i `where: { id, tenantId }` ile yukler (cross-tenant eslesmez) ve dosyadaki
   *    her muvekkil-avukat kombinasyonu icin `PoaService.checkValidPoa` calistirir
   *    (tenant binding + ACTIVE status + isActive + lawyer binding + sure gecerliligi).
   *    IKINCI bir POA motoru KURULMAZ.
   *  - Kosulsuzdur: `skipPoaCheck` bu kapiyi ATLAYAMAZ.
   *  - Tek tip hata: cross-tenant, var-olmayan dosya ve vekalet eksikligi DISARIYA
   *    AYNI yaniti verir — varlik sizintisi yoktur. Ayrim yalnizca sunucu logunda.
   */
  private async assertUyapLegalAuthority(params: {
    tenantId: string;
    caseId: string;
    operation: string;
    /** DTO/govde icindeki tenantId — AUTHORITY DEGIL, yalniz tutarlilik iddiasi. */
    payloadTenantId?: string;
  }): Promise<void> {
    const { tenantId, caseId, operation, payloadTenantId } = params;

    // (1) AUTHENTICATED TENANT — yoksa hicbir sey yapilmaz.
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      this.logger.error(`${operation}: dogrulanmis tenant cozumlenemedi (fail-closed)`);
      throw new ForbiddenException({
        code: 'UYAP_TENANT_REQUIRED',
        message: `${operation} yapilamaz: yetki dogrulanamadi`,
      });
    }

    // (2) PAYLOAD TENANT CONSISTENCY — mismatch fail-closed.
    if (
      typeof payloadTenantId === 'string' &&
      payloadTenantId.length > 0 &&
      payloadTenantId !== tenantId
    ) {
      this.logger.error(`${operation}: payload tenantId dogrulanmis tenant ile uyusmuyor (fail-closed)`);
      throw new ForbiddenException({
        code: 'UYAP_TENANT_MISMATCH',
        message: `${operation} yapilamaz: yetki dogrulanamadi`,
      });
    }

    // (3) CASE ID — bos/gecersiz ise asagi akisa gecilmez.
    if (typeof caseId !== 'string' || caseId.length === 0) {
      this.logger.error(`${operation}: caseId cozumlenemedi (fail-closed)`);
      throw new BadRequestException({
        code: 'UYAP_LEGAL_AUTHORITY_DENIED',
        message: `${operation} yapilamaz: yetki dogrulanamadi`,
        details: 'Dosya sahipligi veya gecerli vekalet dogrulanamadi',
      });
    }

    // (4) CASE OWNERSHIP + POA — tek kanonik cozucu.
    const authority = await this.validateCasePoaForUyap(caseId, tenantId);

    if (!authority.isValid) {
      // Ayrinti YALNIZ sunucu logunda; disariya tek tip yanit doner.
      this.logger.error(
        `${operation} engellendi (tenant=${tenantId}, case=${caseId}): ${authority.errors.join('; ')}`,
      );
      throw new BadRequestException({
        code: 'UYAP_LEGAL_AUTHORITY_DENIED',
        message: `${operation} yapilamaz: yetki dogrulanamadi`,
        details: 'Dosya sahipligi veya gecerli vekalet dogrulanamadi',
      });
    }
  }

  /**
   * Güvenlik paketi 01 P1 (DV-198 / GR-8; owner Ek 90 / Ek 91) — UYAP gönderim uçlarında ÇALIŞMA ZAMANI politika kapısı.
   *
   * `assertUyapLegalAuthority` (dosya sahipliği + dosya düzeyi vekalet) KALIR; bu kapı onun ARKASINDAN, her yan etkiden
   * (logRequest / yaşam döngüsü kaydı) ÖNCE ve koşulsuz çalışır. Aktör YALNIZ kimliği doğrulanmış kullanıcıdır
   * (`req.user.id`); istemci gövdesindeki `lawyerId` / `clientId` yetki girdisi DEĞİLDİR. Vekalet kararı politika motorunun
   * aktör eşlemesindedir (POWER_OF_ATTORNEY_MISSING: eşleşen etkin vekaleti olan avukat aktör); personel / avukat olmayan
   * aktör reddedilir. P5 (owner Ek 94 a2 / Ek 95 K1): vekalete EK olarak aktörün dosyaya geçerli avukat ataması aranır
   * (ACTING_LAWYER_NOT_ASSIGNED_TO_CASE; atanmamış aktör, avukatsız dosya ve yalnız yardımcı / stajyer kaydı reddedilir).
   * Kapsam YALNIZ bu yardımcının üç çağıranıdır: UYAP_SEND için kapı `uyapSubmitChannel: 'XML_SUBMIT'` bağlamıyla tetiklenir;
   * sendPaymentOrder ve hazırlık bu bağlamı vermez (main davranışı korunur).
   * Fail-closed: motor yoksa ya da teknik hata verirse işlem engellenir (sendPaymentOrder ile aynı kodlar).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - UyapService.submitDocument() → UYAP_DOCUMENT_SUBMIT (document/submit) ya da UYAP_SEND (xml/submit iç çağrısı; TEK karar)
   * - UyapService.submitCriminalComplaint() → UYAP_LAWSUIT_FILE
   * - UyapService.submitCivilLawsuit() → UYAP_LAWSUIT_FILE
   * </remarks>
   */
  private async assertUyapPolicyAllows(params: {
    tenantId: string;
    caseId: string;
    actionCode: ActionCode;
    actorUserId?: string;
    operation: string;
  }): Promise<void> {
    const { tenantId, caseId, actionCode, actorUserId, operation } = params;

    if (!this.casePolicyEngine) {
      this.logger.error(`${operation} engellendi: Policy engine kullanılamıyor (fail-closed)`);
      throw new BadRequestException({
        code: 'CPE_CHECK_FAILED',
        message: 'UYAP işlemi yapılamaz: Güvenlik kontrolü kullanılamıyor',
        details: 'Policy engine kullanılamıyor, güvenlik nedeniyle işlem engellendi',
      });
    }

    let decision: Awaited<ReturnType<CasePolicyEngine['canPerformAction']>>;
    try {
      decision = await this.casePolicyEngine.canPerformAction(tenantId, caseId, actionCode, {
        tenantId,
        authenticatedUserId: actorUserId,
        evaluatedAt: new Date(),
        // P5 (owner Ek 95 K1): bu yardımcıda UYAP_SEND YALNIZ xml/submit iç çağrısıdır (submitDocument, policyAction =
        // UYAP_SEND). Çağıran bağlamı kapıya bildirilir → dosya ataması UYAP_SEND için yalnız burada aranır.
        ...(actionCode === ActionCode.UYAP_SEND ? { uyapSubmitChannel: 'XML_SUBMIT' as const } : {}),
      });
    } catch (error: any) {
      // Ham hata / PII günlüğe aktarılmaz; yalnız tür adı.
      this.logger.error(`${operation}: CPE kontrolü başarısız (${actionCode}), işlem engelleniyor: ${error?.name ?? 'error'}`);
      throw new BadRequestException({
        code: 'CPE_CHECK_FAILED',
        message: 'UYAP işlemi yapılamaz: Güvenlik kontrolü başarısız',
        details: 'Policy engine kontrolü yapılamadı, güvenlik nedeniyle işlem engellendi',
      });
    }

    if (!decision?.allowed) {
      this.logger.error(`${operation} CPE tarafından engellendi (${actionCode}): ${decision?.reason}`);
      throw new BadRequestException({
        code: 'CPE_GATE_BLOCKED',
        message: `${operation} yapılamaz: ${decision?.reason ?? 'politika kararı olumsuz'}`,
        details: 'Policy engine bu işleme izin vermiyor',
        cpeTraceId: decision?.traceId,
        cpeCode: decision?.code,
        cpeGateCode: decision?.blockedBy?.gateCode ?? null,
      });
    }

    if (decision.warnings && decision.warnings.length > 0) {
      this.logger.warn(`CPE warnings for ${actionCode}:`, decision.warnings);
    }
  }

  /**
   * Güvenlik paketi 01 P5 (owner Ek 102, K2 kararı A) — onaylanan gönderim uçlarında İŞLEM ÖNCESİ SON yetki doğrulaması.
   *
   * Sıra (her onaylanan uçta): [1] belge türü reddi (veri yok) → [2] assertUyapLegalAuthority (dosya sahipliği + dosya düzeyi
   * vekalet) → [3] assertUyapPolicyAllows (politika kararı + karar kaydı) → [4] BU DOĞRULAMA → [5] logRequest + yerel simülasyon.
   * [3] ile [4] arasında kaldırılan vekalet / atama burada yakalanır. Mantık KOPYALANMAZ: kapıların okuduğu olguları üreten
   * `UyapAuthorityFactProvider` aynı bağlamla yeniden çalıştırılır (vekalet: ActingLawyerResolver + UyapSendAuthorityResolver;
   * atama: ActingLawyerResolverService.isAssignedToCase). Yeni karar satırı YAZILMAZ.
   *
   * KALAN PENCERE (bilinçli, kapatılmadı): [4]'ün okumaları ile [5]'in yazımı arasında kilit / işlem YOKTUR; bu aralıkta kaldırılan
   * bir atama veya vekalet görülmez. Bugün [5] yalnız yerel kayıt + simülasyondur (gerçek taşıma kapalı). Bu doğrulama bütün
   * yarışları KAPATMAZ; gerçek taşıma açılmadan önce pencere ayrıca kararlaştırılmalıdır.
   *
   * Hazırlık, ödeme emri test ucu ve haciz bu doğrulamayı ÇAĞIRMAZ (owner Ek 95 K1 / Ek 102).
   *
   * <remarks>
   * Çağrıldığı yerler:
   * - UyapService.submitDocument() → document/submit ve xml/submit iç çağrısı
   * - UyapService.submitCriminalComplaint() / submitCivilLawsuit() → lawsuit/criminal, lawsuit/civil
   * </remarks>
   */
  private async assertSubmitAuthorityStillValid(params: {
    tenantId: string;
    caseId: string;
    actorUserId?: string;
    operation: string;
  }): Promise<void> {
    const { tenantId, caseId, actorUserId, operation } = params;
    const reject = (reason: string): never => {
      // Ham hata / PII günlüğe aktarılmaz; yalnız kapalı ret nedeni.
      this.logger.error(`${operation}: son yetki doğrulaması başarısız (${reason})`);
      throw new BadRequestException({
        code: UYAP_SUBMIT_AUTHORITY_REVALIDATION_FAILED,
        message: `${operation} yapılamaz: yetki son doğrulamada geçerli değil`,
        details: 'İşlem öncesi son kontrolde geçerli vekalet ve dosya avukat ataması birlikte doğrulanamadı',
      });
    };
    if (!this.submitAuthorityFacts) {
      return reject('DOGRULAYICI_YOK');
    }
    const facts = new Map<string, unknown>();
    try {
      await this.submitAuthorityFacts.compute(
        caseId,
        { tenantId, authenticatedUserId: actorUserId, evaluatedAt: new Date() },
        facts as any,
      );
    } catch (error: any) {
      return reject(`HATA:${error?.name ?? 'error'}`);
    }
    const missing = SUBMIT_REVALIDATION_REQUIRED_FACTS.filter((key) => facts.get(key) !== true);
    if (missing.length > 0) {
      return reject(String(facts.get(UYAP_AUTHORITY_FACT_KEYS.failureCode) ?? missing.join(',')));
    }
  }

  /**
   * Takip için tüm müvekkil-avukat kombinasyonlarının vekaletlerini kontrol et
   */
  async validateCasePoaForUyap(caseId: string, tenantId: string): Promise<PoaScopeAssessment & { isValid: boolean; errors: string[] }> {
    // CLIENT-SEC-H1 (S1): case load tenant-scoped (fail-closed). Cross-tenant caseId eşleşmez →
    // caseData null → 'Takip bulunamadı' (varlık ifşası yok).
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        caseClients: { include: { client: true } },
        lawyers: { include: { lawyer: true } },
      },
    });

    if (!caseData) {
      return { ...POA_SCOPE_NOT_EVALUATED, isValid: false, errors: ['Takip bulunamadı'] };
    }

    const errors: string[] = [];

    // Her müvekkil-avukat kombinasyonu için vekalet kontrolü
    for (const clientEntry of caseData.caseClients) {
      for (const lawyerEntry of caseData.lawyers) {
        const result = await this.validatePowerOfAttorney(
          clientEntry.clientId,
          lawyerEntry.lawyerId,
          tenantId,
        );

        if (!result.isValid) {
          errors.push(result.message);
        } else if (result.daysRemaining !== undefined && result.daysRemaining <= 7) {
          // 7 günden az kaldıysa uyarı (ama bloklamaz)
          this.logger.warn(
            `Vekalet uyarısı: ${result.daysRemaining} gün kaldı - Case: ${caseId}`,
          );
        }
      }
    }

    return {
      ...POA_SCOPE_NOT_EVALUATED,
      isValid: errors.length === 0,
      errors,
    };
  }

  /**
   * UYAP'a ödeme emri gönder
   * Şimdilik stub - gerçek implementasyon UYAP API açıldığında yapılacak
   * 
   * CPE Gate Kontrolü: UYAP_SEND aksiyonu için policy-engine onayı gerekir
   */
  // CLIENT-SEC-H2C-P02-R1: `tenantId` trusted execution context (authenticated principal,
  // controller @CurrentUser) — business DTO'nun opsiyonel `request.tenantId` (POA) alanından
  // AYRI ve zorunludur; log ownership yalnız buradan gelir. Business/POA davranışı DEĞİŞMEZ.
  async sendPaymentOrder(
    request: PaymentOrderRequest,
    tenantId: string,
    // P05C-P04: yalnız evidence flag ON iken kullanılır. actorUserId = authenticated req.user.id.
    actorUserId?: string,
    idempotencyToken?: string,
  ): Promise<UyapResponse> {
    let cpeTraceId: string | undefined;
    let cpeDecisionId: string | undefined;

    // CPE Gate kontrolü (HIGH risk aksiyon)
    // TRANSPORT-CONTAIN-01: action-matrix UYAP_SEND=failMode:'CLOSED' ile uzlaştırıldı —
    // CasePolicyEngine yokluğu veya teknik hata artık fail-open DEĞİL, fail-closed'tır
    // (pushHacizRequest zaten bu davranıştaydı; ödeme emri buna eşitlendi).
    if (!this.casePolicyEngine) {
      this.logger.error('UYAP ödeme emri engellendi: Policy engine kullanılamıyor');
      throw new BadRequestException({
        code: 'CPE_CHECK_FAILED',
        message: 'UYAP işlemi yapılamaz: Güvenlik kontrolü kullanılamıyor',
        details: 'Policy engine kullanılamıyor, güvenlik nedeniyle işlem engellendi',
      });
    }

    try {
      // UYAP-CPE-AUTHORITY-FACT-BRIDGE-I01: CPE'ye SERVER-AUTHORITATIVE aktör bağlamı geçilir.
      // `request.lawyerId` (client-controlled) ARTIK authority girdisi DEĞİLDİR — actingLawyerId
      // fact provider tarafından `authenticatedUserId + tenantId` üzerinden server-side çözülür.
      const decision = await this.casePolicyEngine.canPerformAction(
        tenantId,
        request.caseId,
        ActionCode.UYAP_SEND,
        {
          debtorId: request.debtor.identityNo,
          tenantId,
          authenticatedUserId: actorUserId,
          evaluatedAt: new Date(),
        },
      );

      cpeTraceId = decision.traceId;
      cpeDecisionId = decision.decisionId; // P05C-P04: link için CpeDecisionLog.id

      if (!decision.allowed) {
        this.logger.error(`UYAP işlemi CPE tarafından engellendi: ${decision.reason}`);
        throw new BadRequestException({
          code: 'CPE_GATE_BLOCKED',
          message: `UYAP işlemi yapılamaz: ${decision.reason}`,
          details: 'Policy engine bu işleme izin vermiyor',
          cpeTraceId,
          cpeCode: decision.code,
        });
      }

      // Soft warnings varsa logla
      if (decision.warnings && decision.warnings.length > 0) {
        this.logger.warn(`CPE warnings for UYAP_SEND:`, decision.warnings);
      }
    } catch (error: any) {
      if (error.response?.code === 'CPE_GATE_BLOCKED') {
        throw error;
      }
      // TRANSPORT-CONTAIN-01: CPE teknik hatası artık fail-closed (önceden fail-open idi).
      this.logger.error('CPE kontrolü başarısız, ödeme emri engelleniyor:', error);
      throw new BadRequestException({
        code: 'CPE_CHECK_FAILED',
        message: 'UYAP işlemi yapılamaz: Güvenlik kontrolü başarısız',
        details: 'Policy engine kontrolü yapılamadı, güvenlik nedeniyle işlem engellendi',
      });
    }

    // UYAP-CPE-AUTHORITY-FACT-BRIDGE-I01: ESKI KOSULLU VEKALET BLOGU KALDIRILDI.
    //
    // Onceki hali `if (!skipPoaCheck && creditor.id && lawyerId && tenantId)` idi; dort kosuldan
    // biri bile dusunce POA dogrulamasi HIC calismiyordu (fail-open by omission) — ve
    // `test/payment-order` yolu `lawyerId`'yi hic set etmedigi icin blok FIILEN OLU idi.
    // Ayrica client-controlled `request.lawyerId` authority girdisi olarak kullaniliyordu.
    //
    // Vekalet artik TEK ve KOSULSUZ noktada, yukaridaki CPE gate'i icinde degerlendirilir:
    // `POWER_OF_ATTORNEY_MISSING` gate'i -> UyapAuthorityFactProvider -> ActingLawyerResolver +
    // UyapSendAuthorityResolver (MODEL B: acting-lawyer matched POA, tenant-safe, fail-closed).
    // `skipPoaCheck` artik vekalet degerlendirmesini ATLAYAMAZ.

    // P05C-P04: CPE+POA geçti; dispatch/logRequest ÖNCESİNDE flag-gated evidence (fail-closed).
    await this.recordOperationEvidenceIfEnabled({
      action: 'UYAP_SEND',
      tenantId,
      caseId: request.caseId,
      actorUserId,
      idempotencyToken,
      cpeDecisionId,
    });

    const requestId = await this.logRequest('sendPaymentOrder', request, tenantId);

    try {
      // TODO: Gerçek UYAP SOAP çağrısı
      this.logger.log(`[STUB] Ödeme emri gönderiliyor: ${request.caseId}`);

      // Simüle edilmiş başarılı yanıt — TRANSPORT-CONTAIN-01: yerel simülasyon, gerçek gönderim DEĞİL.
      const response: UyapResponse = {
        success: true,
        requestId,
        cpeTraceId,
        data: {
          ...STUB_TRANSPORT_TRUTH,
          stubReference: `EVK-${Date.now()}`,
          message: 'Ödeme emri için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.',
          estimatedDelivery: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        cpeTraceId,
        errorCode: 'UYAP_CONNECTION_ERROR',
        errorMessage: error.message || 'UYAP bağlantı hatası',
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }


  /**
   * Tebligat durumunu sorgula
   * E-Tebligat veya PTT tebligat durumu
   */
  async checkTebligatStatus(tebligatId: string, tenantId: string): Promise<UyapResponse<TebligatStatus>> {
    // CLIENT-SEC-H2C-P02: fail-closed — tenantId authenticated context'ten gelmeli.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    const requestId = await this.logRequest('checkTebligatStatus', { tebligatId }, tenantId);

    try {
      // TODO: Gerçek UYAP SOAP çağrısı
      this.logger.log(`[STUB] Tebligat durumu sorgulanıyor: ${tebligatId}`);

      const response: UyapResponse<TebligatStatus> = {
        success: true,
        requestId,
        data: {
          tebligatId,
          status: 'PENDING',
          // Gerçek implementasyonda UYAP'tan gelecek
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse<TebligatStatus> = {
        success: false,
        requestId,
        errorCode: 'UYAP_QUERY_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * Haciz talebi gönder
   * Banka, araç, taşınmaz veya maaş haczi
   * 
   * CPE Gate Kontrolü: TRIGGER_HACIZ aksiyonu için policy-engine onayı gerekir (HIGH risk)
   */
  // CLIENT-SEC-H2C-P02-R1: `tenantId` trusted execution context (authenticated principal) —
  // business DTO'nun opsiyonel `request.tenantId` (POA + D4e-6 audit) alanından AYRI ve zorunludur;
  // log ownership yalnız buradan gelir. POA/audit davranışı request.tenantId'yi kullanmaya devam eder.
  async pushHacizRequest(
    request: HacizRequest,
    tenantId: string,
    // P05C-P04: yalnız evidence flag ON iken kullanılır. actorUserId = authenticated req.user.id.
    actorUserId?: string,
    idempotencyToken?: string,
  ): Promise<UyapResponse> {
    let cpeTraceId: string | undefined;
    let cpeDecisionId: string | undefined; // P05C-P04: link için CpeDecisionLog.id
    let cpeWarnings: any[] = []; // PR-D4e-6: CPE soft warnings audit metadata'sına eklenecek

    // DEBTOR-UYAP-HACIZ-TENANT-GUARD-P1-I02: tenant + dosya sahipligi + vekalet, HER
    // YAN ETKIDEN ONCE ve KOSULSUZ. CPE'den de once calisir: yetkisiz bir istek artik
    // CPE karar kaydi dahi uretmez.
    await this.assertUyapLegalAuthority({
      tenantId,
      caseId: request.caseId,
      operation: 'Haciz talebi',
      payloadTenantId: request.tenantId,
    });

    // I15-D1: actor-specific authority — acting-lawyer resolution + case-assignment +
    // own-POA'nın TRIGGER_HACIZ'ı kapsaması + explicit PermissionGrant. Yukarıdaki
    // assertUyapLegalAuthority yalnız case-seviyesi bir ön-koşuldur (KİM sorduğuna
    // bakmaz); bu KOŞULSUZDUR ve `actorUserId` request body/DTO'dan DEĞİL, authenticated
    // principal'dan (controller @CurrentUser → req.user.id) gelir.
    if (!this.triggerHacizAuthorization) {
      this.logger.error('Haciz talebi: TriggerHacizAuthorizationService enjekte edilmemiş (fail-closed)');
      throw new ForbiddenException({
        code: 'TRIGGER_HACIZ_AUTHORIZATION_UNAVAILABLE',
        message: 'Haciz talebi yapılamaz: yetki doğrulanamadı',
      });
    }
    // I15-D1-R1: zincir artık CaseDebtor target-binding ile başlar (tenant+case+lifecycle
    // canonical doğrulama), ardından acting-lawyer/case-assignment/POA/PermissionGrant.
    // Dönen `debtorId` — CLIENT-SUPPLIED DEĞİL, canonical CaseDebtor kaydından — CPE'ye
    // aşağıda geçirilir (body.debtorId'ye ASLA güvenilmez, caseDebtorId ile debtorId
    // aynı kimlik SAYILMAZ).
    const { debtorId: canonicalDebtorId } = await this.triggerHacizAuthorization.assertAuthorized({
      tenantId,
      authenticatedUserId: actorUserId ?? '',
      caseId: request.caseId,
      caseDebtorId: request.caseDebtorId,
    });

    // CPE Gate kontrolü (HIGH risk aksiyon)
    if (this.casePolicyEngine) {
      try {
        const decision = await this.casePolicyEngine.canPerformAction(
          tenantId,
          request.caseId,
          ActionCode.TRIGGER_HACIZ,
          {
            assetId: request.targetDetails?.assetId,
            // I15-D1-R1: canonical CaseDebtor kaydından türetilmiş debtorId — asla
            // client-supplied body.debtorId veya caseDebtorId ile karıştırılmaz.
            debtorId: canonicalDebtorId,
            // Önceden client-controlled `request.lawyerId` idi (authority DEĞİL, yalnız
            // audit context) — I15-D1-R1 ile authenticated actor'a düzeltildi.
            userId: actorUserId,
          },
        );

        cpeTraceId = decision.traceId;
        cpeDecisionId = decision.decisionId; // P05C-P04: link için CpeDecisionLog.id

        if (!decision.allowed) {
          this.logger.error(`Haciz işlemi CPE tarafından engellendi: ${decision.reason}`);
          throw new BadRequestException({
            code: 'CPE_GATE_BLOCKED',
            message: `Haciz talebi yapılamaz: ${decision.reason}`,
            details: 'Policy engine bu işleme izin vermiyor',
            cpeTraceId,
            cpeCode: decision.code,
          });
        }

        // Soft warnings varsa logla + audit metadata'sı için sakla (D4e-6)
        if (decision.warnings && decision.warnings.length > 0) {
          this.logger.warn(`CPE warnings for TRIGGER_HACIZ:`, decision.warnings);
          cpeWarnings = decision.warnings;
        }
      } catch (error: any) {
        if (error.response?.code === 'CPE_GATE_BLOCKED') {
          throw error;
        }
        // CPE hatası durumunda fail-closed (haciz yüksek riskli)
        this.logger.error('CPE kontrolü başarısız, haciz engelleniyor:', error);
        throw new BadRequestException({
          code: 'CPE_CHECK_FAILED',
          message: 'Haciz talebi yapılamaz: Güvenlik kontrolü başarısız',
          details: 'Policy engine kontrolü yapılamadı, güvenlik nedeniyle işlem engellendi',
        });
      }
    }

    // DEBTOR-UYAP-HACIZ-TENANT-GUARD-P1-I02: kosullu vekalet blogu KALDIRILDI.
    // Onceki hali `if (!skipPoaCheck && clientId && lawyerId && request.tenantId)` idi;
    // dort kosuldan biri bile dususe POA HIC calismiyordu (fail-open by omission) ve
    // authority olarak istemci kontrolundeki `request.tenantId` kullaniliyordu.
    // Vekalet artik yukaridaki `assertUyapLegalAuthority` icinde, dogrulanmis tenant ile
    // ve KOSULSUZ degerlendirilir.

    // P05C-P04: CPE+POA geçti; dispatch/logRequest ÖNCESİNDE flag-gated evidence (fail-closed).
    await this.recordOperationEvidenceIfEnabled({
      action: 'TRIGGER_HACIZ',
      tenantId,
      caseId: request.caseId,
      actorUserId,
      idempotencyToken,
      cpeDecisionId,
    });

    const requestId = await this.logRequest('pushHacizRequest', request, tenantId);

    // PR-D4e-6: KARAR-ANI risk snapshot audit (best-effort, BLOK YOK — audit hatası haczi kesmez).
    await this.auditHacizDecision(request, requestId, cpeTraceId, cpeWarnings);

    // I15-D1-R1: immediately-pre-effect freshness-safe revalidation. Authorization anı ile
    // buradaki (yerel stub'a ulaşma) an arasında CaseDebtor pasifleştirilmiş olabilir (TOCTOU) —
    // aynı kanonik guard BAĞIMSIZ ikinci bir okuma ile burada TEKRAR çağrılır (yeni transaction
    // mimarisi icat edilmez; mevcut senkron guard çağrısı tekrar kullanılır).
    await this.triggerHacizAuthorization.revalidateCaseDebtorFreshness(
      tenantId,
      request.caseId,
      request.caseDebtorId,
    );

    try {
      // TODO: Gerçek UYAP SOAP çağrısı
      this.logger.log(`[STUB] Haciz talebi gönderiliyor: ${request.caseId} - ${request.targetType}`);

      // TRANSPORT-CONTAIN-01: yerel simülasyon, gerçek gönderim DEĞİL.
      const response: UyapResponse = {
        success: true,
        requestId,
        cpeTraceId,
        data: {
          ...STUB_TRANSPORT_TRUTH,
          stubReference: `HCZ-${Date.now()}`,
          message: `${request.targetType} haczi için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.`,
          targetType: request.targetType,
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_HACIZ_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * E-imza doğrulama
   * Kullanıcının e-imza sertifikasını doğrula
   */
  async verifyUserEsignature(userId: string, certificateData: string): Promise<UyapResponse<boolean>> {
    const requestId = await this.logRequest('verifyUserEsignature', { userId, hasCertificate: !!certificateData });

    try {
      // TODO: Gerçek e-imza doğrulama
      this.logger.log(`[STUB] E-imza doğrulanıyor: ${userId}`);

      const response: UyapResponse<boolean> = {
        success: true,
        requestId,
        data: true, // Stub: her zaman geçerli
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse<boolean> = {
        success: false,
        requestId,
        errorCode: 'ESIGN_VERIFY_ERROR',
        errorMessage: error.message,
        data: false,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * Dosya bilgilerini UYAP'tan çek
   */
  async fetchCaseFromUyap(uyapDosyaId: string): Promise<UyapResponse> {
    const requestId = await this.logRequest('fetchCaseFromUyap', { uyapDosyaId });

    try {
      this.logger.log(`[STUB] UYAP'tan dosya çekiliyor: ${uyapDosyaId}`);

      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          message: 'UYAP dosya sorgusu henüz aktif değil (STUB)',
          uyapDosyaId,
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_FETCH_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * UYAP'a dosya/evrak gönder
   * Takip talebi, dilekçe vb. evrakları UYAP'a yükler
   */
  // CLIENT-SEC-H2C-P02-R1: `tenantId` trusted execution context — DTO'nun opsiyonel `request.tenantId`
  // (POA) alanından AYRI ve zorunlu; log ownership yalnız buradan gelir.
  /**
   * <remarks>
   * Çağrıldığı yerler:
   * - UyapController.submitDocument() → POST /uyap/document/submit (policyAction = UYAP_DOCUMENT_SUBMIT, varsayılan)
   * - UyapController.submitXmlToUyap() → POST /uyap/xml/submit/:caseId (policyAction = UYAP_SEND; owner Ek 91 B2-a)
   * </remarks>
   */
  async submitDocument(request: {
    caseId: string;
    documentType: 'TAKIP_TALEBI' | 'DILEKCE' | 'BEYAN' | 'ITIRAZ' | 'HACIZ_TALEBI' | 'DIGER';
    documentContent: string; // Base64 encoded PDF
    documentName: string;
    clientId?: string;
    lawyerId?: string;
    tenantId?: string;
    // I06: `skipPoaCheck` KALDIRILDI — okunmuyordu; bypass sözleşmesi YOKTUR.
  }, tenantId: string,
  // Güvenlik paketi 01 P1: aktör = kimliği doğrulanmış kullanıcı (controller req.user.id); gövdeden ALINMAZ.
  actorUserId?: string,
  // Kapalı küme: UYAP_DOCUMENT_SUBMIT (varsayılan) | UYAP_SEND (yalnız xml/submit). Atlama seçeneği YOKTUR: her çağrıda TEK karar.
  policyAction: UyapDocumentPolicyAction = ActionCode.UYAP_DOCUMENT_SUBMIT,
  ): Promise<UyapResponse> {
    // Güvenlik paketi 01 P1 (owner Ek 91 B3-iii): haciz talebi bu uçtan gönderilemez (veri erişiminden ÖNCE, yan etkisiz).
    if (request?.documentType === 'HACIZ_TALEBI') {
      throw new BadRequestException({
        code: UYAP_HACIZ_TALEBI_ENDPOINT_REQUIRED,
        message: 'Haciz talebi yalnız /uyap/haciz ucundan gönderilebilir.',
        details: 'Evrak gönderim ucu haciz talebi kabul etmez; haciz için borçlu hedefi ve aktöre özel yetki zinciri gereklidir.',
      });
    }
    // Güvenlik paketi 01 P5 (owner Ek 94, karar b2): takip talebi evrak ucundan (UYAP_DOCUMENT_SUBMIT) gönderilemez —
    // veri erişiminden ve karar kaydından ÖNCE, yan etkisiz. xml/submit'in iç çağrısı (policyAction = UYAP_SEND) ETKİLENMEZ.
    if (request?.documentType === 'TAKIP_TALEBI' && policyAction === ActionCode.UYAP_DOCUMENT_SUBMIT) {
      throw new BadRequestException({
        code: UYAP_TAKIP_TALEBI_XML_SUBMIT_REQUIRED,
        message: 'Takip talebi yalnız XML gönderim yolundan (xml/submit) gönderilebilir.',
        details: 'Evrak gönderim ucu takip talebi kabul etmez; takip talebi dosyanın aşama koşuluyla birlikte xml/submit yolundan gönderilir.',
      });
    }
    if (!UYAP_DOCUMENT_POLICY_ACTIONS.has(policyAction)) {
      // Kapalı küme dışı eylem (yalnız tip zorlaması / hata ile ulaşılabilir) → fail-closed.
      throw new BadRequestException({
        code: 'CPE_CHECK_FAILED',
        message: 'UYAP işlemi yapılamaz: Güvenlik kontrolü başarısız',
        details: 'Evrak gönderimi için tanımsız politika eylemi',
      });
    }

    // DEBTOR-UYAP-HACIZ-TENANT-GUARD-P1-I02 — SIBLING PATH, AYNI KOK NEDEN.
    // `submitDocument` de UYAP'a hukuki sonuc doguran evrak (takip talebi, dilekce, itiraz)
    // gonderir ve ayni fail-open desenini tasiyordu: dosya sahipligi HIC
    // dogrulanmiyordu (DEBTOR-IDOR-03) ve vekalet kosullu/istemci-tenant'li idi
    // (DEBTOR-IDOR-04). Uc hedef operasyonla ayni kapidan gecirilir.
    await this.assertUyapLegalAuthority({
      tenantId,
      caseId: request.caseId,
      operation: 'Evrak gonderimi',
      payloadTenantId: request.tenantId,
    });

    // Güvenlik paketi 01 P1: politika motoru kapısı (yan etkiden ÖNCE; aktör sunucudan).
    await this.assertUyapPolicyAllows({
      tenantId,
      caseId: request.caseId,
      actionCode: policyAction,
      actorUserId,
      operation: 'Evrak gönderimi',
    });

    // P5 (owner Ek 102, K2 kararı A): işlem ÖNCESİ son yetki doğrulaması (vekalet + geçerli avukat ataması).
    await this.assertSubmitAuthorityStillValid({ tenantId, caseId: request.caseId, actorUserId, operation: 'Evrak gönderimi' });

    const requestId = await this.logRequest('submitDocument', {
      caseId: request.caseId,
      documentType: request.documentType,
      documentName: request.documentName,
      hasContent: !!request.documentContent,
    }, tenantId);

    try {
      this.logger.log(`[STUB] UYAP'a evrak gönderiliyor: ${request.documentType} - ${request.documentName}`);

      // TRANSPORT-CONTAIN-01: yerel simülasyon, gerçek gönderim DEĞİL.
      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          ...STUB_TRANSPORT_TRUTH,
          stubReference: `DOC-${Date.now()}`,
          message: 'Evrak için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.',
          documentType: request.documentType,
          documentName: request.documentName,
          submittedAt: new Date(),
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_DOCUMENT_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * Takip durumunu UYAP'tan sorgula
   */
  // CLIENT-SEC-H2B: tenantId zorunlu parametre (CLIENT-SEC-H1 S1'in aynı dosyadaki
  // validatePowerOfAttorney/validateCasePoaForUyap deseniyle birebir). Cross-tenant ve
  // nonexistent case AYNI sonucu (localStatus:'UNKNOWN') üretir — varlık ifşası yok.
  async queryCaseStatus(caseId: string, tenantId: string, uyapDosyaId?: string): Promise<UyapResponse> {
    const requestId = await this.logRequest('queryCaseStatus', { caseId, uyapDosyaId }, tenantId);

    try {
      this.logger.log(`[STUB] UYAP takip durumu sorgulanıyor: ${caseId}`);

      // Veritabanından case bilgilerini al (tenant-scoped)
      const caseData = await this.prisma.case.findFirst({
        where: { id: caseId, tenantId },
        select: {
          id: true,
          fileNumber: true,
          status: true,
          uyapDosyaId: true,
          uyapBirimKodu: true,
        },
      });

      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          caseId,
          localStatus: caseData?.status || 'UNKNOWN',
          uyapDosyaId: caseData?.uyapDosyaId || uyapDosyaId,
          uyapStatus: 'PENDING', // UYAP'tan gelecek
          lastSync: new Date(),
          message: 'UYAP durum sorgusu henüz aktif değil (STUB)',
          // Gerçek implementasyonda UYAP'tan gelecek alanlar:
          // uyapStatus: 'ACIK' | 'KAPALI' | 'ARSIV' | 'BEKLEMEDE'
          // lastAction: string
          // pendingActions: string[]
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_STATUS_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * UYAP'tan borçlu mal varlığı sorgula
   */
  async queryDebtorAssets(debtorIdentityNo: string, caseId: string, tenantId: string): Promise<UyapResponse> {
    // CLIENT-SEC-H2C-P02: fail-closed — tenantId authenticated context'ten gelmeli.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    // UYAP-EVIDENCE-PII-PERSISTENCE-P01 (UYAP-CONST-007 / UYAP-BC-DEBTOR-001): ham debtorIdentityNo
    // durable UyapRequestLog.requestData'ya YAZILMAZ; yalnız non-sensitive envelope tutulur
    // (caseId + identityProvided). Gerçek sorgu girdisi (debtorIdentityNo) aşağıda kullanılmaya
    // devam eder; masked stdout log ve caller'a dönen response DEĞİŞMEZ.
    const requestId = await this.logRequest(
      'queryDebtorAssets',
      { caseId, identityProvided: Boolean(debtorIdentityNo) },
      tenantId,
    );

    try {
      this.logger.log(`[STUB] Borçlu mal varlığı sorgulanıyor: ${maskIdentity(debtorIdentityNo)}`);

      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          debtorIdentityNo,
          queryDate: new Date(),
          assets: {
            bankAccounts: [], // Banka hesapları
            vehicles: [], // Araçlar
            properties: [], // Taşınmazlar
            companies: [], // Şirket ortaklıkları
          },
          message: 'Mal varlığı sorgusu henüz aktif değil (STUB)',
        },
      };

      // Durable responseData ham debtorIdentityNo taşımamalı: caller'a dönen `response` DEĞİŞMEZ,
      // yalnız log kopyası sanitize edilir (public/runtime response ile durable-log kopyası ayrılır).
      const safeData = { ...(response.data as Record<string, unknown>) };
      delete safeData.debtorIdentityNo;
      const responseForLog: UyapResponse = { ...response, data: safeData };
      await this.logResponse(requestId, responseForLog);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_ASSET_QUERY_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * UYAP istek geçmişini getir
   */
  async getRequestHistory(caseId?: string, limit = 50): Promise<any[]> {
    const where = caseId
      ? { requestData: { path: ['caseId'], equals: caseId } }
      : {};

    return this.prisma.uyapRequestLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        requestType: true,
        status: true,
        evkNo: true,
        createdAt: true,
        responseAt: true,
        errorMessage: true,
      },
    });
  }

  /**
   * MTS (Merkezi Takip Sistemi) sorgusu
   */
  async checkMtsStatus(mtsReferenceNo: string, tenantId: string): Promise<UyapResponse> {
    // CLIENT-SEC-H2C-P02: fail-closed — tenantId authenticated context'ten gelmeli.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    const requestId = await this.logRequest('checkMtsStatus', { mtsReferenceNo }, tenantId);

    try {
      this.logger.log(`[STUB] MTS durumu sorgulanıyor: ${mtsReferenceNo}`);

      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          mtsReferenceNo,
          status: 'PENDING', // PENDING, PAID, RETURNED
          message: 'MTS sorgusu henüz aktif değil (STUB)',
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'MTS_QUERY_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }


  // ==================== LOGGING HELPERS ====================

  /**
   * İstek logla ve requestId döndür
   */
  // CLIENT-SEC-H2C-P02: tenantId opsiyonel — bazı requestType'lar (case-bağımsız dış-referans
  // sorguları) için güvenilir tenant kaynağı olmayabilir (bkz. çağıranlar); bu satırlarda NULL
  // kalması bilinçlidir, sentinel/sahte tenant ÜRETİLMEZ. Mevcut satırlar/update yolu etkilenmez.
  private async logRequest(requestType: string, requestData: any, tenantId?: string): Promise<string> {
    const log = await this.prisma.uyapRequestLog.create({
      data: {
        requestType,
        requestData,
        // PR-D4e-6/D6-Q5: transport log'unda caseId boş kalıyordu; requestData'dan set et.
        caseId: requestData?.caseId ?? null,
        tenantId: tenantId ?? null,
        status: 'PENDING',
      },
    });

    this.logger.debug(`UYAP Request logged: ${log.id} - ${requestType}`);
    return log.id;
  }

  /**
   * PR-D4e-6: Haciz talebi gönderim anında BACKEND'in hesapladığı saha istihbaratı riskini
   * AuditLog'a değiştirilemez snapshot olarak yazar (karar-anı izi). Bu CANLI skor persist'i
   * DEĞİL; nokta-anı audit olayıdır. BLOK YOK + BEST-EFFORT: hesap/yazım hatası haczi KESMEZ.
   * Risk client snapshot'ından DEĞİL, submission anında YENİDEN hesaplanır (tamper-proof).
   * Aktör userId; yoksa sistem/otomasyon (retry yolu kullanıcısız). tenantId yoksa atlanır.
   * <remarks>
   * Çağrıldığı yerler:
   * - UyapService.pushHacizRequest() → haciz gönderiminden hemen sonra (logRequest ardından)
   * </remarks>
   */
  private async auditHacizDecision(
    request: HacizRequest,
    requestId: string,
    cpeTraceId: string | undefined,
    cpeWarnings: any[],
  ): Promise<void> {
    try {
      if (!request.tenantId) {
        this.logger.warn('[D4e-6] Haciz audit atlandı: tenantId yok');
        return;
      }

      // Submission anında backend-otoriter risk (client snapshot'a güvenme).
      const risk = await this.validationGate.checkPreHacizIntelligence(request.tenantId, request.caseId);

      await this.prisma.auditLog.create({
        data: {
          tenantId: request.tenantId,
          action: 'HACIZ_REQUEST_SUBMITTED',
          entityType: 'CASE',
          entityId: request.caseId,
          userId: request.userId ?? null,
          userName: request.userId ? null : 'SYSTEM',
          // TRANSPORT-CONTAIN-01: yerel simülasyon; gerçek UYAP gönderimi/provider kabulü/hukuki
          // sonuç iddia edilmez ("gönderildi" → "yerel simülasyon oluşturuldu").
          description: `Haciz talebi için yerel simülasyon oluşturuldu (${request.targetType}); gerçek UYAP gönderimi yapılmadı. Karar-anı risk: ${risk.overallLevel}.`,
          metadata: {
            targetType: request.targetType,
            amount: request.amount,
            uyapRequestId: requestId,
            cpeTraceId: cpeTraceId ?? null,
            overallLevel: risk.overallLevel,
            debtors: risk.debtors.map((d) => ({
              debtorId: d.debtorId,
              name: d.name,
              level: d.level,
              reasonIds: d.reasons.map((r) => r.id),
            })),
            cpeWarnings,
            ...STUB_TRANSPORT_TRUTH,
          },
        },
      });
    } catch (error: any) {
      // BEST-EFFORT: audit hatası haciz talebini ASLA başarısız yapmaz.
      this.logger.error(`[D4e-6] Haciz karar-anı audit yazılamadı (haciz etkilenmez): ${error?.message}`);
    }
  }

  /**
   * Yanıtı logla
   */
  private async logResponse(
    requestId: string,
    response: UyapResponse,
    errorMessage?: string,
  ): Promise<void> {
    const updated = await this.prisma.uyapRequestLog.update({
      where: { id: requestId },
      data: {
        responseData: response as any,
        responseAt: new Date(),
        status: response.success ? 'SUCCESS' : 'FAILED',
        errorMessage,
        evkNo: response.evkNo,
      },
    });

    this.logger.debug(`UYAP Response logged: ${requestId} - ${response.success ? 'SUCCESS' : 'FAILED'}`);

    // PR-3: TÜM UYAP operasyon başarısızlıkları bu ortak yoldan geçer → ErrorLog (source=UYAP).
    // report() fire-and-forget + swallow + PII-redacted; ham UYAP payload/taraf verisi/TCKN YAZILMAZ.
    if (!response.success) {
      void this.errorReporter.report({
        source: 'UYAP',
        operation: `uyap.${updated.requestType ?? 'request'}`,
        error: {
          name: response.errorCode ?? 'UyapError',
          message: errorMessage ?? response.errorMessage ?? 'UYAP işlemi başarısız',
        },
        metadata: { safeErrorCode: response.errorCode, retryCount: updated.retryCount },
      });
    }
  }

  /**
   * Başarısız istekleri yeniden dene — KALDIRILDI.
   *
   * UYAP-EVIDENCE-RUNTIME-INTEGRITY-R02 (owner §7 "retry owner: SINGLE"):
   *
   * Bu metot UYAP-RETRY-CONTAIN-01 ile zaten erişilemez hâldeydi (controller
   * fail-closed, başka çağıran yok). Gövdesi ise şunları yapıyordu ve yeniden
   * açılması hâlinde bunlar geri gelirdi:
   *
   *  - `UyapRequestLog.status/retryCount` üzerinde `UyapAttempt` lineage'ından
   *    BAĞIMSIZ ikinci bir retry state machine yürütmek (duplicate retry ownership),
   *  - `UyapAttempt.providerState`/`legalEffectState` terminal durumlarını HİÇ
   *    sormadan re-dispatch etmek (terminal success/failure koruması yok),
   *  - `actorUserId` ve `Idempotency-Key` OLMADAN `sendPaymentOrder`/
   *    `pushHacizRequest` çağırmak — bu, evidence yazımı için zorunlu bağlamın
   *    yokluğu demektir; ayrıca `authenticatedUserId` boş geçtiği için MODEL B
   *    authority zinciri (I01→I04) zaten fail-closed reddedecekti,
   *  - state'i `RETRY`'a alıp dispatch başarısız olduğunda satırı GERİ ALMAMAK
   *    (tüketicisi olmayan tek yönlü durum).
   *
   * Canonical retry sahibi `UyapAttempt`'tir. Gerçek retry sözleşmesi (attempt
   * lineage üzerinden eligibility + POA/CPE yeniden değerlendirme + tenant-scoped
   * dispatch + idempotency) ayrı bir retry-contract birimine aittir ve ayrı owner
   * kararı gerektirir. Ölü ama tehlikeli gövde repository'de bırakılmaz.
   */
  async retryFailedRequests(): Promise<never> {
    throw new BadRequestException({
      code: 'UYAP_RETRY_CONTRACT_MISSING',
      message: 'UYAP yeniden deneme işlemi kullanılamıyor.',
      details:
        'Retry sahipliği UyapAttempt lineage\'ındadır; UyapRequestLog üzerinden ' +
        'bağımsız retry state yürütülmez (UYAP-EVIDENCE-RUNTIME-INTEGRITY-R02).',
    });
  }

  /**
   * UYAP bağlantı durumunu kontrol et
   */
  async checkConnection(): Promise<boolean> {
    // TODO: Gerçek UYAP health check
    this.logger.log('[STUB] UYAP bağlantı kontrolü');
    return true;
  }

  /**
   * İstatistikleri getir
   */
  // SEC-XTEN-UYAP-STATS-01: tenantId zorunlu, authenticated principal'dan gelir (DTO/query/header
  // DEĞİL). Eksik/boş/whitespace tenantId → fail-closed sıfır sonuç, Prisma'ya HİÇ ulaşılmaz;
  // undefined tenant filtresinin Prisma tarafından sessizce yoksayılmasına güvenilmez. Tenant-scoped
  // eşitlik filtresi legacy tenantId=NULL kayıtları doğal olarak dışlar (SQL NULL eşitlik semantiği).
  // K-EK-09: dosya görünüm kapsamı açıkken yalnız aktörün gördüğü dosyaların istekleri sayılır; dosyaya bağlanamayan istek
  // (caseId boş) yalnız büro geneli izinle sayılır. Bayrak kapalı → ek sorgu yok, bugünkü büro sayımı.
  async getStats(tenantId: string, actorUserId?: string): Promise<{
    total: number;
    pending: number;
    success: number;
    failed: number;
  }> {
    if (!tenantId || !tenantId.trim()) {
      return { total: 0, pending: 0, success: 0, failed: 0 };
    }

    const visible = await requireCaseViewScope(this.caseViewScope)?.visibleCaseIds(tenantId, actorUserId, await this.requestLogCaseIds(tenantId));
    const where = { tenantId, ...(visible ? { caseId: { in: [...visible] } } : {}) };
    const [total, pending, success, failed] = await Promise.all([
      this.prisma.uyapRequestLog.count({ where }),
      this.prisma.uyapRequestLog.count({ where: { ...where, status: 'PENDING' } }),
      this.prisma.uyapRequestLog.count({ where: { ...where, status: 'SUCCESS' } }),
      this.prisma.uyapRequestLog.count({ where: { ...where, status: 'FAILED' } }),
    ]);

    return { total, pending, success, failed };
  }

  /** Büronun UYAP istek kayıtlarında geçen dosya kimlikleri (kapsam süzgecinin girdisi). */
  private async requestLogCaseIds(tenantId: string): Promise<Array<string | null>> {
    const rows = await this.prisma.uyapRequestLog.findMany({ where: { tenantId, caseId: { not: null } }, distinct: ['caseId'], select: { caseId: true } });
    return rows.map((row) => row.caseId);
  }

  // ==================== DAVA AÇMA (İLGİLİ DAVALAR) ====================

  /**
   * UYAP'a ceza davası (şikayet) gönder
   * Karşılıksız çek, dolandırıcılık vb. ceza davaları için
   */
  async submitCriminalComplaint(request: {
    caseId: string;
    lawsuitType: 'KARSILIKSIZ_CEK' | 'DOLANDIRICILIK' | 'GUVENI_KOTUYE_KULLANMA' | 'RESMI_BELGEDE_SAHTECILIK';
    uyapDavaTuru: string;
    courtType: string;
    documentContent: string; // Base64 encoded PDF/DOCX
    documentName: string;
    complainant: {
      name: string;
      identityNo?: string;
      address?: string;
    };
    suspect: {
      name: string;
      identityNo?: string;
      address?: string;
    };
    instrumentInfo?: {
      type: 'CEK' | 'SENET';
      serialNo: string;
      amount: number;
      currency: string;
      presentationDate?: string;
      dishonorDate?: string;
    };
    clientId?: string;
    lawyerId?: string;
    tenantId?: string;
    // I06: `skipPoaCheck` KALDIRILDI — okunmuyordu; bypass sözleşmesi YOKTUR.
  }, tenantId: string,
  // Güvenlik paketi 01 P1: aktör = kimliği doğrulanmış kullanıcı (controller req.user.id); gövdeden ALINMAZ.
  actorUserId?: string,
  ): Promise<UyapResponse> {
    // DEBTOR-UYAP-HACIZ-TENANT-GUARD-P1-I02 (DEBTOR-IDOR-03): bu yolda ONCEDEN HICBIR
    // dosya sahipligi kontrolu YOKTU — `caseId` dogrudan istemci govdesinden geliyor ve
    // dogrulanmadan ceza sikayeti gonderimine gidiyordu. Vekalet de kosullu/fail-open idi
    // (DEBTOR-IDOR-04). Artik her yan etkiden ONCE, kosulsuz ve tek kapidan gecer.
    await this.assertUyapLegalAuthority({
      tenantId,
      caseId: request.caseId,
      operation: 'Sikayet dilekcesi gonderimi',
      payloadTenantId: request.tenantId,
    });

    // Güvenlik paketi 01 P1: politika motoru kapısı (UYAP_LAWSUIT_FILE; yan etkiden ÖNCE; aktör sunucudan).
    await this.assertUyapPolicyAllows({
      tenantId,
      caseId: request.caseId,
      actionCode: ActionCode.UYAP_LAWSUIT_FILE,
      actorUserId,
      operation: 'Şikayet dilekçesi gönderimi',
    });

    // P5 (owner Ek 102, K2 kararı A): işlem ÖNCESİ son yetki doğrulaması (vekalet + geçerli avukat ataması).
    await this.assertSubmitAuthorityStillValid({ tenantId, caseId: request.caseId, actorUserId, operation: 'Şikayet dilekçesi gönderimi' });

    // CLIENT-SEC-H2C-P02-R1: log ownership trusted `tenantId` param'ından (DTO'dan DEĞİL).
    const requestId = await this.logRequest('submitCriminalComplaint', {
      caseId: request.caseId,
      lawsuitType: request.lawsuitType,
      uyapDavaTuru: request.uyapDavaTuru,
      courtType: request.courtType,
      documentName: request.documentName,
      complainant: request.complainant.name,
      suspect: request.suspect.name,
      hasInstrument: !!request.instrumentInfo,
    }, tenantId);

    try {
      this.logger.log(`[STUB] UYAP'a ceza davası gönderiliyor: ${request.lawsuitType} - ${request.documentName}`);

      // UYAP dava türü kodunu belirle
      const uyapCodes: Record<string, string> = {
        'KARSILIKSIZ_CEK': 'CEZA_KARSILIKSIZ_CEK',
        'DOLANDIRICILIK': 'CEZA_DOLANDIRICILIK',
        'GUVENI_KOTUYE_KULLANMA': 'CEZA_GUVENI_KOTUYE_KULLANMA',
        'RESMI_BELGEDE_SAHTECILIK': 'CEZA_SAHTECILIK',
      };

      // TRANSPORT-CONTAIN-01: yerel simülasyon, gerçek gönderim DEĞİL.
      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          ...STUB_TRANSPORT_TRUTH,
          stubReference: `CEZA-${Date.now()}`,
          message: 'Ceza davası şikayeti için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.',
          lawsuitType: request.lawsuitType,
          uyapDavaTuru: uyapCodes[request.lawsuitType] || request.uyapDavaTuru,
          courtType: request.courtType,
          documentName: request.documentName,
          submittedAt: new Date(),
          estimatedProcessing: '3-5 iş günü',
          // Gerçek implementasyonda UYAP'tan gelecek:
          // uyapDosyaNo: string
          // mahkemeEsasNo: string
          // durusmatarihi: Date
        },
      };

      // Case'e ilgili dava kaydı ekle (opsiyonel)
      try {
        await this.prisma.caseLifecycle.create({
          data: {
            caseId: request.caseId,
            stage: 'ENFORCEMENT',
            action: 'CRIMINAL_COMPLAINT_SUBMITTED',
            // TRANSPORT-CONTAIN-01: "gönderildi" (koşulsuz) → "yerel simülasyon oluşturuldu".
            description: `${request.lawsuitType} şikayeti için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.`,
            metadata: {
              lawsuitType: request.lawsuitType,
              stubReference: response.data?.stubReference ?? null,
              courtType: request.courtType,
              ...STUB_TRANSPORT_TRUTH,
            },
          },
        });
      } catch (e) {
        this.logger.warn('Lifecycle event kaydedilemedi:', e);
      }

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_CRIMINAL_COMPLAINT_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * UYAP'a hukuk davası gönder
   * İtirazın iptali, tasarrufun iptali vb. hukuk davaları için
   */
  async submitCivilLawsuit(request: {
    caseId: string;
    lawsuitType: 'ITIRAZIN_IPTALI' | 'ITIRAZIN_KALDIRILMASI' | 'TASARRUFUN_IPTALI' | 'MENFI_TESPIT' | 'ISTIRDAT';
    uyapDavaTuru: string;
    courtType: string;
    documentContent: string;
    documentName: string;
    plaintiff: {
      name: string;
      identityNo?: string;
      address?: string;
    };
    defendant: {
      name: string;
      identityNo?: string;
      address?: string;
    };
    claimAmount?: number;
    currency?: string;
    relatedExecutionFile?: string;
    clientId?: string;
    lawyerId?: string;
    tenantId?: string;
    // I06: `skipPoaCheck` KALDIRILDI — okunmuyordu; bypass sözleşmesi YOKTUR.
  }, tenantId: string,
  // Güvenlik paketi 01 P1: aktör = kimliği doğrulanmış kullanıcı (controller req.user.id); gövdeden ALINMAZ.
  actorUserId?: string,
  ): Promise<UyapResponse> {
    // DEBTOR-UYAP-HACIZ-TENANT-GUARD-P1-I02 (DEBTOR-IDOR-03): bu yolda ONCEDEN HICBIR
    // dosya sahipligi kontrolu YOKTU — `caseId` dogrudan istemci govdesinden geliyor ve
    // dogrulanmadan hukuk davasi gonderimine gidiyordu. Vekalet de kosullu/fail-open idi
    // (DEBTOR-IDOR-04). Artik her yan etkiden ONCE, kosulsuz ve tek kapidan gecer.
    await this.assertUyapLegalAuthority({
      tenantId,
      caseId: request.caseId,
      operation: 'Dava dilekcesi gonderimi',
      payloadTenantId: request.tenantId,
    });

    // Güvenlik paketi 01 P1: politika motoru kapısı (UYAP_LAWSUIT_FILE; yan etkiden ÖNCE; aktör sunucudan).
    await this.assertUyapPolicyAllows({
      tenantId,
      caseId: request.caseId,
      actionCode: ActionCode.UYAP_LAWSUIT_FILE,
      actorUserId,
      operation: 'Dava dilekçesi gönderimi',
    });

    // P5 (owner Ek 102, K2 kararı A): işlem ÖNCESİ son yetki doğrulaması (vekalet + geçerli avukat ataması).
    await this.assertSubmitAuthorityStillValid({ tenantId, caseId: request.caseId, actorUserId, operation: 'Dava dilekçesi gönderimi' });

    // CLIENT-SEC-H2C-P02-R1: log ownership trusted `tenantId` param'ından (DTO'dan DEĞİL).
    const requestId = await this.logRequest('submitCivilLawsuit', {
      caseId: request.caseId,
      lawsuitType: request.lawsuitType,
      uyapDavaTuru: request.uyapDavaTuru,
      courtType: request.courtType,
      documentName: request.documentName,
      plaintiff: request.plaintiff.name,
      defendant: request.defendant.name,
      claimAmount: request.claimAmount,
    }, tenantId);

    try {
      this.logger.log(`[STUB] UYAP'a hukuk davası gönderiliyor: ${request.lawsuitType} - ${request.documentName}`);

      // TRANSPORT-CONTAIN-01: yerel simülasyon, gerçek gönderim DEĞİL.
      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          ...STUB_TRANSPORT_TRUTH,
          stubReference: `HUKUK-${Date.now()}`,
          message: 'Hukuk davası dilekçesi için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.',
          lawsuitType: request.lawsuitType,
          uyapDavaTuru: request.uyapDavaTuru,
          courtType: request.courtType,
          documentName: request.documentName,
          claimAmount: request.claimAmount,
          currency: request.currency || 'TRY',
          submittedAt: new Date(),
          estimatedProcessing: '5-7 iş günü',
        },
      };

      // Case'e ilgili dava kaydı ekle
      try {
        await this.prisma.caseLifecycle.create({
          data: {
            caseId: request.caseId,
            stage: 'ENFORCEMENT',
            action: 'CIVIL_LAWSUIT_SUBMITTED',
            // TRANSPORT-CONTAIN-01: "gönderildi" (koşulsuz) → "yerel simülasyon oluşturuldu".
            description: `${request.lawsuitType} davası için yerel UYAP gönderim simülasyonu oluşturuldu; gerçek UYAP gönderimi yapılmadı.`,
            metadata: {
              lawsuitType: request.lawsuitType,
              stubReference: response.data?.stubReference ?? null,
              courtType: request.courtType,
              claimAmount: request.claimAmount,
              ...STUB_TRANSPORT_TRUTH,
            },
          },
        });
      } catch (e) {
        this.logger.warn('Lifecycle event kaydedilemedi:', e);
      }

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_CIVIL_LAWSUIT_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }

  /**
   * İlgili dava durumunu sorgula
   */
  async queryRelatedLawsuitStatus(evkNo: string, tenantId: string): Promise<UyapResponse> {
    // CLIENT-SEC-H2C-P02: fail-closed — tenantId authenticated context'ten gelmeli.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    const requestId = await this.logRequest('queryRelatedLawsuitStatus', { evkNo }, tenantId);

    try {
      this.logger.log(`[STUB] İlgili dava durumu sorgulanıyor: ${evkNo}`);

      const response: UyapResponse = {
        success: true,
        requestId,
        data: {
          evkNo,
          status: 'PENDING', // PENDING, ACCEPTED, REJECTED, IN_PROGRESS, COMPLETED
          queryDate: new Date(),
          message: 'İlgili dava durumu sorgusu henüz aktif değil (STUB)',
          // Gerçek implementasyonda UYAP'tan gelecek:
          // mahkemeEsasNo: string
          // durusmatarihi: Date
          // sonrakiIslem: string
          // kararOzeti: string
        },
      };

      await this.logResponse(requestId, response);
      return response;
    } catch (error: any) {
      const errorResponse: UyapResponse = {
        success: false,
        requestId,
        errorCode: 'UYAP_LAWSUIT_STATUS_ERROR',
        errorMessage: error.message,
      };
      await this.logResponse(requestId, errorResponse, error.message);
      return errorResponse;
    }
  }
}
