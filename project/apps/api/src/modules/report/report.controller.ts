import { Controller, Get, Query, Param, UseGuards, ForbiddenException, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ReportService } from './report.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { WarnOnlyAuditService } from '../permission-diagnostics/warn-only-audit.service';
import { CaseViewScoped } from '../case/case-view-scope.guard';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';

@Controller('reports')
@UseGuards(JwtAuthGuard)
export class ReportController {
  constructor(
    private readonly service: ReportService,
    private readonly warnOnlyAudit: WarnOnlyAuditService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * K-EK-09 (FINAL R03): rapor yalnız aktörün görebildiği dosyalardan üretilir; büro geneli yalnız `office.cases.view_all`
   * ALLOW ile. Bayrak kapalı → boş liste (servis bugünkü imzasıyla çağrılır); bayrak açık + kapsam servisi yok → 403.
   */
  private async caseFilter(tenantId: string, actorUserId: string): Promise<[] | [Prisma.CaseWhereInput]> {
    const filter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    return filter ? [filter] : [];
  }

  // Dashboard istatistikleri
  @Get('dashboard')
  async getDashboard(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ) {
    const data = await this.service.getDashboardStats(tenantId, ...(await this.caseFilter(tenantId, userId)));
    // WP-4d-2: Phase 2 warn-only — response AYNEN döner; ek olarak diagnostic audit (best-effort, block YOK).
    await this.warnOnlyAudit.recordWouldDeny('reports.dashboard', {
      tenantId,
      actorUserId: userId,
      requestPath: '/reports/dashboard',
    });
    return { success: true, data };
  }

  // Müvekkil bazlı durum raporu
  @Get('client')
  async getClientReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('clientId') clientId?: string,
  ) {
    const data = await this.service.getClientReport(tenantId, clientId, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Kişi bazlı iş dağılımı (yalnız planlama)
  @Get('personel')
  async getPersonelReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('personelId') personelId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return { success: true, ...await this.service.getPersonelReport(tenantId, actorId, personelId, startDate, endDate) };
  }

  @Get('lawyer-workload')
  async getLawyerWorkload(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
  ) {
    return { success: true, ...await this.service.getLawyerWorkload(tenantId, actorId) };
  }

  /**
   * K3 — Kategori bazlı GÖREV performansı (ham metrik). Yönetici (ADMIN) gate: performans
   * verisi hassastır, salt-JWT yetmez. people=MANUAL, system=AUTO_SYSTEM, unattributed=legacy.
   */
  @Get('task-performance')
  async getTaskPerformanceReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('role') role: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('taskCategory') taskCategory?: string,
    @Query('resolutionType') resolutionType?: string,
  ) {
    if (role !== 'ADMIN') {
      throw new ForbiddenException('Bu rapora yalnız yönetici (ADMIN) erişebilir');
    }
    const data = await this.service.getTaskPerformanceReport(tenantId, { from, to, taskCategory, resolutionType });
    return { success: true, data };
  }

  /**
   * D4e-8 — Pre-haciz risk DAĞILIM/TEŞHİS raporu (READ-ONLY ölçüm). ADMIN gate: kalibrasyon
   * verisi yönetimseldir. Kör tarama yok: limit cap'li (default 100, max 500). Ağırlık/eşik DEĞİŞMEZ.
   */
  @Get('pre-haciz-risk-distribution')
  async getPreHacizRiskDistribution(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @CurrentUser('role') role: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
  ) {
    if (role !== 'ADMIN') {
      throw new ForbiddenException('Bu rapora yalnız yönetici (ADMIN) erişebilir');
    }
    const data = await this.service.getPreHacizRiskDistribution(tenantId, {
      limit: limit ? parseInt(limit, 10) : undefined,
      status,
    }, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Risk yönetimi raporu
  @Get('risk')
  async getRiskReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('riskId') riskId?: string,
  ) {
    const data = await this.service.getRiskReport(tenantId, riskId, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Grup/portföy raporu
  @Get('group/:groupId')
  async getGroupReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Param('groupId') groupId: string,
  ) {
    const data = await this.service.getGroupReport(tenantId, groupId, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Durum etiketi raporu
  @Get('durum-etiketi')
  async getDurumEtiketiReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('durumEtiketiId') durumEtiketiId?: string,
  ) {
    const data = await this.service.getDurumEtiketiReport(tenantId, durumEtiketiId, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Dosya listesi - Raporlama özeti ile (Filtreleme destekli)
  @Get('cases-with-summary')
  async getCasesWithSummary(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('takipTuruId') takipTuruId?: string,
    @Query('mahiyetTipiId') mahiyetTipiId?: string,
    @Query('riskId') riskId?: string,
    @Query('durumEtiketiId') durumEtiketiId?: string,
    @Query('sorumluPersonelId') sorumluPersonelId?: string,
    @Query('responsibleLawyerId') responsibleLawyerId?: string,
    @Query('responsibleStaffId') responsibleStaffId?: string,
    @Query('caseStatus') caseStatus?: string,
    @Query('search') search?: string,
  ) {
    const data = await this.service.getCasesWithSummary(tenantId, {
      takipTuruId,
      mahiyetTipiId,
      riskId,
      durumEtiketiId,
      sorumluPersonelId,
      responsibleLawyerId,
      responsibleStaffId,
      caseStatus,
      search,
    }, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Risk özeti (Dashboard için)
  @Get('risk-summary')
  async getRiskSummary(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actorId: string) {
    const data = await this.service.getRiskSummary(tenantId, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Excel/CSV Export
  @Get('export/cases')
  async exportCases(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('takipTuruId') takipTuruId?: string,
    @Query('mahiyetTipiId') mahiyetTipiId?: string,
    @Query('riskId') riskId?: string,
    @Query('durumEtiketiId') durumEtiketiId?: string,
    @Query('sorumluPersonelId') sorumluPersonelId?: string,
    @Query('responsibleLawyerId') responsibleLawyerId?: string,
    @Query('responsibleStaffId') responsibleStaffId?: string,
    @Query('caseStatus') caseStatus?: string,
  ) {
    const csvData = await this.service.exportCasesAsCsv(tenantId, {
      takipTuruId,
      mahiyetTipiId,
      riskId,
      durumEtiketiId,
      sorumluPersonelId,
      responsibleLawyerId,
      responsibleStaffId,
      caseStatus,
    }, userId, ...(await this.caseFilter(tenantId, userId)));
    // WP-4d-2: Phase 2 warn-only — response AYNEN döner; ek olarak diagnostic audit (best-effort, block YOK).
    await this.warnOnlyAudit.recordWouldDeny('reports.exportCases', {
      tenantId,
      actorUserId: userId,
      requestPath: '/reports/export/cases',
    });
    return { success: true, data: csvData, contentType: 'text/csv' };
  }

  // ==================== YENİ RAPORLAR ====================

  // Dosya Borç Raporu (Kapak Hesabı)
  @Get('case-debt/:caseId')
  @CaseViewScoped() // K-EK-09: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getCaseDebtReport(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('calculationDate') calculationDate?: string,
  ) {
    const data = await this.service.getCaseDebtReport(tenantId, caseId, calculationDate);
    return { success: true, data };
  }

  // Faiz Raporu
  @Get('interest/:caseId')
  @CaseViewScoped() // K-EK-09: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getInterestReport(
    @CurrentUser('tenantId') tenantId: string,
    @Param('caseId') caseId: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const data = await this.service.getInterestReport(tenantId, caseId, startDate, endDate);
    return { success: true, data };
  }

  // Tahsilat Geçmişi Raporu
  @Get('collection-history')
  async getCollectionHistoryReport(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('caseId') caseId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('channels') channels?: string,
    @Query('statuses') statuses?: string,
    @Query('currency') currency?: string,
  ) {
    const data = await this.service.getCollectionHistoryReport(tenantId, {
      caseId,
      startDate,
      endDate,
      channels: channels ? channels.split(',') : undefined,
      statuses: statuses ? statuses.split(',') : undefined,
      ...(currency !== undefined ? { currency } : {}),
    }, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }

  // Tahsilat Özet Raporu
  @Get('collection-summary')
  async getCollectionSummary(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') actorId: string,
    @Query('period') period?: 'week' | 'month' | 'year',
    @Query('currency') currency?: string,
  ) {
    const data = await this.service.getCollectionSummary(tenantId, period, currency, ...(await this.caseFilter(tenantId, actorId)));
    return { success: true, data };
  }
}
