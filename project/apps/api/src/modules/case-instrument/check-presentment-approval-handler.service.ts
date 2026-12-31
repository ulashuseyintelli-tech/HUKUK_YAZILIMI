import { Injectable, OnModuleInit } from '@nestjs/common';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { CaseInstrumentService } from './case-instrument.service';

/** S32: onaylanan ibraz günü değişikliğini karar işlemi içinde uygulayan işleyiciyi kaydeder. Çağrıldığı yerler: NestJS modül açılışı. */
@Injectable()
export class CheckPresentmentApprovalHandlerService implements OnModuleInit {
  constructor(private readonly instruments: CaseInstrumentService, private readonly domainSync: OfficeApprovalDomainSyncService) {}

  onModuleInit(): void {
    this.domainSync.registerCheckPresentmentChangeHandler((tx, req) => this.instruments.applyApprovedPresentmentChangeInTx(tx, req));
  }
}
