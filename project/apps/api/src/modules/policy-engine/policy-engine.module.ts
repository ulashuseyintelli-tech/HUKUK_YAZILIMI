import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { SCHEDULE_OPTIONS } from '../../common/interactive-only';
import { PrismaModule } from '../../prisma/prisma.module';
import { CasePolicyEngine } from './case-policy-engine.service';
import { EffectivePermissionResolver } from './effective-permission-resolver.service';
import { PolicyEngineController } from './policy-engine.controller';
import { FactStoreService, ComputedFactRegistry, UyapAvailabilityService } from './fact-store';
import { DecisionLoggerService, ExecutionRecorderService, DecisionLogRetentionService } from './decision-logger';
import { StateMachineService } from './state-machine';
import { GateCheckerService } from './gate-checker';
import { RuleEngineService } from './rule-engine';
import { CpeRequiredGuard } from './decorators/cpe-required.guard';
import { DeprecatedUsageTrackerService } from './deprecated-usage-tracker.service';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
import { InterestEngineModule } from '../interest-engine/interest-engine.module';

/**
 * Case Policy Engine Module
 * 
 * Merkezi karar motoru - sistemdeki tüm aksiyonlar için tek otorite.
 * 
 * Components:
 * - CasePolicyEngine: Ana servis
 * - FactStoreService: Fact depolama ve sorgulama
 * - ComputedFactRegistry: Computed fact provider'ları
 * - StateMachineService: State transition yönetimi
 * - GateCheckerService: Gate kontrolleri
 * - RuleEngineService: Kural değerlendirme
 * - DecisionLoggerService: Karar loglama
 * - ExecutionRecorderService: Execution kaydı (idempotency)
 * - DeprecatedUsageTrackerService: Eski servis kullanım takibi
 * 
 * @see docs/decision-point-inventory.md
 * @see docs/high-risk-action-matrix.md
 * @see .kiro/specs/case-policy-engine/design.md
 */
@Module({
  imports: [
    CaseViewScopeModule, // F02 P3 tarama: dosya kapısı
    InterestEngineModule, // kalan borcun tek kaynağı (CaseBalanceService)
    PrismaModule,
    ScheduleModule.forRoot(SCHEDULE_OPTIONS),
  ],
  controllers: [
    PolicyEngineController,
  ],
  providers: [
    // Core services
    CasePolicyEngine,
    // P2a: per-user Guided-Open resolver (observe core; hiçbir controller/guard çağırmaz)
    EffectivePermissionResolver,

    // Fact Store
    FactStoreService,
    ComputedFactRegistry,
    UyapAvailabilityService,
    
    // State Machine
    StateMachineService,
    
    // Gate Checker
    GateCheckerService,
    
    // Rule Engine
    RuleEngineService,
    
    // Decision Logger
    DecisionLoggerService,
    ExecutionRecorderService,
    DecisionLogRetentionService,
    
    // Guards
    CpeRequiredGuard,
    
    // Deprecated Usage Tracker
    DeprecatedUsageTrackerService,
  ],
  exports: [
    CasePolicyEngine,
    EffectivePermissionResolver,
    FactStoreService,
    StateMachineService,
    GateCheckerService,
    RuleEngineService,
    DecisionLoggerService,
    ExecutionRecorderService,
    DecisionLogRetentionService,
    CpeRequiredGuard,
    DeprecatedUsageTrackerService,
    // UYAP-CPE-AUTHORITY-FACT-BRIDGE-I01: authority-aware computed fact provider'lar kendi
    // bounded context'lerinden (UyapModule) register edilir. Registry export'u ters bagimlilik
    // OLUSTURMAZ — PolicyEngineModule UyapModule'u import etmez.
    ComputedFactRegistry,
    // UYAP-AUTHORITY-FRESHNESS-TX-I01: TX-1 revalidation, operasyonel erisilebilirlik
    // sinyalini Phase 1 ile AYNI kaynaktan okumak zorundadir; ikinci bir okuyucu
    // uretilirse iki farkli "available" tanimi olusur. Salt-okuma servisi; ters
    // bagimlilik OLUSTURMAZ (PolicyEngineModule UyapModule'u import ETMEZ).
    UyapAvailabilityService,
  ],
})
export class PolicyEngineModule {}
