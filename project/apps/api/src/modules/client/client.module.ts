import { OfficeWorkPoolModule } from '../office/work-pool/office-work-pool.module';
import { Module } from '@nestjs/common';
import { ClientAddressController } from './client-address.controller';
import { ClientAddressService } from './client-address.service';
import { ClientBankAccountController } from './client-bank-account.controller';
import { ClientBankAccountService } from './client-bank-account.service';
import { ClientController } from './client.controller';
import { ClientService } from './client.service';
// F06 R03 PR-6 (CL-R06): müvekkilin dosyaları okuması — dosya görünüm kapsamı CaseViewScopeModule'den (CaseModule içe aktarılmaz; döngü yok).
import { ClientCasesReadService } from './client-cases-read.service';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
// C3-B01 (§13/5): KVKK açık rıza kaydı — registry + consent servis/controller.
import { ClientConsentController } from './client-consent.controller';
import { ClientConsentService } from './client-consent.service';
// C3-B02 (§13/6): aydınlatma versiyon/teslim + ilgili kişi başvuru akışı.
import { ClientDisclosureService } from './client-disclosure.service';
import { ClientDataSubjectRequestService } from './client-data-subject-request.service';
import { ClientKvkkRightsController } from './client-kvkk-rights.controller';
// C3-B03 (§13/8): legal hold + on-demand 8-koşullu silme değerlendirme kapısı.
import { ClientLegalHoldController } from './client-legal-hold.controller';
import { ClientLegalHoldService } from './client-legal-hold.service';
// C3-B04 (§13/7): özel nitelikli veri — sınıflandırma + erişim kapısı + şifreli saklama.
import { ClientSpecialCategoryController } from './client-special-category.controller';
import { ClientSpecialCategoryService } from './client-special-category.service';
import { ClientSpecialCategoryAccessController } from './client-special-category-access.controller';
import { ClientSpecialCategoryAccessService } from './client-special-category-access.service';
// C3-B05 (§13/9): vekâletname↔capability binding — tek fail-closed efektif yetki kapısı.
import { ClientPoaCapabilityController } from './client-poa-capability.controller';
import { ClientPoaCapabilityService } from './client-poa-capability.service';
// C3-B06 (§13/10): UYAP aktarım gate'i — CLIENT tarafı (UYAP domain-law'ına dokunulmaz).
import { ClientUyapTransferGateService } from './client-uyap-transfer-gate.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { ClientIntakeLinkModule } from '../client-intake-link/client-intake-link.module';
import { OfficeApprovalModule } from '../office-approval/office-approval.module';
import { EscalationModule } from '../escalation/escalation.module';
import { PoaExpiryDeliveryService } from '../automation/poa-expiry-delivery.service';
import { ClientNotificationModule } from '../client-notification/client-notification.module';
import { PoaModule } from '../poa/poa.module';

@Module({
  imports: [OfficeWorkPoolModule, PrismaModule, AuditModule, ClientIntakeLinkModule, OfficeApprovalModule, EscalationModule, ClientNotificationModule, PoaModule, CaseViewScopeModule],
  // ROUTE PRECEDENCE (CAD-BACKEND-ROUTE-SHADOW-REMEDIATION-R01): ClientKvkkRightsController ve
  // ClientLegalHoldController, ClientController'DAN ÖNCE kayıtlı olmalıdır. NestJS controller'ları
  // dizi sırasıyla kaydeder; ClientController'ın `@Get(':id')` catch-all'u, sonra kaydedilen
  // tek-segment statik collection route'larını gölgeler (`/clients/disclosure-texts`,
  // `/clients/data-subject-requests`, `/clients/legal-holds` → 404 "Müvekkil bulunamadı").
  // Bu iki controller'ı öne almak statikleri `:id`'den önce kaydeder; sıra DEĞİŞTİRİLMEMELİDİR.
  controllers: [ClientKvkkRightsController, ClientLegalHoldController, ClientController, ClientAddressController, ClientBankAccountController, ClientConsentController, ClientSpecialCategoryController, ClientSpecialCategoryAccessController, ClientPoaCapabilityController],
  providers: [ClientService, ClientCasesReadService, ClientAddressService, ClientBankAccountService, PoaExpiryDeliveryService, ClientConsentService, ClientDisclosureService, ClientDataSubjectRequestService, ClientLegalHoldService, ClientSpecialCategoryService, ClientSpecialCategoryAccessService, ClientPoaCapabilityService, ClientUyapTransferGateService],
  exports: [ClientService, ClientConsentService, ClientDisclosureService, ClientDataSubjectRequestService, ClientLegalHoldService, ClientSpecialCategoryService, ClientPoaCapabilityService, ClientUyapTransferGateService],
})
export class ClientModule {}
