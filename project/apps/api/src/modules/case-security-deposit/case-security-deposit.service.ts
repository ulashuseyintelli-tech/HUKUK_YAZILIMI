import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { turkeyCalendarDate } from '../../common/turkey-calendar';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { assertClientFinanceOfRecordInTx } from '../work-scope-permission/client-finance-scope.guard';
import type { CloseSecurityDepositDto, CreateSecurityDepositDto } from './case-security-deposit.dto';

const day = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00Z`);
const SELECT = { include: { collection: { select: { id: true, status: true, date: true, amount: true, currency: true } } } } as const;

/**
 * Soru 25-A: teminat kaydı. Ödeme, mahsup ya da defter kaydı DEĞİLDİR; hesap motoru, belgeler ve raporlar bu tabloyu okumaz, bu yüzden
 * kalan borcu hiçbir durumda değiştirmez. Alacaklıya ödenen teminat borçtan ancak ayrıca yazılan tahsilatla düşer.
 */
@Injectable()
export class CaseSecurityDepositService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /** <remarks>Çağrıldığı yerler: GET /cases/:caseId/security-deposits (dosya ekranı, Teminatlar bölümü).</remarks> */
  list(tenantId: string, caseId: string) {
    return this.prisma.caseSecurityDeposit.findMany({ where: { tenantId, caseId }, ...SELECT, orderBy: [{ depositedAt: 'asc' }, { createdAt: 'asc' }] });
  }

  /** <remarks>Çağrıldığı yerler: POST /cases/:caseId/security-deposits (dosya ekranı, Teminat ekle).</remarks> */
  create(tenantId: string, caseId: string, actorUserId: string, dto: CreateSecurityDepositDto) {
    if (dto.depositedAt.slice(0, 10) > turkeyCalendarDate(new Date())) throw new BadRequestException('Teminatın yatırıldığı gün ileri bir tarih olamaz.');
    return this.write(tenantId, caseId, actorUserId, async (tx) => {
      if (!(await tx.case.count({ where: { id: caseId, tenantId } }))) throw new NotFoundException('Dosya bulunamadı');
      const row = await tx.caseSecurityDeposit.create({
        data: {
          tenantId, caseId, basis: dto.basis, form: dto.form, amount: dto.amount, currency: dto.currency, depositedAt: day(dto.depositedAt),
          depositorName: dto.depositorName.trim(), heldBy: dto.heldBy.trim(), documentNo: dto.documentNo?.trim() || null, notes: dto.notes?.trim() || null, createdById: actorUserId,
        },
        ...SELECT,
      });
      await this.log(tx, 'CASE_SECURITY_DEPOSIT_CREATE', row, actorUserId);
      return row;
    });
  }

  /** <remarks>Çağrıldığı yerler: POST /cases/:caseId/security-deposits/:id/close (dosya ekranı, iade / alacaklıya ödeme / kayıt iptali).</remarks> */
  close(tenantId: string, caseId: string, id: string, actorUserId: string, dto: CloseSecurityDepositDto) {
    const paid = dto.outcome === 'PAID_TO_CREDITOR';
    if (paid && !dto.collectionId) throw new BadRequestException('Alacaklıya ödenen teminat için önce tahsilatı yazın, sonra o tahsilatı seçin. Teminat kendiliğinden ödeme sayılmaz.');
    if (!paid && dto.collectionId) throw new BadRequestException('Tahsilat yalnız alacaklıya ödenen teminatta seçilir.');
    if (dto.closedAt.slice(0, 10) > turkeyCalendarDate(new Date())) throw new BadRequestException('Kapanış günü ileri bir tarih olamaz.');
    return this.write(tenantId, caseId, actorUserId, async (tx) => {
      const row = await tx.caseSecurityDeposit.findFirst({ where: { id, tenantId, caseId } });
      if (!row) throw new NotFoundException('Teminat kaydı bulunamadı');
      if (day(dto.closedAt) < row.depositedAt) throw new BadRequestException('Kapanış günü teminatın yatırıldığı günden önce olamaz.');
      if (paid) await this.assertPayment(tx, row, dto.collectionId!);
      const { count } = await tx.caseSecurityDeposit.updateMany({
        // Alacaklıya ödeme olarak kapanan kaydın tahsilatı iptal edildiyse teminat yeniden sonuçlandırılabilir; ödemesi duran bağ değişmez
        where: { id, tenantId, caseId, OR: [{ status: 'HELD' }, { status: 'PAID_TO_CREDITOR', collection: { is: { status: 'CANCELLED' } } }] },
        data: { status: dto.outcome, closedAt: day(dto.closedAt), closeReason: dto.reason.trim(), closedById: actorUserId, collectionId: paid ? dto.collectionId : null },
      });
      if (!count) throw new ConflictException('Teminat kaydı daha önce kapatılmış.');
      const closed = await tx.caseSecurityDeposit.findUniqueOrThrow({ where: { id }, ...SELECT });
      await this.log(tx, 'CASE_SECURITY_DEPOSIT_CLOSE', closed, actorUserId);
      return closed;
    });
  }

  /** Seçilen tahsilat aynı dosyanın, aynı para biriminde, teminattan büyük olmayan ve teminattan sonra alınmış onaylı ödemesi mi? */
  private async assertPayment(tx: Prisma.TransactionClient, deposit: { tenantId: string; caseId: string; amount: Prisma.Decimal; currency: string; depositedAt: Date }, collectionId: string) {
    const payment = await tx.collection.findFirst({ where: { id: collectionId, tenantId: deposit.tenantId, caseId: deposit.caseId, status: 'CONFIRMED' } });
    if (!payment || (payment.currency ?? 'TRY') !== deposit.currency || payment.amount.gt(deposit.amount) || turkeyCalendarDate(payment.date) < deposit.depositedAt.toISOString().slice(0, 10)) {
      throw new BadRequestException('Seçilen tahsilat bu teminatın ödemesi olamaz: aynı dosyada, aynı para biriminde, teminat tutarını aşmayan ve teminattan önceki güne ait olmayan onaylı tahsilat seçin.');
    }
    if (await tx.caseSecurityDeposit.count({ where: { collectionId } })) throw new ConflictException('Bu tahsilat başka bir teminata bağlanmış.');
  }

  /** Mali izin, yazan işlemin içinde ve izin kilidi altında yeniden okunur. */
  private write<T>(tenantId: string, caseId: string, actorUserId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceOfRecordInTx(tx, tenantId, actorUserId, 'case', caseId);
      return work(tx);
    });
  }

  private log(tx: Prisma.TransactionClient, action: string, row: { id: string; tenantId: string; caseId: string; status: string; amount: Prisma.Decimal; currency: string; collectionId: string | null; closeReason: string | null }, userId: string) {
    return this.audit.logInTransaction(tx, {
      tenantId: row.tenantId, action, entityType: 'CaseSecurityDeposit', entityId: row.id, userId,
      newValues: { caseId: row.caseId, status: row.status, amount: row.amount.toFixed(2), currency: row.currency, collectionId: row.collectionId, closeReason: row.closeReason },
    });
  }
}
