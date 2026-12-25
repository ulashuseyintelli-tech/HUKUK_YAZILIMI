import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { ClientNotificationModule } from '../client-notification/client-notification.module';
import { OfficeModule } from '../office/office.module';
// G7 (İ12): manuel aylık teslim ucunun yetki eşiği `OfficeApprovalService.isApproverEligible`
// üzerinden ölçülür (scheduler manuel-run ile AYNI model). OfficeApprovalModule client-statement'e
// bağımlı DEĞİLDİR → döngüsel bağımlılık oluşmaz.
import { OfficeApprovalModule } from '../office-approval/office-approval.module';
import { InterestEngineModule } from '../interest-engine/interest-engine.module';
import { ClientStatementNativeController } from './client-statement-native.controller';
import { ClientStatementNativeService } from './client-statement-native.service';
import { ClientStatementNativeMonthlyService } from './client-statement-native-monthly.service';
import { ClientStatementController } from './client-statement.controller';
import { ClientStatementService } from './client-statement.service';
import { ClientStatementReviewService } from './client-statement-review.service';
import { ClientStatementPdfService } from './client-statement-pdf.service';
import {
  ClientStatementMonthlyDeliveryService,
  CLIENT_STATEMENT_DELIVERY_LEDGER_PORT,
  CLIENT_STATEMENT_DELIVERY_PORT,
} from './client-statement-monthly-delivery.service';
import { ClientStatementNotificationDeliveryAdapter } from './client-statement-notification-delivery.adapter';
import { ClientStatementPrismaDeliveryLedgerAdapter } from './client-statement-prisma-delivery-ledger.adapter';
import { CaseViewScopeModule } from '../case/case-view-scope.module';

/**
 * Müvekkil Ekstresi modülü. Dosya ekstresi oluşturma otomatik e-posta tetiklemez (CL-R08).
 * Bağımsız modül (K-M1). Aylık PDF teslimi için ClientNotificationModule + OfficeModule korunur.
 *
 * CAD C3-B04: aylık koşu (ClientStatementMonthlyDeliveryService) VARSAYILAN KAPALI'dır —
 * `CLIENT_STATEMENT_MONTHLY_DELIVERY` env'i açıkça 'true' değilse CRON KAYDI BİLE
 * yapılmaz (kanonik cron envanteri W3-F03 doğrulaması değişmez).
 *
 * Teslim portu (CLIENT_STATEMENT_DELIVERY_PORT) owner ratifikasyonuyla (OPTION A)
 * MEVCUT bildirim zincirine bağlanmıştır: dispatcher → ClientNotificationService.
 * X3-B03 kalıcı Prisma defterini CLIENT_STATEMENT_DELIVERY_LEDGER_PORT'a bağlar;
 * defter yalnız claim/retry metadata'sı taşır, PDF/body içeriği taşımaz. Doğrudan
 * provider çağrısı YASAK. Portlar kayıtlı olsa da aylık koşu bayrağı KAPALI olduğu
 * için production'da hiçbir mail üretilmez/gönderilmez.
 */
@Module({
  imports: [CaseViewScopeModule, PrismaModule, ClientNotificationModule, OfficeModule, OfficeApprovalModule, InterestEngineModule],
  controllers: [ClientStatementController, ClientStatementNativeController],
  providers: [
    ClientStatementNativeService,
    ClientStatementNativeMonthlyService,
    ClientStatementService,
    ClientStatementReviewService,
    ClientStatementPdfService,
    ClientStatementMonthlyDeliveryService,
    ClientStatementNotificationDeliveryAdapter,
    ClientStatementPrismaDeliveryLedgerAdapter,
    { provide: CLIENT_STATEMENT_DELIVERY_PORT, useExisting: ClientStatementNotificationDeliveryAdapter },
    { provide: CLIENT_STATEMENT_DELIVERY_LEDGER_PORT, useExisting: ClientStatementPrismaDeliveryLedgerAdapter },
  ],
  exports: [ClientStatementService],
})
export class ClientStatementModule {}
