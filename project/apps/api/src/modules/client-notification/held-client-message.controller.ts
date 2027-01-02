import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Equals, IsString, Matches } from 'class-validator';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CLIENT_WORKSPACE_COMMAND } from '../client/client-workspace-command-authority';
import { ClientNotificationAuthorityAdapter } from './client-notification-authority.adapter';
import { HeldClientMessageService } from './held-client-message.service';

interface AuthRequest { user: { id: string; tenantId: string; role?: string } }

export class SendHeldClientMessageDto {
  /** Onaylanan önizlemenin özeti. */
  @IsString() @Matches(/^[a-f0-9]{64}$/)
  contentHash!: string;

  @Equals(true, { message: 'Alıcıyı ve metni kontrol ettiğinizi onaylayın.' })
  confirmed!: true;
}

/** Soru 15 (A) — ortak dosyada bekletilen mali iletiler. Dosya, sorumlu avukat ve müvekkil mali izni kapıları serviste, gönderimde kilit altındadır. */
@Controller('cases/:caseId/held-client-messages')
@UseGuards(AuthGuard('jwt'), F03ReadGuard, ViewerWriteDenyGuard)
export class HeldClientMessageController {
  constructor(private readonly service: HeldClientMessageService, private readonly authority: ClientNotificationAuthorityAdapter) {}

  /** GET /cases/:caseId/held-client-messages */
  @Get()
  list(@Req() req: AuthRequest, @Param('caseId') caseId: string) {
    return this.service.list({ userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role }, caseId);
  }

  /** POST /cases/:caseId/held-client-messages/:id/send */
  @Post(':id/send')
  send(@Req() req: AuthRequest, @Param('caseId') caseId: string, @Param('id') id: string, @Body() dto: SendHeldClientMessageDto) {
    const actor = { userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role };
    return this.authority.run(actor, `held-client-message:${id}`, CLIENT_WORKSPACE_COMMAND.NOTIFICATION_SEND_EMAIL,
      () => this.service.send(actor, caseId, id, dto.contentHash),
      ({ status, clientId }) => ({ status, clientId, caseId }));
  }
}
