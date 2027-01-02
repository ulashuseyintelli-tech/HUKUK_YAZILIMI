import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { assertCaseInViewScope, CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_UNRESOLVED, caseViewWhereFor, isCaseViewScopeEnabled } from '../case/case-view-scope';
import { assertClientFinanceVisible, financeClientIds, isClientFinanceHidden } from '../work-scope-permission/client-finance-scope';

/**
 * F02-B dilim 2 (owner kararı 29–30.10.2026, geçiş G3 "önce masraf"): masraf talebi LİSTE ve İSTATİSTİK görünüm kapsamı.
 *
 * Etkinleştirme bayrağı — depodaki env-bayrak konvansiyonu (bkz. EXPENSE_REMAINING_GATE_ENABLED). Varsayılan KAPALI:
 * liste/istatistik bugünkü gibi büro genelidir. Owner kararı: "kapsam etkinleştirmesi ayrı yayın yetkisine bağlıdır;
 * geliştirme, test, PR/CI/merge mevcut yetkiyle sürsün" — bayrak bu ayrımı taşır; canlıda açılması ayrı yayın kararıdır
 * (önce büro geneli erişimi gerekenlere `office.expenses.view_all` izni ürün ekranından tanımlanır; ADMIN/PARTNER'a
 * otomatik toplu grant YOK).
 */
export const EXPENSE_VIEW_SCOPE_FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';

/** F02-B-1 (#3047) anahtarı — WorkScopePermissionService.resolve() ile çözülür (DENY > ALLOW > NONE). */
export const EXPENSE_VIEW_ALL_KEY = 'office.expenses.view_all' as const;

export type ExpenseViewResolution = 'ALLOW' | 'DENY' | 'NONE';

export function isExpenseViewScopeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[EXPENSE_VIEW_SCOPE_FLAG]?.toLowerCase() === 'true';
}

/**
 * Varsayılan kapsam (view_all ALLOW yokken): aktörün OLUŞTURDUĞU ya da ONAYLADIĞI talepler ∪ aktörün CaseLawyer ya da
 * CaseStaff(canView) olduğu dosyaların talepleri (K16 "dosya bağı" türetimiyle aynı: aktif kart + aktif hesap, aynı büro).
 * Masraf talebi her zaman dosyaya bağlıdır (ExpenseRequest.caseId zorunlu) → "dosyasız kayıt" kuralı burada uygulanmaz.
 * Rol (ADMIN/PARTNER), rütbe, ReportingLine ve müvekkil ilişkisi kapsam ÜRETMEZ. Kapsam yalnız DARALTIR; büro (tenant)
 * sınırı çağıranın `where.tenantId`'siyle ayrıca korunur.
 */
export function expenseViewScopeWhere(tenantId: string, actorUserId: string): Prisma.ExpenseRequestWhereInput {
  return {
    OR: [{ createdById: actorUserId }, { approvedById: actorUserId }, { case: expenseCaseLinkWhere(tenantId, actorUserId) }],
  };
}

/**
 * Varsayılan kapsamın DOSYA BAĞI dalı (yukarıdaki kuralın bir parçası; yeni kural değildir): aktörün CaseLawyer ya da
 * CaseStaff(canView) olduğu dosyalar. Bu dalda aktör dosyanın BÜTÜN masraf taleplerini görür.
 * F02 P3 tarama S2 (owner kararı 09.11.2026): dosyanın masraf ÖZETİ / kapı durumu gibi dosyanın bütün taleplerinden üretilen
 * okumalar bu dalı (ya da büro geneli izni) ister — aktörün yalnız kendi oluşturduğu / onayladığı talepleri görmesi dosyanın
 * bütününü görmesi demek değildir; eksik taleplerle özet üretilmez.
 */
export function expenseCaseLinkWhere(tenantId: string, actorUserId: string): Prisma.CaseWhereInput {
  const activeAccount = { id: actorUserId, tenantId, isActive: true };
  return {
    tenantId,
    OR: [
      { lawyers: { some: { lawyer: { tenantId, isActive: true, user: activeAccount } } } },
      { staff: { some: { canView: true, staffMember: { tenantId, isActive: true, user: activeAccount } } } },
    ],
  };
}

/** `WorkScopePermissionService.resolve` sözleşmesinin burada kullanılan kısmı (modül bağımlılığı doğurmamak için yapısal tip). */
export interface ExpenseViewScopeResolver {
  resolve(db: unknown, tenantId: string, userId: string, permissionKey: string): Promise<ExpenseViewResolution>;
}
export const EXPENSE_VIEW_SCOPE_UNRESOLVED = { code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED', message: 'Masraf görünüm kapsamı çözümlenemedi' } as const;

/** Yalnız masraf görünüm bayrağının süzgeci. null = bayrak kapalı ya da büro geneli izin. Bayrak açık + aktör / çözücü yok → 403. */
export async function expenseFlagScopeWhere(
  db: Prisma.TransactionClient | undefined, resolver: ExpenseViewScopeResolver | undefined, tenantId: string, actorUserId: string | null | undefined,
): Promise<Prisma.ExpenseRequestWhereInput | null> {
  if (!isExpenseViewScopeEnabled()) return null;
  if (!tenantId || !actorUserId || !resolver) throw new ForbiddenException(EXPENSE_VIEW_SCOPE_UNRESOLVED);
  return expenseViewWhereFor(await resolver.resolve(db, tenantId, actorUserId, EXPENSE_VIEW_ALL_KEY), tenantId, actorUserId);
}

/**
 * Aktörün görebildiği masraf talepleri; bütün masraf okuma ve yazma yolları bu TEK süzgeci kullanır. İki kural birlikte aranır: masraf
 * görünüm kapsamı (kendi bayrağıyla) ve talebin müvekkilinin mali bilgisini görme izni (soru 17); ikincisi her zaman süzer. Masraf
 * bayrağı kapalı, dosya bayrağı açıksa yerini dosya görünüm kapsamı alır: görünmeyen dosyanın talebi hiçbir listede ve kendi kimliğiyle
 * okunmaz. Okumada büro geneli masraf izni (S2) iki durumda da yeterlidir; masrafa yazan yol dosya kapsamını ayrıca arar.
 * Callers: ExpenseRequestService.viewScopeWhere, CaseViewScopeService.expenseScopeWhere, actorExpenseScopeWhere (mahsup, iade),
 * ExpenseRequestService.reversalParentForActor (kendi işlemiyle).
 */
export async function resolveExpenseViewWhere(
  db: Prisma.TransactionClient | undefined, resolver: ExpenseViewScopeResolver | undefined, tenantId: string, actorUserId: string | null | undefined,
): Promise<Prisma.ExpenseRequestWhereInput | null> {
  const view = isExpenseViewScopeEnabled()
    ? await expenseFlagScopeWhere(db, resolver, tenantId, actorUserId)
    : await expenseOfVisibleCaseWhere(db, resolver, tenantId, actorUserId);
  const clientIds = await financeClientIds(db, tenantId, actorUserId);
  const finance: Prisma.ExpenseRequestWhereInput = { clientId: { in: clientIds } };
  return view ? { AND: [view, finance] } : finance;
}

/**
 * Talebin dosyası kişiye görünüyor mu (`caseViewScopeWhere`; yeni kural değildir). null = dosya bayrağı kapalı ya da kişide büro geneli
 * masraf ya da dosya izni var. Bayrak açık + aktör / çözücü yok → 403.
 * <remarks>Çağrıldığı yerler: resolveExpenseViewWhere</remarks>
 */
async function expenseOfVisibleCaseWhere(
  db: Prisma.TransactionClient | undefined, resolver: ExpenseViewScopeResolver | undefined, tenantId: string, actorUserId: string | null | undefined,
): Promise<Prisma.ExpenseRequestWhereInput | null> {
  if (!isCaseViewScopeEnabled()) return null;
  if (!tenantId || !actorUserId || !resolver) throw new ForbiddenException(CASE_VIEW_SCOPE_UNRESOLVED);
  if ((await resolver.resolve(db, tenantId, actorUserId, EXPENSE_VIEW_ALL_KEY)) === 'ALLOW') return null;
  const scope = caseViewWhereFor(await resolver.resolve(db, tenantId, actorUserId, CASE_VIEW_ALL_KEY), tenantId, actorUserId);
  return scope && { case: { tenantId, AND: [scope] } };
}

/**
 * F02 P3 tarama S2 (owner kararı 09.11.2026) — dosyanın BÜTÜN masraf taleplerinden üretilen okumaların kapısı (özet, ayrıntı,
 * üç görünüm, finans kalemleri, açılış durumu, masraf kapısı, engel nedenleri): aktör büro geneli izinli ya da dosyaya bağlı
 * (kapsamın dosya bağı dalı) olmalı. Yalnız kendi oluşturduğu / onayladığı talepleri gören aktör dosyanın bütününü görmez →
 * var olmayan dosyayla AYNI 404 (eksik taleplerle özet üretilmez). Bayrak kapalı → geçer (ek sorgu yok). Bayrak açık + aktör
 * ya da çözücü yok → 403 (fail-closed; liste kapsamıyla aynı gövde). Onaylama yetkisi büro geneli görüntüleme izni SAYILMAZ:
 * yalnız `office.expenses.view_all` ALLOW büro genelidir.
 * Dosyanın bilinirliği mali izinden ÖNCE aranır (`assertExpenseCaseKnown`).
 * Soru 17: dosyanın bütün müvekkillerinin mali bilgisi de görülebilmelidir; değilse 403 (dosyayı gören kişiye varlığı zaten açıktır).
 */
export async function assertCaseExpensesVisible(
  db: Prisma.TransactionClient,
  resolver: ExpenseViewScopeResolver | undefined,
  tenantId: string,
  caseId: unknown,
  actorUserId: string | undefined,
): Promise<void> {
  if (await expenseFlagScopeWhere(db, resolver, tenantId, actorUserId)) {
    const linked =
      typeof caseId === 'string' && caseId
        ? await db.case.findFirst({ where: { id: caseId, AND: [expenseCaseLinkWhere(tenantId, actorUserId!)] }, select: { id: true } })
        : null;
    if (!linked) throw new NotFoundException('Takip bulunamadı');
  }
  await assertExpenseCaseKnown(db, resolver, tenantId, actorUserId, caseId);
  await assertClientFinanceVisible(db, tenantId, actorUserId, { cases: { id: typeof caseId === 'string' ? caseId : '' } });
}

/**
 * Dosya kimliğiyle sorulan masraf okumasının mali izinden ÖNCEKİ sorusu: kişi bu dosyayı biliyor mu? Bilmiyorsa dosya, olmayan dosyayla
 * aynı 404'ü alır. Dosya bayrağı kapalı → dosya büroya açıktır, geçer. Satır süzgeciyle (`resolveExpenseViewWhere`) aynı sonucu verir (S2):
 * dosyayı görmese de talebini okuyabilen ya da büro geneli masraf izni ile müvekkilin mali izni tam olan kişi bugünkü yanıtı alır.
 *
 * <remarks>Çağrıldığı yerler: assertCaseExpensesVisible, ExpenseRequestService.assertCaseFinanceVisible</remarks>
 */
export async function assertExpenseCaseKnown(
  db: Prisma.TransactionClient, resolver: ExpenseViewScopeResolver | undefined, tenantId: string, actorUserId: string | undefined, caseId: unknown,
): Promise<void> {
  if (isCaseViewScopeEnabled() && typeof caseId === 'string' && caseId) {
    const readable = await resolveExpenseViewWhere(db, resolver, tenantId, actorUserId);
    if (await db.expenseRequest.findFirst({ where: { tenantId, caseId, AND: [readable ?? {}] }, select: { id: true } })) return;
    if ((await resolver?.resolve(db, tenantId, actorUserId!, EXPENSE_VIEW_ALL_KEY)) === 'ALLOW' && (await db.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } }))
      && !(await isClientFinanceHidden(db, tenantId, actorUserId, { cases: { id: caseId } }))) return;
  }
  await assertCaseInViewScope(db, resolver, tenantId, actorUserId, caseId, 'Takip bulunamadı');
}

/** ALLOW (DENY yoksa) → büro geneli (kapsam YOK → null). DENY ya da NONE → varsayılan kapsam. */
export function expenseViewWhereFor(
  resolution: ExpenseViewResolution,
  tenantId: string,
  actorUserId: string,
): Prisma.ExpenseRequestWhereInput | null {
  return resolution === 'ALLOW' ? null : expenseViewScopeWhere(tenantId, actorUserId);
}
