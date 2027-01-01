import { Controller, Get, Post, Put, Delete, Body, Optional, Param, Query, UseGuards } from '@nestjs/common';
import { GroupService } from './group.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER grup oluşturamaz / güncelleyemez / silemez (3 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('groups')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class GroupController {
  constructor(
    private readonly service: GroupService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  // Tüm grupları listele. Kişinin görmediği müvekkilin kimliği yanıtta yoktur; süzgeçte var olmayan müvekkille aynıdır.
  @Get()
  async findAll(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('clientId') clientId?: unknown,
  ) {
    const data = await this.service.findAll(tenantId, userId, clientId);
    return { success: true, data };
  }

  // Grup detayı. Tanım büro düzeyidir (owner kapsam dışı kararı); içine gömülen DOSYA satırları (büro dosya no + icra dosya no)
  // kimliği bellidir → bayrak açıkken yalnız aktöre görünen dosyalardan gelir (K-EK-09 / R03 §3). Dosya sayısı değişmez.
  @Get(':id')
  async findOne(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, userId);
    const data = await this.service.findOne(tenantId, userId, id, caseFilter);
    return { success: true, data };
  }

  // Yeni grup oluştur
  @Post()
  async create(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: any,
  ) {
    const data = await this.service.create(tenantId, userId, body);
    return { success: true, data };
  }

  // Grup güncelle
  @Put(':id')
  async update(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    const data = await this.service.update(tenantId, userId, id, body);
    return { success: true, data };
  }

  // Grup sil
  @Delete(':id')
  async delete(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    await this.service.delete(tenantId, id);
    return { success: true, message: 'Grup silindi' };
  }
}

// Case-Group ilişkileri için ayrı controller
// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER dosyaya grup atayamaz / kaldıramaz (2 yazma). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller('cases/:caseId/groups')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class CaseGroupController {
  constructor(private readonly service: GroupService) {}

  // Dosyanın gruplarını getir
  @CaseViewScoped() // F02 P3-D3: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı 404)
  @Get()
  async getCaseGroups(@CurrentUser('tenantId') tenantId: string, @Param('caseId') caseId: string) {
    const data = await this.service.getCaseGroups(tenantId, caseId);
    return { success: true, data };
  }

  // Dosyaya grup ata
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Post(':groupId')
  async assignGroup(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('caseId') caseId: string,
    @Param('groupId') groupId: string,
  ) {
    const data = await this.service.assignGroupToCase(tenantId, caseId, groupId, userId);
    return { success: true, data };
  }

  // Dosyadan grup çıkar
  @CaseViewScoped() // K-EK-09: yazım dosya kapsamı ister (kapsam dışı / yok aynı 404)
  @Delete(':groupId')
  async removeGroup(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Param('groupId') groupId: string,
  ) {
    await this.service.removeGroupFromCase(tenantId, caseId, groupId);
    return { success: true, message: 'Grup çıkarıldı' };
  }
}
