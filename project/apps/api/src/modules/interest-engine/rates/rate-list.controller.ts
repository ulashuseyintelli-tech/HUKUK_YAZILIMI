import { Controller, ForbiddenException, Get, NotFoundException, UseGuards } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { buildRateList, type RateHistoryRow, type RateListType } from './rate-list';
import { RATE_ROW_SELECT, toStoredRateRow } from './rate-schedule-reader';
import { resolveRateTablePermissions } from './rate-table-permission';

export interface RateListResponse {
  /** Listenin hesaplandığı gün (Türkiye takvimi). */
  today: string;
  /** Kullanıcıya oran değiştirme izni verilmiş mi? Bu uç ve ekran yazmaz. */
  canChange: boolean;
  types: RateListType[];
}

/**
 * Büronun oran tablosu — SALT OKUMA. Yazma ucu bilerek yoktur (rate-schedule.service.ts).
 *
 * <remarks>Çağrıldığı yer: web /settings/interest-rates.</remarks>
 */
@Controller('interest-rates')
@UseGuards(JwtAuthGuard)
export class RateListController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@CurrentUser() user: { id: string; tenantId: string }): Promise<RateListResponse> {
    const { read, change } = await resolveRateTablePermissions(this.prisma, user.tenantId, user.id);
    if (!read) throw new ForbiddenException('Faiz oranlarını görme izniniz kapatılmış. Büro yöneticinize başvurun.');
    const office = await this.prisma.office.findUnique({ where: { tenantId: user.tenantId }, select: { id: true } });
    if (!office) throw new NotFoundException('Büro kaydı bulunamadı. Büro kaydı için sistem yöneticinize başvurun.');
    const rows = await this.prisma.rateSchedule.findMany({
      where: { tenantId: office.id }, orderBy: [{ interestType: 'asc' }, { validFrom: 'asc' }], select: RATE_ROW_SELECT,
    });
    const history = await this.prisma.rateScheduleHistory.findMany({
      where: { tenantId: office.id },
      orderBy: [{ createdAt: 'desc' }, { validFrom: 'desc' }],
      select: { interestType: true, createdAt: true, action: true, validFrom: true, validTo: true, annualRate: true, reason: true },
    });
    const today = turkeyToday();
    return {
      today,
      canChange: change,
      types: buildRateList(rows.map(toStoredRateRow), history.map((entry) => ({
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
}
