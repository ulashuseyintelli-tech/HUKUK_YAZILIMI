import { convertedDebtOf } from '../interest-engine/orchestration/converted-debt';
import { interestAmountsVerified } from '../template-engine/verified-interest-rate';
import { Prisma } from '@prisma/client';
import { genericExportCaseScope, genericExportClientNames } from '../export-import/generic-export-access';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { CollectionService } from "../collection/collection.service";
import { debtSideAmount, DEBT_SIDE_LEDGER } from "../../common/collection-confirmed.util";
import { heldTotalsByCurrency, readActiveAllocationHoldSummary } from "../collection/collection-allocation-hold";
import { collectionReportCurrency, resolveCollectionReportScope } from '../collection/collection-report-currency';
import { turkeyMonthStart, turkeyMonthStartOf, turkeyToday, turkeyTodayAsUtcMidnight } from '../../common/turkey-calendar';
import { roleRefusal } from '../../common/f03-role-refusal';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { interestRatesVerified, loadEngineAccount } from '../interest-engine/engine-account/load-engine-account';
import { filingDayOf } from '../interest-engine/orchestration/claim-item-input';
import { caseAllocationVerified, withholdUnverifiedSplit } from '../interest-engine/orchestration/collection-split-check';
import { etiket } from '../case/case-calculation-summary.principal-legacy';
import { explainDebtChange, type DebtChange, type DebtDay } from './debt-change';
import { averageRate, dailyInterest, interestPeriods, readCaseDebt, readCaseInterest, recordedInterestOf, reportDay, reportPrincipal } from './report-interest';
import { fileNoPattern, foldFileNo } from './report-file-no';
import { ValidationGateService } from "../validation-gate/validation-gate.service"; // D4e-8: pre-haciz risk teşhisi
import { readWorkDistribution } from './work-distribution';
import { WorkScopePermissionService } from '../work-scope-permission/work-scope-permission.service';
import {
  CaseDebtReportResult,
  InterestReportResult,
  CollectionHistoryReportResult,
} from "./dto/report.dto";

/**
 * K-EK-09 (FINAL R03): görünüm süzgeci AND katmanında durur → kullanıcı süzgeçleriyle (arama dahil) yalnız KESİŞİR, hiçbirini
 * ezmez. Süzgeç verilmezse (bayrak kapalı / iç çağrı) koşul bugünkü hâliyle kalır. Çağıran: ReportController.caseFilter.
 */
const caseWhere = (tenantId: string, caseFilter?: Prisma.CaseWhereInput): Prisma.CaseWhereInput =>
  caseFilter ? { tenantId, AND: [caseFilter] } : { tenantId };
/** Aynı süzgecin tahsilat satırlarındaki karşılığı: yalnız görünen dosyaların tahsilatı. */
const collectionWhere = (tenantId: string, caseFilter?: Prisma.CaseWhereInput): Prisma.CollectionWhereInput =>
  caseFilter ? { tenantId, case: caseFilter } : { tenantId };

const round2OrNull = (n: number | null): number | null => (n == null ? null : Math.round(n * 100) / 100);

@Injectable()
export class ReportService {
  constructor(
    private prisma: PrismaService,
    private collectionService: CollectionService,
    private validationGate: ValidationGateService,
    private readonly workScope?: WorkScopePermissionService,
    private readonly caseBalance?: CaseBalanceService,
  ) {}

  // 1. Müvekkil Bazlı Durum Raporu
  async getClientReport(tenantId: string, clientId?: string, caseFilter?: Prisma.CaseWhereInput) {
    const where: any = caseWhere(tenantId, caseFilter);
    if (clientId) where.clientId = clientId;

    const [total, byAsama, byDurumEtiketi, byRisk] = await Promise.all([
      this.prisma.case.count({ where }),
      this.prisma.case.groupBy({
        by: ['asamaId'],
        where,
        _count: { id: true },
        _sum: { principalAmount: true },
      }),
      this.prisma.case.groupBy({
        by: ['durumEtiketiId'],
        where,
        _count: { id: true },
      }),
      this.prisma.case.groupBy({
        by: ['riskId'],
        where,
        _count: { id: true },
        _sum: { principalAmount: true },
      }),
    ]);

    // Lookup isimlerini getir
    const [asamalar, durumEtiketleri, riskler] = await Promise.all([
      this.prisma.lookupAsama.findMany({ where: { tenantId } }),
      this.prisma.lookupDurumEtiketi.findMany({ where: { tenantId } }),
      this.prisma.lookupRisk.findMany({ where: { tenantId } }),
    ]);

    return {
      total,
      byAsama: byAsama.map(item => ({
        asama: asamalar.find(a => a.id === item.asamaId)?.name || 'Belirsiz',
        count: item._count.id,
        totalAmount: item._sum.principalAmount || 0,
      })),
      byDurumEtiketi: byDurumEtiketi.map(item => ({
        durumEtiketi: durumEtiketleri.find(d => d.id === item.durumEtiketiId)?.name || 'Belirsiz',
        color: durumEtiketleri.find(d => d.id === item.durumEtiketiId)?.color,
        count: item._count.id,
      })),
      byRisk: byRisk.map(item => ({
        risk: riskler.find(r => r.id === item.riskId)?.name || 'Belirsiz',
        color: riskler.find(r => r.id === item.riskId)?.color,
        count: item._count.id,
        totalAmount: item._sum.principalAmount || 0,
      })),
    };
  }

  /** Çağıranlar: getPersonelReport, getLawyerWorkload. İzin ve sayaçlar tek snapshot'ta. */
  private distribution(tenantId: string, actorId: string, filters?: { personelId?: string; startDate?: string; endDate?: string }) {
    const permissions = this.workScope;
    if (!permissions) throw new ForbiddenException('Yetkiniz yok');
    return this.prisma.$transaction(
      tx => readWorkDistribution(tx, permissions, tenantId, actorId, filters),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /** ReportController.getPersonelReport → GET /reports/personel */
  async getPersonelReport(tenantId: string, actorId: string, personelId?: string, startDate?: string, endDate?: string) {
    const { people, meta } = await this.distribution(tenantId, actorId, { personelId, startDate, endDate });
    return { data: people, meta };
  }

  /** ReportController.getLawyerWorkload → GET /reports/lawyer-workload */
  async getLawyerWorkload(tenantId: string, actorId: string) {
    const { workload, meta } = await this.distribution(tenantId, actorId);
    return { data: workload, meta };
  }

  /**
   * K3 — Kategori bazlı GÖREV performansı (ham metrik; SKOR/BADGE/LEADERBOARD YOK).
   * <remarks>
   * Çağrıldığı yerler:
   * - ReportController.getTaskPerformanceReport() → GET /reports/task-performance (yönetici/ADMIN gate)
   * </remarks>
   * Kurallar (kararlaştırıldı):
   * - people[]: YALNIZ resolutionType=MANUAL + completedByUserId dolu görevler (insan kapanışı).
   *   AUTO_SYSTEM kişiye atfedilmez (şişmeyi önler) → ayrı `system` bloğu.
   *   Legacy/eksik (resolutionType=null) sessizce düşürülmez → `unattributed`.
   * - from/to → completedAt'e uygulanır (bu dönemde KAPANANLAR).
   * - User → StaffMember/Lawyer K1 köprüsüyle resolve (Lawyer önceliklidir); eşleşmezse USER_ONLY.
   * - Tüm sorgular tenant-scoped.
   */
  async getTaskPerformanceReport(
    tenantId: string,
    params?: { from?: string; to?: string; taskCategory?: string; resolutionType?: string }
  ) {
    const { from, to, taskCategory, resolutionType } = params || {};

    const where: any = {
      tenantId, status: 'COMPLETED',
      AND: [
        { OR: [{ caseId: null }, { case: { tenantId } }] },
        { OR: [{ completedByUserId: null }, { completedBy: { tenantId } }] },
      ],
    };
    if (from || to) {
      where.completedAt = {};
      if (from) where.completedAt.gte = new Date(from);
      if (to) where.completedAt.lte = new Date(to);
    }
    if (taskCategory) where.taskCategory = taskCategory;
    if (resolutionType) where.resolutionType = resolutionType;

    const tasks = await this.prisma.task.findMany({
      where,
      select: { completedByUserId: true, resolutionType: true, taskCategory: true },
    });

    const emptyCat = () => ({ LEGAL_WORKFLOW: 0, OPERATIONAL_COMPLETENESS: 0 });
    const catKey = (c: any) => (c === 'OPERATIONAL_COMPLETENESS' ? 'OPERATIONAL_COMPLETENESS' : 'LEGAL_WORKFLOW');

    const system = { autoSystemCount: 0, byCategory: emptyCat() as Record<string, number> };
    const unattributed = { count: 0 };
    const perPerson = new Map<string, { count: number; byCategory: Record<string, number> }>();

    for (const t of tasks) {
      const cat = catKey(t.taskCategory);
      if (t.resolutionType === 'MANUAL' && t.completedByUserId) {
        let p = perPerson.get(t.completedByUserId);
        if (!p) { p = { count: 0, byCategory: emptyCat() }; perPerson.set(t.completedByUserId, p); }
        p.count++;
        p.byCategory[cat]++;
      } else if (t.resolutionType === 'AUTO_SYSTEM') {
        system.autoSystemCount++;
        system.byCategory[cat]++;
      } else {
        // resolutionType=null (legacy/PR-PERF-1 öncesi) → atfedilemez, dürüstçe ayrı sayılır.
        unattributed.count++;
      }
    }

    // K1 köprüsü ile kimlik resolve (tenant-scoped, batch).
    const userIds = [...perPerson.keys()];
    const [users, staff, lawyers] = await Promise.all([
      userIds.length ? this.prisma.user.findMany({ where: { tenantId, id: { in: userIds } }, select: { id: true, name: true, surname: true } }) : Promise.resolve([]),
      userIds.length ? this.prisma.staffMember.findMany({ where: { tenantId, userId: { in: userIds } }, select: { userId: true, firstName: true, lastName: true } }) : Promise.resolve([]),
      userIds.length ? this.prisma.lawyer.findMany({ where: { tenantId, userId: { in: userIds } }, select: { userId: true, name: true, surname: true } }) : Promise.resolve([]),
    ]);
    const userMap = new Map(users.map((u: any) => [u.id, u]));
    const staffMap = new Map(staff.map((s: any) => [s.userId, s]));
    const lawyerMap = new Map(lawyers.map((l: any) => [l.userId, l]));

    const people = [...perPerson.entries()]
      .map(([userId, p]) => {
        let personType: 'USER_ONLY' | 'STAFF_MEMBER' | 'LAWYER' = 'USER_ONLY';
        let displayName = '';
        if (lawyerMap.has(userId)) {
          personType = 'LAWYER';
          const l = lawyerMap.get(userId);
          displayName = `${l.name} ${l.surname}`.trim();
        } else if (staffMap.has(userId)) {
          personType = 'STAFF_MEMBER';
          const s = staffMap.get(userId);
          displayName = `${s.firstName} ${s.lastName}`.trim();
        } else {
          const u = userMap.get(userId);
          displayName = u ? `${u.name} ${u.surname}`.trim() : 'Bilinmeyen Kullanıcı';
        }
        return {
          personId: userId,
          personType,
          displayName,
          completedManualCount: p.count,
          byCategory: p.byCategory,
        };
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName, 'tr') || a.personId.localeCompare(b.personId));

    return {
      range: { from: from || null, to: to || null },
      filters: { taskCategory: taskCategory || null, resolutionType: resolutionType || null },
      people,
      system,
      unattributed,
    };
  }

  // 3. Risk Yönetimi Raporu
  /** `byScore` false: puanın bir kısmı görüntüleyene kapalıdır (soru 61); sıra puanı ele vermesin diye dosya numarasıdır. */
  async getRiskReport(tenantId: string, riskId?: string, caseFilter?: Prisma.CaseWhereInput, byScore = true) {
    const where: any = caseWhere(tenantId, caseFilter);
    if (riskId) where.riskId = riskId;

    const cases = await this.prisma.case.findMany({
      where,
      select: {
        id: true,
        fileNumber: true,
        principalAmount: true,
        riskScore: true,
        caseStatus: true,
        risk: { select: { name: true, color: true } },
        asama: { select: { name: true } },
        durumEtiketi: { select: { name: true, color: true } },
      },
      orderBy: byScore ? [{ riskScore: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }] : [{ fileNumber: 'asc' }, { id: 'asc' }],
      take: 100,
    });

    const summary = await this.prisma.case.groupBy({
      by: ['riskId'],
      where: caseWhere(tenantId, caseFilter),
      _count: { id: true },
      _sum: { principalAmount: true },
    });

    const riskler = await this.prisma.lookupRisk.findMany({ where: { tenantId } });

    return {
      summary: summary.map(item => ({
        risk: riskler.find(r => r.id === item.riskId)?.name || 'Belirsiz',
        color: riskler.find(r => r.id === item.riskId)?.color,
        count: item._count.id,
        totalAmount: item._sum.principalAmount || 0,
      })),
      cases: cases.map(c => ({
        id: c.id,
        fileNumber: c.fileNumber,
        principalAmount: c.principalAmount,
        riskScore: c.riskScore,
        risk: c.risk?.name,
        riskColor: c.risk?.color,
        asama: c.asama?.name,
        durumEtiketi: c.durumEtiketi?.name,
        caseStatus: c.caseStatus,
      })),
    };
  }

  // 4. Grup/Portföy Raporu
  async getGroupReport(tenantId: string, groupId: string, caseFilter?: Prisma.CaseWhereInput) {
    const group = await this.prisma.groupDefinition.findFirst({
      where: { id: groupId, tenantId },
    });
    if (!group) return null;

    const caseGroups = await this.prisma.caseGroup.findMany({
      where: { groupId, ...(caseFilter ? { case: caseFilter } : {}) },
      include: {
        case: {
          select: {
            id: true,
            fileNumber: true,
            principalAmount: true,
            caseStatus: true,
            asama: { select: { name: true } },
            currency: true,
            collections: { where: { status: 'CONFIRMED' }, select: { amount: true, currency: true, ledgerEntries: DEBT_SIDE_LEDGER } },
          },
        },
      },
    });

    const cases = caseGroups.map(cg => ({ ...cg.case, collections: cg.case.collections.map(col => debtSideAmount(col, cg.case.currency || 'TRY')) }));
    // Farklı para birimleri tek sayıda toplanmaz: toplam ve oran boş kalır
    const currencies = new Set(cases.flatMap(c => [c.currency || 'TRY', ...c.collections.map(col => col.currency || c.currency || 'TRY')]));
    const single = currencies.size <= 1;
    const totalAmount = single ? cases.reduce((sum, c) => sum + Number(c.principalAmount || 0), 0) : null;
    const totalCollection = single ? cases.reduce((sum, c) =>
      sum + c.collections.reduce((s, col) => s + Number(col.amount), 0), 0) : null;

    // Aşama dağılımı
    const asamaMap = new Map<string, number>();
    cases.forEach(c => {
      const asama = c.asama?.name || 'Belirsiz';
      asamaMap.set(asama, (asamaMap.get(asama) || 0) + 1);
    });

    return {
      group: { id: group.id, name: group.name, color: group.color },
      totalCases: cases.length,
      totalAmount,
      totalCollection,
      collectionRate: totalAmount === null || totalCollection === null ? null : totalAmount > 0 ? Math.round((totalCollection / totalAmount) * 100) : 0,
      byAsama: Array.from(asamaMap.entries()).map(([asama, count]) => ({ asama, count })),
    };
  }

  // 5. Durum Etiketi Raporu
  async getDurumEtiketiReport(tenantId: string, durumEtiketiId?: string, caseFilter?: Prisma.CaseWhereInput) {
    const where: any = caseWhere(tenantId, caseFilter);
    if (durumEtiketiId) where.durumEtiketiId = durumEtiketiId;

    const cases = await this.prisma.case.findMany({
      where,
      select: {
        id: true,
        fileNumber: true,
        executionFileNumber: true,
        principalAmount: true,
        durumEtiketi: { select: { id: true, name: true, color: true } },
        sorumluPersonel: { select: { name: true, surname: true } },
        updatedAt: true,
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });

    // Durum etiketine göre grupla
    const grouped = new Map<string, any[]>();
    cases.forEach(c => {
      const key = c.durumEtiketi?.name || 'Etiketsiz';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(c);
    });

    return Array.from(grouped.entries()).map(([durumEtiketi, items]) => ({
      durumEtiketi,
      color: items[0]?.durumEtiketi?.color,
      count: items.length,
      cases: items.slice(0, 20).map(c => ({
        id: c.id,
        fileNumber: c.fileNumber,
        executionFileNumber: c.executionFileNumber,
        principalAmount: c.principalAmount,
        sorumlu: c.sorumluPersonel ? `${c.sorumluPersonel.name} ${c.sorumluPersonel.surname}` : null,
        updatedAt: c.updatedAt,
      })),
    }));
  }

  /** Callers: ReportController.getCasesWithSummary and exportCasesAsCsv (export-only scope). */
  // 6. Dosya Listesi - Raporlama Özeti ile (Filtreleme destekli)
  async getCasesWithSummary(
    tenantId: string,
    filters?: {
      takipTuruId?: string;
      mahiyetTipiId?: string;
      riskId?: string;
      durumEtiketiId?: string;
      sorumluPersonelId?: string; // legacy User owner filtresi (transition'da KORUNUR)
      responsibleLawyerId?: string; // G5a: gerçek-kişi avukat owner kolonu filtresi
      responsibleStaffId?: string; // G5a: gerçek-kişi personel owner kolonu filtresi
      caseStatus?: string;
      search?: string;
      /** Büro ya da icra dosya numarası (tam eşleşme) veya dosya kimliği; rapor ekranı dosyayı bununla bulur. */
      fileNo?: string;
    },
    caseFilter?: Prisma.CaseWhereInput,
    exportScope?: Prisma.CaseWhereInput,
  ) {
    const scopes = [caseFilter, exportScope].filter(Boolean);
    const where: any = { tenantId, ...(scopes.length ? { AND: scopes } : {}) };

    // Filtreleri uygula
    if (filters?.takipTuruId) where.takipTuruId = filters.takipTuruId;
    if (filters?.mahiyetTipiId) where.mahiyetTipiId = filters.mahiyetTipiId;
    if (filters?.riskId) where.riskId = filters.riskId;
    if (filters?.durumEtiketiId) where.durumEtiketiId = filters.durumEtiketiId;
    // G5a: her param KENDİ kolonuna bakar. K1 bridge yok → Lawyer/Staff ↔ User cross-fallback ZORLANMAZ.
    // sorumluPersonelId = legacy User owner; responsible* = gerçek-kişi owner. effectiveOwner fallback'i
    // gösterim/aggregate'e ait (G5b), filtreye değil.
    if (filters?.sorumluPersonelId) where.sorumluPersonelId = filters.sorumluPersonelId;
    if (filters?.responsibleLawyerId) where.responsibleLawyerId = filters.responsibleLawyerId;
    if (filters?.responsibleStaffId) where.responsibleStaffId = filters.responsibleStaffId;
    if (filters?.caseStatus) where.caseStatus = filters.caseStatus;
    if (filters?.search) {
      where.OR = [
        { fileNumber: { contains: filters.search, mode: 'insensitive' } },
        { executionFileNumber: { contains: filters.search, mode: 'insensitive' } },
        { client: { name: { contains: filters.search, mode: 'insensitive' } } },
      ];
    }
    const fileNo = filters?.fileNo?.trim();
    if (fileNo) {
      const pattern = fileNoPattern(fileNo);
      where.AND = [...scopes, { OR: [{ id: fileNo }, { fileNumber: { equals: pattern, mode: 'insensitive' } }, { executionFileNumber: { equals: pattern, mode: 'insensitive' } }] }];
    }

    const found = await this.prisma.case.findMany({
      where,
      select: {
        id: true,
        fileNumber: true,
        executionFileNumber: true,
        principalAmount: true,
        caseStatus: true,
        client: { select: { name: true } },
        caseClients: { where: { client: { tenantId, isActive: true } }, select: { client: { select: { name: true } } }, orderBy: { id: 'asc' } },
        takipTuru: { select: { name: true } },
        mahiyetTipi: { select: { name: true } },
        risk: { select: { name: true, color: true } },
        durumEtiketi: { select: { name: true, color: true } },
        sorumluPersonel: { select: { name: true, surname: true } },
        groups: { select: { id: true } },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      // Numara deseni fazladan dosya getirebilir; sınır kesin eşleşmeden sonra uygulanır
      ...(fileNo ? {} : { take: 200 }),
    });
    const cases = fileNo
      ? found.filter((c) => c.id === fileNo || [c.fileNumber, c.executionFileNumber].some((no) => no && foldFileNo(no) === foldFileNo(fileNo))).slice(0, 200)
      : found;

    return cases.map(c => {
      // Raporlama özeti oluştur
      const parts: string[] = [];
      if (c.mahiyetTipi?.name) parts.push(c.mahiyetTipi.name);
      if (c.takipTuru?.name) parts.push(c.takipTuru.name.split(' ')[0]);
      if (c.risk?.name) parts.push(`Risk: ${c.risk.name}`);
      if (c.durumEtiketi?.name) parts.push(`Durum: ${c.durumEtiketi.name}`);
      if (c.groups.length > 0) parts.push(`${c.groups.length} grup`);

      return {
        id: c.id,
        fileNumber: c.fileNumber,
        executionFileNumber: c.executionFileNumber,
        clientName: exportScope ? genericExportClientNames(c.caseClients) : c.client?.name,
        principalAmount: c.principalAmount,
        caseStatus: c.caseStatus,
        takipTuru: c.takipTuru?.name,
        mahiyetTipi: c.mahiyetTipi?.name,
        risk: c.risk?.name,
        riskColor: c.risk?.color,
        durumEtiketi: c.durumEtiketi?.name,
        durumColor: c.durumEtiketi?.color,
        sorumlu: c.sorumluPersonel ? `${c.sorumluPersonel.name} ${c.sorumluPersonel.surname}` : null,
        groupCount: c.groups.length,
        reportingSummary: parts.length > 0 ? parts.join(' / ') : 'Sınıflandırılmamış',
      };
    });
  }

  // 7. Risk Özeti (Dashboard için)
  async getRiskSummary(tenantId: string, caseFilter?: Prisma.CaseWhereInput) {
    // Risk sınıflarını al
    const riskler = await this.prisma.lookupRisk.findMany({
      where: { tenantId, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });

    // Risk dağılımını hesapla
    const riskCounts = await this.prisma.case.groupBy({
      by: ['riskId'],
      where: { ...caseWhere(tenantId, caseFilter), caseStatus: { in: ['DERDEST', 'ISLEMDE', 'DERKENAR'] } },
      _count: { id: true },
      _sum: { principalAmount: true },
    });

    // groupBy, riskId NULL olan dosyaları da içerir. İki sayı aynı sorgudan gelir.
    const unassignedCount = riskCounts.find(r => r.riskId === null)?._count.id ?? 0;
    const totalActive = riskCounts.reduce((sum, r) => sum + r._count.id, 0);

    // Risk dağılımını formatla
    const distribution = riskler.map(risk => {
      const found = riskCounts.find(rc => rc.riskId === risk.id);
      return {
        id: risk.id,
        code: risk.code,
        name: risk.name,
        color: risk.color,
        count: found?._count.id || 0,
        totalAmount: Number(found?._sum.principalAmount || 0),
        percentage: totalActive > 0 ? Math.round(((found?._count.id || 0) / totalActive) * 100) : 0,
      };
    });

    // Belirsiz (risk atanmamış) ekle
    distribution.push({
      id: null as any,
      code: 'BELIRSIZ',
      name: 'Belirsiz',
      color: '#9ca3af',
      count: unassignedCount,
      totalAmount: 0,
      percentage: totalActive > 0 ? Math.round((unassignedCount / totalActive) * 100) : 0,
    });

    return {
      totalActive,
      distribution,
      // Özet istatistikler
      summary: {
        high: distribution.find(d => d.code === 'YUKSEK')?.count || 0,
        medium: distribution.find(d => d.code === 'ORTA')?.count || 0,
        low: distribution.find(d => d.code === 'DUSUK')?.count || 0,
        unassigned: unassignedCount,
      },
    };
  }

  // Genel Dashboard İstatistikleri
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ReportController.getDashboard() → GET /reports/dashboard (dashboard özet sayımları)
  /// </remarks>
  async getDashboardStats(tenantId: string, caseFilter?: Prisma.CaseWhereInput) {
    const where = caseWhere(tenantId, caseFilter);
    const [totalCases, activeCases, closedCases, totalCollection, byTakipTuru] = await Promise.all([
      this.prisma.case.count({ where }),
      this.prisma.case.count({ where: { ...where, caseStatus: { in: ['DERDEST', 'ISLEMDE', 'DERKENAR'] } } }),
      this.prisma.case.count({ where: { ...where, caseStatus: { in: ['HITAM', 'INFAZ'] } } }),
      this.prisma.collection.groupBy({ by: ['currency'], where: collectionWhere(tenantId, caseFilter), _sum: { amount: true } }),
      this.prisma.case.groupBy({
        by: ['takipTuruId'],
        where,
        _count: { id: true },
      }),
    ]);

    const takipTurleri = await this.prisma.lookupTakipTuru.findMany({ where: { tenantId } });
    // Farklı para birimleri tek sayıda toplanmaz: ana sayı TL tahsilattır, ötekiler ayrı yazılır
    const collectedIn = (code: string) => totalCollection.find((row) => row.currency === code)?._sum.amount ?? 0;
    const otherCollections = totalCollection.filter((row) => row.currency !== 'TRY').map((row) => ({ currency: row.currency, amount: Number(row._sum.amount ?? 0) }));

    return {
      semantics: {
        ...(caseFilter ? { viewScope: 'VISIBLE_CASES' } : {}), // toplam yalnız aktörün görebildiği dosyalardan
        caseScope: 'ALL_CASES_BY_STATUS',
        collectionScope: 'ALL_COLLECTIONS',
        debtorLifecycleScope: 'NO_DEBTOR_LIFECYCLE_COUNT',
      },
      totalCases,
      activeCases,
      closedCases,
      totalCollection: collectedIn('TRY'),
      ...(otherCollections.length > 0 ? { otherCollections: otherCollections.sort((a, b) => a.currency.localeCompare(b.currency)) } : {}),
      byTakipTuru: byTakipTuru.map(item => ({
        takipTuru: takipTurleri.find(t => t.id === item.takipTuruId)?.name || 'Belirsiz',
        count: item._count.id,
      })),
    };
  }

  /** Caller: ReportController.exportCases; generic CSV only, not financial action authority. */
  // 9. Excel Export için CSV formatında veri
  async exportCasesAsCsv(
    tenantId: string,
    filters?: {
      takipTuruId?: string;
      mahiyetTipiId?: string;
      riskId?: string;
      durumEtiketiId?: string;
      sorumluPersonelId?: string; // legacy User owner (transition)
      responsibleLawyerId?: string; // G5a: gerçek-kişi avukat owner
      responsibleStaffId?: string; // G5a: gerçek-kişi personel owner
      caseStatus?: string;
    },
    actorUserId?: string,
    caseFilter?: Prisma.CaseWhereInput,
  ): Promise<string> {
    const scope = await genericExportCaseScope(this.prisma, tenantId, actorUserId);
    const cases = await this.getCasesWithSummary(tenantId, filters, caseFilter, scope);

    // CSV başlık satırı
    const headers = [
      'Dosya No',
      'Müvekkil',
      'Ana Para',
      'Takip Türü',
      'Mahiyet Tipi',
      'Risk',
      'Durum Etiketi',
      'Sorumlu',
      'Grup Sayısı',
      'Statü',
      'Raporlama Özeti',
    ];

    // CSV satırları
    const rows = cases.map((c) => [
      c.fileNumber || '',
      c.clientName || '',
      c.principalAmount ? Number(c.principalAmount).toFixed(2) : '0',
      c.takipTuru || '',
      c.mahiyetTipi || '',
      c.risk || '',
      c.durumEtiketi || '',
      c.sorumlu || '',
      c.groupCount?.toString() || '0',
      c.caseStatus || '',
      c.reportingSummary || '',
    ]);

    // CSV formatına dönüştür (UTF-8 BOM ile Türkçe karakter desteği)
    const csvContent = [
      headers.join(';'),
      ...rows.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(';')),
    ].join('\n');

    return '\uFEFF' + csvContent; // UTF-8 BOM
  }

  // ==================== YENİ RAPORLAR ====================

  // 10. Dosya Borç Raporu (Kapak Hesabı)
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ReportController.getCaseDebtReport() → GET /reports/case-debt/:caseId (dosya borç raporu)
  /// </remarks>
  async getCaseDebtReport(tenantId: string, caseId: string, calculationDate?: string): Promise<CaseDebtReportResult> {
    // K3-L KP-11: hesap tarihi verilmezse Türkiye takvimine göre bugün (önceden anlık UTC zaman damgası)
    const calcDate = calculationDate ? new Date(reportDay(calculationDate)) : turkeyTodayAsUtcMidnight();

    // Dosya bilgilerini al
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        client: { select: { displayName: true, name: true } },
        debtors: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            debtor: { select: { id: true, name: true, tckn: true, vkn: true } },
          },
        },
      },
    });

    if (!caseData) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    // Tahsilatları ayrı sorgula
    const collections = await (this.prisma.collection as any).findMany({
      where: { tenantId, caseId, status: 'CONFIRMED' },
      include: { allocations: true, ledgerEntries: DEBT_SIDE_LEDGER },
    });
    // K3-L: mahsubu bekletilen tahsilat borçtan DÜŞÜLMEZ ve "tahsil edilen" sayılmaz; ayrı gösterilir.
    const allocationHold = await readActiveAllocationHoldSummary(this.prisma, tenantId, caseId);
    const currency = caseData.currency || 'TRY';
    const asOfDate = calcDate.toISOString().slice(0, 10);
    // Hesap gününden sonraki tahsilat bu günün borcundan düşülmez; başka para birimindeki tahsilat bu toplama eklenmez
    // S7-A: kurla borca sayılan TL tahsilat alacağın para birimindeki karşılığıyla girer
    const countedCollections = collections.filter((c: any) => !allocationHold.collectionIds.has(c.id) && !(c.date && new Date(c.date).toISOString().slice(0, 10) > asOfDate))
      .map((c: any) => ({ ...c, ...debtSideAmount(c, currency) }));
    const collectedIn = (code: string) => countedCollections.filter((c: any) => c.currency === code);
    const totalOf = (rows: any[]): number => Math.round(rows.reduce((sum: number, c: any) => sum + Number(c.amount || 0), 0) * 100) / 100;
    const allocatedCollections = collectedIn(currency);

    // Faiz, masraf, yan alacak ve kalan borç hesap motorundan okunur; raporda ayrı hesap yoktur
    const { interest, others, allSegments } = await readCaseDebt(this.caseBalance, tenantId, caseId, currency, asOfDate);
    const totals = interest.available ? interest.totals : undefined;
    const principalAmount = reportPrincipal(interest, caseData.principalAmount);
    const interestAmount = interest.available ? interest.total : null;
    const periods = interest.available ? interestPeriods(interest.segments, '0000-01-01', asOfDate) : [];
    const interestStart = periods.map((p) => p.startDate).sort()[0];

    // Tahsilat toplamları
    const totalCollected = totalOf(allocatedCollections);

    // Mahsup dağılımı
    // G3b: mahsup dağılımı kanonik kaynaktan (ledger-varsa-ledger / yoksa-CollectionAllocation;
    // per-case tek kaynak, çift-sayım yok). Sıfır kovalar atlanır (eski şekle yakın).
    // YR-4: ayrım doğrulanamıyorsa kırılım ve kalan tutarlar kesin değer olarak dönmez.
    const allocationVerified = await this.collectionService.allocationVerified(tenantId, caseId);
    const breakdown = await this.collectionService.getCollectedBreakdown(tenantId, caseId);
    const allocatedByType: Record<string, number> = {};
    for (const [type, amount] of Object.entries(breakdown)) {
      if (amount !== 0) allocatedByType[type] = amount;
    }

    // Faizi hesaplanamayan dosyada masraf, toplam, kalan borç ve kalan ana para da yazılmaz (eksik toplam kesin sayı gibi görünmez)
    const claimed = totals?.claimed;
    const remaining = totals?.remaining;

    return {
      caseInfo: {
        id: caseData.id,
        fileNumber: caseData.fileNumber,
        executionFileNumber: caseData.executionFileNumber || undefined,
        clientName: caseData.client?.displayName || caseData.client?.name || 'Bilinmiyor',
        status: caseData.caseStatus,
        openDate: caseData.caseDate?.toISOString() || caseData.createdAt.toISOString(),
      },
      debtors: caseData.debtors.map(cd => ({
        id: cd.debtor.id,
        caseDebtorId: cd.id,
        name: cd.debtor.name,
        tcNo: cd.debtor.tckn || cd.debtor.vkn || undefined,
        role: cd.role,
        lifecycleStatus: cd.lifecycleStatus as "ACTIVE" | "PASSIVE",
        lifecycleLabel: cd.lifecycleStatus === "PASSIVE" ? "PASSIVE" : "ACTIVE",
      })),
      claimDetails: {
        principalAmount,
        currency,
        interestAmount: round2OrNull(interestAmount),
        interestVerified: !interestAmount || interestAmountsVerified(),
        interestRatesVerified: allSegments.length === 0 && !interestAmount ? true : await interestRatesVerified(this.prisma, tenantId, allSegments),
        interestUnavailableReason: interest.available ? undefined : interest.reason,
        interestRate: averageRate(periods) ?? undefined,
        interestRates: [...new Set(periods.map((p) => p.rate))],
        interestType: (interest.available && interest.interestType) || undefined,
        interestStartDate: interestStart ? new Date(interestStart).toISOString() : undefined,
        interestEndDate: calcDate.toISOString(),
        expenseAmount: claimed?.expense ?? null,
        feeAmount: claimed?.fee ?? null,
        attorneyFeeAmount: claimed?.attorneyFee ?? null,
        otherAmount: claimed?.other ?? null,
        totalClaim: totals?.totalClaim ?? null,
      },
      collectionDetails: {
        totalCollected,
        collectionCount: allocatedCollections.length,
        allocationVerified,
        byType: allocationVerified ? allocatedByType : null,
        ...(convertedDebtOf(caseData) ? { byTypeCurrency: 'TRY' } : {}),
        allocationHeldAmount: allocationHold.amount,
        allocationHeldCount: allocationHold.count,
        ...(allocationHold.count > 0 ? { allocationHeldByCurrency: heldTotalsByCurrency(allocationHold.holds) } : {}),
        lastCollectionDate: allocatedCollections.length > 0 
          ? [...allocatedCollections].sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime())[0]?.date?.toISOString()
          : undefined,
      },
      balance: !allocationVerified ? {
        remainingDebt: null, remainingPrincipal: null, remainingInterest: null, remainingExpense: null, remainingFee: null, remainingAttorneyFee: null, remainingOther: null,
      } : {
        remainingDebt: totals?.remainingDebt ?? null,
        remainingPrincipal: totals?.remainingPrincipal ?? null,
        remainingInterest: totals?.remainingInterest ?? null,
        remainingExpense: remaining?.expense ?? null,
        remainingFee: remaining?.fee ?? null,
        remainingAttorneyFee: remaining?.attorneyFee ?? null,
        remainingOther: remaining?.other ?? null,
      },
      otherCurrencies: others.map((row) => ({
        ...row,
        ...(allocationVerified ? {} : { remainingDebt: null, reason: row.reason ?? 'Tahsilatın anapara / faiz ayrımı doğrulanamadı; kalan borç gösterilmiyor.' }),
        totalCollected: totalOf(collectedIn(row.currency)),
      })),
      calculationDate: calcDate.toISOString(),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * İki gün arasındaki borç farkının kalem kalem açıklaması. Gün verilmezse takip gününden bugüne: takip talebindeki tutarla bugünkü belgelerin
   * (haciz, 89 ihbarnamesi) tutarı arasındaki fark. İki hesap tek okuma anından gelir.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ReportController.getDebtChange() → GET /reports/debt-change/:caseId
  /// </remarks>
  async getDebtChange(tenantId: string, caseId: string, from?: string, to?: string): Promise<{ caseInfo: { id: string; fileNumber: string | null } } & DebtChange> {
    const { caseBalance } = this;
    const row = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true, fileNumber: true, caseDate: true } });
    if (!row) throw new NotFoundException('Dosya bulunamadı');
    if (!caseBalance) throw new BadRequestException('Borç hesabı şu anda yapılamıyor.');
    const ilkGun = from ? reportDay(from) : filingDayOf(row.caseDate);
    const sonGun = to ? reportDay(to) : turkeyToday();
    if (!ilkGun) throw new BadRequestException('Dosyanın takip günü kayıtlı değil; karşılaştırılacak ilk günü seçin.');
    if (ilkGun >= sonGun) throw new BadRequestException('İlk gün son günden önce olmalıdır.');

    return this.prisma.$transaction(async (tx) => {
      const verified = await caseAllocationVerified(tx, caseBalance, { tenantId, caseId });
      const read = async (day: string): Promise<DebtDay> => {
        const measured = await caseBalance.computeCaseBalance(tenantId, caseId, day, tx);
        const balance = verified ? measured : withholdUnverifiedSplit(caseId, measured);
        return { balance, account: await loadEngineAccount(tx, { tenantId, caseId, balance }) };
      };
      const items = await tx.claimItem.findMany({ where: { tenantId, caseId }, select: { id: true, itemType: true, description: true, attorneyFeeBasis: true } });
      return { caseInfo: { id: row.id, fileNumber: row.fileNumber }, ...explainDebtChange(await read(ilkGun), await read(sonGun), new Map(items.map((item) => [item.id, etiket(item)]))) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 15_000, timeout: 60_000 });
  }

  // 11. Faiz Raporu
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ReportController.getInterestReport() → GET /reports/interest/:caseId
  /// </remarks>
  async getInterestReport(
    tenantId: string,
    caseId: string,
    startDate?: string,
    endDate?: string,
  ): Promise<InterestReportResult> {
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
    });

    if (!caseData) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    const currency = caseData.currency || 'TRY';
    // K3-L KP-11: bitiş (hesap) tarihi verilmezse Türkiye takvimine göre bugün
    const to = endDate ? reportDay(endDate) : turkeyTodayAsUtcMidnight().toISOString().slice(0, 10);
    const interest = await readCaseInterest(this.caseBalance, tenantId, caseId, currency, to);
    // Ana para borç raporuyla aynı kaynaktan
    const principalAmount = reportPrincipal(interest, caseData.principalAmount);

    // Dönem: istenen gün, ama faizin motorda işlemeye başladığı günden önce değil
    const requested = startDate ? reportDay(startDate) : null;
    const accrualStart = interest.available ? interest.segments.map((s) => s.periodStart).sort()[0] : undefined;
    const from = accrualStart
      ? (requested && requested > accrualStart ? requested : accrualStart)
      : requested ?? (caseData.interestStartDate ?? caseData.caseDate ?? new Date(to)).toISOString().slice(0, 10);

    const periods = interest.available ? interestPeriods(interest.segments, from, to) : [];
    const recordedInterest = interest.available ? recordedInterestOf(interest.segments, from, to) : 0;
    const totalInterest = interest.available ? round2OrNull(recordedInterest + periods.reduce((sum, p) => sum + p.interest, 0)) : null;
    const totalDays = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000));
    const average = averageRate(periods);

    return {
      caseInfo: {
        id: caseData.id,
        fileNumber: caseData.fileNumber,
        principalAmount,
        currency,
      },
      interestDetails: {
        type: interest.available ? interest.interestType ?? 'NO_INTEREST' : null,
        rate: average,
        startDate: new Date(from).toISOString(),
        endDate: new Date(to).toISOString(),
        days: totalDays,
        calculatedAmount: totalInterest,
        recordedInterest: interest.available ? recordedInterest : null,
        unavailableReason: interest.available ? undefined : interest.reason,
        interestVerified: !totalInterest || interestAmountsVerified(),
      },
      periods: periods.map((p) => ({ ...p, interest: Math.round(p.interest * 100) / 100 })),
      dailyBreakdown: interest.available ? dailyInterest(periods, from, to, 30) : [],
      summary: {
        totalDays,
        averageRate: average,
        totalInterest,
      },
      generatedAt: new Date().toISOString(),
    };
  }

  // 12. Tahsilat Geçmişi Raporu
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ReportController.getCollectionHistoryReport() → GET /reports/collection-history (tahsilat geçmişi raporu)
  /// </remarks>
  async getCollectionHistoryReport(
    tenantId: string,
    filters?: {
      caseId?: string;
      startDate?: string;
      endDate?: string;
      channels?: string[];
      statuses?: string[];
      currency?: string;
    },
    caseFilter?: Prisma.CaseWhereInput,
  ): Promise<CollectionHistoryReportResult> {
    const where: any = collectionWhere(tenantId, caseFilter);

    collectionReportCurrency([], filters?.currency);
    if (filters?.currency) where.currency = filters.currency;

    if (filters?.caseId) where.caseId = filters.caseId;
    if (filters?.startDate || filters?.endDate) {
      where.date = {};
      if (filters.startDate) where.date.gte = new Date(filters.startDate);
      if (filters.endDate) where.date.lte = new Date(filters.endDate);
    }
    if (filters?.channels?.length) where.channel = { in: filters.channels };
    if (filters?.statuses?.length) where.status = { in: filters.statuses };

    const collections: any[] = await (this.prisma.collection as any).findMany({
      where,
      include: {
        case: { select: { fileNumber: true } },
        allocations: true,
      },
      orderBy: [{ date: 'desc' }, { id: 'desc' }], // aynı günlü tahsilatlar tahsilat listesiyle aynı sırada
    });

    const currency = collectionReportCurrency(collections.map(c => c.currency), filters?.currency);

    const caseDebtorIds = Array.from(
      new Set(
        collections
          .map((c: any) => c.caseDebtorId)
          .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0),
      ),
    );
    const caseDebtorLifecycleById = new Map<string, "ACTIVE" | "PASSIVE">();
    if (caseDebtorIds.length > 0) {
      const caseDebtors = await (this.prisma.caseDebtor as any).findMany({
        where: { id: { in: caseDebtorIds }, case: { tenantId } },
        select: { id: true, lifecycleStatus: true },
      });
      for (const cd of caseDebtors) {
        caseDebtorLifecycleById.set(cd.id, cd.lifecycleStatus as "ACTIVE" | "PASSIVE");
      }
    }

    // Özet hesaplamalar
    const confirmed = collections.filter((c: any) => c.status === 'CONFIRMED');
    const pending = collections.filter((c: any) => c.status === 'PENDING');
    const cancelled = collections.filter((c: any) => c.status === 'CANCELLED');

    const totalCollected = confirmed.reduce((sum: number, c: any) => sum + Number(c.amount || 0), 0);
    const totalPending = pending.reduce((sum: number, c: any) => sum + Number(c.amount || 0), 0);
    const totalCancelled = cancelled.reduce((sum: number, c: any) => sum + Number(c.amount || 0), 0);

    // Kanal bazlı dağılım
    const byChannelMap = new Map<string, { count: number; total: number }>();
    confirmed.forEach((c: any) => {
      const channel = c.channel || 'DIGER';
      const existing = byChannelMap.get(channel) || { count: 0, total: 0 };
      byChannelMap.set(channel, {
        count: existing.count + 1,
        total: existing.total + Number(c.amount || 0),
      });
    });

    const byChannel = Array.from(byChannelMap.entries()).map(([channel, data]) => ({
      channel,
      count: data.count,
      total: Math.round(data.total * 100) / 100,
      percentage: totalCollected > 0 ? Math.round((data.total / totalCollected) * 100) : 0,
    }));

    // Kaynak bazlı dağılım
    const bySourceMap = new Map<string, { count: number; total: number }>();
    confirmed.forEach((c: any) => {
      const source = c.sourceType || 'MANUAL';
      const existing = bySourceMap.get(source) || { count: 0, total: 0 };
      bySourceMap.set(source, {
        count: existing.count + 1,
        total: existing.total + Number(c.amount || 0),
      });
    });

    const bySource = Array.from(bySourceMap.entries()).map(([source, data]) => ({
      source,
      count: data.count,
      total: Math.round(data.total * 100) / 100,
      percentage: totalCollected > 0 ? Math.round((data.total / totalCollected) * 100) : 0,
    }));

    // Aylık dağılım
    const byMonthMap = new Map<string, { count: number; total: number }>();
    confirmed.forEach((c: any) => {
      const month = c.date.toISOString().substring(0, 7); // YYYY-MM
      const existing = byMonthMap.get(month) || { count: 0, total: 0 };
      byMonthMap.set(month, {
        count: existing.count + 1,
        total: existing.total + Number(c.amount || 0),
      });
    });

    const byMonth = Array.from(byMonthMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, data]) => ({
        month,
        count: data.count,
        total: Math.round(data.total * 100) / 100,
      }));

    return {
      currency,
      summary: {
        totalCollected: Math.round(totalCollected * 100) / 100,
        totalPending: Math.round(totalPending * 100) / 100,
        totalCancelled: Math.round(totalCancelled * 100) / 100,
        collectionCount: confirmed.length,
        averageAmount: confirmed.length > 0 
          ? Math.round((totalCollected / confirmed.length) * 100) / 100 
          : 0,
      },
      byChannel,
      bySource,
      byMonth,
      collections: collections.slice(0, 100).map((c: any) => ({
        id: c.id,
        date: c.date.toISOString(),
        amount: Number(c.amount),
        currency: c.currency,
        channel: c.channel || 'DIGER',
        source: c.sourceType || undefined,
        status: c.status || 'CONFIRMED',
        caseFileNumber: c.case?.fileNumber || undefined,
        caseDebtorId: c.caseDebtorId || undefined,
        caseDebtorLifecycleStatus: c.caseDebtorId
          ? caseDebtorLifecycleById.get(c.caseDebtorId)
          : undefined,
        caseDebtorLifecycleLabel: c.caseDebtorId && caseDebtorLifecycleById.get(c.caseDebtorId)
          ? caseDebtorLifecycleById.get(c.caseDebtorId)
          : undefined,
        description: c.description || undefined,
      })),
      generatedAt: new Date().toISOString(),
    };
  }

  // 13. Tahsilat Özet Raporu (Dashboard için)
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - ReportController.getCollectionSummary() → GET /reports/collection-summary (tahsilat özet raporu)
  /// </remarks>
  async getCollectionSummary(tenantId: string, period?: 'week' | 'month' | 'year', currency?: string, caseFilter?: Prisma.CaseWhereInput) {
    const now = new Date();
    let startDate: Date;

    switch (period) {
      case 'week':
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
      case 'year':
        startDate = turkeyMonthStartOf(Number(turkeyToday(now).slice(0, 4)), 1); // Türkiye takvimi
        break;
      case 'month':
      default:
        startDate = turkeyMonthStart(now);
    }

    const scope = await resolveCollectionReportScope(this.prisma, { ...collectionWhere(tenantId, caseFilter), status: { in: ['CONFIRMED', 'PENDING'] } }, currency);
    const [periodCollections, totalCollections, pendingCollections] = await Promise.all([
      (this.prisma.collection as any).aggregate({
        where: {
          ...scope.where,
          status: 'CONFIRMED',
          date: { gte: startDate },
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      (this.prisma.collection as any).aggregate({
        where: { ...scope.where, status: 'CONFIRMED' },
        _sum: { amount: true },
      }),
      (this.prisma.collection as any).aggregate({
        where: { ...scope.where, status: 'PENDING' },
        _sum: { amount: true },
        _count: { id: true },
      }),
    ]);

    return {
      semantics: {
        ...(caseFilter ? { viewScope: 'VISIBLE_CASES' } : {}), // toplam yalnız aktörün görebildiği dosyalardan
        collectionScope: 'ALL_COLLECTIONS_BY_STATUS',
        debtorLifecycleScope: 'HISTORICAL_COLLECTIONS_INCLUDE_PASSIVE_WHEN_LINKED',
      },
      period: period || 'month',
      currency: scope.currency,
      periodTotal: Number(periodCollections?._sum?.amount || 0),
      periodCount: periodCollections?._count?.id || 0,
      allTimeTotal: Number(totalCollections?._sum?.amount || 0),
      pendingTotal: Number(pendingCollections?._sum?.amount || 0),
      pendingCount: pendingCollections?._count?.id || 0,
    };
  }

  /**
   * D4e-8 — Pre-haciz risk DAĞILIM/TEŞHİS raporu (READ-ONLY, ölçüm). Mevcut production logic'i
   * (checkPreHacizIntelligence) örneklem dosyalar üzerinde YENİDEN ÇALIŞTIRIP dağılım çıkarır.
   * Kalıcı yazım YOK, blok YOK, ağırlık/eşik DEĞİŞMEZ. Kör tarama YOK: limit zorunlu cap'li.
   * İlk sürüm metrikleri: overallLevel dağılımı + debtorLevel dağılımı + reasonId frekansı +
   * taranan dosya/borçlu sayısı. (Signal-confirmation proxy AYRI/sonraki iş.)
   * <remarks>
   * Çağrıldığı yerler:
   * - ReportController.getPreHacizRiskDistribution() → GET /reports/pre-haciz-risk-distribution (ADMIN)
   * </remarks>
   */
  async getPreHacizRiskDistribution(
    tenantId: string,
    opts?: { limit?: number; status?: string },
    caseFilter?: Prisma.CaseWhereInput,
  ) {
    // Cap: kör tarama yok. Default 100, üst sınır 500.
    const limit = Math.min(Math.max(1, opts?.limit ?? 100), 500);
    // Default aktif/otomasyon-açık statüler; opsiyonel tek statü override.
    const statuses = opts?.status ? [opts.status] : ["DERDEST", "ISLEMDE"];

    const cases = await this.prisma.case.findMany({
      where: { ...caseWhere(tenantId, caseFilter), caseStatus: { in: statuses as any } },
      select: { id: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });

    const caseIds = cases.map((c) => c.id);
    // Taranan dosyaların TOPLAM aktif borçlu sayısı (flagged-oran bağlamı için tek sorgu).
    const totalDebtorCount = caseIds.length
      ? await this.prisma.caseDebtor.count({ where: { caseId: { in: caseIds }, lifecycleStatus: "ACTIVE" } })
      : 0;

    const overallLevelDistribution: Record<string, number> = { YUKSEK: 0, ORTA: 0, DUSUK: 0, YOK: 0 };
    const debtorLevelDistribution: Record<string, number> = { YUKSEK: 0, ORTA: 0, DUSUK: 0 };
    const reasonFrequency: Record<string, number> = {};
    let flaggedDebtorCount = 0;
    let evaluatedCaseCount = 0;

    for (const c of cases) {
      try {
        const risk = await this.validationGate.checkPreHacizIntelligence(tenantId, c.id);
        overallLevelDistribution[risk.overallLevel] = (overallLevelDistribution[risk.overallLevel] || 0) + 1;
        for (const d of risk.debtors) {
          flaggedDebtorCount++;
          debtorLevelDistribution[d.level] = (debtorLevelDistribution[d.level] || 0) + 1;
          for (const r of d.reasons) {
            reasonFrequency[r.id] = (reasonFrequency[r.id] || 0) + 1;
          }
        }
        evaluatedCaseCount++; // başarıyla değerlendirilen dosya
      } catch (error) {
        if (roleRefusal(error)) throw error; // kısıtlı profilde rol reddi "0 riskli dosya" gibi görünmez
        // best-effort: tek dosya hatası raporu düşürmez (teşhis aracı).
      }
    }

    return {
      params: { limit, statuses, debtorLifecycleScope: "ACTIVE_ONLY" },
      scannedCaseCount: cases.length,
      evaluatedCaseCount,
      totalDebtorCount,
      flaggedDebtorCount,
      overallLevelDistribution,
      debtorLevelDistribution,
      reasonFrequency,
    };
  }
}
