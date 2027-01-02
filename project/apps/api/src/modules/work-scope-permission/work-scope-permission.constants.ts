import type { CLIENT_FINANCE_KEY_PREFIX } from './client-finance-scope';
import type { SECOND_FINANCE_APPROVER_KEY } from './second-finance-approver';

/**
 * F02-B-1 (owner kararı 2026-10-29/30; OK-34 / OD-08 B / OD-10 B) — görev ve masraf listelerinde "büro geneli görünüm"
 * izninin TAŞIYICISI: mevcut `PermissionGrant` (GLOBAL kapsam, ALLOW/DENY etkisi, geçerlilik penceresi, denetim izi).
 *
 * Owner hükümleri:
 *  - AYRI iki anahtar (masraf mali veri + müvekkil iletişimi taşır).
 *  - Grant verme / geri alma: yalnız GÜNCEL DB rolü ADMIN olan aktör, tx içinde (bildirim geçmişi izni emsali); ürün yolu şart.
 *  - DENY > ALLOW > varsayılan (yok). Varsayılan görünüm = atanan/oluşturan ∪ dosya ilişkisi (CaseLawyer / CaseStaff canView);
 *    dosyasız kayıt = yalnız atanan/oluşturan (+ masrafta onaycı). ReportingLine erişim ÜRETMEZ.
 *  - Bu izinler MÜVEKKİL okuma ya da dosyaya bağlama yetkisi VERMEZ (K16 kapsamı ayrıdır).
 *  - Otomatik toplu grant YOK; canlı grant yazımı ve kapsam etkinleştirmesi ayrı yayın yetkisi (G3: önce masraf, sonra görev).
 *  - F02 P3-D1 (owner 07.11.2026): dosya liste + detay için AYRI üçüncü anahtar `office.cases.view_all`; varsayılan dosya
 *    görünümü = aktif Dosya Sorumlusu ∪ oluşturan ∪ CaseLawyer ∪ CaseStaff canView (case/case-view-scope.ts). DENY yalnız
 *    büro geneli genişlemeyi engeller; görev / masraf sözleşmesi değişmez.
 */
export const WORK_SCOPE_VIEW_ALL_KEYS = ['office.tasks.view_all', 'office.expenses.view_all', 'office.cases.view_all'] as const;
export type WorkScopeViewAllKey = (typeof WORK_SCOPE_VIEW_ALL_KEYS)[number];

/**
 * Owner kararı 27.12.2026, soru 5 (B) — dosyaya bağlı görev AÇMA izni. Aynı taşıyıcı ve aynı kişi kartı; görünüm izni DEĞİLDİR
 * (hiçbir listeyi genişletmez). Varsayılanı "yok"tur: yönetici dahil kimse kendiliğinden sahip olmaz. Kural: `case-task-create.ts`.
 */
export const CASE_TASK_CREATE_KEY = 'office.case_tasks.create' as const;

/** Kişi kartından yönetilen bütün izinler; hesap kapatma / yeniden açma incelemesi de bu listeyi kullanır. */
export const WORK_SCOPE_KEYS = [...WORK_SCOPE_VIEW_ALL_KEYS, CASE_TASK_CREATE_KEY] as const;
export type WorkScopeKey = (typeof WORK_SCOPE_KEYS)[number];

/**
 * Owner kararı 27.12.2026, soru 17 (B) — müvekkil bazında mali görme izni aynı kişi kartından verilir ve geri alınır; anahtarı müvekkil
 * kimliğini taşır (`client-finance-scope.ts`). `WORK_SCOPE_KEYS`'te YOKTUR: hesap kapatılınca ya da yeniden açılınca incelenmeden
 * sürmez, `expireUnreviewedStaffAllowsInTx` onu sona erdirir ve yeniden verilmesi gerekir.
 * Soru 51 (B): mali izni ve ikinci mali yetkiliyi yalnız mali yetki sahibi yazar; onun kendi hakkı (CLIENT_FINANCE_MANAGE_KEY)
 * bu listede bilerek YOKTUR, hiçbir uçtan verilemez (`second-finance-approver.ts`).
 */
export type ManagedPermissionKey = WorkScopeKey | `${typeof CLIENT_FINANCE_KEY_PREFIX}${string}` | typeof SECOND_FINANCE_APPROVER_KEY;

export const WORK_SCOPE_PERSON_TYPES = ['lawyer', 'staff'] as const;
export type WorkScopePersonType = (typeof WORK_SCOPE_PERSON_TYPES)[number];

export const WORK_SCOPE_EFFECTS = ['ALLOW', 'DENY'] as const;
export type WorkScopeEffect = (typeof WORK_SCOPE_EFFECTS)[number];

/** Çözümleme sonucu: DENY (açık ret) > ALLOW (büro geneli) > NONE (varsayılan kapsam). */
export type WorkScopeResolution = WorkScopeEffect | 'NONE';

export function isWorkScopeViewAllKey(value: unknown): value is WorkScopeViewAllKey {
  return typeof value === 'string' && (WORK_SCOPE_VIEW_ALL_KEYS as readonly string[]).includes(value);
}

export function isWorkScopeKey(value: unknown): value is WorkScopeKey {
  return typeof value === 'string' && (WORK_SCOPE_KEYS as readonly string[]).includes(value);
}
