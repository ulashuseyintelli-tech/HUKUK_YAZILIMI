import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { IsString, IsUUID, Length } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { AssignmentPoolService } from './assignment-pool.service';

class AssignFromPoolDto {
  @IsString() @Length(1, 128) poolId!: string;
  @IsUUID('4') idempotencyKey!: string;
}

@Controller('tasks')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class TaskPoolAssignmentController {
  constructor(private readonly pools: AssignmentPoolService) {}

  /** Çağıran: görev listesindeki elle başlatılan Havuza ata işlemi. */
  @Post(':id/assign-from-pool')
  async assign(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actor: string,
    @Param('id') taskId: string, @Body() body: AssignFromPoolDto) {
    return { success: true, data: await this.pools.assign(tenantId, actor, taskId, body) };
  }
}
