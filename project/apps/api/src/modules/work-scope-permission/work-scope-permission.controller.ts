import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { WorkScopePermissionService } from './work-scope-permission.service';

interface AuthRequest {
  user: { id: string; tenantId: string; role?: string };
}

/**
 * F02-B-1 (owner kararı 2026-10-29/30) — büro geneli görünüm izinleri ürün yolu (büro ayarları kişi kartı).
 * Yetki SERVİS girişinde (GÜNCEL DB rolü ADMIN, tx içinde); controller yalnız JWT aktörünü iletir. VIEWER yazamaz
 * (B4/B6 `ViewerWriteDenyGuard`). Bu uçlar hiçbir listeyi genişletmez; yalnız grant kaydını yönetir (kapsam etkinleştirmesi
 * ayrı dilim + ayrı yayın yetkisi — G3). Görev/masraf view_all izinleri MÜVEKKİL okuma ya da dosyaya bağlama yetkisi VERMEZ.
 */
@Controller('office/view-all-permissions')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class WorkScopePermissionController {
  constructor(private readonly permissions: WorkScopePermissionService) {}

  /** Caller: büro ayarları kişi kartı (ADMIN). GET /office/view-all-permissions?personType=lawyer|staff&personId=... */
  @Get()
  describe(@Req() req: AuthRequest, @Query('personType') personType: unknown, @Query('personId') personId: unknown) {
    return this.permissions.describe(req.user.tenantId, req.user.id, { personType, personId });
  }

  /** Caller: kişi kartı "Müvekkil Mali Bilgileri" bölümü (ADMIN). GET /office/view-all-permissions/clients?search=&page= */
  @Get('clients')
  listClients(@Req() req: AuthRequest, @Query('search') search: unknown, @Query('page') page: unknown) {
    return this.permissions.listClients(req.user.tenantId, req.user.id, { search, page });
  }

  /** Caller: Büro Ayarları › Mali izinler raporu (S17; yalnız mali yetki sahibi, salt okunur). GET /office/view-all-permissions/finance-grants */
  @Get('finance-grants')
  financeGrantReport(@Req() req: AuthRequest) {
    return this.permissions.financeGrantReport(req.user.tenantId, req.user.id);
  }

  /** Caller: Büro Ayarları › SMTP ve SMS bölümleri (S39; ADMIN): gönderim ayarı bu kişiye açık mı. GET /office/view-all-permissions/finance-manager */
  @Get('finance-manager')
  financeManager(@Req() req: AuthRequest) {
    return this.permissions.financeManager(req.user.tenantId, req.user.id);
  }

  /** Caller: kişi kartı "İkinci mali yetkili" bölümü (ADMIN). GET /office/view-all-permissions/finance-authority-history */
  @Get('finance-authority-history')
  financeAuthorityHistory(@Req() req: AuthRequest) {
    return this.permissions.financeAuthorityHistory(req.user.tenantId, req.user.id);
  }

  /** Caller: kişi kartı (ADMIN). Gövde: { personType, personId, key, effect: ALLOW|DENY, validUntil?, reason?, replaceExisting? } — durum atama. */
  @Post()
  grant(@Req() req: AuthRequest, @Body() body: unknown) {
    return this.permissions.grant(req.user.tenantId, req.user.id, body);
  }

  /** Caller: kişi kartı (ADMIN). Gövde: { personType, personId, key, reason? } — varsayılan kapsama dönüş (ALLOW ve DENY süresi geçer). */
  @Post('revoke')
  revoke(@Req() req: AuthRequest, @Body() body: unknown) {
    return this.permissions.revoke(req.user.tenantId, req.user.id, body);
  }
}
