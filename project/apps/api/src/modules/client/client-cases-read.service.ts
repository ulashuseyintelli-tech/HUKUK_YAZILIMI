import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { caseCreditorClientIds } from '../case/case-creditor-clients';
import { loadCaseExpenseSummaries, type CaseExpenseSummary } from '../case/case-expense-summary';
import { loadCaseClaimSummaries } from '../case/case-claim-total';
import { CaseViewScopeService, embeddedExpenseScope, requireCaseViewScope } from '../case/case-view-scope.service';
import { RECOVERY_HIDDEN, RECOVERY_LIFECYCLE_ACTIONS } from '../work-scope-permission/case-recovery-scope';
import { financeVisibleCaseIds } from '../work-scope-permission/client-finance-scope';
import { IIK78_STATUTORY_INACTIVITY_DAYS } from '../case/iik78-inactivity';
import { EXCLUDE_ALLOCATION_HELD_COLLECTIONS } from '../collection/collection-allocation-hold';
import { assertClientObjectScope, clientCaseObjectScope } from './client-object-scope';
import {
  CLIENT_CASE_MEMBERSHIP_ROLES,
  clientCaseMembershipWhere,
  resolveClientCaseRole,
  type ClientCaseMembershipRole,
} from './client-case-membership';

export const CLIENT_CASES_DEFAULT_LIMIT = 20;
/** Sayfa başına üst sınır (tek tüketici, müvekkil çalışma alanı, 100 ister). */
export const CLIENT_CASES_MAX_LIMIT = 200;
/** Sayfa numarası üst sınırı: `skip = (page − 1) × limit` 32 bit tam sayıyı aşmasın (aşarsa sorgu 500 verirdi). */
export const CLIENT_CASES_MAX_PAGE = 100_000;

/** `CaseService.findAll` ile AYNI "son işlem" olay kümesi (dosya listesi `lastActionDate`). */
const LAST_ACTION_LIFECYCLE_ACTIONS = ['ICRA_ISLEMI', 'TEBLIGAT', 'HACIZ', 'TAHSILAT', 'STATUS_CHANGE'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Masraf alanları (`totalExpense`, `expenseCollected`, `expenseTotals`) dosya listesiyle ortaktır: case-expense-summary.ts. */
export interface ClientCaseRow extends CaseExpenseSummary {
  id: string;
  fileNumber: string;
  status: string;
  caseStatus: string;
  currency: string;
  principalAmount: number | null;
  caseDate: string;
  updatedAt: string;
  lastAutoActionAt: string | null;
  lastActionDate: string | null;
  daysUntilPassive: number | null;
  /** Dosyanın para biriminde tek toplam; kalemlerden biri başka para birimindeyse null (bkz. claimTotals). */
  totalClaim: number | null;
  claimTotals: Array<{ currency: string; total: number }>;
  /** Müvekkil mali izni yoksa null; `recoveryHidden` nedeni ekrana taşır (soru 61). */
  totalCollected: number | null;
  recoveryHidden?: true;
  /** Bu müvekkilin dosyadaki rolü (yalnız `Case.clientId` ile bağlıysa ALACAKLI). */
  clientRole: ClientCaseMembershipRole;
  /**
   * FINAL R01 D05-3 (owner kararı: B) — dosyanın birden çok alacaklısı var: birden çok alacaklı müvekkil kayıtlı ya da bu
   * müvekkil "ortak alacaklı" rolünde. `totalClaim` / `totalCollected` her durumda DOSYANIN bütünüdür; ekran bu satırlarda
   * tutarı "Dosya toplamı" diye etiketler. Pay hesaplanmaz; öteki alacaklının kimliği dönmez.
   */
  hasMultipleCreditors: boolean;
}

export interface ClientCasesResponse {
  cases: ClientCaseRow[];
  total: number;
  page: number;
  limit: number;
}

function parsePositiveInt(raw: string | undefined, name: string, fallback: number, max?: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !/^[0-9]{1,9}$/.test(raw)) throw new BadRequestException(`Geçersiz ${name}`);
  const value = Number(raw);
  if (value < 1 || (max !== undefined && value > max)) throw new BadRequestException(`Geçersiz ${name}`);
  return value;
}

/**
 * F06 R03 PR-6 (owner kararı CL-R06) — müvekkilin dosyaları okuması (ortak alacaklı dahil).
 *
 * Üyelik kuralı client-case-membership.ts'tedir; yeni yetki / kapsam kuralı TANIMLAMAZ. Tek tüketici müvekkil çalışma
 * alanıdır (web `client-profile.tsx`); dosya detayındaki müvekkil istatistiği bu ucu ÇAĞIRMAZ (`GET /cases` kaynağında).
 *
 * D05-5 (seçenek B): `total`, müvekkil listesindeki `_count.cases` ve `GET /cases?clientId=` `meta.total` ile TEK tanımdır
 * (üyelik + arşivli hariç + görünüm kapsamı). Buradaki süzgeç değişirse sayım (countClientCases) da birlikte değişmelidir.
 *
 * @remarks Çağrıldığı yerler:
 *  - ClientController.clientCases() → GET /clients/:clientId/cases
 */
@Injectable()
export class ClientCasesReadService {
  constructor(
    private readonly prisma: PrismaService,
    // Test modül bağlamları sağlamayabilir; bayrak açıkken eksikse requireCaseViewScope 403 verir (fail-closed).
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * Kapılar (sırayla): (1) müvekkil nesne kapsamı — diğer müvekkil okuma uçlarıyla AYNI (`assertClientObjectScope`;
   * başka büro / kapsam dışı / yok → 404, okuma yetkisi olmayan hesap → 403); (2) müvekkil aktif; (3) dosya görünüm
   * kapsamı — `CaseService.findAll` ile AYNI kaynak (bayrak kapalı → süzme yok; açık + çözülemez → 403); (4) masraf alanları
   * için masraf görünüm kapsamı (Y-4; kendi bayrağı, aynı fail-closed) — satırı değil yalnız masraf toplamlarını daraltır.
   * Arşivli dosyalar hariç; sıralama `updatedAt desc` (+ kararlı ikincil anahtar `id`); `total` aynı `where` ile.
   * Sayfa başına sabit sayıda sorgu (dosya başına sorgu yok).
   */
  async listClientCases(
    clientId: string,
    tenantId: string,
    actorUserId: string | undefined,
    query: { page?: string; limit?: string; assigned?: string } = {},
  ): Promise<ClientCasesResponse> {
    const page = parsePositiveInt(query.page, 'page', 1, CLIENT_CASES_MAX_PAGE);
    const limit = parsePositiveInt(query.limit, 'limit', CLIENT_CASES_DEFAULT_LIMIT, CLIENT_CASES_MAX_LIMIT);
    if (query.assigned !== undefined && query.assigned !== 'true') throw new BadRequestException('Geçersiz assigned');
    await assertClientObjectScope(this.prisma, tenantId, actorUserId, clientId);
    // `assigned=true`: yalnız müvekkil komutlarının kabul edeceği dosyalar (aktörün görevli olduğu, alacaklı kaydı bulunan — K16).
    const commandScope: Prisma.CaseWhereInput | null = query.assigned
      ? { AND: [await clientCaseObjectScope(this.prisma, tenantId, actorUserId), { caseClients: { some: { clientId } } }] }
      : null;
    const client = await this.prisma.client.findFirst({ where: { id: clientId, tenantId, isActive: true }, select: { id: true } });
    if (!client) throw new NotFoundException('Client not found');
    const viewScope = (await requireCaseViewScope(this.caseViewScope)?.scopeWhere(tenantId, actorUserId)) ?? null;
    const expenseScope = await embeddedExpenseScope(this.caseViewScope, tenantId, actorUserId);

    // Üyelik ve görünüm kapsamı AND katmanında KESİŞİR; büro sınırı ve arşiv süzgeci üst düzeyde açıktır.
    const where: Prisma.CaseWhereInput = {
      tenantId,
      isArchived: false,
      AND: [clientCaseMembershipWhere(clientId), ...(viewScope ? [viewScope] : []), ...(commandScope ? [commandScope] : [])],
    };
    const [rows, total] = await Promise.all([
      this.prisma.case.findMany({
        where,
        select: {
          id: true,
          clientId: true,
          fileNumber: true,
          status: true,
          caseStatus: true,
          currency: true,
          principalAmount: true,
          caseDate: true,
          updatedAt: true,
          lastAutoActionAt: true,
          caseClients: { where: { role: { in: [...CLIENT_CASE_MEMBERSHIP_ROLES] } }, select: { clientId: true, role: true } },
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.case.count({ where }),
    ]);
    if (rows.length === 0) return { cases: [], total, page, limit };

    // Finansal özet ve son işlem: `CaseService.findAll` ile aynı tanımlar, sayfa için toplu (groupBy) okunur.
    const caseIds = rows.map((row) => row.id);
    const financeVisible = await financeVisibleCaseIds(this.prisma, tenantId, actorUserId, caseIds);
    const [collections, converted, expenseSummaryOf, claimSummaryOf, lastActions] = await Promise.all([
      this.prisma.collection.groupBy({
        by: ['caseId', 'currency'],
        where: { tenantId, caseId: { in: caseIds }, status: 'CONFIRMED', ...EXCLUDE_ALLOCATION_HELD_COLLECTIONS },
        _sum: { amount: true },
      }),
      // S7-A: kurla borca sayılan TL tahsilat, alacağın para birimindeki karşılığıyla girer
      this.prisma.ledgerEntry.groupBy({
        by: ['caseId', 'currency'],
        where: { tenantId, caseId: { in: caseIds }, entryType: 'PAYMENT', status: 'CONFIRMED', currency: { not: 'TRY' }, collection: { is: { status: 'CONFIRMED', currency: 'TRY' } } },
        _sum: { amount: true },
      }),
      loadCaseExpenseSummaries(this.prisma, tenantId, rows, expenseScope, financeVisible),
      loadCaseClaimSummaries(this.prisma, tenantId, rows),
      this.prisma.caseLifecycle.groupBy({
        by: ['caseId'],
        where: {
          caseId: { in: caseIds }, case: { tenantId }, action: { in: LAST_ACTION_LIFECYCLE_ACTIONS },
          // Soru 61 (A): izinsiz dosyada son işlem günü tahsilat gününü söylemez.
          OR: [{ action: { notIn: RECOVERY_LIFECYCLE_ACTIONS } }, { caseId: { in: [...financeVisible] } }],
        },
        _max: { createdAt: true },
      }),
    ]);
    // Tutar yalnız dosyanın para birimindedir; başka para birimindeki tahsilat bu sayıya eklenmez
    const collectedBy = new Map(rows.map((row) => {
      const own = row.currency || 'TRY';
      return [row.id, Number(collections.find((c) => c.caseId === row.id && c.currency === own)?._sum.amount ?? 0)
        + Number(converted.find((c) => c.caseId === row.id && c.currency === own)?._sum.amount ?? 0)] as const;
    }));
    const lastActionBy = new Map(lastActions.map((row) => [row.caseId, row._max.createdAt]));

    const now = Date.now();
    const cases = rows.map((row): ClientCaseRow => {
      const lastAction = lastActionBy.get(row.id) ?? null;
      const principalAmount = row.principalAmount === null ? null : Number(row.principalAmount);
      const clientRole = resolveClientCaseRole(row.caseClients.filter((link) => link.clientId === clientId).map((link) => link.role));
      return {
        id: row.id,
        fileNumber: row.fileNumber,
        status: row.status,
        caseStatus: row.caseStatus,
        currency: row.currency,
        principalAmount,
        caseDate: row.caseDate.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        lastAutoActionAt: row.lastAutoActionAt?.toISOString() ?? null,
        lastActionDate: lastAction?.toISOString() ?? null,
        // F03-D2 (K6-b): yasal süre; büro ayarı bu hesapta tüketilmez (dosya listesiyle aynı).
        daysUntilPassive: lastAction
          ? Math.max(0, IIK78_STATUTORY_INACTIVITY_DAYS - Math.floor((now - lastAction.getTime()) / DAY_MS))
          : null,
        // Toplam alacak: alacak kalemi varsa talep tutarları toplamı, yoksa asıl alacak (dosya listesiyle aynı).
        ...claimSummaryOf(row),
        totalCollected: collectedBy.get(row.id) ?? 0,
        ...(financeVisible.has(row.id) ? {} : { totalCollected: null, ...RECOVERY_HIDDEN }),
        ...expenseSummaryOf(row),
        clientRole,
        hasMultipleCreditors: clientRole === 'ORTAK_ALACAKLI' || caseCreditorClientIds(row).length > 1,
      };
    });
    return { cases, total, page, limit };
  }
}
