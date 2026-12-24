import type { Prisma } from '@prisma/client';
import { limited } from './f03-boundary';

/**
 * Dosyaya bağlı görev yazımı ile dosya değişikliğinin sırası (karar 5).
 *
 * Tam profilde sırayı `Case` satır kilidi kurar ve öyle kalır. Kısıtlı profilin rolü `Case`i güncelleyemediği için satırını da
 * kilitleyemez; aynı dosyanın danışma kilidini DIŞLAYICI alır. Dosyayı değiştiren herkes aynı kilidi PAYLAŞIMLI alır:
 * güncelleme `Case_order_with_task_write` tetikleyicisiyle, satırı önceden kilitleyen yollar `lockCaseOrderForChange` ile.
 * Anahtar, migration 20261224230000 içindeki tetikleyiciyle aynıdır; ikisi birlikte değişir.
 */
type Tx = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;

/**
 * Dosya satırını kilitleyen yollar bunu satır kilidinden ÖNCE çağırır; sonra alınırsa görev ekleyen işlemle karşılıklı beklerler.
 *
 * <remarks>
 * Çağrıldığı yerler: LegalResponsibleLawyerService (sorumlu değişimi), ResponsibleCandidatesService.assignOperationOwnerInTx,
 * lifecycle-locks.lockWork, pending-financial-close.lockCaseStatus, expense-target.resolveExpenseTarget.
 * </remarks>
 */
export const lockCaseOrderForChange = (tx: Tx, caseIds: string[]) => tx.$executeRaw`
  SELECT pg_advisory_xact_lock_shared(20261224, k) FROM (
    SELECT DISTINCT hashtext(id) & 1023 AS k FROM unnest(${caseIds}::text[]) AS id ORDER BY k OFFSET 0) keys`;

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
