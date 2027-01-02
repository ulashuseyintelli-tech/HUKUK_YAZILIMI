import { Injectable, OnModuleInit } from '@nestjs/common';
import { EXPENSE_PAYMENT_CORRECTION_ACTION_CODE } from '../office-approval/ledger-correction-approval';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { ExpenseRequestService } from './expense-request.service';

/**
 * R06b A1 — onaylanan ödeme düzeltmesinin işleyicisini onay motoruna kaydeder. İşleyici karar işleminin içinde çalışır; fırlatırsa
 * karar dahil hiçbir kayıt kalmaz. Çağrıldığı yer: ExpenseRequestModule açılışı.
 */
@Injectable()
export class ExpensePaymentCorrectionApprovalHandler implements OnModuleInit {
  constructor(private readonly expenses: ExpenseRequestService, private readonly domainSync: OfficeApprovalDomainSyncService) {}

  onModuleInit(): void {
    this.domainSync.registerLedgerCorrectionHandler(EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, (tx, req) => this.expenses.applyApprovedPaymentCorrection(tx, req));
  }
}
