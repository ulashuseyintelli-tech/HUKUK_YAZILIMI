/**
 * K-EK-09 (seçenek 3) + FINAL R03 §3 — dosya kimliği TAŞIMAYAN v28 uçlarının kullanıcı kapsamı.
 *
 * Kiracı kapsamına, isteği yapan kullanıcının görebildiği dosyaların kümesini ekler; servisler bu kümeyi `outbox-scope.ts` ve
 * `case-scope.ts` üzerinden uygular. Kural burada TANIMLANMAZ (CaseViewScopeService). Bayrak kapalıysa ek sorgu yapılmaz ve
 * kapsam bugünkü gibi yalnız kiracıdır; büro geneli izinli kullanıcıda da küme taşınmaz. Bayrak açık + servis yok → 403.
 * Platform süreçleri (cron) bu yoldan geçmez.
 */
import { CaseViewScopeService, requireCaseViewScope } from '../../case/case-view-scope.service';
import { OutboxScope, tenantScopeFromRequestUser } from './outbox-scope';

/** `candidates`: yanıtta ya da işlemde geçebilecek dosya kimlikleri (kiracı kapsamıyla okunur; yalnız bayrak açıkken çağrılır). */
export async function caseVisibility(
  caseViewScope: CaseViewScopeService | undefined,
  user: unknown,
  candidates: (tenantScope: OutboxScope) => Promise<Array<string | null | undefined>>,
): Promise<OutboxScope> {
  const scope = tenantScopeFromRequestUser(user);
  const service = requireCaseViewScope(caseViewScope);
  if (!service || scope.kind !== 'tenant') return scope;
  const visibleCaseIds = await service.visibleCaseIds(scope.tenantId, (user as { id?: string }).id, await candidates(scope));
  return visibleCaseIds ? { ...scope, visibleCaseIds } : scope;
}
