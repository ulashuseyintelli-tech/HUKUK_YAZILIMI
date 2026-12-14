import * as f03 from '../../common/f03-read-fields';
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AssetQueryType, AssetQueryJobStatus, AssetQueryStatus, Prisma } from '@prisma/client';
import { AssetQueryDTO, AssetSummaryDTO, RunAssetQueriesDTO, UpdateAssetQueryResultDTO } from './dto/asset-query.dto';
import { CaseDebtorLifecycleGuardService } from '../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';

@Injectable()
export class AssetQueryService {
  constructor(
    private prisma: PrismaService,
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
  ) {}

  // ==================== RUN QUERIES ====================

  /**
   * Start asset queries for a debtor
   * Creates query records and returns job info
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AssetQueryController.runQueries() → POST /asset-queries/debtor/:caseDebtorId/run (malvarlığı sorgusu başlatma)
  /// </remarks>
  async runQueries(
    tenantId: string,
    caseDebtorId: string,
    userId: string,
    dto: RunAssetQueriesDTO
  ): Promise<{ jobId: string; queries: AssetQueryDTO[] }> {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);

    // Verify caseDebtor exists and belongs to tenant
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: true },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    // I15 Phase B: PERSISTE EDILEN anahtarla AYNI formati ara (onceki surum ham
    // dto.idempotencyKey'i ariyordu, hicbir satir asla bu ham degerle kaydedilmedigi
    // icin on-kontrol hicbir zaman eslesmiyordu — bkz. Phase B final rapor).
    // Anahtar tenantId + caseDebtorId + queryType'i de icerir: sutun tabloda global
    // @unique oldugundan (tenant/debtor-scoped composite DEGIL), string'in kendisini
    // bu boyutlarla prefix'lemek hem cross-tenant hem cross-caseDebtor collision'ini
    // migration olmadan kapatir (her ikisi de test tasarimi sirasinda bulundu — bkz.
    // final rapor: TEST-5 cross-tenant, TEST-6 cross-caseDebtor).
    const keyFor = (queryType: string) =>
      dto.idempotencyKey ? `${tenantId}:${caseDebtorId}:${dto.idempotencyKey}_${queryType}` : undefined;

    const existingByType = new Map<AssetQueryType, any>();
    if (dto.idempotencyKey) {
      const candidateKeys = dto.types.map((t) => keyFor(t)!);
      const existingRows = await this.prisma.assetQuery.findMany({
        where: { idempotencyKey: { in: candidateKeys } },
        include: { requestedByUser: { select: { name: true, surname: true } } },
      });
      for (const row of existingRows) {
        existingByType.set(row.queryType as AssetQueryType, row);
      }
    }

    const newTypes = dto.types.filter((t) => !existingByType.has(t));

    // Check rate limit (max 5 queries per debtor per hour) — yalnizca GERCEKTEN
    // yeni is varsa tuketilir; salt replay bir istek rate-limit'e dokunmaz.
    if (newTypes.length > 0) {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const recentQueries = await this.prisma.assetQuery.count({
        where: {
          caseDebtorId,
          requestedAt: { gte: oneHourAgo },
        },
      });

      if (recentQueries >= 5) {
        throw new BadRequestException({
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Bu borçlu için saatte en fazla 5 sorgu yapılabilir',
        });
      }
    }

    // Create query records (yeni tipler icin) veya mevcut satiri replay et
    // (on-kontrolde bulunan tipler icin). Kalan yaris penceresi icin P2002
    // yakalanip ayni anahtarla idempotent replay yapilir (Phase A'nin duzeltilmis
    // deseniyle ayni felsefe — meta.target'in constraint adini icerdigi varsayilmiyor,
    // bu tablonun TEK unique alani idempotencyKey oldugundan herhangi bir P2002 bu
    // celismedir; bulunamazsa ilgisiz bir hata olarak yeniden firlatilir).
    const queries = await Promise.all(
      dto.types.map(async (queryType) => {
        const existing = existingByType.get(queryType);
        if (existing) return existing;

        const idempotencyKey = keyFor(queryType);
        try {
          return await this.prisma.assetQuery.create({
            data: {
              tenantId,
              caseDebtorId,
              queryType,
              status: 'QUEUED',
              reason: dto.reason,
              requestedBy: userId,
              idempotencyKey,
            },
            include: {
              requestedByUser: { select: { name: true, surname: true } },
            },
          });
        } catch (e: unknown) {
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && idempotencyKey) {
            const row = await this.prisma.assetQuery.findUnique({
              where: { idempotencyKey },
              include: { requestedByUser: { select: { name: true, surname: true } } },
            });
            if (row) return row;
          }
          throw e;
        }
      })
    );

    // Generate a pseudo job ID (first query's ID)
    const jobId = queries[0].id;

    return {
      jobId,
      queries: queries.map(q => this.mapToDTO(q)),
    };
  }

  // ==================== GET QUERIES ====================

  /**
   * Get all asset queries for a debtor
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AssetQueryController.getQueriesForDebtor() → GET /asset-queries/debtor/:caseDebtorId (malvarlığı sorgu geçmişi)
  /// </remarks>
  async getQueriesForDebtor(
    tenantId: string,
    caseDebtorId: string
  ): Promise<AssetQueryDTO[]> {
    const args = {
      where: { tenantId, caseDebtorId },
      orderBy: { requestedAt: 'desc' },
    } satisfies import('@prisma/client').Prisma.AssetQueryFindManyArgs;
    const queries = await (f03.limited
      ? this.prisma.assetQuery.findMany({ ...args, select: f03.assetQuery })
      : this.prisma.assetQuery.findMany({ ...args, include: {
        requestedByUser: { select: { name: true, surname: true } },
        caseDebtor: { select: { lifecycleStatus: true } },
      } }));

    return queries.map(q => this.mapToDTO(q));
  }

  /**
   * Get a single query by ID
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AssetQueryController.getQueryById() → GET /asset-queries/:queryId (malvarlığı sorgu detayı)
  /// </remarks>
  async getQueryById(
    tenantId: string,
    queryId: string
  ): Promise<AssetQueryDTO> {
    const args = {
      where: { id: queryId, tenantId },
    } satisfies import('@prisma/client').Prisma.AssetQueryFindFirstArgs;
    const query = await (f03.limited
      ? this.prisma.assetQuery.findFirst({ ...args, select: f03.assetQuery })
      : this.prisma.assetQuery.findFirst({ ...args, include: {
        requestedByUser: { select: { name: true, surname: true } },
        caseDebtor: { select: { lifecycleStatus: true } },
      } }));

    if (!query) {
      throw new NotFoundException('Sorgu bulunamadı');
    }

    return this.mapToDTO(query);
  }

  // ==================== UPDATE QUERY RESULT ====================

  /**
   * Update query result (called when query completes)
   * This would typically be called by a background job or webhook
   */
  async updateQueryResult(
    tenantId: string,
    queryId: string,
    dto: UpdateAssetQueryResultDTO
  ): Promise<AssetQueryDTO> {
    const query = await this.prisma.assetQuery.findFirst({
      where: { id: queryId, tenantId },
    });

    if (!query) {
      throw new NotFoundException('Sorgu bulunamadı');
    }

    // Update query
    const updated = await this.prisma.assetQuery.update({
      where: { id: queryId },
      data: {
        status: dto.result === 'ERROR' ? 'FAILED' : 'COMPLETED',
        result: dto.result,
        resultData: dto.resultData || undefined,
        errorMessage: dto.errorMessage,
        completedAt: new Date(),
      },
      include: {
        requestedByUser: { select: { name: true, surname: true } },
      },
    });

    // Update CaseDebtor asset fields
    await this.updateCaseDebtorAssets(query.caseDebtorId, query.queryType, dto.result);

    return this.mapToDTO(updated);
  }

  /**
   * Mark query as processing
   */
  async markAsProcessing(tenantId: string, queryId: string): Promise<void> {
    await this.prisma.assetQuery.updateMany({
      where: { id: queryId, tenantId, status: 'QUEUED' },
      data: { status: 'PROCESSING', startedAt: new Date() },
    });
  }

  /**
   * Cancel a queued query
   */
  async cancelQuery(tenantId: string, queryId: string): Promise<void> {
    const result = await this.prisma.assetQuery.updateMany({
      where: { id: queryId, tenantId, status: 'QUEUED' },
      data: { status: 'CANCELLED' },
    });

    if (result.count === 0) {
      throw new BadRequestException('Sadece kuyruktaki sorgular iptal edilebilir');
    }
  }

  // ==================== ASSET SUMMARY ====================

  /**
   * Get asset summary for a debtor
   */
  async getAssetSummary(
    tenantId: string,
    caseDebtorId: string
  ): Promise<AssetSummaryDTO> {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: true },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    // Count pending queries
    const pendingQueries = await this.prisma.assetQuery.count({
      where: {
        caseDebtorId,
        status: { in: ['QUEUED', 'PROCESSING'] },
      },
    });

    return {
      vehicle: caseDebtor.assetVehicle as AssetQueryStatus,
      realEstate: caseDebtor.assetRealEstate as AssetQueryStatus,
      bank: caseDebtor.assetBank as AssetQueryStatus,
      sgkWage: caseDebtor.assetSgkWage as AssetQueryStatus,
      lastQueryAt: caseDebtor.assetLastQueryAt?.toISOString() || null,
      pendingQueries,
    };
  }

  // ==================== HELPERS ====================

  private async updateCaseDebtorAssets(
    caseDebtorId: string,
    queryType: AssetQueryType,
    result: AssetQueryStatus
  ): Promise<void> {
    const fieldMap: Partial<Record<AssetQueryType, string>> = {
      VEHICLE: 'assetVehicle',
      REAL_ESTATE: 'assetRealEstate',
      BANK: 'assetBank',
      SGK_WAGE: 'assetSgkWage',
      // Other query types don't have dedicated fields on CaseDebtor
    };

    const field = fieldMap[queryType];
    if (!field) return;

    await this.prisma.caseDebtor.update({
      where: { id: caseDebtorId },
      data: {
        [field]: result,
        assetLastQueryAt: new Date(),
      },
    });
  }

  private mapToDTO(query: any): AssetQueryDTO {
    return {
      id: query.id,
      queryType: query.queryType,
      status: query.status,
      result: query.result,
      resultData: f03.limited ? null : query.resultData as Record<string, any> | null,
      errorMessage: f03.limited ? null : query.errorMessage,
      reason: f03.limited ? null : query.reason,
      requestedAt: query.requestedAt.toISOString(),
      requestedBy: query.requestedBy,
      requestedByName: query.requestedByUser 
        ? `${query.requestedByUser.name} ${query.requestedByUser.surname}`
        : 'Bilinmiyor',
      startedAt: query.startedAt?.toISOString() || null,
      completedAt: query.completedAt?.toISOString() || null,
      caseDebtorLifecycleStatus: query.caseDebtor?.lifecycleStatus,
      caseDebtorLifecycleLabel: query.caseDebtor?.lifecycleStatus
        ? query.caseDebtor.lifecycleStatus
        : undefined,
    };
  }
}
