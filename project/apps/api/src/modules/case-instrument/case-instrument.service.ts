import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { turkeyToday } from '../../common/turkey-calendar';
import { assertClientFinanceVisible } from '../work-scope-permission/client-finance-scope';
import { CheckPresentmentDayDto } from './dto/check-presentment-day.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { removeCaseRecord } from '../case/case-permanent-delete';
import { InstrumentType, type Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { InstrumentChain } from './instrument-chain.contract';
import { analyzeChain as runChainAnalysis, ChainAnalysis } from './instrument-chain-engine';
import { AnalyzeChainDto } from './dto/analyze-chain.dto';

export interface CreateInstrumentDto {
  caseId: string;
  instrumentType: InstrumentType;
  serialNo: string;
  issueDate: string;
  maturityDate?: string;
  presentmentDate?: string;
  /** İbraz günü yazılıyorsa dayanağı (zorunlu). */
  sourceReference?: string;
  amount: number;
  currency?: string;
  // Banka bilgileri
  bankName?: string;
  bankBranch?: string;
  bankCode?: string;
  accountNo?: string;
  // Taraflar
  drawerName?: string;
  drawerIdentity?: string;
  payeeName?: string;
  payeeIdentity?: string;
  // Ciranta/Aval (JSON)
  endorsers?: any;
  avals?: any;
  // Protesto/Karşılıksız
  isProtested?: boolean;
  protestDate?: string;
  protestNo?: string;
  isBounced?: boolean;
  bounceDate?: string;
  bounceReason?: string;
  // Diger
  notes?: string;
}

export interface UpdateInstrumentDto extends Partial<CreateInstrumentDto> {}

@Injectable()
export class CaseInstrumentService {
  constructor(private prisma: PrismaService) {}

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
    const day = presentment ? await this.assertPresentmentDayWritable(tenantId, dto.caseId, userId, presentment) : null;
    if (day && dto.instrumentType !== 'CEK') throw new BadRequestException('İbraz günü yalnız çek kaydına yazılır.');

    const args = {
      data: {
        tenantId,
        caseId: dto.caseId,
        instrumentType: dto.instrumentType,
        serialNo: dto.serialNo,
        issueDate: new Date(dto.issueDate),
        maturityDate: dto.maturityDate ? new Date(dto.maturityDate) : null,
        presentmentDate: day,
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
        endorsers: dto.endorsers,
        avals: dto.avals,
        isProtested: dto.isProtested || false,
        protestDate: dto.protestDate ? new Date(dto.protestDate) : null,
        protestNo: dto.protestNo,
        isBounced: dto.isBounced || false,
        bounceDate: dto.bounceDate ? new Date(dto.bounceDate) : null,
        bounceReason: dto.bounceReason,
        notes: dto.notes,
      },
    };
    if (!presentment) return this.prisma.caseInstrument.create(args);
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.caseInstrument.create(args);
      await this.recordPresentmentDay(tx, { tenantId, userId, id: created.id, caseId: dto.caseId, before: null }, presentment);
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

  /** Eski ve yeni gün dayanağıyla denetim kaydına yazılır. Çağrıldığı yerler: create(), setPresentmentDay(). */
  private async recordPresentmentDay(
    tx: Prisma.TransactionClient,
    { tenantId, userId, id, caseId, before }: { tenantId: string; userId: string; id: string; caseId: string; before: Date | null },
    dto: CheckPresentmentDayDto,
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        tenantId, userId, action: 'CHECK_PRESENTMENT_DAY_SET', entityType: 'CaseInstrument', entityId: id, description: 'Çekin ibraz günü yazıldı',
        metadata: { caseId, oncekiGun: before?.toISOString().slice(0, 10) ?? null, yeniGun: dto.presentmentDate, dayanak: dto.sourceReference },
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

  async update(tenantId: string, id: string, dto: UpdateInstrumentDto) {
    await this.findOne(tenantId, id);
    // İbraz günü faizi etkiler: dayanağı, ileri gün denetimi, mali izni ve denetim kaydı ayrı uçtadır; burada sessizce yazılmaz.
    if (dto.presentmentDate !== undefined) {
      throw new BadRequestException({ code: 'IBRAZ_GUNU_AYRI_YAZILIR', message: 'Çekin ibraz günü bu işlemle değiştirilemez. Çek kaydındaki "İbraz günü" alanından, dayanağıyla birlikte yazın.' });
    }

    return this.prisma.caseInstrument.update({
      where: { id },
      data: {
        ...(dto.instrumentType && { instrumentType: dto.instrumentType }),
        ...(dto.serialNo && { serialNo: dto.serialNo }),
        ...(dto.issueDate && { issueDate: new Date(dto.issueDate) }),
        ...(dto.maturityDate !== undefined && { maturityDate: dto.maturityDate ? new Date(dto.maturityDate) : null }),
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
        ...(dto.endorsers !== undefined && { endorsers: dto.endorsers }),
        ...(dto.avals !== undefined && { avals: dto.avals }),
        ...(dto.isProtested !== undefined && { isProtested: dto.isProtested }),
        ...(dto.protestDate !== undefined && { protestDate: dto.protestDate ? new Date(dto.protestDate) : null }),
        ...(dto.protestNo !== undefined && { protestNo: dto.protestNo }),
        ...(dto.isBounced !== undefined && { isBounced: dto.isBounced }),
        ...(dto.bounceDate !== undefined && { bounceDate: dto.bounceDate ? new Date(dto.bounceDate) : null }),
        ...(dto.bounceReason !== undefined && { bounceReason: dto.bounceReason }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
      },
    });
  }

  /**
   * Açılmış dosyada çekin ibraz gününü yazar; eski ve yeni gün dayanağıyla denetim kaydında kalır. Çekte faiz bu günden önce
   * başlayamaz; kalemin faiz başlangıcı değişmez, o ayrıca onayla düzeltilir. Faiz hesabını etkilediği için dosyadaki bütün
   * müvekkillerin mali izni aranır.
   *
   * <remarks>Çağrıldığı yerler: CaseInstrumentController.setPresentmentDay() → PUT /case-instruments/:id/presentment-day</remarks>
   */
  async setPresentmentDay(tenantId: string, id: string, actorUserId: string, dto: CheckPresentmentDayDto) {
    const { caseId } = await this.findOne(tenantId, id);
    const day = await this.assertPresentmentDayWritable(tenantId, caseId, actorUserId, dto);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "CaseInstrument" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const before = await tx.caseInstrument.findFirst({ where: { id, tenantId }, select: { instrumentType: true, presentmentDate: true } });
      if (!before) throw new NotFoundException('Kambiyo senedi bulunamadi');
      if (before.instrumentType !== 'CEK') throw new BadRequestException('İbraz günü yalnız çek kaydına yazılır.');
      const saved = await tx.caseInstrument.update({ where: { id }, data: { presentmentDate: day, presentmentDateSource: dto.sourceReference }, select: { id: true, presentmentDate: true, presentmentDateSource: true } });
      await this.recordPresentmentDay(tx, { tenantId, userId: actorUserId, id, caseId, before: before.presentmentDate }, dto);
      return saved;
    });
  }

  async remove(tenantId: string, id: string, actorUserId?: string) {
    const { caseId } = await this.findOne(tenantId, id);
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
