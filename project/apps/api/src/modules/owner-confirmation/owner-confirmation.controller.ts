import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { DecideOwnerConfirmationDto } from './dto/decide-owner-confirmation.dto';
import { OwnerConfirmationService } from './owner-confirmation.service';

/** Takvim onayı ve hukukçu incelemesi. Herkes okur; kararı servis yalnız yetkili sahibe yazdırır. */
@Controller('owner-confirmations')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class OwnerConfirmationController {
  constructor(private readonly service: OwnerConfirmationService) {}

  @Get()
  list(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string) {
    return this.service.list(tenantId, userId);
  }

  @Post()
  decide(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') userId: string, @Body() dto: DecideOwnerConfirmationDto) {
    return this.service.decide(tenantId, userId, dto);
  }
}
