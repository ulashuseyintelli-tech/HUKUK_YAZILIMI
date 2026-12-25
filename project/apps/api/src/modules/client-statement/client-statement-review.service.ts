import { ForbiddenException, Injectable } from '@nestjs/common';
import { ClientStatementLineType, ClientStatementStatus } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { isAdvanceActor } from '../case-balance/balance-ledger-owner';
import { sharedInterestCheck } from './client-statement-shared-interest';

/**
 * OTHER_CLIENT_MOVEMENTS: ortak dosyada eski kuralla üretilmiş; başka müvekkilin hareketi bakiyeye katılmış olabilir.
 * CASE_TOTAL_INTEREST: ortak dosyanın toplam tahakkuk faizi satırını taşıyor (K1-B). OWNER_CHANGED_LATER: kapsadığı bir hareketin
 * müvekkili ekstre üretildikten sonra belgeyle belirlenmiş / düzeltilmiş.
 */
export type AffectedStatementReason = 'OTHER_CLIENT_MOVEMENTS' | 'CASE_TOTAL_INTEREST' | 'OWNER_CHANGED_LATER';

export interface AffectedStatement {
  id: string;
  /** CASE / CLIENT → POST /client-statements/:id/supersede · CURRENCY_SET → POST /client-statement-sets/:id/supersede. */
  kind: 'CASE' | 'CLIENT' | 'CURRENCY_SET';
  caseId: string | null;
  caseNumber: string | null;
  clientId: string;
  clientName: string;
  periodStart: Date;
  periodEnd: Date;
  createdAt: Date;
  reasons: AffectedStatementReason[];
  /** Yalnız CURRENCY_SET ve müvekkil pasifken bulunur: set yenilenemez, geçersiz kılınamaz (`assertActorScope`). */
  clientInactive?: true;
}

const clientSelect = { select: { isActive: true, displayName: true, companyName: true, name: true, firstName: true, lastName: true } } as const;
const nameOf = (c: { displayName: string | null; companyName: string | null; name: string | null; firstName: string | null; lastName: string | null }) =>
  c.displayName || c.companyName || c.name || [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Adsız müvekkil';

/** K3-A — yalnız okur: ekstre üretmez, yenilemez, iptal etmez, göndermez. */
@Injectable()
export class ClientStatementReviewService {
  constructor(private readonly prisma: PrismaService) {}

  /** Caller: ClientStatementController.reviewAccess. Listeyle aynı yetki; kısıtlı profilde liste kapalıdır, tablo okunmaz. */
  async canReview(tenantId: string, userId: string): Promise<boolean> {
    return !limited && isAdvanceActor(this.prisma, tenantId, userId);
  }

  /** Caller: ClientStatementController.listAffected; dosya / masraf görünümü süzmesi oradadır. */
  async list(tenantId: string, userId: string, clientId?: string): Promise<AffectedStatement[]> {
    if (limited) throw readOnlyRefusal(); // kısıtlı profilin sahip tablosunu okuma hakkı yoktur
    if (!(await isAdvanceActor(this.prisma, tenantId, userId))) {
      throw new ForbiddenException({ code: 'STATEMENT_REVIEW_FORBIDDEN', message: 'Yenilenmesi gerekebilecek ekstrelerin listesini yalnız ortak ya da yönetici yetkisi olan kullanıcı görebilir.' });
    }
    const scope = { tenantId, status: ClientStatementStatus.ACTIVE, ...(clientId ? { clientId } : {}) };
    const interest = sharedInterestCheck(this.prisma, tenantId);
    const result: AffectedStatement[] = [];

    const statements = await this.prisma.clientStatement.findMany({
      where: scope,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true, caseId: true, clientId: true, periodStart: true, periodEnd: true, createdAt: true, ruleVersion: true,
        client: clientSelect, case: { select: { fileNumber: true } },
        lines: { where: { lineType: ClientStatementLineType.INFORMATIONAL_ACCRUED_INTEREST }, select: { lineType: true, caseId: true, refId: true } },
      },
    });
    const documented = await this.prisma.balanceLedgerOwner.findMany({
      where: { tenantId, basis: 'DOCUMENTED' },
      select: { createdAt: true, balanceLedger: { select: { createdAt: true, caseBalance: { select: { caseId: true } } } } },
    });
    for (const s of statements) {
      const reasons: AffectedStatementReason[] = [];
      if (await interest.statement(s)) reasons.push('CASE_TOTAL_INTEREST');
      if (s.caseId && s.ruleVersion === null && (await interest.shared(s.caseId, s.clientId))) reasons.push('OTHER_CLIENT_MOVEMENTS');
      // İki an da dosyanın sahiplik kilidi altında aynı saatten yazılır (lockCaseOwnership); eşitlikte kapsayan yön.
      if (s.caseId && documented.some((d) => d.balanceLedger.caseBalance.caseId === s.caseId && d.createdAt >= s.createdAt && d.balanceLedger.createdAt <= s.periodEnd)) {
        reasons.push('OWNER_CHANGED_LATER');
      }
      if (reasons.length === 0) continue;
      result.push({
        id: s.id, kind: s.caseId ? 'CASE' : 'CLIENT', caseId: s.caseId, caseNumber: s.case?.fileNumber ?? null, clientId: s.clientId, clientName: nameOf(s.client),
        periodStart: s.periodStart, periodEnd: s.periodEnd, createdAt: s.createdAt, reasons,
      });
    }

    const sets = await this.prisma.clientStatementNativeSet.findMany({
      where: scope,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true, clientId: true, periodStart: true, periodEnd: true, createdAt: true, sourceCaseIds: true, interestCaseIds: true,
        client: clientSelect, documents: { select: { render: true } },
      },
    });
    for (const set of sets) {
      if (!(await interest.set(set))) continue;
      result.push({
        id: set.id, kind: 'CURRENCY_SET', caseId: null, caseNumber: null, clientId: set.clientId, clientName: nameOf(set.client),
        periodStart: set.periodStart, periodEnd: set.periodEnd, createdAt: set.createdAt, reasons: ['CASE_TOTAL_INTEREST'],
        ...(set.client.isActive ? {} : { clientInactive: true as const }),
      });
    }
    return result;
  }
}
