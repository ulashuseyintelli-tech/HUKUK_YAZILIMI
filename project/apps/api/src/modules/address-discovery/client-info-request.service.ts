import { limited } from '../../common/f03-boundary';
import { ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { EmailProviderService, type EmailResult } from '../notification/email-provider.service';
import { EMAIL_PROVIDER_NOT_CONFIGURED, OUTBOUND_MESSAGING_DISABLED } from '../notification/outbound-messaging-switch';
import { AuditService } from '../audit/audit.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import {
  CLIENT_WORKSPACE_COMMAND,
  runAuthorizedClientWorkspaceCommand,
  type ClientWorkspaceCommandActor,
} from '../client/client-workspace-command-authority';
import { CLIENT_MUTATION_REASON, decideClientOperationalCommand, decideClientWorkspaceCommand } from '../client/client-mutation-policy';
import { assertClientObjectScope, clientCaseObjectScope } from '../client/client-object-scope';
import { assertOwnedObjectClientScope } from '../client/client-owned-object-scope';
import { ClientIntakeLinkService } from '../client-intake-link/client-intake-link.service';
import { clientEmailRecipient } from '../client-notification/client-email-recipient';
import { ClientIntakeFieldCategory, type Prisma } from '@prisma/client';
import { presentInfoRequest, redactInfoRequestRecord, type InfoRequestReader } from './client-info-request-redaction';
import { RECIPIENT_NOT_REGISTERED, registeredInfoRequestRecipient } from './client-info-request-recipient';
import { maskEmail } from '../../common/pii-mask.util';
import { assertFinanceTextLawyer } from '../work-scope-permission/notification-finance-scope';
import { CreateClientInfoRequestDto } from './dto/client-info-request.dto';
import {
  ClientInfoEmailData,
  generateClientInfoEmailSubject,
  generateClientInfoEmailText,
  generateIntakeLinkTextBlock,
  generateClientInfoEmailHtml,
  generateClientInfoEmailHtmlFromText,
  generateReminderEmailSubject,
  generateReminderEmailText,
} from './templates/client-info-email.template';

/**
 * FINAL-R01 B07 — GUNLUK MAHREMIYETI: saglayici hata iletisi (SMTP yaniti, istisna metni) alici adresini
 * tasiyabilir; gunluge ham ileti YAZILMAZ, yalniz kapali bicimli hata kodu / sinif adi girer. Bicime uymayan
 * ya da bos deger `UNKNOWN` yazilir (emsal: ortak saglayicidaki `describeTransportErrorForLog`). Cagirana
 * donen sonuc ve neden kodlari DEGISMEZ.
 */
function safeErrorCodeForLog(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(value) ? value : 'UNKNOWN';
}

/**
 * FINAL-R01 B15-2 — otomatik yolda "bu dosya + müvekkil + borçlu için talep zaten var" işareti. Hata DEĞİLDİR:
 * danışma kilidi altındaki yeniden okuma kayıt bulduğunda işlem hiçbir yan etki üretmeden kapanır; işareti
 * yalnız `sendAutoRequestOnCaseCreate()` yakalar.
 */
class AutoInfoRequestAlreadyExists extends Error {}

/**
 * Kesin gönderilmeyen e-postada kullanıcıya söylenecek ek cümle ve alan (çağıranlar: talep ve hatırlatma). Ayar eksiği ya
 * da kapalı gönderim (K-EK-23) adres düzeltilerek ya da beklenerek çözülmez; geçici arıza (K-EK-21) beklenerek çözülür.
 */
function definiteRejectAdvice(result: Pick<EmailResult, 'errorCode' | 'retryable'>): { text: string; fields: { emailProviderUnavailable?: true } } {
  const refusal = [EMAIL_PROVIDER_NOT_CONFIGURED, OUTBOUND_MESSAGING_DISABLED].find(({ code }) => code === result.errorCode);
  if (refusal) return { text: ` ${refusal.message}`, fields: { emailProviderUnavailable: true } };
  return { text: result.retryable ? ' Lütfen birkaç dakika sonra tekrar deneyin.' : '', fields: {} };
}

type AttemptIntakeLink = Awaited<ReturnType<ClientIntakeLinkService['createForClientWorkspace']>>;

/**
 * Bilgi talebi girişiminin işlem DIŞINDA da bilinmesi gereken durumu (işlem geri alınsa bile sonuç doğru bildirilir).
 * `intakeLink` ham jetonu yalnız bellekte taşır; günlüğe / yanıta / kayda yazılmaz.
 */
interface InfoRequestAttempt {
  /** Sağlayıcı e-postayı kabul etti (geri alınamaz). */
  accepted: boolean;
  /** Sağlayıcı kabul ETMEDİ: kesin ret ya da belirsiz sonuç. */
  sendFailure?: 'failed' | 'indeterminate';
  /** Kesin rette kullanıcıya söylenecek ek cümle / alan. */
  rejectAdvice?: ReturnType<typeof definiteRejectAdvice>;
  intakeLink?: AttemptIntakeLink;
}

export interface ClientInfoRequestActionScope {
  clientId?: string;
  caseId?: string;
}

@Injectable()
export class ClientInfoRequestService {
  private readonly logger = new Logger(ClientInfoRequestService.name);

  constructor(
    private prisma: PrismaService,
    private emailProvider: EmailProviderService,
    private audit: AuditService,
    private officeApproval: OfficeApprovalService,
    // D-3b ("Yol1"): mevcut intake altyapisi TUKETILIR; bu servis kendi token/sure/iptal
    // sozlesmesini URETMEZ.
    private intakeLink: ClientIntakeLinkService,
  ) {}

  /**
   * F08 R03 PR-2: üretim kipinde test (mock) sağlayıcısının "kabul" yanıtı gerçek gönderim sayılmaz.
   * Sağlayıcı yapılandırılmamışsa gönderim BAŞLAMAZ; bağlantı ve kayıt da oluşmaz (kesin başarısız).
   * Sağlayıcı servisinin kendisi değişmez; yalnız bilgi talebi yolu kendi sonucunu güvenli kurar.
   *
   * Denetim İZİN LİSTESİDİR: sağlayıcı servisi tanımadığı her adı (boş, yanlış yazılmış, büyük
   * harfli, sonunda boşluklu) test sağlayıcısına düşürür; bu yüzden yalnız "mock" adını aramak
   * yetmez. Gerçek taşıyıcı adlarından biri değilse gönderim başlamaz.
   */
  private static readonly REAL_EMAIL_PROVIDERS: ReadonlySet<string> = new Set(['smtp', 'sendgrid', 'ses']);

  private assertRealEmailProviderInProduction(failureMessage: string): void {
    if (process.env.NODE_ENV !== 'production') return;
    if (ClientInfoRequestService.REAL_EMAIL_PROVIDERS.has(this.emailProvider.providerName)) return;
    this.logger.error('Uretim kipinde gercek e-posta saglayicisi yapilandirilmamis; bilgi talebi gonderimi baslatilmadi');
    throw new ServiceUnavailableException({
      message: failureMessage,
      reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED',
      // Arayüz bu durumda "alıcı adresini düzeltin" demez; sorun adreste değil yapılandırmadadır.
      emailProviderUnavailable: true,
    });
  }

  /**
   * F08 R03 PR-2 (§3.4): talep kaydı oluşmadıysa bu girişimde üretilen form bağlantısı yaşamaz.
   * İptal hatası asıl sonucu maskelemez; sonuç çağırana bildirilir.
   *
   * FINAL-R01 G-1: YALNIZ bilgi talebi işlemi kapandıktan SONRA çağrılır (işlem açıkken ikinci havuz bağlantısı
   * istenmez). Bağlantı o işlemde yazıldığı için işlem geri alındıysa satır yoktur ve bağlantı zaten yaşamaz;
   * e-postayla gitmiş olabilecek bağlantının izi kalsın diye satır iptal edilmiş olarak yazılır.
   */
  private async revokeAttemptIntakeLink(
    tenantId: string,
    intakeLink: AttemptIntakeLink | undefined,
    actorUserId: string | null,
  ): Promise<'none' | 'revoked' | 'revoke_failed'> {
    if (!intakeLink || !actorUserId) return 'none';
    try {
      try {
        await this.intakeLink.revoke(tenantId, intakeLink.link.id, actorUserId);
      } catch (e) {
        if (!(e instanceof NotFoundException)) throw e;
        await this.intakeLink.recordRolledBackLinkAsRevoked(tenantId, actorUserId, intakeLink);
      }
      return 'revoked';
    } catch (e: any) {
      this.logger.error(`Talep kaydi olusmayan girisimin form baglantisi iptal edilemedi: ${e?.message}`);
      return 'revoke_failed';
    }
  }

  private static intakeLinkOutcomeText(outcome: 'none' | 'revoked' | 'revoke_failed'): string {
    if (outcome === 'revoked') return ' Bu girişim için üretilen form bağlantısı iptal edildi.';
    if (outcome === 'revoke_failed') {
      return ' Bu girişim için üretilen form bağlantısı İPTAL EDİLEMEDİ; bağlantıyı müvekkil ekranından elle iptal edin.';
    }
    return '';
  }

  /**
   * D-3b: bilgi talebinin dogal kapsami — talep metni adres ve iletisim bilgisi ister.
   * Cagiran `intakeScope` ile degistirebilir.
   */
  private static readonly DEFAULT_INTAKE_SCOPE: ClientIntakeFieldCategory[] = [
    ClientIntakeFieldCategory.ADDRESS,
    ClientIntakeFieldCategory.CONTACT,
  ];

  /**
   * YOL1 URUN KARARI (owner GO 2026-09-06, Faz 2): bilgi talebi baglantisi 7 GUN gecerlidir.
   * Intake sozlesmesinin kendi varsayilani SURESIZ'dir; bu urun akisinda suresiz baglanti
   * gondermek istenmez. Cagiran `intakeExpiresAt` ile ACIKCA baska bir tarih verebilir.
   * Tek kullanim (maxUses=1) ve kapsam (ADDRESS+CONTACT) intake sozlesmesinin kendi
   * varsayilanlaridir; BURADA KOPYALANMAZ.
   */
  private static readonly DEFAULT_INTAKE_LINK_TTL_DAYS = 7;

  private static defaultIntakeExpiry(now = new Date()): string {
    return new Date(
      now.getTime() + ClientInfoRequestService.DEFAULT_INTAKE_LINK_TTL_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
  }

  /**
   * D-3a: C2 frozen primitive bağımlılıkları — elevated sinyali OFFICE'ten (`isApproverEligible`),
   * audit ortak `AuditService.log`. OFFICE eligibility hesabı KOPYALANMAZ.
   */
  private workspaceCommandDeps() {
    return {
      isApproverEligible: (userId: string, tenantId: string) =>
        this.officeApproval.isApproverEligible(userId, tenantId),
      auditLog: (input: Parameters<AuditService['log']>[0]) => this.audit.log(input),
    };
  }

  /**
   * D-3a: durum işaretleri (respond / no-response) için D01 coarse kapısı — VIEWER DENY,
   * USER/ADMIN ALLOW. Gönderim komutlarının WORKSPACE eşiğinden AYRIDIR ve onu gevşetmez.
   */
  private assertCanMarkStatus(actor: ClientWorkspaceCommandActor, tenantId: string): void {
    const actorTenantId = String(actor?.tenantId ?? '').trim();
    if (!actorTenantId || actorTenantId !== tenantId) {
      throw new ForbiddenException({
        message: 'Aktör hedef tenant ile eşleşmiyor.',
        reasonCode: 'CLIENT_MUTATION_DENIED_TENANT_MISMATCH',
      });
    }
    const decision = decideClientOperationalCommand({ userId: actor?.userId, role: actor?.role });
    if (!decision.allowed) {
      throw new ForbiddenException({
        message: 'Bilgi talebi durumunu güncelleme yetkiniz yok.',
        reasonCode: decision.reasonCode,
      });
    }
  }

  /**
   * Müvekkil bilgi talebi oluştur ve GERÇEK e-posta gönder — D-3a (owner GO 2026-09-06):
   * yetki + audit SERVİS GİRİŞİNDE, gönderimden ÖNCE.
   *
   * Önceden yalnız `JwtAuthGuard` vardı: VIEWER dahil her kimlikli kullanıcı müvekkile e-posta
   * gönderebiliyordu ve AuditLog üretilmiyordu. Artık C2 frozen primitive (`INFO_REQUEST_SEND`,
   * §13/11 madde 6 eşiği: ADMIN VEYA canonical elevated; VIEWER/tanımsız rol fail-closed;
   * cross-tenant TENANT_MISMATCH) çalışır; yetkisiz aktörde sağlayıcı çağrısı ve DB mutasyonu
   * OLUŞMAZ. Aktör ve tenant YALNIZ sunucu tarafı JWT'den gelir.
   *
   * @remarks Çağrıldığı yerler:
   * - AddressDiscoveryController.createClientInfoRequest() → POST /address-discovery/client-info-request
   */
  async createRequest(tenantId: string, dto: CreateClientInfoRequestDto, actor: ClientWorkspaceCommandActor) {
    return runAuthorizedClientWorkspaceCommand(
      this.workspaceCommandDeps(),
      actor,
      { tenantId, clientId: dto.clientId, commandType: CLIENT_WORKSPACE_COMMAND.INFO_REQUEST_SEND },
      () => this.createRequestUnchecked(tenantId, dto, actor.userId ?? null),
      (r: any) => ({
        requestId: r?.id ?? null,
        status: 'sent',
        caseId: dto.caseId,
        // D-3b: baglanti uretildi mi (ham token/URL audit'e YAZILMAZ).
        intakeLinkId: r?.intakeLinkId ?? null,
      }),
    );
  }

  /**
   * Bilgi talebinin müvekkil okuması: müvekkil BU dosyada `CaseClient` ve aktif olmalıdır; e-posta
   * satırları kanonik çözümleyicinin beklediği sırayla gelir. Gönderim ve varsayılan alıcı okuması
   * AYNI sorguyu kullanır: pencerenin önerdiği adres ile sunucunun seçeceği adres ayrışamaz.
   * @remarks Çağrıldığı yerler: createRequestUnchecked(), getDefaultRecipient().
   */
  private async loadActiveCaseClientForInfoRequest(
    tenantId: string, clientId: string, caseId: string,
    // FINAL-R01 B15-1: gönderim yolu bu okumayı kendi işleminde yapar; yan etkisiz okuma varsayılan bağlantıyı kullanır.
    db: Pick<Prisma.TransactionClient, 'client'> = this.prisma,
  ) {
    const client = await db.client.findFirst({
      where: { id: clientId, tenantId, caseClients: { some: { caseId } } },
      select: {
        id: true, displayName: true, email: true, isActive: true,
        contacts: {
          where: { type: 'EMAIL' },
          // Birden çok satırda seçim rastlantıya kalmasın: birincil → en eski → kimlik.
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
          select: { type: true, isPrimary: true, value: true },
        },
      },
    });

    if (!client) {
      throw new NotFoundException('Müvekkil bulunamadı');
    }
    if (!client.isActive) {
      throw new ConflictException({
        message: 'Pasif müvekkile bilgi talebi gönderilemez.',
        reasonCode: 'CLIENT_INFO_REQUEST_CLIENT_INACTIVE',
      });
    }
    return client;
  }

  /**
   * F08 R03 (§3.5): talep penceresinin varsayılan alıcısı — açık alıcı verilmeden yapılan gönderimin
   * kullanacağı adres (kanonik çözümleyici). Yan etkisi yoktur: e-posta, kayıt ve denetim üretmez.
   *
   * Yetki GÖNDERİMLE AYNIDIR ve ondan geniş değildir: `INFO_REQUEST_SEND` eşiği (ADMIN veya
   * yükseltilmiş yetki; VIEWER / tanımsız rol / başka büro ret), 1b nesne kapsamı, dosyada aktif
   * `CaseClient`. Bu aktör aynı adresi gönderim yanıtında zaten görür; gönderemeyen aktöre adres
   * dönmez. Maskeleme sözleşmesi değişmez (yeni okuma alanı yalnız bu tek adrestir).
   * @remarks Caller: AddressDiscoveryController.getClientInfoRequestDefaultRecipient().
   */
  async getDefaultRecipient(
    tenantId: string,
    caseId: string,
    clientId: string | undefined,
    actor: ClientWorkspaceCommandActor,
  ): Promise<{ emailTo: string | null }> {
    if (typeof clientId !== 'string' || !clientId) throw new BadRequestException('Müvekkil bağlamı geçersiz.');
    const userId = String(actor?.userId ?? '').trim();
    // Kısıtlı profilde gönderim ucu kapalıdır; gönderemeyen aktör alıcıyı da okuyamaz.
    const sameTenant = !limited && !!userId && actor?.tenantId === tenantId;
    if (!sameTenant) throw new ForbiddenException('Aktör bağlamı geçersiz.');
    let decision = decideClientWorkspaceCommand({ userId, role: actor.role, elevatedAuthority: false });
    if (!decision.allowed && decision.reasonCode === CLIENT_MUTATION_REASON.WORKSPACE_COMMAND_DENIED) {
      const elevatedAuthority = await this.officeApproval.isApproverEligible(userId, tenantId);
      decision = decideClientWorkspaceCommand({ userId, role: actor.role, elevatedAuthority });
    }
    if (!decision.allowed) {
      throw new ForbiddenException({
        message: 'Bilgi talebi gönderme yetkiniz yok.',
        reasonCode: decision.reasonCode,
      });
    }
    await assertClientObjectScope(this.prisma, tenantId, userId, clientId, caseId);
    const client = await this.loadActiveCaseClientForInfoRequest(tenantId, clientId, caseId);
    return { emailTo: clientEmailRecipient(client) };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ClientInfoRequestService.createRequest() → D-3a kapısından SONRA (manuel yol)
  /// - ClientInfoRequestService.sendAutoRequestOnCaseCreate() → Takip oluşturma sonrası otomatik
  ///   bilgi talebi (SİSTEM yolu; HTTP'den erişilemez, aktör taşımaz — istemci "SYSTEM" veya
  ///   "skip-authority" seçerek manuel kapıyı AŞAMAZ).
  /// </remarks>
  /**
   * Müvekkil bilgi talebi oluştur (yetki KARARI YOKTUR)
   */
  private async createRequestUnchecked(
    tenantId: string,
    dto: CreateClientInfoRequestDto,
    actorUserId: string | null,
    // FINAL-R01 B15-2: YALNIZ otomatik (SİSTEM) yol `true` verir; elle yol kilit almaz ve tekrar kuralı taşımaz.
    autoTripleGuard = false,
  ) {
    // FINAL-R01 B15-1 (§3.1 "aynı işlemde"): denetim + gönderim + kayıt TEK işlemdedir (emsal: `sendReminder`).
    // Müvekkil satırı işlem boyunca `FOR SHARE` ile tutulur: eşzamanlı pasifleştirme ya bu işlemin bitmesini
    // bekler ya da burada güncel (pasif) değer okunur. "Önce gönder, sonra yaz" sırası ve üç neden kodu aynıdır.
    // Sağlayıcı kabulü işlemle geri ALINAMAZ: kabulden sonra kayıt yazılamaz ya da işlem tamamlanamazsa sonuç
    // "gönderildi ama kaydedilemedi" olarak bildirilir (aşağıdaki catch).
    // FINAL-R01 G-1: form bağlantısı da BU işlemde yazılır; iptali ve hata yanıtı işlem kapandıktan sonra yürür.
    // İşlem gövdesi `null` dönerse talep kaydı yoktur ama işlem tamamlanır: bağlantı satırı kalıcılaşır ve iptal edilir.
    const attempt: InfoRequestAttempt = { accepted: false };
    let committed: Awaited<ReturnType<ClientInfoRequestService['createRequestInTransaction']>> = null;
    try {
      committed = await this.prisma.$transaction(
        tx => this.createRequestInTransaction(tx, tenantId, dto, actorUserId, attempt, autoTripleGuard),
        { timeout: 60_000 },
      );
    } catch (e: any) {
      // Sağlayıcı sonucu belliyse (kabul / ret / belirsiz) işlem hatası onu maskelemez; sonuç aşağıda bildirilir.
      if (!attempt.accepted && !attempt.sendFailure) throw e;
      if (attempt.accepted) this.logger.error(`E-posta gonderildi ancak talep kaydi olusturulamadi: ${e?.message}`);
      else this.logger.error(`Basarisiz gonderimin islemi kapatilamadi: ${safeErrorCodeForLog(e?.code)}`);
    }

    if (!committed) {
      // F08 R03 PR-2 (§3.4): talep kaydı yok → bu girişimin form bağlantısı da yaşamaz.
      const linkOutcome = await this.revokeAttemptIntakeLink(tenantId, attempt.intakeLink, actorUserId);
      if (attempt.sendFailure) throw ClientInfoRequestService.sendFailureException(attempt.sendFailure, linkOutcome, attempt.rejectAdvice);
      // E-POSTA GITTI ama kayit yazilamadi — UCUNCU ve AYRI durum. Kullaniciya "gonderilmedi"
      // DENMEZ (yanlis olurdu ve mukerrer gonderime yol acardi); tekrar gondermemesi soylenir.
      throw new ServiceUnavailableException({
        message:
          `Bilgi talebi e-postası GÖNDERİLDİ ancak talep kaydı oluşturulamadı. Tekrar göndermeyin; alıcıyla teyit edin ve sistem yöneticisine bildirin.${ClientInfoRequestService.intakeLinkOutcomeText(linkOutcome)}`,
        reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED',
        ...(linkOutcome === 'none' ? {} : { intakeLinkRevoked: linkOutcome === 'revoked' }),
      });
    }
    const { request, emailTo, emailSubject, debtor, client, intakeLinkId } = committed;

    // Yan kayıtlar (bildirim, dosya notu) işlem TAMAMLANDIKTAN sonra ve en iyi çabayla yazılır: buradaki bir
    // yazım hatası talep kaydını geri almaz (önceki davranış).
    {
      this.logger.log(`Müvekkil bilgi talebi gönderildi: ${maskEmail(emailTo)}`);
      
      // Müvekkil Bildirimleri'ne kayıt ekle
      try {
        const now = new Date();
        
        await this.prisma.clientNotification.create({
          data: {
            tenantId,
            clientId: dto.clientId,
            caseId: dto.caseId,
            channel: 'EMAIL',
            type: 'ADRES_TALEP',
            subject: emailSubject,
            body: `📬 Adres bilgisi talep e-postası gönderildi.\n\nBorçlu: ${debtor?.name || 'Belirtilmemiş'}\nAlıcı: ${emailTo}`,
            status: 'SENT',
            sentAt: now,
            // D-3a: ortak aktör — manuel yolda gerçek kullanıcı, otomatik yolda 'system'.
            sentById: actorUserId ?? 'system',
          },
        });
        
        // AddressAuditLog'a da kayıt ekle (UI'da görünmesi için)
        await this.prisma.addressAuditLog.create({
          data: {
            tenantId,
            caseId: dto.caseId,
            debtorId: dto.debtorId,
            action: 'CLIENT_NOTIFICATION_SENT',
            // F08 K4: bu satır dosya notu olarak dosyayı gören HERKESE döner (GET /address-tasks/case/:caseId/notes);
            // alıcı adresi maskeli yazılır. Tam adres talep kaydındadır (`requestId`).
            details: {
              requestId: request.id,
              emailTo: maskEmail(emailTo),
              debtorName: debtor?.name,
              clientName: client.displayName,
            },
            showInNotes: true,
            noteText: `📬 Müvekkile adres bilgisi talebi gönderildi\nBorçlu: ${debtor?.name || 'Belirtilmemiş'}\nAlıcı: ${maskEmail(emailTo)}`,
            // D-3a: mevcut AddressAuditLog kaydı KORUNUR; yalnız aktör alanı doldurulur.
            userId: actorUserId ?? undefined,
          },
        });
        
        this.logger.log(`Müvekkil bildirimi oluşturuldu: ${dto.clientId}`);
      } catch (notifError: any) {
        this.logger.error(`Müvekkil bildirimi oluşturulamadı: ${notifError.message}`);
      }
    }

    return {
      // GUVENLIK: yanit redakte edilir (kayit zaten baglanti tasimaz; bu ikinci katman
      // duzeltme oncesi yazilmis kayitlari ve gelecekteki regresyonu da kapsar).
      ...redactInfoRequestRecord(request),
      // Bu noktaya YALNIZ dogrulanmis gonderimde gelinir (digerleri throw eder), bu yuzden
      // sozlesme alani her zaman true'dur; `emailError` yalniz geriye uyumluluk icin durur.
      emailSent: true,
      emailError: undefined as string | undefined,
      // D-3b: yalniz link KIMLIGI doner; ham token/URL yanit govdesine YAZILMAZ.
      intakeLinkId,
    };
  }

  /** Sağlayıcı kabul etmedi: kesin ret ile belirsiz sonuç ayrı neden koduyla bildirilir (çağıran: createRequestUnchecked). */
  private static sendFailureException(
    sendOutcome: 'failed' | 'indeterminate',
    linkOutcome: 'none' | 'revoked' | 'revoke_failed',
    advice?: InfoRequestAttempt['rejectAdvice'],
  ): ServiceUnavailableException {
    const linkText = ClientInfoRequestService.intakeLinkOutcomeText(linkOutcome);
    const linkFields = linkOutcome === 'none' ? {} : { intakeLinkRevoked: linkOutcome === 'revoked' };
    return new ServiceUnavailableException(
      sendOutcome === 'failed'
        ? {
            message: `Bilgi talebi e-postası gönderilemedi; talep kaydı oluşturulmadı.${advice?.text ?? ''}${linkText}`,
            reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED',
            ...advice?.fields,
            ...linkFields,
          }
        : {
            ...linkFields,
            message:
              `Bilgi talebi e-postasının gönderim sonucu DOĞRULANAMADI; talep kaydı oluşturulmadı ve otomatik tekrar gönderim YAPILMADI. E-posta iletilmiş olabilir — tekrar denemeden önce alıcıyla teyit edin.${linkText}`,
            reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE',
          },
    );
  }

  /**
   * Bilgi talebi işlem gövdesi — yetki KARARI YOKTUR; yalnız `createRequestUnchecked()` çağırır.
   * Bütün okuma ve yazımlar (form bağlantısı DAHİL) `tx` ile yapılır: işlem açıkken ikinci havuz bağlantısı istenmez.
   * `null` = talep kaydı oluşmadı (nedeni `attempt` taşır); işlem yine tamamlanır ki bağlantı satırı kalıcı olsun ve
   * çağıran onu iptal edebilsin (§3.4).
   */
  private async createRequestInTransaction(
    tx: Prisma.TransactionClient,
    tenantId: string,
    dto: CreateClientInfoRequestDto,
    actorUserId: string | null,
    attempt: InfoRequestAttempt,
    autoTripleGuard: boolean,
  ) {
    if (autoTripleGuard) {
      // FINAL-R01 B15-2: ön okuma + gönderim + kayıt, bu dosya + müvekkil + borçlu üçlüsüne özgü İŞLEM DÜZEYİ
      // danışma kilidi altındadır; kilit işlem kapanınca (kayıtla birlikte) bırakılır. Eşzamanlı ikinci tetik
      // burada bekler, kilidi alınca kazananın kaydını görür ve e-posta göndermeden çıkar.
      // KİLİT SIRASI: danışma kilidi her zaman İLK kilittir (bekleyen hiçbir satır kilidi tutmaz); ardından
      // müvekkil satırı `FOR SHARE` gelir. Müvekkil satırını yazan işlemler (pasifleştirme vb.) bu anahtarı hiç
      // almaz, elle yol da almaz → bekleme döngüsü kurulamaz. Anahtar öneklidir; dosya kimliğiyle alınan diğer
      // danışma kilitleriyle (dosya / alacak kalemi yazımı) aynı metni paylaşmaz.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-info-request-auto:${tenantId}:${dto.caseId}:${dto.clientId}:${dto.debtorId}`}, 0))`;
      const already = await tx.clientInfoRequest.findFirst({
        where: { tenantId, caseId: dto.caseId, clientId: dto.clientId, debtorId: dto.debtorId },
        select: { id: true },
      });
      if (already) throw new AutoInfoRequestAlreadyExists();
    }

    await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${dto.clientId} AND "tenantId" = ${tenantId} FOR SHARE`;

    // F08 R03 PR-1 (§3.1): aktörlü (elle) yolda 1b nesne kapsamı HER yan etkiden önce aranır
    // (aktör → dosya → CaseClient). Kapsam dışı aktör dosyanın / müvekkilin varlığını öğrenemez;
    // bağlantı, e-posta, talep, bildirim ve dosya notu oluşmaz. SİSTEM yolu aktör taşımaz ve bu
    // denetimden yetki KAZANMAZ: ilişki + aktiflik şartı aşağıda iki yol için de ortaktır.
    if (actorUserId) {
      await assertClientObjectScope(tx, tenantId, actorUserId, dto.clientId, dto.caseId);
    }

    // Case ve Client'ı doğrula
    const caseData = await tx.case.findFirst({
      where: { id: dto.caseId, tenantId },
      include: {
        client: { select: { id: true, displayName: true } },
        lawyers: {
          where: { isResponsible: true, role: { not: 'INTERN' }, lawyer: { isActive: true, lawyerRank: { not: 'INTERN' }, role: { not: 'INTERN' } } },
          include: { lawyer: { select: { name: true, surname: true } } },
          take: 1,
        },
        debtors: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { debtor: { select: { id: true, name: true, identityNo: true } } },
        },
      },
    });

    if (!caseData) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // F08 R03 PR-1 (§3.1): müvekkil BU dosyada `CaseClient` olmalı ve aktif olmalı. Eski
    // `Case.clientId` tek başına ilişki sayılmaz. Ret gönderimden ÖNCE gelir: yan kayıt 0.
    const client = await this.loadActiveCaseClientForInfoRequest(tenantId, dto.clientId, dto.caseId, tx);

    // Office bilgilerini al
    const office = await tx.office.findFirst({
      where: { tenantId },
      select: { name: true, phone: true, email: true },
    });

    // Borçlu bilgisi (opsiyonel)
    let debtor = null;
    if (dto.debtorId) {
      debtor = caseData.debtors.find(d => d.debtor.id === dto.debtorId)?.debtor;
      if (!debtor) {
        throw new NotFoundException('Borçlu bu dosyaya bağlı değil');
      }
    } else if (caseData.debtors.length > 0) {
      debtor = caseData.debtors[0].debtor;
    }

    // S34 (A): elle yazılan konu ve metin de müvekkile gider. Borçlunun kendi adı (ör. "... Faktoring", "... Ödeme A.Ş.") mali anlatım sayılmaz.
    if (actorUserId) {
      const names = caseData.debtors.map((row) => row.debtor.name).filter((name): name is string => !!name?.trim());
      const own = [dto.emailSubject, dto.emailBody].map((text) => names.reduce((rest, name) => rest?.split(name).join(' '), text));
      await assertFinanceTextLawyer(tx, tenantId, actorUserId, ...own);
    }

    // F08 R03 PR-2 (§3.5): varsayılan alıcı kanonik çözümleyiciden gelir (birincil e-posta satırı →
    // uygun e-posta satırı → müvekkil e-postası). F08 K3: açıkça verilen alıcı yalnız müvekkil kartında
    // KAYITLI bir adresse kabul edilir. Alıcı ve sağlayıcı denetimi bağlantı üretiminden ÖNCE yapılır:
    // reddedilen işlem yetim bağlantı bırakmaz.
    const emailTo = dto.emailTo ? registeredInfoRequestRecipient(client, dto.emailTo) : clientEmailRecipient(client);
    if (dto.emailTo && !emailTo) {
      throw new BadRequestException({
        message:
          'Bu e-posta adresi müvekkil kartında kayıtlı değil; bilgi talebi gönderilmedi. Önce adresi müvekkil kartına ekleyin ya da kayıtlı bir adres yazın.',
        reasonCode: RECIPIENT_NOT_REGISTERED,
      });
    }
    if (!emailTo) {
      throw new BadRequestException({
        message: 'Müvekkilin e-posta adresi bulunamadı',
        reasonCode: 'CLIENT_INFO_REQUEST_NO_RECIPIENT',
      });
    }
    this.assertRealEmailProviderInProduction(
      'Bilgi talebi e-postası gönderilemedi: e-posta sağlayıcısı yapılandırılmamış. Talep kaydı oluşturulmadı.',
    );

    // D-3b ("Yol1"): istenirse mevcut intake altyapisiyla guvenli form baglantisi uretilir.
    // Yalniz AKTOR'lu (manuel, yetkilendirilmis) yolda mumkundur: link `createdById` gercek
    // kullanici ister; otomatik SISTEM yolu aktor tasimaz ve link URETMEZ.
    let intakeUrl: string | undefined;
    let intakeExpiresAt: Date | null = null;
    let intakeLinkId: string | undefined;
    if (dto.attachIntakeLink && actorUserId) {
      const created = await this.intakeLink.createForClientWorkspace(
        tenantId,
        dto.clientId,
        dto.caseId,
        actorUserId,
        {
          scope: dto.intakeScope ?? ClientInfoRequestService.DEFAULT_INTAKE_SCOPE,
          expiresAt: dto.intakeExpiresAt ?? ClientInfoRequestService.defaultIntakeExpiry(),
          maxUses: dto.intakeMaxUses,
        },
        tx,
      );
      intakeUrl = created.intakeUrl;
      intakeExpiresAt = created.link.expiresAt ?? null;
      intakeLinkId = created.link.id;
      attempt.intakeLink = created;
    }

    // E-posta şablonu verilerini hazırla
    const emailData: ClientInfoEmailData = {
      clientName: client.displayName || 'Müvekkil',
      debtorName: debtor?.name || 'Borçlu',
      debtorIdentityNo: debtor?.identityNo || undefined,
      caseNumber: caseData.fileNumber,
      lawyerName: caseData.lawyers[0]
        ? `Av. ${caseData.lawyers[0].lawyer.name} ${caseData.lawyers[0].lawyer.surname}`
        : 'Avukat',
      firmName: office?.name || 'Hukuk Bürosu',
      firmPhone: office?.phone || undefined,
      firmEmail: office?.email || undefined,
      intakeUrl,
      intakeExpiresAt,
    };

    // E-posta içeriğini oluştur
    const emailSubject = dto.emailSubject || generateClientInfoEmailSubject(emailData);
    // GUVENLIK (2026-09-06): iki AYRI govde.
    //  - `transportBody`: e-posta saglayicisina gidecek metin; intake baglantisini (ham token)
    //    TASIR ve hicbir kalici yere yazilmaz.
    //  - `persistedBody`: DB'ye/yanita/audit'e giden metin; baglanti OLMADAN uretilir.
    // Cagiranin kendi `dto.emailBody`'si baglanti TASIMAZ (link bu serviste uretilir); kalici
    // govde bu yuzden her durumda baglantisizdir.
    // YOL1 KULLANILABILIRLIGI (owner GO Faz 2): arayuz her zaman bir `emailBody` gonderir.
    // Eskiden kullanici govdesi varsa baglanti e-postaya HIC girmiyordu → "Guvenli form
    // baglantisi ekle" secenegi link URETIYOR ama gondermiyordu (sessiz islevsizlik).
    // Artik baglanti blogu kullanicinin mesajinin SONUNA eklenir; blok TEK KAYNAKTAN gelir.
    const transportBody = dto.emailBody
      ? intakeUrl
        ? `${dto.emailBody}

${generateIntakeLinkTextBlock(intakeUrl, intakeExpiresAt)}`
        : dto.emailBody
      : generateClientInfoEmailText(emailData);
    const persistedBody =
      dto.emailBody || generateClientInfoEmailText({ ...emailData, intakeUrl: undefined, intakeExpiresAt: null });
    // GONDERIM-SONRA-YAZ (owner GO 2026-09-06, adim 1) — KALICI DURUM YALNIZ DOGRULANMIS
    // SAGLAYICI SONUCUNA DAYANIR.
    //
    // ONCEKI KUSUR: satir `status: 'SENT'` ile saglayici cagrisindan ONCE yaziliyor, basarisizlikta
    // silinmeye calisiliyordu. Silme de basarisiz olursa DB'de "gonderildi" satiri KALIYORDU; onceki
    // duzeltme yalniz hata MESAJINI degistirmis, kalici yanlis durumu birakmisti. Artik kayit
    // GONDERIM DOGRULANDIKTAN SONRA olusturulur → basarisiz/dogrulanamayan gonderim kalici kayitta,
    // listede ve detayda GORUNMEZ; "gonderilmis talebe hatirlatma" yoluna da giremez (kayit yok).
    // Bu, ayni dosyadaki `sendReminderUnchecked` ile AYNI desendir (once gonder, sonra yaz).
    //
    // UC SONUC AYRI DEGERLENDIRILIR (kesinlik saglayicinin `deliveryOutcome` alanindan gelir):
    //   sent          → saglayici mesaji KABUL etti; kayit yazilir. (Teslim kaniti DEGILDIR.)
    //   failed        → DOGRULANABILIR ret (sunucu yaniti, kimlik hatasi, baglanti kurulmamis,
    //                   gecersiz adres); kayit YAZILMAZ.
    //   indeterminate → sonuc dogrulanamadi (timeout, yanit kaybi, istisna, ya da saglayici
    //                   kesinlik bildirmedi); e-posta iletilmis OLABILIR. Kayit YAZILMAZ ve
    //                   KOR OTOMATIK TEKRAR GONDERIM YAPILMAZ; karar kullanicinin.
    // GUVENLIK: baglantili `transportBody` YALNIZ burada kullanilir.
    let sendOutcome: 'sent' | 'failed' | 'indeterminate' = 'indeterminate';
    let emailError: string | undefined;
    let emailErrorCode: string | undefined;
    try {
      const emailResult = await this.emailProvider.send({
        to: emailTo,
        subject: emailSubject,
        text: transportBody,
        // F08 R03 PR-2 (§3.3): kullanıcı metni düzenlediyse HTML de AYNI metinden üretilir;
        // varsayılan şablon ayrıca gönderilmez. Metin yoksa varsayılan şablon kullanılır.
        html: dto.emailBody
          ? generateClientInfoEmailHtmlFromText(dto.emailBody, intakeUrl, intakeExpiresAt)
          : generateClientInfoEmailHtml(emailData),
      });
      // KESINLIK SAGLAYICI SOZLESMESINDEN OKUNUR (owner GO 2026-09-07).
      // ONCEKI KUSUR: `success === false` KESIN RET sayiliyordu. Gercek saglayici yollari
      // (SMTP/SendGrid/SES) istisnalari YAKALAYIP `success:false` donduruyor — bir SendGrid
      // timeout'u `NETWORK_ERROR` ile ayni degeri uretiyordu. Sonuc: mesaj iletilmis olabilecek
      // bir gonderim kullaniciya "gonderilemedi" diye bildiriliyor, kullanici tekrar gonderiyor
      // ve MUKERRER e-posta olusuyordu. Artik yalniz DOGRULANABILIR ret kesin sayilir; alan
      // yoksa (eski/bilinmeyen saglayici) FAIL-SAFE olarak BELIRSIZ kabul edilir.
      if (emailResult.success === true) {
        sendOutcome = 'sent';
      } else {
        sendOutcome = emailResult.deliveryOutcome === 'REJECTED' ? 'failed' : 'indeterminate';
      }
      emailError = emailResult.errorMessage;
      emailErrorCode = emailResult.errorCode;
      attempt.rejectAdvice = definiteRejectAdvice(emailResult);
    } catch (e: any) {
      // Saglayici katmani disina kacan istisna: sonuc DOGRULANAMADI.
      sendOutcome = 'indeterminate';
      emailError = 'Gönderim sonucu doğrulanamadı (sağlayıcı yanıt vermedi)';
      // FINAL-R01 B07: ham istisna iletisi gunluge yazilmaz (sinif adi + kapali bicimli kod).
      this.logger.error(`E-posta saglayicisi istisna atti: ${safeErrorCodeForLog(e?.name)} (${safeErrorCodeForLog(e?.code)})`);
    }

    if (sendOutcome !== 'sent') {
      // Basarisiz komut audit URETMEZ (primitive sozlesmesi) ve kalici kayit OLUSMAZ.
      // FINAL-R01 B07: ham saglayici iletisi (`emailError`) gunluge yazilmaz; yalniz hata kodu.
      this.logger.warn(`E-posta gönderilemedi (${sendOutcome}): ${safeErrorCodeForLog(emailErrorCode)}`);
      attempt.sendFailure = sendOutcome;
      return null;
    }

    // Gonderim DOGRULANDI → kalici kayit simdi olusur; `sentAt` gercek gonderim anidir.
    // Bu noktadan sonraki her hata (kayıt yazımı ya da işlemin tamamlanması) çağıranda "gönderildi ama
    // kaydedilemedi" olarak bildirilir; sağlayıcı kabulü geri alınamaz.
    attempt.accepted = true;
    const sentAt = new Date();
    const writeRequest = () => tx.clientInfoRequest.create({
      data: {
        tenantId,
        caseId: dto.caseId,
        clientId: dto.clientId,
        debtorId: dto.debtorId,
        emailTo,
        emailSubject,
        // GUVENLIK: kalici gövde baglanti TASIMAZ.
        emailBody: persistedBody,
        status: 'SENT',
        sentAt,
      },
      include: {
        client: { select: { id: true, displayName: true } },
        debtor: { select: { id: true, name: true } },
      },
    });
    if (!intakeLinkId) return { request: await writeRequest(), emailTo, emailSubject, debtor, client, intakeLinkId };

    // FINAL-R01 G-1: bağlantı satırı aynı işlemdedir. Kayıt yazılamazsa yalnız kayıt adımı geri alınır; bağlantı satırı
    // kalıcı olur ve çağıran onu mevcut iptal yoluyla (denetim kaydıyla) iptal eder.
    await tx.$executeRaw`SAVEPOINT client_info_request_record`;
    try {
      return { request: await writeRequest(), emailTo, emailSubject, debtor, client, intakeLinkId };
    } catch (e: any) {
      this.logger.error(`E-posta gonderildi ancak talep kaydi olusturulamadi: ${e?.message}`);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT client_info_request_record`;
      return null;
    }
  }

  /**
   * Dosya oluşturulduğunda otomatik bilgi talebi gönder
   */
  async sendAutoRequestOnCaseCreate(tenantId: string, caseId: string): Promise<void> {
    try {
      // Tenant ayarlarını kontrol et
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { settings: true },
      });

      const settings = tenant?.settings as any;
      if (settings?.autoClientInfoRequest === false) {
        this.logger.log('Otomatik müvekkil bilgi talebi devre dışı');
        return;
      }

      // Case bilgilerini al
      // F08 R03 PR-1 (§3.6): dosya büro süzgeciyle okunur; başka büronun dosya kimliği işlenmez.
      const caseData = await this.prisma.case.findFirst({
        where: { id: caseId, tenantId },
        include: {
          caseClients: {
            include: {
              client: {
                include: {
                  // F08 R03 PR-2 (§3.5): kanonik alıcı sırası için bütün e-posta satırları okunur.
                  contacts: {
                    where: { type: 'EMAIL' },
                    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
                    select: { type: true, isPrimary: true, value: true },
                  },
                },
              },
            },
          },
          debtors: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            include: { debtor: { select: { id: true, name: true } } },
          },
        },
      });

      if (!caseData) {
        this.logger.warn(`Case bulunamadı: ${caseId}`);
        return;
      }

      // Müvekkil veya borçlu yoksa çık
      if (caseData.caseClients.length === 0 || caseData.debtors.length === 0) {
        this.logger.log('Müvekkil veya borçlu yok, bilgi talebi gönderilmedi');
        return;
      }

      // Her müvekkil için bilgi talebi gönder
      for (const caseClient of caseData.caseClients) {
        const client = caseClient.client;
        // F08 R03 PR-1 (§3.6): pasif müvekkil atlanır (gönderim de kayıt da oluşmaz).
        if (!client.isActive) {
          this.logger.log('Pasif müvekkil otomatik bilgi talebinde atlandı');
          continue;
        }
        // Elle yol ile AYNI kanonik çözümleyici: birincil satır → uygun satır → müvekkil e-postası.
        const email = clientEmailRecipient(client);

        if (!email) {
          this.logger.warn(`Müvekkilin e-postası yok: ${client.displayName}`);
          continue;
        }

        // Her borçlu için ayrı talep gönder
        for (const caseDebtor of caseData.debtors) {
          try {
            // F08 R03 PR-1 (§3.6): aynı dosya + müvekkil + borçlu için daha önce talep varsa
            // (durumu ne olursa olsun) yenisi üretilmez → ikinci çağrı ikinci e-posta göndermez.
            const already = await this.prisma.clientInfoRequest.findFirst({
              where: { tenantId, caseId, clientId: client.id, debtorId: caseDebtor.debtor.id },
              select: { id: true },
            });
            if (already) continue;
            // D-3a: SİSTEM yolu — manuel kapıdan geçmez, aktör taşımaz (audit 'system').
            // FINAL-R01 B15-2: yukarıdaki kilitsiz ön okuma yalnız erken çıkıştır; bağlayıcı denetim, gönderim ve
            // kayıt üçlüye özgü danışma kilidi altında (aynı işlemde) yinelenir.
            await this.createRequestUnchecked(tenantId, {
              caseId,
              clientId: client.id,
              debtorId: caseDebtor.debtor.id,
            }, null, true);
          } catch (error: any) {
            // FINAL-R01 B15-2: eşzamanlı tetik aynı üçlü için talebi yazdı → gönderim yok, hata değil.
            if (error instanceof AutoInfoRequestAlreadyExists) continue;
            this.logger.error(`Bilgi talebi gönderilemedi: ${error.message}`);
          }
        }
      }
    } catch (error: any) {
      this.logger.error(`sendAutoRequestOnCaseCreate hatası: ${error.message}`);
    }
  }

  /**
   * Hatırlatma e-postası gönder — D-3a: yetki + audit SERVİS GİRİŞİNDE (`INFO_REQUEST_REMINDER_SEND`,
   * gönderimle AYNI eşik). Yetkisiz aktörde sağlayıcı çağrısı ve sayaç güncellemesi OLUŞMAZ.
   *
   * @remarks Çağrıldığı yerler:
   * - AddressDiscoveryController.sendClientInfoRequestReminder() → POST /address-discovery/client-info-request/:id/reminder
   */
  async sendReminder(tenantId: string, requestId: string, actor: ClientWorkspaceCommandActor, scope?: ClientInfoRequestActionScope) {
    // Tenant-scoped okuma (yan etki YOK): audit entityId için clientId; yok/cross-tenant → NotFound.
    const owner = await this.prisma.clientInfoRequest.findFirst({
      where: { id: requestId, tenantId },
      select: { clientId: true, caseId: true, updatedAt: true, reminderCount: true },
    });
    if (!owner) {
      throw new NotFoundException('Bilgi talebi bulunamadı');
    }
    // Keep the workspace command's explicit tenant mismatch response.
    if (actor?.tenantId === tenantId) await this.assertActionScope(this.prisma, tenantId, actor, owner, scope);
    let accepted = false;
    try {
      return await this.prisma.$transaction(async tx => {
        return runAuthorizedClientWorkspaceCommand(
          {
            isApproverEligible: (userId, actorTenantId) => this.officeApproval.isApproverEligible(userId, actorTenantId, tx),
            auditLog: input => this.audit.logInTransaction(tx, input),
          },
          actor,
          { tenantId, clientId: owner.clientId, commandType: CLIENT_WORKSPACE_COMMAND.INFO_REQUEST_REMINDER_SEND },
          async () => {
            // Serialize this request only. A concurrent sender must not queue a second
            // provider call after the winner completes. Never retry the provider on error.
            const locked = await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM "ClientInfoRequest" WHERE id = ${requestId} AND "tenantId" = ${tenantId}
              FOR UPDATE SKIP LOCKED`;
            if (locked.length !== 1) throw new ConflictException('Bilgi talebi değişti; güncel kaydı kontrol edin.');
            await this.assertActionScope(tx, tenantId, actor, owner, scope);
            return this.sendReminderUnchecked(tx, tenantId, requestId, owner, () => { accepted = true; });
          },
          r => ({ requestId, status: 'reminder_sent', reminderCount: r.reminderCount }),
        );
      }, { timeout: 60_000 });
    } catch (error) {
      if (!accepted) throw error;
      // SMTP acceptance cannot be rolled back with the counter and audit.
      throw new ServiceUnavailableException({
        reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE',
        message: 'Sağlayıcı hatırlatmayı kabul etti. Kayıt sonucu doğrulanamadı. Yeniden göndermeden önce alıcıyla teyit edin.',
      });
    }
  }

  /** Hatırlatma gövdesi — yetki KARARI YOKTUR; yalnız `sendReminder()` çağırır. */
  private async sendReminderUnchecked(
    tx: Prisma.TransactionClient, tenantId: string, requestId: string,
    owner: { clientId: string; caseId: string; updatedAt: Date; reminderCount: number },
    onAccepted: () => void,
  ) {
    const request = await tx.clientInfoRequest.findFirst({
      where: { id: requestId, tenantId, ...owner },
      include: {
        client: { select: { displayName: true } },
        debtor: { select: { name: true, identityNo: true } },
        case: {
          select: {
            fileNumber: true,
            lawyers: {
              where: { isResponsible: true, role: { not: 'INTERN' }, lawyer: { isActive: true, lawyerRank: { not: 'INTERN' }, role: { not: 'INTERN' } } },
              include: { lawyer: { select: { name: true, surname: true } } },
              take: 1,
            },
          },
        },
      },
    });

    if (!request) throw new ConflictException('Bilgi talebi değişti; güncel kaydı kontrol edin.');

    if (request.status !== 'SENT') {
      throw new BadRequestException('Sadece gönderilmiş taleplere hatırlatma yapılabilir');
    }

    // F08 R03 PR-1 (§3.1): pasif müvekkile ya da dosya ilişkisi kalkmış müvekkile hatırlatma
    // gönderilmez. Aynı işlemde, sağlayıcı çağrısından ÖNCE okunur: e-posta 0, sayaç değişmez,
    // denetim oluşmaz (başarısız komut denetim üretmez).
    const liveClient = await tx.client.findFirst({
      where: { id: owner.clientId, tenantId, caseClients: { some: { caseId: owner.caseId } } },
      select: {
        id: true, isActive: true, email: true,
        contacts: { where: { type: 'EMAIL' }, select: { type: true, isPrimary: true, value: true } },
      },
    });
    if (!liveClient) throw new NotFoundException('Bilgi talebi bulunamadı');
    if (!liveClient.isActive) {
      throw new ConflictException({
        message: 'Pasif müvekkile hatırlatma gönderilemez.',
        reasonCode: 'CLIENT_INFO_REQUEST_CLIENT_INACTIVE',
      });
    }
    // F08 K3: hatırlatma da yalnız kayıtlı adrese gider. Talebin saklı alıcısı (kuraldan önce serbest yazılmış ya da
    // sonradan karttan silinmiş adres) artık kayıtlı değilse gönderim başlamaz.
    const recipient = registeredInfoRequestRecipient(liveClient, request.emailTo);
    if (!recipient) {
      throw new ConflictException({
        message:
          'Bu talebin alıcı adresi müvekkil kartında kayıtlı değil; hatırlatma gönderilmedi. Adresi müvekkil kartına ekleyin ya da kayıtlı adrese yeni talep gönderin.',
        reasonCode: RECIPIENT_NOT_REGISTERED,
      });
    }

    // Office bilgilerini al
    const office = await tx.office.findFirst({
      where: { tenantId },
      select: { name: true },
    });

    const emailData: ClientInfoEmailData = {
      clientName: request.client?.displayName || 'Müvekkil',
      debtorName: request.debtor?.name || 'Borçlu',
      debtorIdentityNo: request.debtor?.identityNo || undefined,
      caseNumber: request.case.fileNumber,
      lawyerName: request.case.lawyers[0]
        ? `Av. ${request.case.lawyers[0].lawyer.name} ${request.case.lawyers[0].lawyer.surname}`
        : 'Avukat',
      firmName: office?.name || 'Hukuk Bürosu',
    };

    const newReminderCount = request.reminderCount + 1;

    this.assertRealEmailProviderInProduction(
      'Hatırlatma e-postası gönderilemedi: e-posta sağlayıcısı yapılandırılmamış. Hatırlatma kaydedilmedi.',
    );

    // E-postayı gönder
    const emailResult = await this.emailProvider.send({
      to: recipient,
      subject: generateReminderEmailSubject(emailData, newReminderCount),
      text: generateReminderEmailText(emailData),
    });

    // D-3a: sağlayıcı başarısızlığı gönderim SAYILMAZ — sayaç ve `reminderSentAt` YAZILMAZ.
    if (!emailResult.success) {
      // Kesinlik saglayici sozlesmesinden okunur (createRequest ile AYNI kural): `success:false`
      // tek basina kesin ret kaniti DEGILDIR. Hatirlatma kaydi (reminderCount/reminderSentAt)
      // ZATEN gonderimden SONRA yaziliyordu; degisen yalniz kullaniciya bildirilen KESINLIK.
      const definiteReject = emailResult.deliveryOutcome === 'REJECTED';
      this.logger.warn(
        // FINAL-R01 B07: ham saglayici iletisi gunluge yazilmaz; yalniz hata kodu.
        `Hatırlatma e-postası gönderilemedi (${definiteReject ? 'kesin ret' : 'belirsiz'}): ${safeErrorCodeForLog(emailResult.errorCode)}`,
      );
      const advice = definiteRejectAdvice(emailResult);
      throw new ServiceUnavailableException(
        definiteReject
          ? {
              message: `Hatırlatma e-postası gönderilemedi; hatırlatma kaydedilmedi.${advice.text}`,
              reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED',
              ...advice.fields,
            }
          : {
              message:
                'Hatırlatma e-postasının gönderim sonucu DOĞRULANAMADI; hatırlatma kaydedilmedi ve otomatik tekrar gönderim YAPILMADI. E-posta iletilmiş olabilir — tekrar denemeden önce alıcıyla teyit edin.',
              reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE',
            },
      );
    }

    onAccepted();
    const updated = await tx.clientInfoRequest.update({
      where: { id: requestId },
      data: {
        reminderSentAt: new Date(),
        reminderCount: newReminderCount,
      },
    });

    return {
      ...presentInfoRequest(updated, { assigned: true, canSend: true }), // bu noktaya yalnız gönderim yetkili görevli gelir
      emailSent: emailResult.success,
      emailError: emailResult.errorMessage,
    };
  }

  /**
   * Yanıt alındı olarak işaretle — D-3a: VIEWER'a KAPALI, USER/ADMIN'e açık (D01 coarse);
   * dış gönderim olmadığı için elevated ŞARTI YOKTUR. Başarılı mutasyon ortak aktörlü audit üretir.
   *
   * @remarks Çağrıldığı yerler:
   * - AddressDiscoveryController.markClientInfoRequestAsResponded() → PUT /address-discovery/client-info-request/:id/respond
   */
  async markAsResponded(tenantId: string, requestId: string, actor: ClientWorkspaceCommandActor, notes?: string, scope?: ClientInfoRequestActionScope) {
    this.assertCanMarkStatus(actor, tenantId);
    return this.prisma.$transaction(async tx => {
      const request = await tx.clientInfoRequest.findFirst({ where: { id: requestId, tenantId } });
      if (!request) throw new NotFoundException('Bilgi talebi bulunamadı');
      await this.assertActionScope(tx, tenantId, actor, request, scope);
      if (request.status !== 'SENT') throw new ConflictException('Bilgi talebi daha önce sonuçlandırıldı.');
      const moved = await tx.clientInfoRequest.updateMany({
        where: { id: requestId, tenantId, status: request.status, updatedAt: request.updatedAt },
        data: { status: 'RESPONDED', respondedAt: new Date(), responseNotes: notes },
      });
      if (moved.count !== 1) throw new ConflictException('Bilgi talebi değişti; güncel kaydı kontrol edin.');
      await this.logStatusAudit(tx, tenantId, request.clientId, requestId, 'RESPONDED', actor);
      return presentInfoRequest(await tx.clientInfoRequest.findUniqueOrThrow({ where: { id: requestId }, include: {
        client: { select: { id: true, displayName: true } }, debtor: { select: { id: true, name: true } },
      } }), this.statusResultReader(actor));
    });
  }

  /**
   * Yanıt yok olarak işaretle — D-3a: VIEWER'a KAPALI, USER/ADMIN'e açık; başarılı mutasyon audit üretir.
   *
   * @remarks Çağrıldığı yerler:
   * - AddressDiscoveryController.markClientInfoRequestAsNoResponse() → PUT /address-discovery/client-info-request/:id/no-response
   */
  async markAsNoResponse(tenantId: string, requestId: string, actor: ClientWorkspaceCommandActor, scope?: ClientInfoRequestActionScope) {
    this.assertCanMarkStatus(actor, tenantId);
    return this.prisma.$transaction(async tx => {
      const request = await tx.clientInfoRequest.findFirst({ where: { id: requestId, tenantId } });
      if (!request) throw new NotFoundException('Bilgi talebi bulunamadı');
      await this.assertActionScope(tx, tenantId, actor, request, scope);
      if (request.status !== 'SENT') throw new ConflictException('Bilgi talebi daha önce sonuçlandırıldı.');
      const moved = await tx.clientInfoRequest.updateMany({
        where: { id: requestId, tenantId, status: request.status, updatedAt: request.updatedAt }, data: { status: 'NO_RESPONSE' },
      });
      if (moved.count !== 1) throw new ConflictException('Bilgi talebi değişti; güncel kaydı kontrol edin.');
      await this.logStatusAudit(tx, tenantId, request.clientId, requestId, 'NO_RESPONSE', actor);
      return presentInfoRequest(await tx.clientInfoRequest.findUniqueOrThrow({ where: { id: requestId } }), this.statusResultReader(actor));
    });
  }

  /**
   * D-3a: durum işaretlerinin ortak aktörlü audit'i. Yalnız BAŞARILI mutasyondan sonra çağrılır;
   * metadata yalnız talep kimliği ve yeni durumu taşır (e-posta içeriği/adresi YAZILMAZ).
   * Callers: markAsResponded(), markAsNoResponse(); both pass their write transaction.
   */
  private async logStatusAudit(
    tx: Prisma.TransactionClient,
    tenantId: string,
    clientId: string,
    requestId: string,
    status: 'RESPONDED' | 'NO_RESPONSE',
    actor: ClientWorkspaceCommandActor,
  ): Promise<void> {
    await this.audit.logInTransaction(tx, {
      tenantId,
      userId: String(actor?.userId ?? ''),
      action: 'CLIENT_INFO_REQUEST_STATUS',
      entityType: 'Client',
      entityId: clientId,
      metadata: { requestId, status, actorRole: actor?.role ?? null },
      actorType: 'USER',
      decisionResult: 'SUCCESS',
    });
  }

  /**
   * F08 K4 + EK-1: okuyucunun talep içeriğine yetkisi. Erişimi DEĞİŞTİRMEZ (kimin okuyabildiği dosya görünüm kapsamındadır).
   * Gönderim eşiği `INFO_REQUEST_SEND`, görev ilişkisi yazma uçlarının K16 kuralıyla aynıdır; aktör yoksa ya da başka
   * bürodansa kapalı davranır.
   *
   * @remarks Çağrıldığı yerler: getRequestsForCase(), getRequest(), AddressDiscoveryService.getResearchTimeline().
   */
  async infoRequestReader(tenantId: string, caseId: string, actor?: ClientWorkspaceCommandActor): Promise<InfoRequestReader> {
    if (!actor?.userId || actor.tenantId !== tenantId) return { assigned: false, canSend: false };
    const base = { userId: actor.userId, role: actor.role };
    let decision = decideClientWorkspaceCommand({ ...base, elevatedAuthority: false });
    if (decision.reasonCode === CLIENT_MUTATION_REASON.WORKSPACE_COMMAND_DENIED) {
      const elevatedAuthority = await this.officeApproval.isApproverEligible(actor.userId, tenantId);
      decision = decideClientWorkspaceCommand({ ...base, elevatedAuthority });
    }
    return { assigned: await this.isAssignedToCase(tenantId, caseId, actor.userId), canSend: decision.allowed };
  }

  /** K16: dosyanın etkin avukatı ya da görme izinli personeli. Salt okuyucu ve etkin olmayan aktör görevli değildir. Çağıran: infoRequestReader(). */
  private async isAssignedToCase(tenantId: string, caseId: string, userId: string): Promise<boolean> {
    try {
      const where = await clientCaseObjectScope(this.prisma, tenantId, userId, caseId);
      return (await this.prisma.case.findFirst({ where, select: { id: true } })) !== null;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  /**
   * F08 K4: durum yazma yanıtının içeriği (aktörün görevli olduğu `assertActionScope` ile kesindir). Durum işareti gönderim
   * eşiğine bağlı değildir (D-3a); yükseltilmiş yetki burada sorgulanmaz, ADMIN dışındaki aktör dar içeriği alır. Tam içerik
   * okuma uçlarındadır.
   *
   * @remarks Çağrıldığı yerler: markAsResponded(), markAsNoResponse().
   */
  private statusResultReader(actor: ClientWorkspaceCommandActor): InfoRequestReader {
    return { assigned: true, canSend: decideClientWorkspaceCommand({ userId: actor.userId, role: actor.role, elevatedAuthority: false }).allowed };
  }

  /**
   * Dosya için talepleri getir
   * @remarks Caller: AddressDiscoveryController.getClientInfoRequestsForCase().
   */
  async getRequestsForCase(tenantId: string, caseId: string, actor?: ClientWorkspaceCommandActor, clientId?: string) {
    if (clientId !== undefined) {
      if (typeof clientId !== 'string' || !clientId) throw new BadRequestException('Müvekkil bağlamı geçersiz.');
      if (actor?.tenantId !== tenantId) throw new ForbiddenException('Aktör bağlamı geçersiz.');
      await assertClientObjectScope(this.prisma, tenantId, actor?.userId, clientId, caseId);
    }
    const rows = await this.prisma.clientInfoRequest.findMany({
      where: { tenantId, caseId, ...(clientId !== undefined ? { clientId } : {}) },
      include: {
        client: { select: { id: true, displayName: true } },
        debtor: { select: { id: true, name: true } },
      },
      orderBy: { sentAt: 'desc' },
    });
    if (rows.length === 0) return [];
    const reader = await this.infoRequestReader(tenantId, caseId, actor);
    // Kısıtlı profilde işlem uçları kapalıdır; okuma içeriği profile değil yetkiye bağlıdır.
    const operational = !limited && actor?.tenantId === tenantId && decideClientOperationalCommand({ userId: actor?.userId, role: actor?.role }).allowed;
    // GUVENLIK: okuma yolu da redakte edilir (duzeltme oncesi kayitlar baglanti tasiyabilir).
    return rows.map(row => ({ ...presentInfoRequest(row, reader), actions: {
      canSendReminder: row.status === 'SENT' && !limited && reader.canSend,
      canMarkResponded: row.status === 'SENT' && operational,
      canMarkNoResponse: row.status === 'SENT' && operational,
    } }));
  }

  /**
   * Derive both parents from storage even if a legacy caller omits the optional selectors.
   * Callers: sendReminder(), markAsResponded(), markAsNoResponse().
   */
  private async assertActionScope(
    db: Prisma.TransactionClient, tenantId: string, actor: ClientWorkspaceCommandActor,
    request: { clientId: string; caseId: string }, scope?: ClientInfoRequestActionScope,
  ): Promise<void> {
    if (scope !== undefined && (typeof scope.clientId !== 'string' || !scope.clientId || typeof scope.caseId !== 'string' || !scope.caseId)) {
      throw new BadRequestException('Dosya ve müvekkil bağlamı birlikte gerekli.');
    }
    if (scope !== undefined && (request.clientId !== scope.clientId || request.caseId !== scope.caseId)) throw new NotFoundException('Bilgi talebi bulunamadı');
    if (actor?.tenantId !== tenantId) throw new ForbiddenException('Aktör bağlamı geçersiz.');
    await assertOwnedObjectClientScope('Bilgi talebi bulunamadı', db, tenantId, actor.userId, request.clientId, request.caseId);
  }

  /**
   * Tek bir talebi getir
   * @remarks Caller: AddressDiscoveryController.getClientInfoRequest().
   */
  async getRequest(tenantId: string, requestId: string, actor?: ClientWorkspaceCommandActor) {
    const request = await this.prisma.clientInfoRequest.findFirst({
      where: { id: requestId, tenantId },
      include: {
        client: { select: { id: true, displayName: true } },
        debtor: { select: { id: true, name: true } },
        case: { select: { id: true, fileNumber: true } },
      },
    });

    if (!request) {
      throw new NotFoundException('Bilgi talebi bulunamadı');
    }

    // GUVENLIK: detay yolu da redakte edilir.
    return presentInfoRequest(request, await this.infoRequestReader(tenantId, request.caseId, actor));
  }
}
