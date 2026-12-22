import { Module } from "@nestjs/common";
import { AssignmentPoolService } from "./assignment-pool.service";
import { AssignmentPoolController } from "./assignment-pool.controller";
import { TaskPoolAssignmentController } from "./task-pool-assignment.controller";
import { TaskAssignmentService } from "./task-assignment.service";
import { PersonAvailabilityService } from "../person-availability/person-availability.service";
import { ConfirmationTokenService } from "../permission-diagnostics/guided-edge/confirmation-token.service";
import { TaskService } from "./task.service";
import { TaskController } from "./task.controller";
import { WorkScopePermissionModule } from "@/modules/work-scope-permission/work-scope-permission.module";
// F02 P3 tarama S10: görev yanıtına gömülen dosya nesnesi dosya görünüm kapsamına bağlıdır (CaseViewScopeService; döngü yok).
import { CaseViewScopeModule } from "@/modules/case/case-view-scope.module";

@Module({
  imports: [WorkScopePermissionModule, CaseViewScopeModule],
  controllers: [TaskController, AssignmentPoolController, TaskPoolAssignmentController],
  providers: [ConfirmationTokenService, TaskService, AssignmentPoolService, TaskAssignmentService, PersonAvailabilityService],
  exports: [TaskService, TaskAssignmentService, PersonAvailabilityService],
})
export class TaskModule {}
