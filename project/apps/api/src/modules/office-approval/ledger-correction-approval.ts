import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { OfficeApprovalRequest, Prisma } from '@prisma/client';
import { stableJsonHash } from '../permission-diagnostics/guided-edge/canonical-json';
import { approvalRefusal } from './office-approval-refusal';

/**
 * R06b (A1, A2, S9-23, S13) — avans defterini düzelten işlemlerin ORTAK ikinci kişi onayı. Talimat tercihi (26.12.2026), kesin onay
 * ayrıca alınacak. İşlem kodları `OfficeApprovalRequest.actionCode` metin alanına yazılır; veritabanında yeni tür tanımlanmaz.
 *
 * Kural: talep hiçbir mali kayıt yazmaz. Farklı ve kimliği kanıtlı ikinci kişi onaylayınca işleyici KARAR İŞLEMİNİN İÇİNDE aynı
 * denetimleri yeniden koşar ve düzeltmeyi yazar; fırlatırsa karar dahil hiçbir kayıt kalmaz, talep beklemeyi sürdürür. Onaycı kuralı,
 * öz-onay yasağı ve dosya kapsamı mevcut motorundur (`authorizeDecisionInTx`); tek yetkilili büroda talep bekler (K-7).
 */
export const EXPENSE_PAYMENT_CORRECTION_ACTION_CODE = 'EXPENSE_PAYMENT_CORRECTION';
export const EXPENSE_PAYMENT_CORRECTION_TARGET_TYPE = 'EXPENSE_PAYMENT';
export const BALANCE_LEDGER_OWNER_ACTION_CODE = 'BALANCE_LEDGER_OWNER_ASSIGNMENT';
export const BALANCE_LEDGER_OWNER_TARGET_TYPE = 'BALANCE_LEDGER';
/** Owner kararı 27.12.2026, soru 64 (A): hareketlerle açıklanamayan avans bakiyesi farkı. Hedef, dosyanın avans hesabıdır. */
export const ADVANCE_DIFFERENCE_ACTION_CODE = 'ADVANCE_BALANCE_DIFFERENCE';
export const ADVANCE_DIFFERENCE_TARGET_TYPE = 'CASE_BALANCE';
/** Soru 12 (A): dağıtımın avans mahsubunu "borç kapattı" / "serbest avans" diye ayırma. Hedef, mahsup satırıdır. */
export const ADVANCE_OFFSET_SPLIT_ACTION_CODE = 'ADVANCE_OFFSET_SPLIT';
/** Soru 14 (A): müvekkili kalmamış dosyanın gideri. Hedef dosyadır; ilgilisi büronun BÜTÜN müvekkilleridir. */
export const UNOWNED_EXPENSE_ACTION_CODE = 'UNOWNED_EXPENSE_RECORD';
export const UNOWNED_EXPENSE_TARGET_TYPE = 'UNOWNED_EXPENSE_CASE';
/** Owner kararı S33-A (31.12.2026): açıklanamayan avans eksiğini büro üstlenir (hedef, avans hesabı); sahibi bekleyen gider aktarılır (hedef, gider). */
export const OFFICE_LOSS_ACTION_CODE = 'OFFICE_LOSS_RECORD';
export const UNOWNED_EXPENSE_TRANSFER_ACTION_CODE = 'UNOWNED_EXPENSE_TRANSFER';
export const UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE = 'UNOWNED_EXPENSE';
/** Owner kararı S16-A (31.12.2026): elle yevmiye fişi (hedef, talebin yineleme anahtarı) ve elle fişin ters kaydı (hedef, fiş). */
export const MANUAL_JOURNAL_ENTRY_ACTION_CODE = 'MANUAL_JOURNAL_ENTRY';
export const MANUAL_JOURNAL_ENTRY_TARGET_TYPE = 'MANUAL_JOURNAL_ENTRY_DRAFT';
export const JOURNAL_ENTRY_REVERSAL_ACTION_CODE = 'JOURNAL_ENTRY_REVERSAL';
export const JOURNAL_ENTRY_REVERSAL_TARGET_TYPE = 'ACCOUNTING_JOURNAL_ENTRY';

const LEDGER_CORRECTIONS: Readonly<Record<string, string>> = {
  [EXPENSE_PAYMENT_CORRECTION_ACTION_CODE]: EXPENSE_PAYMENT_CORRECTION_TARGET_TYPE,
  [BALANCE_LEDGER_OWNER_ACTION_CODE]: BALANCE_LEDGER_OWNER_TARGET_TYPE,
  [ADVANCE_DIFFERENCE_ACTION_CODE]: ADVANCE_DIFFERENCE_TARGET_TYPE,
  [ADVANCE_OFFSET_SPLIT_ACTION_CODE]: BALANCE_LEDGER_OWNER_TARGET_TYPE,
  [UNOWNED_EXPENSE_ACTION_CODE]: UNOWNED_EXPENSE_TARGET_TYPE,
  [OFFICE_LOSS_ACTION_CODE]: ADVANCE_DIFFERENCE_TARGET_TYPE,
  [UNOWNED_EXPENSE_TRANSFER_ACTION_CODE]: UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE,
  [MANUAL_JOURNAL_ENTRY_ACTION_CODE]: MANUAL_JOURNAL_ENTRY_TARGET_TYPE,
  [JOURNAL_ENTRY_REVERSAL_ACTION_CODE]: JOURNAL_ENTRY_REVERSAL_TARGET_TYPE,
};
export const isJournalCorrection = (req: Pick<OfficeApprovalRequest, 'actionCode'>): boolean =>
  req.actionCode === MANUAL_JOURNAL_ENTRY_ACTION_CODE || req.actionCode === JOURNAL_ENTRY_REVERSAL_ACTION_CODE;
/** İlgilisi büronun BÜTÜN müvekkilleri olan hedefler: müvekkili kalmamış dosyanın gideri ve onun aktarımı. */
export const isOfficeWideTarget = (targetType: string): boolean => targetType === UNOWNED_EXPENSE_TARGET_TYPE || targetType === UNOWNED_EXPENSE_TRANSFER_TARGET_TYPE;
export const isLedgerCorrection = (req: Pick<OfficeApprovalRequest, 'actionCode'>): boolean =>
  Object.prototype.hasOwnProperty.call(LEDGER_CORRECTIONS, req.actionCode);
export const hasLedgerCorrectionTarget = (req: Pick<OfficeApprovalRequest, 'actionCode' | 'targetType'>): boolean =>
  LEDGER_CORRECTIONS[req.actionCode] === req.targetType;

export type LedgerCorrectionHandler = (tx: Prisma.TransactionClient, req: OfficeApprovalRequest) => Promise<void>;

/** `display` yalnız onay ekranı içindir (ad, başlık); sonradan değişmesi talebi bayatlatmaz. Öteki alanların hepsi karşılaştırılır. */
export interface LedgerCorrectionIntent {
  readonly version: string;
  readonly caseId: string;
  readonly display: Record<string, string | boolean | null>;
  readonly [field: string]: unknown;
}

const basisHash = ({ display: _display, ...basis }: LedgerCorrectionIntent) => stableJsonHash(basis);

/** Aynı kayıt için aynı içerik tek bekleyen taleptir; içerik (tutar, belge, gerekçe, sahip) değişirse yeni talep açılır. */
export const ledgerCorrectionKey = (actionCode: string, targetRef: string, intent: LedgerCorrectionIntent): string =>
  `ledger-correction:${actionCode}:${targetRef}:${basisHash(intent)}`;

export const ledgerCorrectionStale = () => approvalRefusal(
  409, 'OFFICE_APPROVAL_REQUEST_STALE',
  'Talep açıldıktan sonra kayıt, belge ya da avans tutarı değişti; düzeltme yazılmadı. Talebi reddedin ya da talep edenden geri çekip güncel tutarla yeniden göndermesini isteyin.',
);

/**
 * Onay anında TALEP EDENE ait yetki / kapsam denetimi. Ret onaycıya kendi yetkisizliği gibi okunmasın diye ayrı kodla döner; başka
 * hata aynen geçer. Callers: BalanceLedgerOwnerService.applyApproved, ExpenseRequestService.applyApprovedPaymentCorrection.
 */
export async function requireRequesterAuthority(check: () => Promise<unknown>): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
    throw approvalRefusal(
      409, 'OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED',
      'Talep edenin bu düzeltme için yetkisi ya da dosyaya ve masrafa erişimi artık yok; düzeltme yazılmadı. Talebi reddedin; düzeltme hâlâ gerekiyorsa yetkili biri yeni talep açmalıdır.',
    );
  }
}

/** Onay anı: kayıtlı niyet talepteki özetle ve ŞİMDİ yeniden kurulan niyetle aynı olmalıdır (tutarlar ve etkisi dahil). */
export function assertLedgerCorrectionCurrent(req: OfficeApprovalRequest, rebuilt: LedgerCorrectionIntent): void {
  const saved = req.savedIntent as unknown as LedgerCorrectionIntent;
  if (stableJsonHash(saved) !== req.payloadHash || basisHash(saved) !== basisHash(rebuilt)) throw ledgerCorrectionStale();
}

export const ledgerCorrectionUnavailable = () => new ConflictException({
  code: 'LEDGER_CORRECTION_APPROVAL_UNAVAILABLE',
  message: 'Bu düzeltmenin onayı bu ortamda uygulanamaz; kayıt yazılmadı.',
});
