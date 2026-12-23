import { Controller, Get, Post, Put, Delete, Body, Param, UseGuards, Request, Query, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { getRequestId } from '../../common/request-id.middleware';
import { StaffService } from './staff.service';
import { StaffType } from '@prisma/client';
import { OfficeF01AuthorizationGuard } from '../office-approval/office-f01-authorization.guard';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { projectStaffRowForActor, projectStaffRowsForActor } from './staff-public-projection';
import { CreateStaffDto, ReactivateStaffDto, ReopenStaffAccountDto, UpdateStaffDto, UpdateStaffOrderDto } from './dto/staff.dto';

@Controller('staff')
@UseGuards(JwtAuthGuard)
export class StaffController {
  constructor(
    private staffService: StaffService,
    // P5-B04 (S3): okuma yüzeyi kapı DEĞİL projeksiyon — aktörün F01 yetkisi burada
    // sorulur, yanıt alan-daraltmasından geçer. Mutasyon kapısı (F01 guard) DEĞİŞMEZ.
    private officeApproval: OfficeApprovalService,
  ) {}

  // Tüm personeli listele
  // FINAL-R01 D03-e: `includeInactive=true` pasif kartları da döndürür (avukat listesindeki emsalin eşi). Pasif liste
  // yalnız F01 yetkilisinindir: yetkisiz istek sessizce aktif listeye düşürülmez, 403 alır. Parametresiz liste değişmez.
  @Get()
  async findAll(@Request() req: any, @Query('type') type?: string, @Query('includeInactive') includeInactive?: string) {
    const tenantId = req.user.tenantId;
    const authorized = await this.officeApproval.isF01ActorAuthorized(req.user.id, tenantId);
    if (includeInactive === 'true') {
      if (!authorized) throw new ForbiddenException('Pasif personel kartlarını görme yetkiniz yok.');
      const all = await this.staffService.findAll(tenantId, true);
      return { data: projectStaffRowsForActor(type ? all.filter((row) => row.staffType === type) : all, authorized) };
    }
    const rows = type
      ? await this.staffService.findByType(tenantId, type as StaffType)
      : await this.staffService.findAll(tenantId);
    // P5-B04 (S3): F01-yetkisiz aktöre yetki bayrakları + tckn anahtarı düşürülür;
    // yetkili aktörün yanıtı birebir bugünkü gibidir.
    return { data: projectStaffRowsForActor(rows, authorized) };
  }

  // Tek personel getir
  @Get(':id')
  async findOne(@Request() req: any, @Param('id') id: string) {
    const tenantId = req.user.tenantId;
    const staff = await this.staffService.findOne(id, tenantId);
    if (!staff) {
      throw new NotFoundException('Personel bulunamadı');
    }
    const authorized = await this.officeApproval.isF01ActorAuthorized(req.user.id, tenantId);
    return { data: projectStaffRowForActor(staff, authorized) };
  }

  // Yeni personel ekle
  @Post()
  @UseGuards(OfficeF01AuthorizationGuard)
  async create(@Request() req: any, @Body() body: CreateStaffDto) {
    const tenantId = req.user.tenantId;
    const staff = await this.staffService.create(tenantId, body, {
      userId: req.user.id, role: req.user.role, requestId: getRequestId(req) ?? randomUUID(), source: 'OFFICE',
    });
    return { data: staff };
  }

  // Personel güncelle
  @Put(':id')
  @UseGuards(OfficeF01AuthorizationGuard)
  async update(@Request() req: any, @Param('id') id: string, @Body() body: UpdateStaffDto) {
    const tenantId = req.user.tenantId;
    const staff = await this.staffService.update(id, tenantId, body, {
      userId: req.user.id, role: req.user.role, requestId: getRequestId(req) ?? randomUUID(), source: 'OFFICE',
    });
    return { data: staff };
  }

  // Personel sil
  @Delete(':id')
  @UseGuards(OfficeF01AuthorizationGuard)
  async remove(@Request() req: any, @Param('id') id: string) {
    const tenantId = req.user.tenantId;
    await this.staffService.remove(id, tenantId, {
      userId: req.user.id,
      role: req.user.role,
      // Normal runtime'da RequestIdMiddleware değeri taşınır. Doğrudan Nest HTTP
      // fixture'ında middleware yoksa deactivation yine izlenebilir tekil id üretir.
      requestId: getRequestId(req) ?? randomUUID(),
    });
    return { success: true };
  }

  // O-5: pasif personeli yöneticinin gözden geçirdiği izinlerle yeniden etkinleştir. Pasifleştirme ile
  // AYNI F01 kapısı; giriş hesabı / rol / büro geneli grant DEĞİŞMEZ (yanıt gerçek durumu taşır).
  @Post(':id/reactivate')
  @UseGuards(OfficeF01AuthorizationGuard)
  async reactivate(@Request() req: any, @Param('id') id: string, @Body() body: ReactivateStaffDto) {
    const tenantId = req.user.tenantId;
    const result = await this.staffService.reactivate(id, tenantId, body, {
      userId: req.user.id,
      role: req.user.role,
      requestId: getRequestId(req) ?? randomUUID(),
    });
    return { data: result };
  }

  // O-5b: kapalı giriş hesabını açma incelemesi (salt okuma). F01 kapısı + serviste GÜNCEL DB rolü ADMIN;
  // rol, hesap durumu ve F02 büro geneli ALLOW izinleri parmak iziyle döner (parola / e-posta / TCKN yok).
  @Get(':id/account-reopen-review')
  @UseGuards(OfficeF01AuthorizationGuard)
  async accountReopenReview(@Request() req: any, @Param('id') id: string) {
    return { data: await this.staffService.reviewAccountReopen(id, req.user.tenantId, req.user.id) };
  }

  // O-5b: incelenmiş hesabı aç — hesap açma, tokenVersion artışı, seçilmeyen ALLOW'ların sona ermesi, sıfırlama
  // belirteçlerinin iptali ve denetim TEK transaction'da. F01 kapısı + serviste aynı tx içinde GÜNCEL DB rolü ADMIN.
  @Post(':id/account-reopen')
  @UseGuards(OfficeF01AuthorizationGuard)
  async reopenAccount(@Request() req: any, @Param('id') id: string, @Body() body: ReopenStaffAccountDto) {
    const tenantId = req.user.tenantId;
    const result = await this.staffService.reopenAccount(id, tenantId, body, {
      userId: req.user.id,
      role: req.user.role,
      requestId: getRequestId(req) ?? randomUUID(),
    });
    return { data: result };
  }

  // Sıralama güncelle
  @Put('order/update')
  @UseGuards(OfficeF01AuthorizationGuard)
  async updateOrder(@Request() req: any, @Body() body: UpdateStaffOrderDto) {
    const tenantId = req.user.tenantId;
    await this.staffService.updateOrder(tenantId, body.staffIds);
    return { success: true };
  }
}
