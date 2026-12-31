import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { limited } from '../../common/f03-boundary';
import { AuditService } from '../audit/audit.service';
import { readOfficeCalendar } from '../greeting/office-calendar-rows';
import { OFFICIAL_CALENDAR_YEARS } from '../legal-deadline/execution-period';
import { financeManagerId, lockFinanceAuthorityInTx } from '../work-scope-permission/second-finance-approver';
import { calendarContent, calendarSubject, officeCalendarContent, officeCalendarSubject, officeCalendarYears } from './calendar-review';
import { type ConfirmationState, contentHash, lastDecisions, type ReviewContent, stateOf } from './confirmation-record';
import type { DecideOwnerConfirmationDto } from './dto/decide-owner-confirmation.dto';
import { JUDGMENT_KINDS, judgmentFieldsContent, judgmentFieldsSubject, REGISTRY_ROWS, registryRowContent, registryRowSubject } from './legal-review';

type Group = 'CALENDAR' | 'ADDRESS' | 'JUDGMENT';
interface Item { group: Group; subject: string; content: ReviewContent }

const NO_OWNER = 'Büroda bu onayı verebilecek hesap tanımlı değil. Mali yetki sahibi kurulum adımıyla tanımlanana kadar onay kaydedilemez.';
const NOT_OWNER = 'Bu onayı yalnız büronun yetkili sahibi olarak kayıtlı hesap verebilir; yönetici olmak yetmez.';

/** S35-A / S36: onaya ve incelemeye sunulan içerikler ile verilen kararlar. Karar yalnız büronun tek mali yetki sahibinindir. */
@Injectable()
export class OwnerConfirmationService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /**
   * <remarks>Çağrıldığı yerler: OwnerConfirmationController.list → GET /owner-confirmations.</remarks>
   */
  async list(tenantId: string, userId: string) {
    this.assertAvailable();
    const [items, last, ownerId] = await Promise.all([this.items(this.prisma, tenantId), lastDecisions(this.prisma, tenantId), financeManagerId(this.prisma, tenantId)]);
    const deciders = [...new Set([...last.values()].map((row) => row.decidedById))];
    const people = deciders.length ? await this.prisma.user.findMany({ where: { tenantId, id: { in: deciders } }, select: { id: true, name: true, surname: true } }) : [];
    const nameOf = new Map(people.map((person) => [person.id, `${person.name} ${person.surname}`.trim()]));
    return {
      canDecide: ownerId === userId,
      blockedReason: ownerId === userId ? null : ownerId ? NOT_OWNER : NO_OWNER,
      items: items.map(({ group, subject, content }) => {
        const row = last.get(subject);
        const state: ConfirmationState = stateOf(row, content);
        return {
          group, subject, content, contentHash: contentHash(content), state,
          decision: row ? { decision: row.decision, note: row.note, decidedAt: row.decidedAt, decidedBy: nameOf.get(row.decidedById) ?? null } : null,
        };
      }),
    };
  }

  /**
   * Kararı yazar. İçerik ekranda görülenle aynı değilse yazılmaz; önceki karar silinmez, yeni satır geçerli olur.
   *
   * <remarks>Çağrıldığı yerler: OwnerConfirmationController.decide → POST /owner-confirmations.</remarks>
   */
  async decide(tenantId: string, userId: string, dto: DecideOwnerConfirmationDto) {
    this.assertAvailable();
    const note = dto.note?.trim() || null;
    if (dto.decision === 'REJECTED' && !note) throw new BadRequestException('Teyit etmediğiniz içerikte neyin değişmesi gerektiğini yazın.');
    await this.prisma.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
      const ownerId = await financeManagerId(tx, tenantId);
      if (ownerId !== userId) throw new ForbiddenException(ownerId ? NOT_OWNER : NO_OWNER);
      const item = (await this.items(tx, tenantId)).find((row) => row.subject === dto.subject);
      if (!item) throw new BadRequestException('İncelenecek konu bulunamadı.');
      if (contentHash(item.content) !== dto.contentHash) throw new ConflictException('İçerik siz bakarken değişti. Sayfayı yenileyip güncel içeriği inceleyin.');
      const row = await tx.ownerConfirmation.create({
        data: { tenantId, subject: item.subject, contentHash: dto.contentHash, content: item.content as unknown as Prisma.InputJsonValue, decision: dto.decision, note, decidedById: userId },
      });
      await this.audit.logInTransaction(tx, {
        tenantId, userId, action: `OWNER_CONFIRMATION_${dto.decision}`, entityType: 'OWNER_CONFIRMATION', entityId: row.id,
        newValues: { subject: item.subject, decision: dto.decision, contentHash: dto.contentHash }, metadata: { note },
      });
    });
    return this.list(tenantId, userId);
  }

  private assertAvailable(): void {
    if (limited) throw new ConflictException('Bu kurulumda takvim onayı ve hukukçu incelemesi kaydedilemez.');
  }

  private async items(db: Pick<Prisma.TransactionClient, 'specialDay'>, tenantId: string): Promise<Item[]> {
    const rows = await readOfficeCalendar(db, tenantId);
    return [
      ...OFFICIAL_CALENDAR_YEARS.map((year): Item => ({ group: 'CALENDAR', subject: calendarSubject(year), content: calendarContent(year)! })),
      ...officeCalendarYears(rows).map((year): Item => ({ group: 'CALENDAR', subject: officeCalendarSubject(year), content: officeCalendarContent(rows, year) })),
      ...REGISTRY_ROWS.map((row): Item => ({ group: 'ADDRESS', subject: registryRowSubject(row), content: registryRowContent(row) })),
      ...JUDGMENT_KINDS.map((kind): Item => ({ group: 'JUDGMENT', subject: judgmentFieldsSubject(kind), content: judgmentFieldsContent(kind) })),
    ];
  }
}
