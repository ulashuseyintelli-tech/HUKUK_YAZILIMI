import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, Matches, MaxLength } from 'class-validator';
import { F03ReadGuard } from '../../common/f03-read.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { ExpenseSendClosureService } from './expense-send-closure.service';

interface AuthRequest { user: { id: string; tenantId: string } }

export class CloseExpenseSendDto {
  @IsString()
  @Matches(/\S/)
  notificationId!: string;

  /** Büro içi gerekçe; müvekkile gösterilmez. */
  @IsString({ message: 'Kapatma gerekçesini yazın.' })
  @Matches(/\S/, { message: 'Kapatma gerekçesini yazın.' })
  @MaxLength(500, { message: 'Kapatma gerekçesi en çok 500 karakter olabilir.' })
  reason!: string;
}

/** F07 K2 — sonucu belirsiz masraf gönderimleri. Dosya kapsamı ve kapatma yetkisi serviste, yazma işleminin içinde denetlenir. */
@Controller('expense-requests')
@UseGuards(AuthGuard('jwt'), F03ReadGuard, ViewerWriteDenyGuard)
export class ExpenseSendClosureController {
  constructor(private readonly service: ExpenseSendClosureService) {}

  /** GET /expense-requests/:id/send-closure */
  @Get(':id/send-closure')
  view(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.service.view(req.user.tenantId, req.user.id, id);
  }

  /** POST /expense-requests/:id/close-send */
  @Post(':id/close-send')
  close(@Req() req: AuthRequest, @Param('id') id: string, @Body() dto: CloseExpenseSendDto) {
    return this.service.close(req.user.tenantId, req.user.id, id, dto);
  }
}
