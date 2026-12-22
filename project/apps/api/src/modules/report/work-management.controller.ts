import { Controller, Get, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkManagementService } from './work-management.service';

@Controller('reports')
@UseGuards(JwtAuthGuard)
export class WorkManagementController {
  constructor(private readonly service: WorkManagementService) {}

  /** Çağıran: uygulama içi yönetim özeti → GET /reports/work-management. */
  @Get('work-management')
  async getWorkManagement(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
  ) {
    return { success: true, ...await this.service.getWorkManagement(tenantId, actorId) };
  }
}
