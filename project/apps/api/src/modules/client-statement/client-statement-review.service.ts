import { Injectable } from '@nestjs/common';
import { ClientStatementLineType, ClientStatementStatus } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { assertAdvanceActor } from '../case-balance/balance-ledger-owner';
import { loadCaseOwnership, type CaseOwnership } from './client-statement-case-ownership';
import type { ClientStatementRenderV1 } from './client-statement-render.contract';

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
}

const clientSelect = { select: { displayName: true, companyName: true, name: true, firstName: true, lastName: true } } as const;
const nameOf = (c: { displayName: string | null; companyName: string | null; name: string | null; firstName: string | null; lastName: string | null }) =>
  c.displayName || c.companyName || c.name || [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Adsız müvekkil';

/** K3-A — yalnız okur: ekstre üretmez, yenilemez, iptal etmez, göndermez. */
@Injectable()
export class ClientStatementReviewService {
  constructor(private readonly prisma: PrismaService) {}

  /** Caller: ClientStatementController.listAffected; dosya / masraf görünümü süzmesi oradadır. */
  async list(tenantId: string, userId: string, clientId?: string): Promise<AffectedStatement[]> {
    if (limited) throw readOnlyRefusal(); // kısıtlı profilin sahip tablosunu okuma hakkı yoktur
    await assertAdvanceActor(this.prisma, tenantId, userId);
    const scope = { tenantId, status: ClientStatementStatus.ACTIVE, ...(clientId ? { clientId } : {}) };
    const ownerships = new Map<string, Promise<CaseOwnership | null>>();
    const shared = async (caseId: string, owner: string) => {
      if (!ownerships.has(caseId)) ownerships.set(caseId, this.ownership(tenantId, caseId));
      return (await ownerships.get(caseId))?.hasOtherClient(owner) ?? false;
    };
    const result: AffectedStatement[] = [];

    const statements = await this.prisma.clientStatement.findMany({
      where: scope,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true, caseId: true, clientId: true, periodStart: true, periodEnd: true, createdAt: true, ruleVersion: true,
        client: clientSelect, case: { select: { fileNumber: true } },
        lines: { where: { lineType: ClientStatementLineType.INFORMATIONAL_ACCRUED_INTEREST }, select: { caseId: true } },
      },
    });
    const documented = await this.prisma.balanceLedgerOwner.findMany({
      where: { tenantId, basis: 'DOCUMENTED' },
      select: { createdAt: true, balanceLedger: { select: { createdAt: true, caseBalance: { select: { caseId: true } } } } },
    });
    for (const s of statements) {
      const reasons: AffectedStatementReason[] = [];
      for (const line of s.lines) {
        const caseId = s.caseId ?? line.caseId;
        if (caseId && (await shared(caseId, s.clientId))) {
          reasons.push('CASE_TOTAL_INTEREST');
          break;
        }
      }
      if (s.caseId && s.ruleVersion === null && (await shared(s.caseId, s.clientId))) reasons.push('OTHER_CLIENT_MOVEMENTS');
      if (s.caseId && documented.some((d) => d.balanceLedger.caseBalance.caseId === s.caseId && d.createdAt > s.createdAt && d.balanceLedger.createdAt <= s.periodEnd)) {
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
        id: true, clientId: true, periodStart: true, periodEnd: true, createdAt: true, sourceCaseIds: true,
        client: clientSelect, documents: { select: { render: true } },
      },
    });
    for (const set of sets) {
      if (!(await this.carriesSharedInterest(tenantId, set, shared))) continue;
      result.push({
        id: set.id, kind: 'CURRENCY_SET', caseId: null, caseNumber: null, clientId: set.clientId, clientName: nameOf(set.client),
        periodStart: set.periodStart, periodEnd: set.periodEnd, createdAt: set.createdAt, reasons: ['CASE_TOTAL_INTEREST'],
      });
    }
    return result;
  }

  /** Para birimi başına belge iç kimlik taşımaz; faiz satırı dosyasına yazılı dosya numarasıyla bağlanır. Numarası yoksa kapsayan yön: listelenir. */
  private async carriesSharedInterest(
    tenantId: string,
    set: { clientId: string; sourceCaseIds: string[]; documents: { render: unknown }[] },
    shared: (caseId: string, clientId: string) => Promise<boolean>,
  ): Promise<boolean> {
    const interest = set.documents.flatMap((doc) => (doc.render as ClientStatementRenderV1).lines.filter((line) => line.informationalAmount !== null));
    if (interest.length === 0) return false;
    const numbers = new Set(interest.map((line) => line.fileReference?.value ?? null));
    const cases = await this.prisma.case.findMany({ where: { tenantId, id: { in: set.sourceCaseIds } }, select: { id: true, fileNumber: true } });
    for (const file of cases) {
      if ((numbers.has(null) || numbers.has(file.fileNumber)) && (await shared(file.id, set.clientId))) return true;
    }
    return false;
  }

  private async ownership(tenantId: string, caseId: string): Promise<CaseOwnership | null> {
    const balance = await this.prisma.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true } });
    return loadCaseOwnership(this.prisma, { tenantId, caseId, caseBalanceId: balance?.id ?? null });
  }
}
