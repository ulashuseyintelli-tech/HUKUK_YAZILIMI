import type { OfficeApprovalRequest, Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import type { CaseViewScopeService } from '../case/case-view-scope.service';
import { CHECK_PRESENTMENT_CHANGE_INTENT_VERSION, CLAIM_ITEM_LIABILITY_SELECTION_INTENT_VERSION } from '../claim-item/claim-item-approval.constants';
import { isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';
import { JOURNAL_ENTRY_REVERSAL_TARGET_TYPE, MANUAL_JOURNAL_ENTRY_TARGET_TYPE, isOfficeWideTarget, UNOWNED_EXPENSE_TARGET_TYPE, UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE } from './ledger-correction-approval';

/**
 * FINAL R03 / Y-8 — genel onay motorunda DOSYA KAPSAMI. Yalnız `OFFICE_CASE_VIEW_SCOPE_ENABLED` açıkken çalışır; kapalıyken
 * hiçbir ek sorgu yoktur ve davranış değişmez.
 *
 * Kural: talep bir dosyaya bağlıysa karar veren (ve kutuda gören) kişinin o dosyayı görmesi gerekir. "Görmek" yeni bir kural
 * değildir: `CaseViewScopeService.scopeWhere` (dosya bağı ∪ `office.cases.view_all`). Rol ve rütbe tek başına kapsam açmaz.
 *
 * Dosya, `createPendingRequest` çağıranlarının ve oluşum onayının açtığı HER hedef türü için aşağıdaki TEK tablodan bulunur.
 * Yeni bir üretici tabloya yazılmadan geçemez (office-approval-case-scope.spec.ts); çalışırken tanınmayan tür, silinmiş ya da
 * başka büronun hedefi KAPALI sayılır: kimse göremez, talep eden geri çekebilir.
 */
export type ApprovalTarget = Pick<OfficeApprovalRequest, 'id' | 'targetType' | 'targetRef'> & { savedIntent: unknown };
type Db = Prisma.TransactionClient;
type Row = { id: string; caseId: string };
/** `TARGET`: hedef dosyanın kendisi. `INTENT`: dosya sunucunun kaydettiği niyettedir (`savedIntent.caseId`). İşlev: hedef satırından. */
type CaseSource = 'TARGET' | 'INTENT' | ((db: Db, tenantId: string, ids: string[]) => Promise<Row[]>);

const select = { id: true, caseId: true } as const;
export const APPROVAL_CASE_SOURCES: Readonly<Record<string, CaseSource>> = {
  LegalCase: 'TARGET',
  CLAIM_ITEM_CASE: 'TARGET',
  CLAIM_ITEM: (db, tenantId, ids) => db.claimItem.findMany({ where: { tenantId, id: { in: ids } }, select }),
  // Oluşum onayında dosya, sunucunun yazıp özetini sakladığı niyettedir; oluşum tabloları yalnız kendi akışınca okunur.
  CLAIM_ITEM_FORMATION_INTENT: 'INTENT',
  CLAIM_ITEM_FORMATION_BATCH: 'INTENT',
  COLLECTION_DISPOSITION: (db, tenantId, ids) => db.collectionDisposition.findMany({ where: { tenantId, id: { in: ids } }, select }),
  COLLECTION: (db, tenantId, ids) => db.collection.findMany({ where: { tenantId, id: { in: ids } }, select }),
  CLIENT_PAYOUT_REQUEST: 'INTENT',
  // R06b: avans düzeltmesinde dosyayı sunucu niyete yazar.
  EXPENSE_PAYMENT: 'INTENT',
  BALANCE_LEDGER: 'INTENT',
  CASE_BALANCE: 'INTENT',
  [UNOWNED_EXPENSE_TARGET_TYPE]: 'INTENT',
  [UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE]: 'INTENT',
  // S16-A: dayanak evrakın dosyası; satırların öteki dosyaları `ledgerEffectHiddenFrom` içinde aranır.
  [MANUAL_JOURNAL_ENTRY_TARGET_TYPE]: 'INTENT',
  [JOURNAL_ENTRY_REVERSAL_TARGET_TYPE]: 'INTENT',
  ExpenseRequest: (db, tenantId, ids) => db.expenseRequest.findMany({ where: { tenantId, id: { in: ids } }, select }),
  // Kısıtlı profilin rolü mali bildirim sürümünü okuyamaz: talep kapalı kalır, kutunun geri kalanı açılır.
  ClientFinancialDisclosureVersion: async (db, tenantId, ids) => limited ? [] : (await db.clientFinancialDisclosureVersion.findMany({
    where: { tenantId, id: { in: ids } }, select: { id: true, disclosure: { select: { caseId: true } } },
  })).map((row) => ({ id: row.id, caseId: row.disclosure.caseId })),
};

/**
 * Soru 17 (B) — hedefi müvekkilin mali verisi (avans, masraf, dağıtım, ödeme, mali bildirim) olan türler: gören, karar veren ve onaycı
 * sayılan herkes ayrıca müvekkil bazında mali izin ister. Masraf talebinde talebin müvekkili, sahibi bekleyen giderde (dosyada müvekkil
 * yoktur; soru 14-A) büronun bütün müvekkilleri, ötekilerde dosyanın BÜTÜN müvekkilleri aranır. Soru 61 (A): borçludan tahsilat (iptal)
 * ve tahsil edilen tutarı taşıyan alacak kalemi değişikliği de malidir. `false` = müvekkil mali verisi taşımaz (dosya durumu, yeni kalem
 * oluşumu). Her tür burada sınıflanır; yazılmayan tür mali sayılır (kapalı).
 */
export const APPROVAL_CLIENT_FINANCE: Readonly<Record<keyof typeof APPROVAL_CASE_SOURCES, boolean>> = {
  LegalCase: false,
  CLAIM_ITEM_CASE: false,
  CLAIM_ITEM: true,
  CLAIM_ITEM_FORMATION_INTENT: false,
  CLAIM_ITEM_FORMATION_BATCH: false,
  COLLECTION: true,
  COLLECTION_DISPOSITION: true,
  CLIENT_PAYOUT_REQUEST: true,
  EXPENSE_PAYMENT: true,
  BALANCE_LEDGER: true,
  CASE_BALANCE: true,
  [UNOWNED_EXPENSE_TARGET_TYPE]: true,
  [UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE]: true,
  [MANUAL_JOURNAL_ENTRY_TARGET_TYPE]: true,
  [JOURNAL_ENTRY_REVERSAL_TARGET_TYPE]: true,
  ExpenseRequest: true,
  ClientFinancialDisclosureVersion: true,
};
/** Dosya hedefli talepte sorumluluk seçimi tahsil edilen ve kalan tutarı taşır, çek ibraz günü faizi değiştirir; ötekiler (toplu oluşum) taşımaz. */
const FINANCE_INTENTS: readonly unknown[] = [CLAIM_ITEM_LIABILITY_SELECTION_INTENT_VERSION, CHECK_PRESENTMENT_CHANGE_INTENT_VERSION];
const carriesRecovery = (intent: unknown): boolean => FINANCE_INTENTS.includes((intent as { version?: unknown } | null | undefined)?.version);
export const isClientFinanceApproval = (req: Pick<OfficeApprovalRequest, 'targetType'> & { savedIntent?: unknown }): boolean =>
  Object.prototype.hasOwnProperty.call(APPROVAL_CLIENT_FINANCE, req.targetType)
    ? APPROVAL_CLIENT_FINANCE[req.targetType] || (req.targetType === 'CLAIM_ITEM_CASE' && carriesRecovery(req.savedIntent)) : true;

/** Dosyaya bağlı OLMAYAN hedef türleri: kapsam aranmaz. Bugün böyle bir üretici yoktur; eklenirse buraya bilerek yazılır. */
export const CASELESS_APPROVAL_TARGET_TYPES: ReadonlySet<string> = new Set<string>();

/** Talep → dosya kimliği. `null` = dosyasız tür; haritada olmayan talep = dosyası bulunamadı (kapalı). */
export async function resolveApprovalCases(
  db: Db, tenantId: string, requests: readonly ApprovalTarget[], caseless: ReadonlySet<string> = CASELESS_APPROVAL_TARGET_TYPES,
): Promise<Map<string, string | null>> {
  const cases = new Map<string, string | null>();
  // Sorgular SIRALIDIR: karar transaction'ının istemcisi eşzamanlı sorgu çalıştırmaz.
  for (const type of new Set(requests.map((req) => req.targetType))) {
    const rows = requests.filter((req) => req.targetType === type);
    const source = Object.prototype.hasOwnProperty.call(APPROVAL_CASE_SOURCES, type) ? APPROVAL_CASE_SOURCES[type] : undefined;
    const found = typeof source === 'function'
      ? new Map((await source(db, tenantId, [...new Set(rows.map((req) => req.targetRef))])).map((row) => [row.id, row.caseId]))
      : undefined;
    for (const req of rows) {
      const intentCaseId = (req.savedIntent as { caseId?: unknown } | null)?.caseId;
      const caseId = caseless.has(type) ? null
        : source === 'TARGET' ? req.targetRef
        : source === 'INTENT' ? (typeof intentCaseId === 'string' ? intentCaseId : undefined)
        : found?.get(req.targetRef);
      if (caseId !== undefined) cases.set(req.id, caseId);
    }
  }
  return cases;
}

export type ApprovalCaseAccess = {
  /** Dosyayı görüyor ve (mali talepse) müvekkil mali izni tam: kutu, ayrıntı ve karar bunu arar. */
  isVisible(userId: string, requestId: string): Promise<boolean>;
  /** Mali talebin müvekkillerinden birinin mali bilgisi bu kişiye kapalı. Mali olmayan talepte false. */
  isFinanceHidden(userId: string, requestId: string): Promise<boolean>;
  isCaseVisible(userId: string, requestId: string): Promise<boolean>;
  /** Dosya çözülemedi ya da büroda böyle bir dosya yok: talep, kapsamı ne olursa olsun HERKESE kapalıdır. */
  isCaseMissing(requestId: string): Promise<boolean>;
};

/**
 * Verilen taleplerin dosyalarını KİMİN gördüğü: kutu, ayrıntı, karar, yürütme ve onaycı sayımı bu TEK okumayı kullanır.
 * `scope` yok = dosya görünüm bayrağı kapalı; mali izin (soru 17) yine aranır. Kişi başına en çok bir dosya kapsamı sorgusu yapılır.
 */
export async function readApprovalCaseAccess(
  db: Db, tenantId: string, requests: readonly ApprovalTarget[], scope: CaseViewScopeService | undefined,
): Promise<ApprovalCaseAccess> {
  const cases = await resolveApprovalCases(db, tenantId, requests);
  const ids = [...new Set([...cases.values()].filter((id): id is string => id !== null))];
  const seen = new Map<string, Set<string>>();
  let existing: Set<string> | undefined;
  const byId = new Map(requests.map((req) => [req.id, req]));
  const finance = new Map<string, boolean>();
  const access: ApprovalCaseAccess = {
    async isVisible(userId, requestId) {
      return (await access.isCaseVisible(userId, requestId)) && !(await access.isFinanceHidden(userId, requestId));
    },
    async isFinanceHidden(userId, requestId) {
      const req = byId.get(requestId);
      if (req && !isClientFinanceApproval(req)) return false;
      const caseId = cases.get(requestId);
      if (!req || !caseId) return true;
      const office = isOfficeWideTarget(req.targetType);
      const key = JSON.stringify([userId, office ? 'OFFICE' : req.targetType === 'ExpenseRequest' ? req.targetRef : caseId]);
      let hidden = finance.get(key);
      if (hidden === undefined) {
        hidden = await isClientFinanceHidden(db, tenantId, userId, office ? { office: true } : req.targetType === 'ExpenseRequest'
          ? { clientIds: [(await db.expenseRequest.findFirst({ where: { id: req.targetRef, tenantId }, select: { clientId: true } }))?.clientId] }
          : { cases: { id: caseId } });
        finance.set(key, hidden);
      }
      return hidden;
    },
    async isCaseVisible(userId, requestId) {
      if (!scope) return true;
      const caseId = cases.get(requestId);
      if (caseId === undefined) return false;
      if (caseId === null) return true;
      let visible = seen.get(userId);
      if (!visible) {
        const where = await scope.scopeWhere(tenantId, userId, db);
        const rows = await db.case.findMany({ where: { tenantId, id: { in: ids }, ...(where ? { AND: [where] } : {}) }, select: { id: true } });
        visible = new Set(rows.map((row) => row.id));
        seen.set(userId, visible);
      }
      return visible.has(caseId);
    },
    async isCaseMissing(requestId) {
      const caseId = cases.get(requestId);
      if (caseId === undefined) return true;
      if (caseId === null) return false;
      existing ??= new Set((await db.case.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true } })).map((row) => row.id));
      return !existing.has(caseId);
    },
  };
  return access;
}
