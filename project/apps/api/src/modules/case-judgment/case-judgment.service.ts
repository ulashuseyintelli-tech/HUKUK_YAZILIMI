import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { requireIsoCalendarDay } from '../../common/calendar-day.validator';
import { PrismaService } from '../../prisma/prisma.service';
import { NafakaType, type Prisma } from '@prisma/client';
import { BASIS_DOCUMENTS, COURT_JUDGMENT_KIND, isBasisKind, readStoredBasis, type StoredBasis } from '../template-engine/ilam-basis-document';
import { removeCaseRecord } from '../case/case-permanent-delete';

export interface CreateJudgmentDto {
  caseId: string;
  /** Dayanak belgenin türü (owner kararı 27.12.2026, soru 21); yazılmazsa mahkeme ilamı. */
  belgeTuru?: string;
  yevmiyeNo?: string;
  taraflar?: string;
  serh?: string;
  // Mahkeme bilgileri; noter senedinde noterlik, icra kefaletinde icra dairesi. Avukat uzlaşması ve arabuluculukta boş olabilir
  courtName: string;
  courtCity?: string;
  courtType?: string;
  caseNo?: string;
  decisionNo?: string;
  decisionDate: string;
  finalizationDate?: string;
  finalizationNote?: string;
  // Karar icerigi
  judgmentAmount?: number;
  currency?: string;
  judgmentSummary?: string;
  // Faiz
  interestRate?: number;
  interestStartDate?: string;
  // Kesinlesme
  requiresFinalization?: boolean;
  isFinalized?: boolean;
  // Nafaka (varsa)
  nafakaType?: NafakaType;
  monthlyNafaka?: number;
  nafakaStartDate?: string;
  // Diger
  notes?: string;
}

export interface UpdateJudgmentDto extends Partial<CreateJudgmentDto> {}

/** Türe özgü alanları `metadata.belge` içine yazar; yazılmayan alan ve metadata'nın öteki bilgileri korunur. */
function basisMetadata(dto: UpdateJudgmentDto, stored?: Prisma.JsonValue | null): Prisma.InputJsonObject | undefined {
  const { belgeTuru, yevmiyeNo, taraflar, serh } = dto;
  const incoming = { tur: belgeTuru, yevmiyeNo, taraflar, serh };
  if (Object.values(incoming).every((value) => value === undefined)) return undefined;
  if (belgeTuru !== undefined && !isBasisKind(belgeTuru)) throw new BadRequestException('Belge türü geçersiz');
  const belge: StoredBasis = { ...readStoredBasis(stored) };
  for (const key of ['tur', 'yevmiyeNo', 'taraflar', 'serh'] as const) {
    const value = incoming[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 500) throw new BadRequestException('Belge bilgisi metin olmalı ve 500 karakteri aşmamalıdır');
    if (value.trim()) belge[key] = value.trim();
    else delete belge[key];
  }
  const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Prisma.InputJsonObject) : {};
  return { ...base, belge: { ...belge } };
}

/** Makam adı isteyen türde makam boş kaydedilmez; sütun zorunlu olduğundan makamı olmayan türde boş metin yazılır. */
function authorityName(dto: Pick<CreateJudgmentDto, 'courtName'>, kind: string): string {
  const name = typeof dto.courtName === 'string' ? dto.courtName.trim() : '';
  const field = BASIS_DOCUMENTS[kind].required.find(([required]) => required === 'name');
  if (!name && field) throw new BadRequestException(`Zorunlu alan eksik: ${field[1]}`);
  return name;
}

/** İlam günü; yazılmamışsa null, bozuksa 400. */
const dayOf = (value: string | null | undefined, label: string): Date | null => (value ? new Date(requireIsoCalendarDay(value, label)) : null);

@Injectable()
export class CaseJudgmentService {
  constructor(private prisma: PrismaService) {}

  async create(tenantId: string, userId: string, dto: CreateJudgmentDto) {
    // Case'in tenant'a ait olduğunu kontrol et
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: dto.caseId, tenantId },
    });
    if (!caseRecord) {
      throw new NotFoundException('Dosya bulunamadi');
    }

    const metadata = basisMetadata(dto);
    const courtName = authorityName(dto, dto.belgeTuru ?? COURT_JUDGMENT_KIND);
    return this.prisma.caseJudgment.create({
      data: {
        ...(metadata ? { metadata } : {}),
        tenantId,
        caseId: dto.caseId,
        courtName,
        courtCity: dto.courtCity,
        courtType: dto.courtType,
        caseNo: dto.caseNo,
        decisionNo: dto.decisionNo,
        decisionDate: new Date(requireIsoCalendarDay(dto.decisionDate, 'Karar tarihi')),
        finalizationDate: dayOf(dto.finalizationDate, 'Kesinleşme tarihi'),
        finalizationNote: dto.finalizationNote,
        judgmentAmount: dto.judgmentAmount,
        currency: dto.currency || 'TRY',
        judgmentSummary: dto.judgmentSummary,
        interestRate: dto.interestRate,
        interestStartDate: dayOf(dto.interestStartDate, 'Faiz başlangıcı'),
        requiresFinalization: dto.requiresFinalization || false,
        isFinalized: dto.isFinalized || false,
        nafakaType: dto.nafakaType,
        monthlyNafaka: dto.monthlyNafaka,
        nafakaStartDate: dayOf(dto.nafakaStartDate, 'Nafaka başlangıcı'),
        notes: dto.notes,
      },
    });
  }

  async findByCase(tenantId: string, caseId: string) {
    return this.prisma.caseJudgment.findFirst({
      where: { tenantId, caseId },
    });
  }

  async findOne(tenantId: string, id: string) {
    const judgment = await this.prisma.caseJudgment.findFirst({
      where: { id, tenantId },
    });
    if (!judgment) {
      throw new NotFoundException('Ilam bulunamadi');
    }
    return judgment;
  }

  async update(tenantId: string, id: string, dto: UpdateJudgmentDto) {
    const existing = await this.findOne(tenantId, id);
    const metadata = basisMetadata(dto, existing.metadata);

    return this.prisma.caseJudgment.update({
      where: { id },
      data: {
        ...(metadata && { metadata }),
        ...(dto.courtName && { courtName: dto.courtName }),
        ...(dto.courtCity !== undefined && { courtCity: dto.courtCity }),
        ...(dto.courtType !== undefined && { courtType: dto.courtType }),
        ...(dto.caseNo !== undefined && { caseNo: dto.caseNo }),
        ...(dto.decisionNo !== undefined && { decisionNo: dto.decisionNo }),
        ...(dto.decisionDate && { decisionDate: new Date(requireIsoCalendarDay(dto.decisionDate, 'Karar tarihi')) }),
        ...(dto.finalizationDate !== undefined && { finalizationDate: dayOf(dto.finalizationDate, 'Kesinleşme tarihi') }),
        ...(dto.finalizationNote !== undefined && { finalizationNote: dto.finalizationNote }),
        ...(dto.judgmentAmount !== undefined && { judgmentAmount: dto.judgmentAmount }),
        ...(dto.currency && { currency: dto.currency }),
        ...(dto.judgmentSummary !== undefined && { judgmentSummary: dto.judgmentSummary }),
        ...(dto.interestRate !== undefined && { interestRate: dto.interestRate }),
        ...(dto.interestStartDate !== undefined && { interestStartDate: dayOf(dto.interestStartDate, 'Faiz başlangıcı') }),
        ...(dto.requiresFinalization !== undefined && { requiresFinalization: dto.requiresFinalization }),
        ...(dto.isFinalized !== undefined && { isFinalized: dto.isFinalized }),
        ...(dto.nafakaType !== undefined && { nafakaType: dto.nafakaType }),
        ...(dto.monthlyNafaka !== undefined && { monthlyNafaka: dto.monthlyNafaka }),
        ...(dto.nafakaStartDate !== undefined && { nafakaStartDate: dayOf(dto.nafakaStartDate, 'Nafaka başlangıcı') }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
      },
    });
  }

  async remove(tenantId: string, id: string, actorUserId?: string) {
    const { caseId } = await this.findOne(tenantId, id);
    return removeCaseRecord(this.prisma, 'caseJudgment', { tenantId, id, caseId, actorUserId });
  }

  // Toplam ilam tutari hesapla
  async calculateTotalAmount(tenantId: string, caseId: string) {
    const judgment = await this.findByCase(tenantId, caseId);
    if (!judgment) return { total: 0 };

    return {
      total: Number(judgment.judgmentAmount) || 0,
      judgmentAmount: Number(judgment.judgmentAmount) || 0,
      monthlyNafaka: Number(judgment.monthlyNafaka) || 0,
    };
  }
}
