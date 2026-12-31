import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { requireCalendarDay } from '../../common/calendar-day-input';
import { turkeyToday } from '../../common/turkey-calendar';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { CheckPresentmentDayDto } from './dto/check-presentment-day.dto';
import { CHECK_PRESENTMENT_CHANGE_INTENT_VERSION, CLAIM_ITEM_CASE_TARGET_TYPE, CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE } from '../claim-item/claim-item-approval.constants';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { PRESENTMENT_CHANGE_REQUESTED_MESSAGE, presentmentChangeDigest, presentmentChangeKey, readPresentmentChangeIntent, type PresentmentChangeIntent } from './presentment-change-approval';
import { PrismaService } from '../../prisma/prisma.service';
import { removeCaseRecord } from '../case/case-permanent-delete';
import { type CaseInstrument, type OfficeApprovalRequest, Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { InstrumentChain } from './instrument-chain.contract';
import { analyzeChain as runChainAnalysis, ChainAnalysis } from './instrument-chain-engine';
import { AnalyzeChainDto } from './dto/analyze-chain.dto';
import { CreateInstrumentDto, UpdateInstrumentDto } from './dto/write-instrument.dto';

/** Düzeltmede yazılabilen sütunlar; ibraz günü ayrı uçtadır, dosya bağı değişmez. */
const EDITABLE_FIELDS = [
  'instrumentType', 'serialNo', 'issueDate', 'maturityDate', 'amount', 'currency', 'bankName', 'bankBranch', 'bankCode', 'accountNo', 'drawerName',
  'drawerIdentity', 'payeeName', 'payeeIdentity', 'endorsers', 'avals', 'isProtested', 'protestDate', 'protestNo', 'isBounced', 'bounceDate', 'bounceReason', 'notes',
] as const;
/** Eski ve yeni değeri ize yazılan alanlar. Öteki alanların (kişi, kimlik, not) yalnız adı yazılır. */
const TRACED_VALUES = ['instrumentType', 'amount', 'currency', 'issueDate', 'maturityDate', 'isProtested', 'protestDate', 'isBounced', 'bounceDate'] as const;

const checkTypeLocked = () => new BadRequestException({ code: 'IBRAZ_GUNU_YAZILI_CEK_TURU', message: 'İbraz günü yazılı çekin evrak türü değiştirilemez.' });
const day = (value: string): Date => new Date(`${requireCalendarDay(value)}T00:00:00.000Z`);
const dayOrNull = (value: string | null | undefined): Date | null => (value ? day(value) : null);
const json = (value: object | null | undefined) => (value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue | undefined));
/** Sütun değerinin karşılaştırma ve iz biçimi: gün YYYY-AA-GG, tutar iki ondalık, öteki değer kendisi. */
const comparable = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Prisma.Decimal.isDecimal(value)) return value.toFixed(2);
  return value ?? null;
};
const traced = (row: CaseInstrument, fields: readonly string[]) =>
  Object.fromEntries(TRACED_VALUES.filter((key) => fields.includes(key)).map((key) => [key, comparable(row[key])])) as Prisma.InputJsonObject;

@Injectable()
export class CaseInstrumentService {
  constructor(private prisma: PrismaService, private readonly officeApproval: OfficeApprovalService) {}

  async create(tenantId: string, userId: string, dto: CreateInstrumentDto) {
    // Case'in tenant'a ait olduğunu kontrol et
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });
    if (!caseRecord) {
      throw new NotFoundException('Dosya bulunamadi');
    }

    // İbraz günü faizi etkiler: ilk kayıtta da PUT /:id/presentment-day kurallarından geçer
    const presentment = dto.presentmentDate ? this.readPresentmentDay(dto) : null;
    const presentmentDay = presentment ? await this.assertPresentmentDayWritable(tenantId, dto.caseId, userId, presentment) : null;
    if (presentmentDay && dto.instrumentType !== 'CEK') throw new BadRequestException('İbraz günü yalnız çek kaydına yazılır.');

    const args = {
      data: {
        tenantId,
        caseId: dto.caseId,
        instrumentType: dto.instrumentType,
        serialNo: dto.serialNo,
        issueDate: day(dto.issueDate),
        maturityDate: dayOrNull(dto.maturityDate),
        presentmentDate: presentmentDay,
        presentmentDateSource: presentment?.sourceReference ?? null,
        amount: dto.amount,
        currency: dto.currency || 'TRY',
        bankName: dto.bankName,
        bankBranch: dto.bankBranch,
        bankCode: dto.bankCode,
        accountNo: dto.accountNo,
        drawerName: dto.drawerName,
        drawerIdentity: dto.drawerIdentity,
        payeeName: dto.payeeName,
        payeeIdentity: dto.payeeIdentity,
        endorsers: json(dto.endorsers),
        avals: json(dto.avals),
        isProtested: dto.isProtested || false,
        protestDate: dayOrNull(dto.protestDate),
        protestNo: dto.protestNo,
        isBounced: dto.isBounced || false,
        bounceDate: dayOrNull(dto.bounceDate),
        bounceReason: dto.bounceReason,
        notes: dto.notes,
      },
    };
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.caseInstrument.create(args);
      await tx.auditLog.create({
        data: {
          tenantId, userId, action: 'CASE_INSTRUMENT_CREATED', entityType: 'CaseInstrument', entityId: created.id, description: 'Çek / senet kaydı eklendi',
          newValues: traced(created, TRACED_VALUES), metadata: { caseId: dto.caseId },
        },
      });
      if (presentment) await this.recordPresentmentDay(tx, { tenantId, userId, id: created.id, caseId: dto.caseId, before: null }, presentment);
      return created;
    });
  }

  /** İlk kayıtta gelen ibraz günü ve dayanağı, PUT ucunun DTO kurallarıyla. Çağrıldığı yerler: create(). */
  private readPresentmentDay(dto: CreateInstrumentDto): CheckPresentmentDayDto {
    const input = plainToInstance(CheckPresentmentDayDto, { presentmentDate: dto.presentmentDate, sourceReference: dto.sourceReference });
    const messages = validateSync(input).flatMap((error) => Object.values(error.constraints ?? {}));
    if (messages.length > 0) throw new BadRequestException(messages);
    return input;
  }

  /** Mali izin, gerçek gün ve ileri gün denetimi. Çağrıldığı yerler: create(), setPresentmentDay(). */
  private async assertPresentmentDayWritable(tenantId: string, caseId: string, actorUserId: string, dto: CheckPresentmentDayDto): Promise<Date> {
    await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { cases: { id: caseId } });
    const day = new Date(`${dto.presentmentDate}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== dto.presentmentDate) throw new BadRequestException('İbraz günü geçerli bir gün değil.');
    if (dto.presentmentDate > turkeyToday()) throw new BadRequestException('İbraz günü bugünden sonra olamaz.');
    return day;
  }

  /** Eski ve yeni gün dayanağıyla denetim kaydına yazılır. Çağrıldığı yerler: create(), setPresentmentDay(), applyApprovedPresentmentChangeInTx(). */
  private async recordPresentmentDay(
    tx: Prisma.TransactionClient,
    { tenantId, userId, id, caseId, before, beforeSource }: { tenantId: string; userId: string; id: string; caseId: string; before: Date | null; beforeSource?: string | null },
    dto: Pick<CheckPresentmentDayDto, 'presentmentDate' | 'sourceReference'>,
    approval: Record<string, string | null> = {},
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        tenantId, userId, action: 'CHECK_PRESENTMENT_DAY_SET', entityType: 'CaseInstrument', entityId: id, description: 'Çekin ibraz günü yazıldı',
        metadata: { caseId, oncekiGun: before?.toISOString().slice(0, 10) ?? null, yeniGun: dto.presentmentDate, oncekiDayanak: beforeSource ?? null, dayanak: dto.sourceReference, ...approval },
      },
    });
  }

  async findAllByCase(tenantId: string, caseId: string) {
    return this.prisma.caseInstrument.findMany({
      where: { tenantId, caseId },
      orderBy: { maturityDate: 'asc' },
    });
  }

  async findOne(tenantId: string, id: string) {
    const instrument = await this.prisma.caseInstrument.findFirst({
      where: { id, tenantId },
    });
    if (!instrument) {
      throw new NotFoundException('Kambiyo senedi bulunamadi');
    }
    return instrument;
  }

  /**
   * Çek / senet kaydını düzeltir; değişen alanlar eski ve yeni tutar, para birimi, tür ve günle aynı işlemde ize yazılır.
   *
   * <remarks>Çağrıldığı yerler: CaseInstrumentController.update() → PUT /case-instruments/:id</remarks>
   */
  async update(tenantId: string, id: string, userId: string, dto: UpdateInstrumentDto) {
    const existing = await this.findOne(tenantId, id);
    // S32: evrak türü değişince ibraz günü hesaptan düşer; yazılı günle bu yoldan yapılamaz
    if (existing.presentmentDate && dto.instrumentType && dto.instrumentType !== existing.instrumentType) {
      throw checkTypeLocked();
    }
    // İbraz günü faizi etkiler: dayanağı, ileri gün denetimi, mali izni ve denetim kaydı ayrı uçtadır; burada sessizce yazılmaz.
    if (dto.presentmentDate !== undefined) {
      throw new BadRequestException({ code: 'IBRAZ_GUNU_AYRI_YAZILIR', message: 'Çekin ibraz günü bu işlemle değiştirilemez. Çek kaydındaki "İbraz günü" alanından, dayanağıyla birlikte yazın.' });
    }

    const data: Prisma.CaseInstrumentUpdateInput = {
      ...(dto.instrumentType && { instrumentType: dto.instrumentType }),
      ...(dto.serialNo && { serialNo: dto.serialNo }),
      ...(dto.issueDate && { issueDate: day(dto.issueDate) }),
      ...(dto.maturityDate !== undefined && { maturityDate: dayOrNull(dto.maturityDate) }),
      ...(dto.amount !== undefined && { amount: dto.amount }),
      ...(dto.currency && { currency: dto.currency }),
      ...(dto.bankName !== undefined && { bankName: dto.bankName }),
      ...(dto.bankBranch !== undefined && { bankBranch: dto.bankBranch }),
      ...(dto.bankCode !== undefined && { bankCode: dto.bankCode }),
      ...(dto.accountNo !== undefined && { accountNo: dto.accountNo }),
      ...(dto.drawerName !== undefined && { drawerName: dto.drawerName }),
      ...(dto.drawerIdentity !== undefined && { drawerIdentity: dto.drawerIdentity }),
      ...(dto.payeeName !== undefined && { payeeName: dto.payeeName }),
      ...(dto.payeeIdentity !== undefined && { payeeIdentity: dto.payeeIdentity }),
      ...(dto.endorsers !== undefined && { endorsers: json(dto.endorsers) }),
      ...(dto.avals !== undefined && { avals: json(dto.avals) }),
      ...(dto.isProtested !== undefined && { isProtested: dto.isProtested }),
      ...(dto.protestDate !== undefined && { protestDate: dayOrNull(dto.protestDate) }),
      ...(dto.protestNo !== undefined && { protestNo: dto.protestNo }),
      ...(dto.isBounced !== undefined && { isBounced: dto.isBounced }),
      ...(dto.bounceDate !== undefined && { bounceDate: dayOrNull(dto.bounceDate) }),
      ...(dto.bounceReason !== undefined && { bounceReason: dto.bounceReason }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
    };
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "CaseInstrument" WHERE "id" = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const before = await tx.caseInstrument.findFirst({ where: { id, tenantId } });
      if (!before) throw new NotFoundException('Kambiyo senedi bulunamadi');
      // S32 kuralı kilit altında yeniden bakılır: arada ibraz günü yazılmış olabilir.
      if (before.presentmentDate && dto.instrumentType && dto.instrumentType !== before.instrumentType) throw checkTypeLocked();
      const updated = await tx.caseInstrument.update({ where: { id }, data });
      const changedFields = EDITABLE_FIELDS.filter((key) => !isDeepStrictEqual(comparable(before[key]), comparable(updated[key])));
      if (changedFields.length > 0) {
        await tx.auditLog.create({
          data: {
            tenantId, userId, action: 'CASE_INSTRUMENT_UPDATED', entityType: 'CaseInstrument', entityId: id, description: 'Çek / senet kaydı düzeltildi',
            oldValues: traced(before, changedFields), newValues: traced(updated, changedFields), metadata: { caseId: before.caseId, changedFields: [...changedFields] },
          },
        });
      }
      return updated;
    });
  }

  /**
   * Açılmış dosyada çekin ibraz günü. İlk yazım ve kayıtlı güne dayanak eklenmesi hemen uygulanır; yazılmış günün DEĞİŞİKLİĞİ
   * gerekçe ister ve ikinci kişinin onayına gider (S32). Çekte faiz bu günden önce başlayamaz; kalemin faiz başlangıcı değişmez, o
   * ayrıca onayla düzeltilir. Faiz hesabını etkilediği için dosyadaki bütün müvekkillerin mali izni aranır.
   *
   * <remarks>Çağrıldığı yerler: CaseInstrumentController.setPresentmentDay() → PUT /case-instruments/:id/presentment-day</remarks>
   */
  async setPresentmentDay(tenantId: string, id: string, actorUserId: string, dto: CheckPresentmentDayDto) {
    const { caseId } = await this.findOne(tenantId, id);
    const day = await this.assertPresentmentDayWritable(tenantId, caseId, actorUserId, dto);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lockCheck(tx, tenantId, id);
      const previous = before.presentmentDate?.toISOString().slice(0, 10) ?? null;
      if (previous && previous !== dto.presentmentDate) {
        return this.requestPresentmentChange(tx, { tenantId, caseId, id, actorUserId, serialNo: before.serialNo, previous, previousSource: before.presentmentDateSource }, dto);
      }
      const saved = await tx.caseInstrument.update({ where: { id }, data: { presentmentDate: day, presentmentDateSource: dto.sourceReference }, select: { id: true, presentmentDate: true, presentmentDateSource: true } });
      await this.recordPresentmentDay(tx, { tenantId, userId: actorUserId, id, caseId, before: before.presentmentDate, beforeSource: before.presentmentDateSource }, dto);
      return { applied: true as const, ...saved };
    });
  }

  /** Çek satırını kilitleyip okur. Çağrıldığı yerler: setPresentmentDay(), applyApprovedPresentmentChangeInTx(). */
  private async lockCheck(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    await tx.$queryRaw`SELECT id FROM "CaseInstrument" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
    const row = await tx.caseInstrument.findFirst({ where: { id, tenantId }, select: { caseId: true, serialNo: true, instrumentType: true, presentmentDate: true, presentmentDateSource: true } });
    if (!row) throw new NotFoundException('Kambiyo senedi bulunamadi');
    if (row.instrumentType !== 'CEK') throw new BadRequestException('İbraz günü yalnız çek kaydına yazılır.');
    return row;
  }

  /** Yazılmış günün değişikliğini mevcut iki kişi onayına talep eder; çek kaydı değişmez. Çağrıldığı yerler: setPresentmentDay(). */
  private async requestPresentmentChange(
    tx: Prisma.TransactionClient,
    c: { tenantId: string; caseId: string; id: string; actorUserId: string; serialNo: string; previous: string; previousSource: string | null },
    dto: CheckPresentmentDayDto,
  ) {
    if (!dto.changeReason) {
      throw new BadRequestException({ code: 'IBRAZ_GUNU_GEREKCE_GEREKLI', message: 'Yazılmış ibraz günü değişiyor. Değişikliğin gerekçesini yazın; değişiklik ikinci bir kişinin onayına gider.' });
    }
    const intent: PresentmentChangeIntent = {
      version: CHECK_PRESENTMENT_CHANGE_INTENT_VERSION, caseId: c.caseId, instrumentId: c.id, serialNo: c.serialNo,
      before: { presentmentDate: c.previous, sourceReference: c.previousSource },
      after: { presentmentDate: dto.presentmentDate, sourceReference: dto.sourceReference },
      reason: dto.changeReason,
    };
    const idempotencyKey = presentmentChangeKey(c.id);
    const open = await tx.officeApprovalRequest.findUnique({ where: { tenantId_idempotencyKey: { tenantId: c.tenantId, idempotencyKey } } });
    if (open?.status === 'PENDING_APPROVAL' && presentmentChangeDigest(open.savedIntent as unknown as PresentmentChangeIntent) !== presentmentChangeDigest(intent)) {
      throw new ConflictException({ code: 'IBRAZ_GUNU_BEKLEYEN_TALEP', message: 'Bu çekin ibraz günü için onay bekleyen başka bir değişiklik var. Önce o talep sonuçlansın ya da geri çekilsin.' });
    }
    const request = await this.officeApproval.createPendingRequestInTransaction({
      tenantId: c.tenantId, actionCode: CLAIM_ITEM_HIGH_IMPACT_ACTION_CODE, targetType: CLAIM_ITEM_CASE_TARGET_TYPE, targetRef: c.caseId,
      requesterUserId: c.actorUserId, savedIntent: intent, idempotencyKey, reason: intent.reason,
    }, tx);
    if (open?.id !== request.id) {
      await tx.auditLog.create({
        data: {
          tenantId: c.tenantId, userId: c.actorUserId, action: 'CHECK_PRESENTMENT_DAY_CHANGE_REQUESTED', entityType: 'CaseInstrument', entityId: c.id,
          description: 'Çekin ibraz günü değişikliği onaya gönderildi',
          metadata: { caseId: c.caseId, oncekiGun: c.previous, yeniGun: dto.presentmentDate, dayanak: dto.sourceReference, gerekce: intent.reason, onayTalebi: request.id },
        },
      });
    }
    return { applied: false as const, approvalRequired: true as const, approvalRequestId: request.id, status: request.status, message: PRESENTMENT_CHANGE_REQUESTED_MESSAGE };
  }

  /**
   * Onaylanan ibraz günü değişikliğini karar işlemi içinde yazar. Kayıt talepten sonra değiştiyse uygulanmaz ve karar da yazılmaz.
   *
   * <remarks>Çağrıldığı yerler: CheckPresentmentApprovalHandlerService → OfficeApprovalDomainSyncService (CHECK_PRESENTMENT_DAY_V1)</remarks>
   */
  async applyApprovedPresentmentChangeInTx(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const intent = readPresentmentChangeIntent(req);
    await tx.$executeRaw`
      /* COL-LOCK-001: canonical allocation lock */
      SELECT pg_advisory_xact_lock(hashtextextended(${intent.caseId}, 0))
    `;
    const row = await this.lockCheck(tx, req.tenantId, intent.instrumentId);
    if (row.caseId !== intent.caseId || row.presentmentDate?.toISOString().slice(0, 10) !== intent.before.presentmentDate || row.presentmentDateSource !== intent.before.sourceReference) {
      throw new ConflictException({ code: 'IBRAZ_GUNU_DEGISMIS', message: 'Çekin ibraz günü ya da dayanağı talepten sonra değişmiş; onay uygulanmadı. Talebi reddedin ve değişikliği yeniden isteyin.' });
    }
    if (intent.after.presentmentDate > turkeyToday()) throw new BadRequestException('İbraz günü bugünden sonra olamaz.');
    await tx.caseInstrument.update({
      where: { id: intent.instrumentId },
      data: { presentmentDate: new Date(`${intent.after.presentmentDate}T00:00:00.000Z`), presentmentDateSource: intent.after.sourceReference },
    });
    await this.recordPresentmentDay(
      tx,
      { tenantId: req.tenantId, userId: req.requesterUserId, id: intent.instrumentId, caseId: intent.caseId, before: row.presentmentDate, beforeSource: row.presentmentDateSource },
      intent.after,
      { gerekce: intent.reason, onayTalebi: req.id, onaylayan: req.approverUserId },
    );
  }

  async remove(tenantId: string, id: string, actorUserId?: string) {
    const { caseId, presentmentDate } = await this.findOne(tenantId, id);
    // S32: silip yeniden kaydetmek, ibraz gününü onaysız değiştirmenin yolu olamaz
    if (presentmentDate && (await this.prisma.claimItem.count({ where: { tenantId, instrumentId: id, status: { not: 'CANCELLED' } } })) > 0) {
      throw new ConflictException({ code: 'IBRAZ_GUNU_YAZILI_CEK_SILINEMEZ', message: 'Bu çekin ibraz günü yazılı ve alacak kalemi bu çeke bağlı; kayıt silinemez. Gün yanlışsa "İbraz günü" alanından düzeltin; değişiklik ikinci kişinin onayına gider.' });
    }
    return removeCaseRecord(this.prisma, 'caseInstrument', { tenantId, id, caseId, actorUserId });
  }

  // Toplam tutar hesapla
  async getTotalAmount(tenantId: string, caseId: string) {
    const instruments = await this.findAllByCase(tenantId, caseId);
    return instruments.reduce((sum, i) => sum + Number(i.amount), 0);
  }

  /**
   * A1 Faz 2b-A — SAF/stateless kambiyo zinciri analizi (hamil + müracaat adayları).
   * Doğrulanmış DTO'yu Faz 0 kontratına (InstrumentChain) normalize edip headless motoru (2a) çağırır.
   * DB OKUMAZ/YAZMAZ · tenant verisi DOKUNMAZ · CaseDebtor YARATMAZ (yalnız aday RecourseParty[]).
   *
   * Normalize: `position`/`toPosition` undefined → null (motorun `=== null` sıralama kontratı için);
   * `endorsements`/`avals` verilmezse [] (motor yalnız nodes + avals kullanır).
   *
   * Çağrıldığı yerler:
   * - CaseInstrumentController.analyzeChain() → POST /api/case-instruments/chain/analyze
   * - case-instrument chain-analyze.endpoint.spec.ts (unit)
   */
  analyzeChain(dto: AnalyzeChainDto): ChainAnalysis {
    const chain: InstrumentChain = {
      nodes: (dto.nodes ?? []).map((n) => ({
        role: n.role,
        party: {
          name: n.party.name,
          identityNo: n.party.identityNo,
          type: n.party.type,
          partyId: n.party.partyId,
        },
        position: n.position ?? null,
        provenance: {
          source: n.provenance.source,
          confidence: n.provenance.confidence,
          verifiedById: n.provenance.verifiedById,
          verifiedAt: n.provenance.verifiedAt,
        },
      })),
      endorsements: (dto.endorsements ?? []).map((e) => ({
        fromPosition: e.fromPosition,
        toPosition: e.toPosition ?? null,
        type: e.type,
        provenance: {
          source: e.provenance.source,
          confidence: e.provenance.confidence,
          verifiedById: e.provenance.verifiedById,
          verifiedAt: e.provenance.verifiedAt,
        },
      })),
      avals: (dto.avals ?? []).map((a) => ({
        avalistPosition: a.avalistPosition,
        guaranteesPosition: a.guaranteesPosition,
        amount: a.amount,
        provenance: {
          source: a.provenance.source,
          confidence: a.provenance.confidence,
          verifiedById: a.provenance.verifiedById,
          verifiedAt: a.provenance.verifiedAt,
        },
      })),
    };

    return runChainAnalysis(chain);
  }
}
