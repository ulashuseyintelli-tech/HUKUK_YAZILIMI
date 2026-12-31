import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { assertClientFinanceVisible, type FinanceSubject } from '../work-scope-permission/client-finance-scope';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import type { AccountingJournalCutoverReadinessReport } from './accounting-journal-cutover-readiness.types';

/**
 * K-EK-09 (owner 23.12.2026) — yevmiye uçlarının dosya kapsamı. Yeni görünürlük kuralı TANIMLAMAZ: dosya için ortak dosya
 * görünüm kapsamı, müvekkil hesabı için S3 (09.11.2026: müvekkilin tek dosyası bile gizliyse hesabı kapalıdır) uygulanır.
 * `scope` tanımsız (bayrak kapalı) → hiçbir yardımcı sorgu atmaz, bugünkü davranış sürer.
 */
export interface JournalCaseReference {
  caseId: string | null;
  clientId: string | null;
  caseClientId: string | null;
}

export interface HiddenJournalReferences {
  caseIds: ReadonlySet<string>;
  clientIds: ReadonlySet<string>;
  caseClientIds: ReadonlySet<string>;
}

/**
 * Yevmiye satırlarının aktöre görünmeyen dayanakları; `null` → süzme yok (bayrak kapalı ya da büro geneli izin). Müvekkil,
 * satır onun tarafı olduğu GÖRÜNEN bir dosyaya yazılıyorsa ayrıca aranmaz; aksi hâlde satır müvekkilin hesabınadır (S3).
 */
export async function hiddenJournalReferences(
  prisma: Prisma.TransactionClient,
  scope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string,
  lines: ReadonlyArray<JournalCaseReference>,
): Promise<HiddenJournalReferences | null> {
  if (!scope) return null;
  const caseIds = distinct(lines.map((line) => line.caseId));
  const clientIds = distinct(lines.map((line) => line.clientId));
  const caseClientIds = distinct(lines.map((line) => line.caseClientId));
  const parties =
    clientIds.length || caseClientIds.length
      ? await prisma.caseClient.findMany({
          where: { case: { tenantId }, OR: [{ id: { in: caseClientIds } }, { clientId: { in: clientIds } }] },
          select: { id: true, caseId: true, clientId: true },
        })
      : [];
  const visible = await scope.visibleCaseIds(tenantId, actorUserId, [...caseIds, ...parties.map((party) => party.caseId)]);
  if (!visible) return null;

  const isAccountHidden = (line: JournalCaseReference): boolean => {
    const own = parties.filter((party) => party.clientId === line.clientId);
    const isOnVisibleCase = own.some((party) => visible.has(party.caseId) && (party.caseId === line.caseId || party.id === line.caseClientId));
    return !isOnVisibleCase && own.some((party) => !visible.has(party.caseId));
  };
  return {
    caseIds: new Set(caseIds.filter((id) => !visible.has(id))),
    clientIds: new Set(distinct(lines.filter(isAccountHidden).map((line) => line.clientId))),
    caseClientIds: new Set(caseClientIds.filter((id) => !parties.some((party) => party.id === id && visible.has(party.caseId)))),
  };
}

/** Soru 17: yevmiye satırlarının mali ilgilileri. Callers: assertJournalFinanceVisible; ClientFinanceScopeGuard ('accountingJournalEntry'). */
export function journalFinanceSubject(lines: ReadonlyArray<JournalCaseReference>): FinanceSubject {
  return {
    clientIds: distinct(lines.map((line) => line.clientId)),
    cases: { OR: [{ id: { in: distinct(lines.map((line) => line.caseId)) } }, { caseClients: { some: { id: { in: distinct(lines.map((line) => line.caseClientId)) } } } }] },
  };
}

/** Soru 17: elle yevmiye ya da ters kayıt, satırlarının dosya ve müvekkillerinin mali iznini ister; dayanağı olmayan büro kaydına uygulanmaz. */
export async function assertJournalFinanceVisible(
  prisma: Prisma.TransactionClient, tenantId: string, actorUserId: string, lines: ReadonlyArray<JournalCaseReference>,
): Promise<void> {
  await assertClientFinanceVisible(prisma, tenantId, actorUserId, journalFinanceSubject(lines));
}

export function isHiddenJournalReference(hidden: HiddenJournalReferences, line: JournalCaseReference): boolean {
  return (
    (!!line.caseId && hidden.caseIds.has(line.caseId)) ||
    (!!line.clientId && hidden.clientIds.has(line.clientId)) ||
    (!!line.caseClientId && hidden.caseClientIds.has(line.caseClientId))
  );
}

/**
 * S1 istisnası (09.11.2026) yalnız büro düzeyi TOPLAMDIR: raporu tek dosyaya, dosya tarafına ya da müvekkile daraltan süzgeç
 * kapsama bağlıdır. Görünmeyen / var olmayan dosya aynı 404; bir dosyası gizli müvekkilin toplamı 403 (S3).
 */
export async function assertJournalReportFilterScope(
  scope: CaseViewScopeService | undefined,
  actorUserId: string | undefined,
  filters: { tenantId: string; caseId?: string; clientId?: string; caseClientId?: string },
): Promise<void> {
  if (!scope) return;
  const { tenantId, caseId, clientId, caseClientId } = filters;
  if (caseId) await scope.assertCaseVisible(tenantId, actorUserId, caseId);
  if (caseClientId && !(await scope.isCaseObjectVisible(tenantId, actorUserId, 'caseClient', caseClientId))) {
    throw new NotFoundException('Dosya bulunamadı');
  }
  if (clientId && !caseId && !caseClientId) await scope.assertAllClientCasesVisible(tenantId, actorUserId, clientId);
}

/**
 * Geçiş hazırlığının imza listesi satır düzeyinde dosya / kaynak kimliği ve tutar taşır: yalnız görünen dosyaların satırları
 * döner. `rows` ve öteki sayılar tam kalır; eksik satır sessizce "yok" görünmez.
 */
export async function withVisibleSignoffRows(
  scope: CaseViewScopeService | undefined,
  tenantId: string,
  actorUserId: string | undefined,
  report: AccountingJournalCutoverReadinessReport,
): Promise<AccountingJournalCutoverReadinessReport> {
  if (!scope) return report;
  const signoff = report.legalShadow.acceptedExclusionSignoff;
  const visible = await scope.visibleCaseIds(tenantId, actorUserId, signoff.items.map((item) => item.caseId));
  if (!visible) return report;
  const items = signoff.items.filter((item) => item.caseId !== null && visible.has(item.caseId));
  return {
    ...report,
    legalShadow: { ...report.legalShadow, acceptedExclusionSignoff: { ...signoff, items, rowKeys: items.map((item) => item.key) } },
  };
}

function distinct(values: ReadonlyArray<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}
