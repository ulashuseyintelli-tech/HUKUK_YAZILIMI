import { NotFoundException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import { limited } from './f03-boundary';

/**
 * Dosyaya bağlı görev yazımı ile dosya değişikliğinin sırası (karar 5).
 *
 * Tam profilde sırayı `Case` satır kilidi kurar ve öyle kalır. Kısıtlı profilin rolü `Case`i güncelleyemediği için satırını da
 * kilitleyemez; aynı dosyanın danışma kilidini DIŞLAYICI alır. Dosyayı değiştiren herkes aynı kilidi PAYLAŞIMLI alır:
 * uygulama yolları satır kilidinden ÖNCE (`lockCaseOrderForChange` / `writeCaseInOrder`), kalan her güncelleme (betik, doğrudan
 * SQL) `Case_order_with_task_write` tetikleyicisiyle. Sıra: kişi satırları → ortak kilit → Case satırı → alt satırlar.
 *
 * Tetikleyici tek başına yetmez: PostgreSQL satırı tetikleyiciden önce kilitler. Tekil sütun (`fileNumber`) yazan güncellemede ve
 * silmede bu kilit görev eklemenin yabancı anahtar kilidiyle çakışır ve iki işlem birbirini bekler (40P01).
 * Yeni bir dosya yazma yolu bu kilidi almazsa `case-order-writers.static-guard.spec.ts` düşer.
 * Anahtar, migration 20261224230000 içindeki tetikleyiciyle aynıdır; ikisi birlikte değişir.
 */
type Tx = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;

/**
 * Dosya satırını yazan ya da kilitleyen işlemler bunu satır kilidinden ÖNCE çağırır; sonra alınırsa görev ekleyen işlemle
 * karşılıklı beklerler.
 *
 * <remarks>
 * Çağrıldığı yerler: LegalResponsibleLawyerService (sorumlu değişimi), ResponsibleCandidatesService.assignOperationOwnerInTx,
 * lifecycle-locks.lockWork, pending-financial-close.lockCaseStatus, expense-target.resolveExpenseTarget, CaseService.update / delete /
 * batchUpdate, applyCaseStatusChange (mali kapanış onayı), WorkflowEngine aşama yazımları, approval-delegation-policy.lockDelegationTarget.
 * </remarks>
 */
export const lockCaseOrderForChange = (tx: Tx, caseIds: string[]) => tx.$executeRaw`
  SELECT pg_advisory_xact_lock_shared(20261224, k) FROM (
    SELECT DISTINCT hashtext(id) & 1023 AS k FROM unnest(${caseIds}::text[]) AS id ORDER BY k OFFSET 0) keys`;

/** Yazılacak satır yok: dosya bu arada silinmiş. */
export const isMissingRow = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';

/**
 * Tek komutluk dosya yazımı: ortak kilit ve yazım aynı işlemdedir. `write` beklenmeden verilir; dosya silinmişse 404.
 *
 * <remarks>
 * Çağrıldığı yerler: CaseService (patchFlags, batchUpdate, fixMissingUyapCodes), AutomationService, WorkflowEngine.executeRule,
 * IcrabotService, TaskOrchestratorService, NotificationService, StateMachineService, PrecautionaryOrderService, SchedulerService.
 * </remarks>
 */
export async function writeCaseInOrder<T>(db: PrismaClient, caseIds: string[], write: Prisma.PrismaPromise<T>): Promise<T> {
  try {
    const [, result] = await db.$transaction([lockCaseOrderForChange(db, caseIds), write]);
    return result;
  } catch (error) {
    if (isMissingRow(error)) throw new NotFoundException('Dosya bulunamadı');
    throw error;
  }
}

/**
 * Kısıtlı profilde kilidi alır ve `true` döner. `false`: satır kilidi kullanılmalıdır — profil tamdır ya da tetikleyici
 * yoktur / kapalıdır. İkinci durumda rol satır kilidini alamaz ve görev yazımı bugünkü gibi reddedilir.
 *
 * <remarks>Çağrıldığı yer: TaskAssignmentService.lockCasesInTx.</remarks>
 */
export async function lockCaseOrderForTask(tx: Tx, caseIds: string[]): Promise<boolean> {
  if (!limited) return false;
  const trigger = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('"Case"') AND tgname = 'Case_order_with_task_write' AND tgenabled IN ('O', 'A')`;
  if (!trigger.length) return false;
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(20261224, k) FROM (
      SELECT DISTINCT hashtext(id) & 1023 AS k FROM unnest(${caseIds}::text[]) AS id ORDER BY k OFFSET 0) keys`;
  return true;
}
