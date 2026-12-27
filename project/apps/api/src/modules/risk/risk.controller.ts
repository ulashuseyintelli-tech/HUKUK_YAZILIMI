import { Controller, Get, Post, Param, Query, UseGuards, Optional } from "@nestjs/common";
import { RiskService } from "./risk.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { CaseViewScoped } from "../case/case-view-scope.guard";
import { PrismaService } from "../../prisma/prisma.service";
import { RECOVERY_HIDDEN, recoveryReportScope } from "../work-scope-permission/case-recovery-scope";
import { ClientFinanceScoped } from "../work-scope-permission/client-finance-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";

// F02-D-2 dilim 5 (owner ek talimatı 30.10.2026): VIEWER risk analizi tetikleyemez (RiskReport YAZAR). Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`; okuma uçları DEĞİŞMEZ.
@Controller("risk")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class RiskController {
  constructor(
    private riskService: RiskService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // Yalnız müvekkil mali izni okuması; test modülleri sağlamayabilir (kural açıkken eksikse kapalı).
    @Optional() private readonly prisma?: PrismaService,
  ) {}
  // Dosya için risk analizi yap
  @Post("case/:caseId/analyze")
  @ClientFinanceScoped("case", "caseId") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // K-EK-09: yazma da dosya kapsamı ister (bayrak açıkken; kapsam dışı / yok 404)
  async analyzeCase(@CurrentUser() user: any, @Param("caseId") caseId: string) {
    return this.riskService.analyzeCase(user.tenantId, caseId);
  }

  // Son risk raporu
  @Get("case/:caseId/latest")
  @ClientFinanceScoped("case", "caseId") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getLatestReport(@CurrentUser() user: any, @Param("caseId") caseId: string) {
    return this.riskService.getLatestReport(user.tenantId, caseId);
  }

  // Risk raporu geçmişi
  @Get("case/:caseId/history")
  @ClientFinanceScoped("case", "caseId") // soru 61 (A): tahsilat bilgisi müvekkil mali izni ister
  @CaseViewScoped() // F02 P3 tarama S5–S7: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getReportHistory(@CurrentUser() user: any, @Param("caseId") caseId: string) {
    return this.riskService.getReportHistory(user.tenantId, caseId);
  }

  // Yüksek riskli dosyalar
  @Get("high-risk")
  async getHighRiskCases(
    @CurrentUser() user: any,
    @Query("limit") limit?: string
  ) {
    // S6: yüksek riskli dosya listesi aktörün görebildiği dosyalarla sınırlı (dosya listesiyle aynı kapsam).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(user.tenantId, user.id);
    return this.riskService.getHighRiskCases(
      user.tenantId,
      limit ? parseInt(limit) : 10,
      // Soru 61 (A): puan tahsilat oranından hesaplanır; yalnız izinli dosyalar listelenir, hiç izinli dosya yoksa 403.
      (await recoveryReportScope(this.prisma, user.tenantId, user.id, caseFilter)).filter
    );
  }

  // Risk istatistikleri
  @Get("stats")
  async getRiskStats(@CurrentUser() user: any) {
    // K-EK-09: sayaç da yalnız aktörün görebildiği dosyalardan (yüksek risk listesiyle aynı kapsam).
    const caseFilter = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(user.tenantId, user.id);
    const scope = await recoveryReportScope(this.prisma, user.tenantId, user.id, caseFilter);
    const stats = await this.riskService.getRiskStats(user.tenantId, scope.filter);
    return scope.hidden ? { ...stats, ...RECOVERY_HIDDEN } : stats;
  }
}
