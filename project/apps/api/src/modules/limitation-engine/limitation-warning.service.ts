import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { LimitationRiskLog, Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { PrismaService } from '../../prisma/prisma.service';
import { LIMITATION_WARNING_TASK_SOURCE, limitationTaskKey } from '../task/limitation-task-key';
import { withSystemCreation } from '../task/task-history';
import { LimitationEngineService } from './limitation-engine.service';

/**
 * Uyarının ayrı kayıtları: sunucu hesapladı, ekranda gösterildi, avukat açıkça "gördüm" dedi, avukat alınan aksiyonu ya da
 * gerekçeli kararını yazdı (`RESOLVED`). Hiçbiri risk kabulü değildir; takip görevini yalnız sonuncusu kapatılabilir yapar.
 */
export const LIMITATION_WARNING_EVENTS = ['CREATED', 'SHOWN', 'SEEN', 'RESOLVED'] as const;
export type LimitationWarningEvent = (typeof LIMITATION_WARNING_EVENTS)[number];
export const LIMITATION_RESOLUTION_KINDS = ['ACTION', 'DECISION'] as const;
export type LimitationResolutionKind = (typeof LIMITATION_RESOLUTION_KINDS)[number];

interface Actor {
  tenantId: string;
  id: string;
}
/** Ekranda denetlenemeyen (hata ya da beklenmeyen yanıt) alacak kalemi. */
interface UncheckedItem {
  warningId: string;
  startDate: string;
}
interface WarningMeta {
  warningId: string;
  event: LimitationWarningEvent;
  message: string;
  /** Yalnız `RESOLVED` satırında. */
  kind?: LimitationResolutionKind;
  note?: string;
}

const NOT_FOUND = 'Zamanaşımı uyarısı bulunamadı';

/**
 * R06 / S30 (talimat tercihi) — zamanaşımı uyarısının izi. Her olay `LimitationRiskLog`'da AYRI satırdır; `ackAction`
 * (riski üstlenerek devam / geri dön) bu yolda hiç yazılmaz, çünkü görmek risk kabulü değildir. Tekrarlanan olay ikinci
 * satır üretmez. Uyarı taslakta doğar, dosya açılınca dosyaya bağlanır; bağlandığında takip görevi açılır.
 * Görevi kullanıcı kapatır; önce alınan aksiyon ya da gerekçeli avukat kararı kaydedilmelidir ("gördüm" yetmez; owner kararı
 * 27.12.2026, soru 30 — şartı `assertLimitationTaskClosable` arar).
 */
@Injectable()
export class LimitationWarningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: LimitationEngineService,
  ) {}

  /** Uyarı düzeyini istemci değil sunucu hesaplar; uyarı gerekmiyorsa (GREEN) kayıt oluşmaz. */
  async create(actor: Actor, input: { warningId: string; caseType: string; startDate: string; instrumentType?: string }) {
    const { status } = await this.engine.checkBeforeEnforcement({
      caseType: input.caseType, startDate: new Date(input.startDate), instrumentType: input.instrumentType,
    });
    if (status.level === 'GREEN') return { recorded: false as const, canMarkSeen: false, seen: false };
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.lockedRows(tx, actor.tenantId, input.warningId);
      // Başka kullanıcının uyarı kimliği yeniden kullanılamaz; varlığı da bildirilmez.
      if (rows.some((row) => row.userId !== actor.id && this.meta(row).event === 'CREATED')) throw new NotFoundException(NOT_FOUND);
      if (rows.length === 0) {
        await tx.limitationRiskLog.create({
          data: {
            tenantId: actor.tenantId, userId: actor.id, level: status.level, claimTypeCode: status.ruleCode || 'UNKNOWN',
            startDateInput: new Date(input.startDate), baseStartUsed: status.baseStartDate, expiryDate: status.expiryDate, daysLeft: status.daysLeft,
            metadata: { warningId: input.warningId, event: 'CREATED', message: status.message },
          },
        });
      }
      return { recorded: true as const, canMarkSeen: await this.isLawyer(tx, actor), seen: rows.some((row) => this.meta(row).event === 'SEEN') };
    });
  }

  /** `caseId` verilmişse uyarı o dosyaya bağlı olmalıdır (kapsamı rota kapısı denetler); verilmemişse kullanıcının kendi taslağıdır. */
  async record(actor: Actor, warningId: string, event: LimitationWarningEvent, caseId?: string) {
    if (event !== 'SHOWN' && event !== 'SEEN') throw new BadRequestException('Geçersiz uyarı olayı');
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.lockedRows(tx, actor.tenantId, warningId);
      const origin = rows.find((row) => this.meta(row).event === 'CREATED');
      if (!origin || origin.caseId !== (caseId || null) || (!caseId && origin.userId !== actor.id)) throw new NotFoundException(NOT_FOUND);
      const mine = (wanted: LimitationWarningEvent) => rows.some((row) => row.userId === actor.id && this.meta(row).event === wanted);
      if (event === 'SEEN') {
        if (!(await this.isLawyer(tx, actor))) {
          throw new ForbiddenException({ code: 'LIMITATION_SEEN_LAWYER_REQUIRED', message: '"Gördüm" işlemini yalnız avukat yapabilir.' });
        }
        if (!mine('SHOWN')) throw new ConflictException({ code: 'LIMITATION_WARNING_NOT_SHOWN', message: 'Uyarı size gösterilmeden "gördüm" kaydı oluşmaz. Sayfayı yenileyin.' });
      }
      if (!mine(event)) await this.append(tx, actor, origin, { event });
      return { success: true };
    });
  }

  /**
   * Dosyanın uyarısı için alınan aksiyonu ya da gerekçeli avukat kararını yazar. Kaydı uyarı kendisine gösterilmiş, stajyer
   * olmayan etkin avukat yazar. Görevi kapatmaz; kapatılabilir kılar. Aynı kayıt yinelenmez, farklı kayıt eklenir; silinmez.
   */
  async resolve(actor: Actor, caseId: string, warningId: string, input: { kind: LimitationResolutionKind; note: string }) {
    const note = input.note.trim();
    if (!note || note.includes('\u0000')) throw new BadRequestException('Alınan aksiyonu ya da kararın gerekçesini yazın.');
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.lockedRows(tx, actor.tenantId, warningId);
      const origin = rows.find((row) => this.meta(row).event === 'CREATED');
      if (!origin || origin.caseId !== caseId) throw new NotFoundException(NOT_FOUND);
      if (!(await this.isLawyer(tx, actor, true))) throw new ForbiddenException({ code: 'LIMITATION_RESOLUTION_LAWYER_REQUIRED', message: 'Alınan aksiyonu ya da kararı yalnız avukat kaydedebilir.' });
      const mine = rows.filter((row) => row.userId === actor.id).map((row) => this.meta(row));
      if (!mine.some((meta) => meta.event === 'SHOWN')) {
        throw new ConflictException({ code: 'LIMITATION_WARNING_NOT_SHOWN', message: 'Uyarı size gösterilmeden kayıt oluşmaz. Sayfayı yenileyin.' });
      }
      if (!mine.some((meta) => meta.event === 'RESOLVED' && meta.kind === input.kind && meta.note === note)) {
        await this.append(tx, actor, origin, { event: 'RESOLVED', kind: input.kind, note });
      }
      return { success: true };
    });
  }

  /**
   * Kullanıcının taslak uyarılarını açılan dosyaya bağlar; her uyarı için bir takip görevi açar ("gördüm" denmişse de: soru 30).
   * Denetlenemeyen kalem de "denetlenemedi" uyarısı olarak dosyaya yazılır. Bulunamayan kimlik ötekileri engellemez,
   * `missing` ile döner; nedeni (yok / başkasının / başka dosyanın) söylenmez.
   */
  async linkToCase(actor: Actor, caseId: string, warningIds: readonly string[], unchecked: readonly UncheckedItem[] = []) {
    return this.prisma.$transaction(async (tx) => {
      const legalCase = await tx.case.findFirst({
        where: { id: caseId, tenantId: actor.tenantId },
        select: { id: true, responsibleLawyer: { select: { tenantId: true, isActive: true, user: { select: { id: true, isActive: true, tenantId: true } } } } },
      });
      if (!legalCase) throw new NotFoundException('Dosya bulunamadı');
      const lawyer = legalCase.responsibleLawyer;
      const responsible = lawyer?.isActive && lawyer.tenantId === actor.tenantId && lawyer.user?.isActive && lawyer.user.tenantId === actor.tenantId ? lawyer.user.id : null;
      let linked = 0;
      let tasks = 0;
      const missing: string[] = [];
      const uncheckedById = new Map(unchecked.map((item) => [item.warningId, item]));
      for (const warningId of [...new Set([...warningIds, ...uncheckedById.keys()])].sort()) {
        const rows = await this.lockedRows(tx, actor.tenantId, warningId);
        const item = uncheckedById.get(warningId);
        if (item && rows.length === 0) rows.push(await this.createUnchecked(tx, actor, item));
        const origin = rows.find((row) => this.meta(row).event === 'CREATED');
        if (!origin || origin.userId !== actor.id || (origin.caseId && origin.caseId !== caseId)) {
          missing.push(warningId);
          continue;
        }
        if (origin.caseId === caseId) continue; // aynı istek yinelendi
        await tx.limitationRiskLog.updateMany({ where: { id: { in: rows.map((row) => row.id) }, tenantId: actor.tenantId, caseId: null }, data: { caseId } });
        linked += 1;
        const seen = rows.some((row) => this.meta(row).event === 'SEEN');
        await tx.task.create({
          data: withSystemCreation({
            tenantId: actor.tenantId, caseId, assigneeId: responsible ?? actor.id, priority: 'HIGH', title: 'Zamanaşımı uyarısını inceleyin',
            description: `${this.meta(origin).message} ${seen ? 'Avukat uyarıyı gördü; bu yeterli değildir.' : 'Uyarı için avukatın "gördüm" kaydı yok.'} Dosya sayfasındaki "Zamanaşımı uyarıları" bölümüne alınan aksiyonu ya da gerekçeli avukat kararını yazın; bu kayıt olmadan görev kapanmaz.`,
            dedupeKey: limitationTaskKey(warningId),
          }, LIMITATION_WARNING_TASK_SOURCE),
        });
        tasks += 1;
      }
      return { linked, tasks, missing };
    });
  }

  /** Dosyanın uyarıları. Kısıtlı kullanımda bu kayıt kapalıdır: boş liste "uyarı yok" sanılmasın diye `available: false` döner. */
  async listForCase(actor: Actor, caseId: string) {
    if (limited) return { available: false, canMarkSeen: false, canResolve: false, warnings: [] };
    // `log-risk` ile yazılan karar satırları uyarı izi taşımaz; listeye girmez.
    const rows = (await this.prisma.limitationRiskLog.findMany({
      where: { tenantId: actor.tenantId, caseId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })).filter((row) => typeof this.meta(row)?.warningId === 'string');
    const users = await this.prisma.user.findMany({
      where: { tenantId: actor.tenantId, id: { in: [...new Set(rows.map((row) => row.userId))] } }, select: { id: true, name: true, surname: true },
    });
    const nameOf = (userId: string) => {
      const user = users.find((candidate) => candidate.id === userId);
      return user ? [user.name, user.surname].filter(Boolean).join(' ') : null;
    };
    const events = (warningId: string, event: LimitationWarningEvent) =>
      rows.filter((row) => this.meta(row).warningId === warningId && this.meta(row).event === event);
    return {
      available: true,
      canMarkSeen: await this.isLawyer(this.prisma, actor),
      canResolve: await this.isLawyer(this.prisma, actor, true),
      warnings: rows.filter((row) => this.meta(row).event === 'CREATED').map((row) => {
        const { warningId, message } = this.meta(row);
        const seen = events(warningId, 'SEEN');
        return {
          warningId, level: row.level, message, createdAt: row.createdAt, expiryDate: row.expiryDate,
          firstShownAt: events(warningId, 'SHOWN')[0]?.createdAt ?? null,
          seenBy: seen.map((entry) => ({ name: nameOf(entry.userId), at: entry.createdAt })),
          seenByMe: seen.some((entry) => entry.userId === actor.id),
          resolutions: events(warningId, 'RESOLVED').map((entry) => ({ kind: this.meta(entry).kind, note: this.meta(entry).note, name: nameOf(entry.userId), at: entry.createdAt })),
        };
      }),
    };
  }

  /** Uyarının verilerini taşıyan, kendi olayı olan yeni satır. Risk kabulü alanları kopyalanmaz. */
  private async append(tx: Prisma.TransactionClient, actor: Actor, origin: LimitationRiskLog, own: Pick<WarningMeta, 'event' | 'kind' | 'note'>) {
    const { id: _id, createdAt: _createdAt, metadata: _metadata, userId: _userId, ackAction: _ackAction, ackAt: _ackAt, ...facts } = origin;
    const { warningId, message } = this.meta(origin);
    await tx.limitationRiskLog.create({ data: { ...facts, userId: actor.id, metadata: { warningId, message, ...own } } });
  }

  private createUnchecked(tx: Prisma.TransactionClient, actor: Actor, item: UncheckedItem) {
    const day = item.startDate.split('-').reverse().join('.');
    const message = `${day} tarihli alacak kaleminin zamanaşımı denetlenemedi; sürenin dolup dolmadığı bilinmiyor.`;
    return tx.limitationRiskLog.create({
      data: {
        tenantId: actor.tenantId, userId: actor.id, level: 'UNKNOWN', claimTypeCode: 'UNKNOWN', startDateInput: new Date(item.startDate),
        metadata: { warningId: item.warningId, event: 'CREATED', message },
      },
    });
  }

  private meta(row: { metadata: Prisma.JsonValue | null }): WarningMeta {
    return row.metadata as unknown as WarningMeta;
  }

  private async lockedRows(tx: Prisma.TransactionClient, tenantId: string, warningId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`limitation-warning:${tenantId}:${warningId}`}, 0))`;
    return tx.limitationRiskLog.findMany({
      where: { tenantId, metadata: { path: ['warningId'], equals: warningId } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  /** `deciding`: karar / aksiyon kaydı; stajyer yazamaz. */
  private async isLawyer(db: PrismaService | Prisma.TransactionClient, actor: Actor, deciding = false): Promise<boolean> {
    return !!(await db.lawyer.findFirst({
      where: { tenantId: actor.tenantId, userId: actor.id, isActive: true, ...(deciding ? { lawyerRank: { not: 'INTERN' } } : {}) }, select: { id: true },
    }));
  }
}
