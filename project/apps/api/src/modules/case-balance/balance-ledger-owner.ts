import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { loadCaseOwnership, type CaseOwnership } from '../client-statement/client-statement-case-ownership';
import { capacityFromUser, isOfficeAdminCapacity } from '../policy-engine/effective-permission-mapping';

/**
 * Avans hareketinin müvekkili (FINAL R04, owner kararı K2-A).
 *
 * `BalanceLedger` satırı müvekkil taşımaz ve değişmez; sahip ayrı, yalnız eklenen `BalanceLedgerOwner` kaydıdır. Kaydı olan masraf
 * ödemesi / talebi ve dağıtım satırının sahibi o kayıttan türer, burada yazılmaz. Birden çok müvekkilli dosyada elle avans, elle borç,
 * gerçekleşen masraf ve elle düzeltme müvekkil seçilmeden yazılmaz; sahip hiçbir yerde tahmin edilmez ve tutar bölüştürülmez.
 */
export interface WriteOwner {
  readonly clientId: string;
  readonly basis: 'SOLE_CLIENT' | 'SELECTED';
}

/** Aynı gövde: müvekkilin yok, başka büronun ya da bu dosyaya bağlı olmadığı ayırt edilmez. */
export function requireLinkedClient(ownership: Pick<CaseOwnership, 'linkedClientIds'> | null, clientId: unknown): string {
  if (typeof clientId !== 'string' || !ownership?.linkedClientIds.has(clientId)) {
    throw new BadRequestException({ code: 'ADVANCE_CLIENT_INVALID', message: 'Seçilen müvekkil bu dosyaya bağlı değil.' });
  }
  return clientId;
}

/** Müvekkil seçimi gerekir mi: dosyaya bağlı en az bir müvekkil var ve tek müvekkilin o olduğu söylenemiyor. */
export function clientSelectionRequired(ownership: CaseOwnership): boolean {
  const [first] = ownership.linkedClientIds;
  return first !== undefined && ownership.hasOtherClient(first);
}

/** Callers: CaseBalanceService.{credit (doğrudan), adjust}. */
export async function resolveWriteOwner(
  tx: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; caseBalanceId: string },
  clientId: unknown,
): Promise<WriteOwner | null> {
  return writeOwnerFrom(await loadCaseOwnership(tx, scope), clientId);
}

/**
 * Yazılacak hareketin sahibi. Seçim verildiyse dosyaya bağlı müvekkil olmalıdır; verilmediyse yalnız TEK müvekkilli dosyada o
 * müvekkildir. Dosyaya hiç müvekkil bağlı değilse null: satır bugünkü gibi yazılır ve sahibi belirsiz kalır.
 * Callers: resolveWriteOwner(), spendOwnerFrom().
 */
export function writeOwnerFrom(ownership: CaseOwnership | null, clientId: unknown): WriteOwner | null {
  if (clientId !== undefined && clientId !== null) return { clientId: requireLinkedClient(ownership, clientId), basis: 'SELECTED' };
  if (!ownership) return null;
  if (clientSelectionRequired(ownership)) {
    throw new BadRequestException({
      code: 'ADVANCE_CLIENT_REQUIRED',
      message: 'Bu dosyada birden çok müvekkil var; hareketin hangi müvekkile ait olduğunu seçin. Kayıt yapılmadı.',
    });
  }
  const [sole] = ownership.linkedClientIds;
  return sole === undefined ? null : { clientId: sole, basis: 'SOLE_CLIENT' };
}

/**
 * Giderin müvekkili. Gelen avanstan farklı olarak bağlı müvekkili olmayan dosyada yazılmaz: kimin parasının harcandığı söylenemez
 * (A4, talimat tercihi 26.12.2026). Callers: CaseBalanceService.{debit, postExpenseActual} (aynı çözüm yeterlilikte de kullanılır).
 */
export function spendOwnerFrom(ownership: CaseOwnership | null, clientId: unknown): WriteOwner {
  const owner = writeOwnerFrom(ownership, clientId);
  if (owner) return owner;
  throw new BadRequestException({
    code: 'ADVANCE_CLIENT_MISSING',
    message:
      'Bu dosyaya bağlı müvekkil bulunmuyor; masrafın hangi müvekkile ait olduğu belirlenemediği için kayıt yapılmadı. ' +
      'Masraf belgesini dosyanın evraklarında saklayın; dosyanın müvekkili belirlendikten sonra masrafı kaydedin.',
  });
}

/** Defter satırıyla aynı işlemde; Callers: CaseBalanceService (dört elle yazım yolu). */
export async function recordWriteOwner(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; balanceLedgerId: string; userId: string; owner: WriteOwner | null },
): Promise<void> {
  if (!input.owner) return;
  await tx.balanceLedgerOwner.create({
    data: { tenantId: input.tenantId, balanceLedgerId: input.balanceLedgerId, ...input.owner, createdById: input.userId },
  });
}

/**
 * Anahtar tekrarı aynı müvekkili mi anlatıyor? Yazım anındaki kayıtla karşılaştırılır; sonraki belgeli düzeltme tekrarı bozmaz.
 * Seçimsiz tekrar, seçimsiz yazılmış (tek müvekkil ya da eski) satırla eşleşir. Callers: CaseBalanceService (anahtarlı üç yazım).
 */
export async function replayOwnerMatches(tx: Prisma.TransactionClient, balanceLedgerId: string, clientId: unknown): Promise<boolean> {
  const written = await tx.balanceLedgerOwner.findFirst({
    where: { balanceLedgerId, version: 1, basis: { not: 'DOCUMENTED' } },
    select: { clientId: true, basis: true },
  });
  return clientId === undefined || clientId === null ? written?.basis !== 'SELECTED' : written?.clientId === clientId;
}

/** Mali yetki (PARTNER / MANAGER). Callers: assertAdvanceActor(), BalanceLedgerOwnerService.list (`canWrite`), ClientStatementReviewService. */
export async function isAdvanceActor(db: Prisma.TransactionClient, tenantId: string, userId: string): Promise<boolean> {
  if (!tenantId || !userId) return false;
  const actor = await db.user.findFirst({
    where: { id: userId, tenantId, isActive: true, role: { in: ['USER', 'ADMIN'] } },
    include: { lawyer: true, staffMember: true },
  });
  const profile = actor?.lawyer ?? actor?.staffMember;
  return !!actor && !!profile && profile.tenantId === tenantId && profile.isActive && isOfficeAdminCapacity(capacityFromUser(actor));
}

/** Avans yazımının mevcut yetkisi. Callers: CaseBalanceService, BalanceLedgerOwnerService.assign. */
export async function assertAdvanceActor(db: Prisma.TransactionClient, tenantId: string, userId: string): Promise<void> {
  if (!(await isAdvanceActor(db, tenantId, userId))) {
    throw new ForbiddenException({ code: 'ADVANCE_WRITE_FORBIDDEN', message: 'Masraf avansı yazımı için PARTNER/MANAGER yetkisi gerekir.' });
  }
}
