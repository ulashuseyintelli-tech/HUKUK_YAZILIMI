import type { Prisma } from '@prisma/client';
import { APPROVAL_CLIENT_FINANCE } from '../office-approval/office-approval-case-scope';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';

/** Satırı müvekkilin mali verisini (tutar ya da varlığını) taşıyan denetim kaydı türleri. Yeni mali tür buraya yazılır. */
export const CLIENT_FINANCE_AUDIT_ENTITIES = [
  'AccountingJournalEntry', 'AdvanceOffsetSplit', 'BalanceLedger', 'BalanceLedgerOwner', 'BANK_SETTLEMENT_EVIDENCE', 'BANK_TRANSACTION', 'CaseDocument', 'CASE_FEE_AGREEMENT', 'ClientFinancialDisclosureVersion', 'ClientOffset', 'ClientPayout',
  'ClientPayoutManualReversal', 'ClientStatement', 'ClientStatementNativeSet', 'OfficeLoss', 'UnownedExpense',
  // Soru 61 (A): borçludan tahsilat, eşleşen banka hareketi, haricî dosya tahsilatı ve tahsil edilen tutarı taşıyan alacak kalemi.
  'ClaimItem', 'COLLECTION', 'EXTERNAL_CASE',
  'CaseSecurityDeposit', // soru 25-A
  'CaseInstrument', // çek / senet tutarı
] as const;
/** Mali olmayan türe (görev) yazılan ama müvekkil ekstresinin üretildiğini, ekstre kimliğiyle söyleyen işlemler. */
export const CLIENT_FINANCE_AUDIT_ACTIONS = ['MONTHLY_STATEMENT_SKIP_RESOLVED'] as const;
const APPROVAL_ENTITIES = ['OFFICE_APPROVAL', 'OFFICE_APPROVAL_SHADOW'];
const NON_FINANCE_TARGETS = Object.keys(APPROVAL_CLIENT_FINANCE).filter((type) => !APPROVAL_CLIENT_FINANCE[type]);

/**
 * Soru 17 (B) — genel denetim listesi. Satır tek bir müvekkile güvenle bağlanamadığı için (dosya, ortak dosya, kaynak kimliği) mali
 * satırlar ancak büronun bütün müvekkillerinin mali izni olan kişiye verilir; ötekinde ne satır ne de sayısı döner. Onay talebinin satırı
 * hedef türünden sınıflanır; türü yazılmamış satır mali sayılır. null = süzme yok. Caller: AuditService.readStandard.
 */
export async function auditFinanceWhere(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<Prisma.AuditLogWhereInput | null> {
  if (!(await isClientFinanceHidden(tx, tenantId, userId, { office: true }))) return null;
  return {
    OR: [
      { entityType: { notIn: [...CLIENT_FINANCE_AUDIT_ENTITIES, ...APPROVAL_ENTITIES] }, action: { notIn: [...CLIENT_FINANCE_AUDIT_ACTIONS] } },
      { entityType: { in: APPROVAL_ENTITIES }, OR: NON_FINANCE_TARGETS.map((type) => ({ metadata: { path: ['targetType'], equals: type } })) },
    ],
  };
}
