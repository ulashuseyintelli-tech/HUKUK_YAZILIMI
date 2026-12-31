import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { type AdvanceEvidence, requireAdvanceEvidence } from '../case-balance/advance-evidence';
import { advanceClientNames } from '../case-balance/balance-ledger-owner';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import type { LedgerCorrectionIntent } from '../office-approval/ledger-correction-approval';
import type { JournalCaseReference } from './accounting-journal-case-scope';
import type { AccountingAccountCode, AccountingJournalDirection } from './accounting-journal.types';

/** Owner kararı S16-A (31.12.2026): elle fiş ve elle fişin ters kaydı belge ve FARKLI kişinin onayını ister; onaya kadar yevmiye yazılmaz. */
export const JOURNAL_APPROVAL_AUTHORIZATION_MODE = 'OFFICE_APPROVAL_SECOND_PERSON';

export interface JournalCorrectionLine extends JournalCaseReference {
  readonly accountCode: AccountingAccountCode;
  readonly direction: AccountingJournalDirection;
  readonly amount: string;
}

/** Onaya giden niyet. `lines` hem onay ekranının gösterdiği hem de görünürlüğün denetlendiği satırlardır. */
export interface JournalCorrectionIntent extends LedgerCorrectionIntent {
  readonly amount: string;
  readonly currency: string;
  readonly reason: string;
  readonly documentId: string;
  readonly lines: readonly JournalCorrectionLine[];
}

/**
 * Dayanak evrak, fişin satırlarında yer alan bir dosyanın kayıtlı evrakıdır; satırlarda dosya yoksa kişinin gördüğü bir dosyanın.
 * Satırların görünürlüğü ve mali izni denetlendikten SONRA çağrılır; talep ve onay aynı yoldan geçer.
 * Çağrıldığı yerler: AccountingJournalManualAdjustmentService.prepare, AccountingJournalReversalService.prepare.
 */
export async function requireJournalEvidence(
  tx: Prisma.TransactionClient,
  scope: CaseViewScopeService | undefined,
  where: { tenantId: string; userId: string; caseId: string; evidenceRef: string },
  lines: readonly JournalCaseReference[],
): Promise<AdvanceEvidence> {
  const { tenantId, userId, caseId, evidenceRef } = where;
  const partyIds = present(lines.map((line) => line.caseClientId));
  const parties = partyIds.length ? await tx.caseClient.findMany({ where: { id: { in: partyIds }, case: { tenantId } }, select: { caseId: true, clientId: true } }) : [];
  const caseIds = new Set([...present(lines.map((line) => line.caseId)), ...parties.map((party) => party.caseId)]);
  if (caseIds.size && !caseIds.has(caseId)) {
    throw new BadRequestException({
      code: 'ACCOUNTING_JOURNAL_EVIDENCE_CASE_MISMATCH', message: 'Dayanak evrak, fişin satırlarında yer alan dosyalardan birinin evrakı olmalıdır. Kayıt yapılmadı.',
    });
  }
  if (!(await tx.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } }))) throw new NotFoundException('Dosya bulunamadı');
  await scope?.assertCaseVisible(tenantId, userId, caseId);
  const clientIds = present([...lines.map((line) => line.clientId), ...parties.map((party) => party.clientId)]);
  return requireAdvanceEvidence(tx, { tenantId, caseId, userId, ...(clientIds.length ? { clientIds } : {}) }, evidenceRef);
}

/** Onay ekranının düz alanları: evrak başlığı ve her satırın dosya / müvekkil adı. Adın sonradan değişmesi talebi bayatlatmaz. */
export async function journalDisplay(
  tx: Prisma.TransactionClient, tenantId: string, documentTitle: string, lines: readonly JournalCaseReference[],
): Promise<Record<string, string | null>> {
  const labels = await journalLineLabels(tx, tenantId, lines);
  return { documentTitle, ...Object.fromEntries(labels.map((label, index) => [`line${index + 1}`, label])) };
}

/** Satırın dosya numarası ve müvekkili; dayanağı yoksa null. Çağrıldığı yerler: journalDisplay, AccountingJournalManualAdjustmentService.listForCase. */
export async function journalLineLabels(tx: Prisma.TransactionClient, tenantId: string, lines: readonly JournalCaseReference[]): Promise<(string | null)[]> {
  const partyIds = present(lines.map((line) => line.caseClientId));
  const parties = new Map((partyIds.length ? await tx.caseClient.findMany({ where: { id: { in: partyIds }, case: { tenantId } }, select: { id: true, caseId: true, clientId: true } }) : []).map((row) => [row.id, row]));
  const caseOf = (line: JournalCaseReference) => line.caseId ?? parties.get(line.caseClientId ?? '')?.caseId ?? null;
  const clientOf = (line: JournalCaseReference) => line.clientId ?? parties.get(line.caseClientId ?? '')?.clientId ?? null;
  const caseIds = present(lines.map(caseOf));
  const clientIds = present(lines.map(clientOf));
  const files = new Map((caseIds.length ? await tx.case.findMany({ where: { id: { in: caseIds }, tenantId }, select: { id: true, fileNumber: true } }) : []).map((row) => [row.id, row.fileNumber]));
  const names = clientIds.length ? await advanceClientNames(tx, tenantId, clientIds) : new Map<string, string>();
  return lines.map((line) => {
    const file = files.get(caseOf(line) ?? '');
    const parts = [file ? `Dosya ${file}` : null, names.get(clientOf(line) ?? '') ?? null].filter((part): part is string => !!part);
    return parts.length ? parts.join(' · ') : null;
  });
}

function present(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}
