import { TaskModule } from '../task/task.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
import { WorkScopePermissionModule } from '../work-scope-permission/work-scope-permission.module';
import { Module } from '@nestjs/common';
import { ReportService } from './report.service';
import { WorkManagementController } from './work-management.controller';
import { WorkManagementService } from './work-management.service';
import { ReportController } from './report.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { CollectionModule } from '../collection/collection.module';
import { InterestEngineModule } from '../interest-engine/interest-engine.module';
import { ValidationGateModule } from '../validation-gate/validation-gate.module'; // D4e-8: pre-haciz risk dağılım teşhisi
// WP-4d-2: warn-only diagnostic audit (PERMISSION_WOULD_DENY) için.
import { PermissionDiagnosticsModule } from '../permission-diagnostics/permission-diagnostics.module';

@Module({
  // G3b: CollectionModule → ReportService, kanonik mahsup kırılımı için
  // CollectionService.getCollectedBreakdown'ı kullanır.
  // InterestEngineModule → dosya borç raporu ve faiz raporunun faizi (CaseBalanceService).
  // D4e-8: ValidationGateModule → checkPreHacizIntelligence yeniden çalıştırma (cycle yok: yalnız Prisma).
  imports: [PrismaModule, TaskModule, CaseViewScopeModule, WorkScopePermissionModule, CollectionModule, InterestEngineModule, ValidationGateModule, PermissionDiagnosticsModule],
  controllers: [ReportController, WorkManagementController],
  providers: [ReportService, WorkManagementService],
  exports: [ReportService],
})
export class ReportModule {}
