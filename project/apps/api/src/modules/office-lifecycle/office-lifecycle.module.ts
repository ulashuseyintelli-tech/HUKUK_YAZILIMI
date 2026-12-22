import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { CaseModule } from "../case/case.module";
import { CaseViewScopeModule } from "../case/case-view-scope.module";
import { OfficeApprovalModule } from "../office-approval/office-approval.module";
import { TaskModule } from "../task/task.module";
import { WorkScopePermissionModule } from "../work-scope-permission/work-scope-permission.module";
import { OfficeLifecycleController } from "./office-lifecycle.controller";
import { OfficeLifecycleService } from "./office-lifecycle.service";

@Module({
  imports: [PrismaModule, OfficeApprovalModule, TaskModule, CaseModule, CaseViewScopeModule, WorkScopePermissionModule],
  controllers: [OfficeLifecycleController],
  providers: [OfficeLifecycleService],
})
export class OfficeLifecycleModule {}
