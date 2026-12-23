import { Controller, Post, Body, Param, UseGuards, Req } from '@nestjs/common';
import { StageTriggerService, TriggerStageParams } from './stage-trigger.service';
import { AuthGuard } from '@nestjs/passport';
import { Request } from 'express';
import { CaseViewScoped } from '@/modules/case/case-view-scope.guard';

interface AuthRequest extends Request {
  user: { id: string; tenantId: string };
}

// K-EK-09 (owner 23.12.2026): üç uç dosyanın bakiye / masraf / politika kararını döner → dosya kapsamı ister (kapsam dışı / yok aynı 404).
@Controller('cases/:caseId')
@UseGuards(AuthGuard('jwt'))
export class StageTriggerController {
  constructor(private readonly stageTriggerService: StageTriggerService) {}

  /**
   * Stage event tetikle
   * POST /cases/:caseId/stage-trigger
   */
  @Post('stage-trigger')
  @CaseViewScoped()
  async triggerStage(
    @Param('caseId') caseId: string,
    @Body() body: TriggerStageParams,
    @Req() req: AuthRequest,
  ) {
    return this.stageTriggerService.triggerStage(req.user.tenantId, caseId, body, req.user.id);
  }

  /**
   * UYAP'a gönderim hazırlığı
   * POST /cases/:caseId/uyap/prepare
   */
  @Post('uyap/prepare')
  @CaseViewScoped()
  async prepareForUyap(
    @Param('caseId') caseId: string,
    @Req() req: AuthRequest,
  ) {
    return this.stageTriggerService.prepareForUyap(req.user.tenantId, caseId, req.user.id);
  }

  /**
   * Bakiyeden düşerek işlem yap
   * POST /cases/:caseId/operations
   */
  @Post('operations')
  @CaseViewScoped()
  async executeOperation(
    @Param('caseId') caseId: string,
    @Body() body: {
      operationCode: string;
      amount: number;
      description?: string;
    },
    @Req() req: AuthRequest,
  ) {
    return this.stageTriggerService.triggerStage(req.user.tenantId, caseId, {
      eventCode: body.operationCode,
      params: {
        estimatedAmount: body.amount,
        notes: body.description,
      },
    }, req.user.id);
  }
}
