import { Controller, ForbiddenException, Get, NotFoundException, UseGuards } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { buildRateList, type RateHistoryRow, type RateListType } from './rate-list';
import { MINIMUM_RECOVERY_KIND, PROPOSAL_STATUS } from './rate-candidates';
import { RateProposalService } from './rate-proposal.service';
import { RATE_ROW_SELECT, toStoredRateRow } from './rate-schedule-reader';
import { resolveRateTablePermissions } from './rate-table-permission';

/** Listenin, hesabın okuduklarına ek sütunları (yalnız gösterim). */
export const RATE_LIST_SELECT = {
  ...RATE_ROW_SELECT, calculationMethod: true, sourceDocumentId: true, approvedAt: true, previousRateId: true, changeReason: true,
} as const;

export interface MinimumRecoveryRow {
  id: string;
  validFrom: string;
  validTo: string;
  /** TL. */
  amount: number;
  /** false: yerine yeni sürüm onaylandı. */
  active: boolean;
  current: boolean;
  source: string;
  sourceUrl: string;
  sourceDocumentId: string | null;
  approvedBy: string;
  approvedAt: string;
  recordedAt: string;
  previousVersionId: string | null;
  changeReason: string;
}

export interface MinimumRecoveryResponse {
  rows: MinimumRecoveryRow[];
  warnings: string[];
}

export interface RateListResponse {
  /** Listenin hesaplandığı gün (Türkiye takvimi). */
  today: string;
  /** Kullanıcı büronun mali yetki sahibi mi? Aday hazırlama ve onay yalnız ona açıktır (rate-proposal.controller.ts). */
  canChange: boolean;
  types: RateListType[];
}

/**
 * Büronun oran tablosu ve onaylı asgari giderim tutarları — SALT OKUMA. Yazma, aday ve onay yoludur (rate-proposal.controller.ts).
 *
 * <remarks>Çağrıldığı yer: web /settings/interest-rates.</remarks>
 */
@Controller('interest-rates')
@UseGuards(JwtAuthGuard)
export class RateListController {
  constructor(private readonly prisma: PrismaService, private readonly proposals: RateProposalService) {}

  @Get()
  async list(@CurrentUser() user: { id: string; tenantId: string }): Promise<RateListResponse> {
    const { read, change } = await resolveRateTablePermissions(this.prisma, user.tenantId, user.id);
    if (!read) throw new ForbiddenException('Faiz oranlarını görme izniniz kapatılmış. Büro yöneticinize başvurun.');
    const office = await this.prisma.office.findUnique({ where: { tenantId: user.tenantId }, select: { id: true } });
    if (!office) throw new NotFoundException('Büro kaydı bulunamadı. Büro kaydı için sistem yöneticinize başvurun.');
    const rows = await this.prisma.rateSchedule.findMany({
      where: { tenantId: office.id }, orderBy: [{ interestType: 'asc' }, { validFrom: 'asc' }], select: RATE_LIST_SELECT,
    });
    const history = await this.prisma.rateScheduleHistory.findMany({
      where: { tenantId: office.id },
      orderBy: [{ createdAt: 'desc' }, { validFrom: 'desc' }],
      select: { interestType: true, createdAt: true, action: true, validFrom: true, validTo: true, annualRate: true, reason: true },
    });
    const people = await this.proposals.names(rows.map((row) => row.approvedById));
    const today = turkeyToday();
    return {
      today,
      canChange: change,
      types: buildRateList(rows.map((row) => ({
        ...toStoredRateRow(row),
        calculationMethod: row.calculationMethod,
        sourceDocumentId: row.sourceDocumentId,
        approvedBy: row.approvedById ? people.get(row.approvedById) ?? 'Kullanıcı kaydı yok' : null,
        approvedAt: row.approvedAt?.toISOString() ?? null,
        previousRateId: row.previousRateId,
        changeReason: row.changeReason,
      })), history.map((entry) => ({
        interestType: entry.interestType,
        at: entry.createdAt.toISOString(),
        action: entry.action as RateHistoryRow['action'],
        validFrom: entry.validFrom.toISOString().slice(0, 10),
        validTo: entry.validTo?.toISOString().slice(0, 10) ?? null,
        annualRate: Number(entry.annualRate),
        reason: entry.reason,
      })), today),
    };
  }

  /** TTK m.1530/7 asgari giderim tutarları; onaylı ve yerine geçilmiş sürümler. Faiz oranı değildir, ayrı yönetilir. */
  @Get('minimum-recovery')
  async minimumRecovery(@CurrentUser() user: { id: string; tenantId: string }): Promise<MinimumRecoveryResponse> {
    const { read } = await resolveRateTablePermissions(this.prisma, user.tenantId, user.id);
    if (!read) throw new ForbiddenException('Faiz oranlarını görme izniniz kapatılmış. Büro yöneticinize başvurun.');
    const office = await this.prisma.office.findUnique({ where: { tenantId: user.tenantId }, select: { id: true } });
    if (!office) throw new NotFoundException('Büro kaydı bulunamadı. Büro kaydı için sistem yöneticinize başvurun.');
    const rows = await this.prisma.rateProposal.findMany({
      where: { tenantId: office.id, kind: MINIMUM_RECOVERY_KIND, status: { in: [PROPOSAL_STATUS.APPROVED, PROPOSAL_STATUS.SUPERSEDED] } },
      orderBy: [{ validFrom: 'desc' }, { decidedAt: 'desc' }],
      select: {
        id: true, validFrom: true, validTo: true, amount: true, status: true, sourceRef: true, sourceUrl: true, sourceDocumentId: true, decidedById: true, decidedAt: true,
        createdAt: true, previousVersionId: true, decisionReason: true,
      },
    });
    const people = await this.proposals.names(rows.map((row) => row.decidedById));
    const today = turkeyToday();
    const day = (date: Date) => date.toISOString().slice(0, 10);
    const list = rows.map((row) => ({
      id: row.id, validFrom: day(row.validFrom), validTo: day(row.validTo), amount: Number(row.amount), active: row.status === PROPOSAL_STATUS.APPROVED,
      current: row.status === PROPOSAL_STATUS.APPROVED && day(row.validFrom) <= today && day(row.validTo) >= today,
      source: row.sourceRef, sourceUrl: row.sourceUrl, sourceDocumentId: row.sourceDocumentId, approvedBy: people.get(row.decidedById!) ?? 'Kullanıcı kaydı yok',
      approvedAt: row.decidedAt!.toISOString(), recordedAt: row.createdAt.toISOString(), previousVersionId: row.previousVersionId, changeReason: row.decisionReason!,
    }));
    return {
      rows: list,
      warnings: list.some((row) => row.current) ? [] : ['Bugün için onaylı asgari giderim tutarı yok. Başka yılın tutarı kullanılmaz.'],
    };
  }
}
