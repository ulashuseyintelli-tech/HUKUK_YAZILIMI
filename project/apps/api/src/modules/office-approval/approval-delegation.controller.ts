import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsISO8601, IsString, Matches, MaxLength,
} from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  ApprovalDelegationManagementService, type CreateDelegationInput, WITH_TIME_ZONE,
} from './approval-delegation-management.service';
import { DELEGABLE_ACTIONS } from './approval-delegation-policy';

class CreateDelegationDto implements CreateDelegationInput {
  @IsString()
  @Matches(/^\S+$/)
  @MaxLength(128)
  delegateUserId!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @ArrayUnique()
  @IsIn(DELEGABLE_ACTIONS, { each: true })
  actionCodes!: string[];

  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(WITH_TIME_ZONE, { message: 'Saat dilimi zorunludur.' })
  startsAt!: string;

  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(WITH_TIME_ZONE, { message: 'Saat dilimi zorunludur.' })
  endsAt!: string;
}

// Global ValidationPipe yabancı alanları reddeder. İptalin gövdesinde aktör veya başka bir girdi yoktur.
class RevokeDelegationDto {}

@Controller('approval-delegations')
@UseGuards(JwtAuthGuard)
export class ApprovalDelegationController {
  constructor(private readonly service: ApprovalDelegationManagementService) {}

  /** Çağrıldığı yerler: GET /approval-delegations (kendi gelen ve giden devirleri). */
  @Get()
  async list(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actorUserId: string) {
    return { success: true, data: await this.service.list(tenantId, actorUserId) };
  }

  /** Çağrıldığı yerler: GET /approval-delegations/candidates (uygun avukatlar). */
  @Get('candidates')
  async candidates(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actorUserId: string) {
    return { success: true, data: await this.service.candidates(tenantId, actorUserId) };
  }

  /** Çağrıldığı yerler: POST /approval-delegations (kendi onay yetkisini devretme). */
  @Post()
  async create(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Body() input: CreateDelegationDto,
  ) {
    return { success: true, data: await this.service.create(tenantId, actorUserId, input) };
  }

  /** Çağrıldığı yerler: POST /approval-delegations/:id/revoke (kendi verdiği devri iptal etme). */
  @Post(':id/revoke')
  async revoke(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorUserId: string,
    @Param('id') id: string,
    @Body() _input: RevokeDelegationDto,
  ) {
    return { success: true, data: await this.service.revoke(tenantId, actorUserId, id) };
  }
}
