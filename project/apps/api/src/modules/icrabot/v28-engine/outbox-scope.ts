import { isClientFinanceScopeEnabled } from '../../work-scope-permission/client-finance-scope';

/**
 * Outbox erişim kapsamı (OUTBOX-F1..F4 remediation).
 *
 * Outbox tablosu platform genelinde tek kuyruktur; satirlar `tenantId` tasir.
 * Bu tip, her okuma/dispatch cagrisinin kapsamini ACIKCA tasimasini zorunlu kilar:
 * TypeScript, cagiranin kapsam secmesini derleme zamaninda zorlar; unutulan
 * tenant filtresi artik "sessizce global" anlamina gelemez.
 *
 * - `tenant`  : yalniz o tenant'a ait satirlar. TUM HTTP yuzeyi bunu kullanir.
 * - `platform`: tenant filtresi yok. YALNIZ dahili sistem surecleri (cron) icindir;
 *               hicbir controller/HTTP yolu bu kapsami uretmez.
 */
export type OutboxScope =
  | {
      readonly kind: 'tenant';
      readonly tenantId: string;
      /**
       * K-EK-09: isteği yapan kullanıcının GÖREBİLDİĞİ dosyalar. Yalnız dosya görünüm kapsamı bayrağı açıkken ve kullanıcı
       * büro geneli izinli değilken taşınır (bkz. `case-visibility.ts`). Alan yoksa kapsam yalnız kiracıdır (bugünkü davranış).
       */
      readonly visibleCaseIds?: ReadonlySet<string>;
      /** Soru 61 (A): isteği yapan kişi. Yalnız HTTP kapsamında ve müvekkil mali izni kuralı açıkken taşınır (bkz. `recovery-scope.ts`). */
      readonly actorUserId?: string;
    }
  | { readonly kind: 'platform' };

/**
 * HTTP istegindeki dogrulanmis kullanicidan tenant kapsami uretir.
 *
 * Fail-closed: tenantId yoksa kapsam uretilmez, hata firlatilir. Cagiran
 * tarafindan saglanan body/query degeri ASLA authority olarak kullanilmaz;
 * tek kaynak JWT ile dogrulanmis `request.user.tenantId`'dir.
 *
 * /// <remarks>
 * /// Cagrildigi yerler:
 * /// - OutboxController.* -> tum /icrabot/v28/outbox uclari
 * /// - ActionsController.getAction() -> GET /icrabot/v28/actions/:actionId
 * /// </remarks>
 */
export function tenantScopeFromRequestUser(user: unknown): OutboxScope {
  const tenantId = (user as { tenantId?: unknown } | null | undefined)?.tenantId;
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error('outbox_scope_missing_tenant: request.user.tenantId cozumlenemedi');
  }
  if (!isClientFinanceScopeEnabled()) return { kind: 'tenant', tenantId };
  const id = (user as { id?: unknown }).id;
  return { kind: 'tenant', tenantId, actorUserId: typeof id === 'string' ? id : '' }; // kişi bilinmiyorsa izni de yoktur (kapalı)
}

/** K-EK-09: kapsam görünür dosya kümesi taşıyorsa dosya bu kümede olmalıdır; taşımıyorsa dosya süzmesi yoktur. */
export function isCaseVisibleInScope(caseId: string | null | undefined, scope: OutboxScope): boolean {
  if (scope.kind !== 'tenant' || !scope.visibleCaseIds) return true;
  return typeof caseId === 'string' && scope.visibleCaseIds.has(caseId);
}

/**
 * Kapsami Prisma `where` fragmentine cevirir.
 * `platform` icin bos nesne doner (filtre yok) — bu bilincli ve tek yerdedir.
 * Dosya süzgeci `AND` altındadır: çağıranın kendi `caseId` / `OR` koşuluyla çakışıp ezilmez.
 */
export function outboxScopeWhere(scope: OutboxScope): Record<string, unknown> {
  if (scope.kind !== 'tenant') return {};
  return {
    tenantId: scope.tenantId,
    ...(scope.visibleCaseIds ? { AND: [{ caseId: { in: [...scope.visibleCaseIds] } }] } : {}),
  };
}

/**
 * Bir outbox satirinin verilen kapsam icinde gorunur olup olmadigini soyler.
 * Satirin kendi `tenantId`'si NULL ise tenant kapsaminda ASLA gorunmez (fail-closed).
 */
export function outboxRowInScope(
  row: { tenantId?: string | null; caseId?: string | null } | null | undefined,
  scope: OutboxScope,
): boolean {
  if (!row) return false;
  if (scope.kind === 'platform') return true;
  return typeof row.tenantId === 'string' && row.tenantId === scope.tenantId && isCaseVisibleInScope(row.caseId, scope);
}
