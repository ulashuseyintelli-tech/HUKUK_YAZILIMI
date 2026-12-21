import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { CaseModule } from "../case/case.module";
import { CaseViewScopeModule } from "../case/case-view-scope.module";
import { OfficeApprovalModule } from "../office-approval/office-approval.module";
import { TaskModule } from "../task/task.module";
import { WorkScopePermissionModule } from "../work-scope-permission/work-scope-permission.module";
import { OfficeLifecycleController } from "./office-lifecycle.controller";
import { OfficeLifecycleService } from "./office-lifecycle.service";
import { PersonAbsenceController } from "../person-absence/person-absence.controller";
import { PersonAbsenceService } from "../person-absence/person-absence.service";
import { AbsenceTransferService } from "../person-absence/absence-transfer.service";

@Module({
  imports: [PrismaModule, OfficeApprovalModule, TaskModule, CaseModule, CaseViewScopeModule, WorkScopePermissionModule],
  controllers: [OfficeLifecycleController, PersonAbsenceController],
  providers: [OfficeLifecycleService, PersonAbsenceService, AbsenceTransferService],
})
export class OfficeLifecycleModule {}
