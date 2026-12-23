import type { Prisma } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import type { PrismaService } from '../../prisma/prisma.service';

/**
 * K-EK-09: sahibi müvekkil olan ESKİ banka hesabı satırlarının süzgeci (yeni müvekkil hesabı ClientBankAccountService'tedir, H-13/A).
 * Satır müvekkilin adını ve IBAN'ını taşır; hareketleri de müvekkilindir → hesap yalnız `caseScope` içindeki bir dosyanın müvekkiline
 * aitse vardır. Sahibi yazılmamış satır hiçbir dosyaya bağlanamaz, yok sayılır. Büro hesapları etkilenmez.
 *
 * Yalnız dosya görünüm kapsamı açık ve aktör büro geneli izinli değilken çağrılır (`caseScope` = CaseViewScopeService.scopeWhere).
 */
export async function clientAccountFilter(
  prisma: PrismaService,
  tenantId: string,
  caseScope: Prisma.CaseWhereInput,
): Promise<Prisma.BankAccountWhereInput> {
  // Kısıtlı salt okuma profili sahip kimliğini okuyamaz → müvekkil hesabı hiç dönmez.
  if (limited) return { ownerType: { not: 'CLIENT' } };
  const owners = await prisma.bankAccount.findMany({
    where: { tenantId, ownerType: 'CLIENT', ownerId: { not: null } },
    select: { ownerId: true },
    distinct: ['ownerId'],
  });
  const visible = await prisma.caseClient.findMany({
    where: { clientId: { in: owners.map((row) => row.ownerId as string) }, case: { tenantId, AND: [caseScope] } },
    select: { clientId: true },
    distinct: ['clientId'],
  });
  return { OR: [{ ownerType: { not: 'CLIENT' } }, { ownerId: { in: visible.map((row) => row.clientId) } }] };
}
