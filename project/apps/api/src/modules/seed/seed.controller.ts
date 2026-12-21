import { getRequestId } from '../../common/request-id.middleware';
import { Controller, Post, Get, Query, UseGuards, Request } from '@nestjs/common';
import { SeedService } from './seed.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { buildClientMutationActor } from '../client/client.service';
import { assertOfficeWriteRole } from '../office-approval/office-write-role.policy';

@Controller('seed')
export class SeedController {
  constructor(private readonly seedService: SeedService) {}

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('all')
  async seedAll(@Request() req: any) {
    // OWN-13 I02-R3 (owner D04): seedAll CLIENT üretimini de içerir → AYNI elevated aktör.
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role });
    return this.seedService.seedAll(req.user.tenantId, actor, getRequestId(req));
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('lookups')
  async seedLookups(@Request() req: any) {
    return this.seedService.seedLookups(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('lawyers')
  async seedLawyers(@Request() req: any) {
    assertOfficeWriteRole(req.user?.role); // AK-1a: VIEWER OFFICE'e yazamaz (seed dahil)
    // AK-2: oluşturulan avukatların LAWYER_CREATE audit'i isteği yapan kullanıcıya bağlanır (yalnız atıf).
    return this.seedService.seedLawyers(req.user.tenantId, { userId: req.user.id });
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('clients')
  async seedClients(@Request() req: any) {
    // OWN-13 I02-R3 (owner D04): CLIENT seed authority — yalnız elevated aktör (ADMIN tek başına yetmez).
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role });
    return this.seedService.seedClients(req.user.tenantId, actor);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('debtors')
  async seedDebtors(@Request() req: any) {
    return this.seedService.seedDebtors(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('cases')
  async seedCases(@Request() req: any) {
    return this.seedService.seedCases(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('execution-offices')
  async seedExecutionOffices(@Request() req: any) {
    return this.seedService.seedExecutionOffices(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('staff')
  async seedStaff(@Request() req: any) {
    assertOfficeWriteRole(req.user?.role); // AK-1a
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role });
    return this.seedService.seedStaff(req.user.tenantId, actor, getRequestId(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get('status')
  async getStatus(@Request() req: any) {
    return this.seedService.getDataStatus(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('fix-clients')
  async fixClients(@Request() req: any) {
    // OWN-13 I02-R3 (owner D04): identityNo dahil hassas alan yazar — yalnız elevated aktör.
    const actor = buildClientMutationActor({ userId: req.user.id, tenantId: req.user.tenantId, role: req.user.role });
    return this.seedService.fixExistingClients(req.user.tenantId, actor);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('fix-lawyers')
  async fixLawyers(@Request() req: any) {
    assertOfficeWriteRole(req.user?.role); // AK-1a
    return this.seedService.fixExistingLawyers(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('office')
  async seedOffice(@Request() req: any) {
    assertOfficeWriteRole(req.user?.role); // AK-1a
    return this.seedService.seedOffice(req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('bank-accounts')
  async seedBankAccounts(@Request() req: any) {
    assertOfficeWriteRole(req.user?.role); // AK-1a
    return this.seedService.seedBankAccounts(req.user.tenantId);
  }

  // OWN-13 I02-R3 (owner D03): önceden kimliksizdi (auth gerektirmiyordu) — bütün /seed/*
  // yüzeyi en az JwtAuthGuard ister kararı gereği ARTIK KİMLİKSİZ DEĞİL.
  //
  // P5-B02R1 (OFFICE-P5-B02R1, owner-ratified): bu uç /seed/* içindeki TEK global
  // (tenant'sız) tablo mutasyonudur — PublicInstitution satırları TÜM tenant'ların ortak
  // referans verisidir. JwtAuthGuard tek başına herhangi bir tenant'ın herhangi bir
  // kullanıcısına global yazım verir; bu yüzden ek ADMIN rol kapısı buradadır. Diğer
  // seed uçları tenant-scoped'tur ve BİLEREK dokunulmamıştır (blanket dönüşüm yasak).
  // seedAll içindeki servis-düzeyi çağrı bu kapıdan geçmez; seedAll'ın kendi elevated
  // aktör kapısı vardır (assertCanRunElevatedClientBulkOperation).
  // F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER tohum (seed) verisi YAZAMAZ — 14 yazma ucu metot düzeyi ViewerWriteDenyGuard (JwtAuthGuard'dan SONRA; AdminGuard'dan ÖNCE: rol kapısı ilk). D03/B02R1 kilitleri korunur.
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, AdminGuard)
  @Post('public-institutions')
  async seedPublicInstitutions() {
    return this.seedService.seedPublicInstitutions();
  }

  // Kamu kurumlarını borçlu olarak ekle
  @UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
  @Post('public-institution-debtors')
  async seedPublicInstitutionDebtors(@Request() req: any) {
    return this.seedService.seedPublicInstitutionDebtors(req.user.tenantId);
  }
}
