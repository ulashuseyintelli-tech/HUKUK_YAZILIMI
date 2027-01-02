import { OfficeWorkPoolModule } from '../office/work-pool/office-work-pool.module';
import { Module, forwardRef } from "@nestjs/common";
import { ScheduleModule } from "@nestjs/schedule";
import { SCHEDULE_OPTIONS } from "../../common/interactive-only";
import { PrismaModule } from "../../prisma/prisma.module";
import { AutomationService } from "./automation.service";
import { WorkflowEngine } from "./workflow-engine.service";
import { RuleEngine } from "./rule-engine.service";
import { AutomationController } from "./automation.controller";
import { ExpenseRequestModule } from "../expense-request/expense-request.module";
import { PolicyEngineModule } from "../policy-engine/policy-engine.module";
import { EscalationModule } from "../escalation/escalation.module";
import { PoaExpiryDeliveryService } from "./poa-expiry-delivery.service";
import { DebtorModule } from "../debtor/debtor.module";
import { LegalDeadlineModule } from "../legal-deadline/legal-deadline.module";
import { InterestEngineModule } from "../interest-engine/interest-engine.module";
import { CaseViewScopeModule } from "../case/case-view-scope.module";

/**
 * Automation Module
 * 
 * Otomatik iÅŸ akÄ±ÅŸÄ± yÃ¶netimi.
 * 
 * CPE Entegrasyonu:
 * - WorkflowEngine tÃ¼m otomatik aksiyonlar iÃ§in CPE gate kontrolÃ¼ yapar
 * - HIGH risk aksiyonlar (haciz, satÄ±ÅŸ) iÃ§in CPE onayÄ± zorunludur
 * 
 * @deprecated RuleEngine (automation) â†’ CPE RuleEngine'e taÅŸÄ±ndÄ±
 * @see ARCHITECTURE.md
 */
@Module({
  imports: [
    OfficeWorkPoolModule,
    CaseViewScopeModule, // F02 P3 tarama: dosya kapısı
    ScheduleModule.forRoot(SCHEDULE_OPTIONS),
    PrismaModule,
    InterestEngineModule, // S30-A: risk puanı hesaplanmış borca dayanır
    forwardRef(() => ExpenseRequestModule),
    forwardRef(() => PolicyEngineModule), // CPE entegrasyonu iÃ§in
    EscalationModule,
    DebtorModule,
    LegalDeadlineModule,
  ],
  controllers: [AutomationController],
  providers: [AutomationService, WorkflowEngine, RuleEngine, PoaExpiryDeliveryService],
  exports: [AutomationService, WorkflowEngine],
})
export class AutomationModule {}
