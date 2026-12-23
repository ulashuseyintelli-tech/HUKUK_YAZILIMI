import { AUTOMATION_IDEMPOTENCY_KEY_PREFIX } from './user-expense-idempotency';

/**
 * Otomatik aşama masraf seti — aşama geçişine bağlı istek anahtarı ve okuma anı görünürlüğü (F06 R03 PR-2).
 *
 * Kimlik: aşama değişikliğiyle AYNI transaction'da yazılan `CaseLifecycle` satırı. Satır, hangi aşama masraf setinin
 * beklendiğini `metadata.automationExpenseSet` içinde taşır; setin istek anahtarı bu satırdan türetilir (olay yolunda olayın
 * kendi anahtarı satıra yazılır). Zaman penceresi ya da benzerlik eşlemesi YOKTUR: işaret taşımayan (bu değişiklikten önceki)
 * satırlar "set eksik" sayılmaz.
 */

/** `CaseLifecycle.metadata` alt anahtarı. */
export const AUTOMATION_EXPENSE_SET_METADATA_KEY = 'automationExpenseSet' as const;

export const AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE = 'AUTOMATIC_EXPENSE_SET_UNEXPECTED_FAILURE';
export const AUTOMATION_TRANSITION_NOT_FOUND = 'AUTOMATION_TRANSITION_NOT_FOUND';
export const AUTOMATION_TRANSITION_KEY_EXCLUSIVE = 'AUTOMATION_TRANSITION_KEY_EXCLUSIVE';

export interface AutomationExpenseSetMarker {
  readonly stageCode: string;
  readonly idempotencyKey: string;
}

/** Olaysız aşama geçişinin masraf seti anahtarı: geçiş satırının kimliğine bağlı, aynı geçiş için sabit. */
export function stageTransitionIdempotencyKey(lifecycleId: string): string {
  return `${AUTOMATION_IDEMPOTENCY_KEY_PREFIX}STAGE_TRANSITION:${lifecycleId}`;
}

/**
 * Geçiş satırına yazılacak işaret. `idempotencyKey` yalnız olay yolunda verilir (anahtar olaydan gelir ve satır yazılmadan
 * önce bellidir); olaysız yolda anahtar satır kimliğinden türetildiği için satıra yazılmaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - WorkflowEngine.updateCaseStage()
 * - WorkflowEngine.applyStageChangeInTx()
 * </remarks>
 */
export function automationExpenseSetMetadata(stageCode: string, idempotencyKey?: string): Record<string, unknown> {
  return { [AUTOMATION_EXPENSE_SET_METADATA_KEY]: { stageCode, ...(idempotencyKey ? { idempotencyKey } : {}) } };
}

/**
 * Geçiş satırının beklediği masraf seti (aşama kodu + istek anahtarı); satır işaret taşımıyorsa null.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ExpenseRequestService.getAutomaticExpenseSetStatus()
 * - ExpenseRequestService.createStageExpenseSetForTransition()
 * </remarks>
 */
export function readAutomationExpenseSetMarker(lifecycle: { id: string; metadata: unknown }): AutomationExpenseSetMarker | null {
  const metadata = lifecycle.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const marker = (metadata as Record<string, unknown>)[AUTOMATION_EXPENSE_SET_METADATA_KEY];
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  const { stageCode, idempotencyKey } = marker as Record<string, unknown>;
  if (typeof stageCode !== 'string' || !stageCode) return null;
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.startsWith(AUTOMATION_IDEMPOTENCY_KEY_PREFIX))) {
    return null;
  }
  return { stageCode, idempotencyKey: (idempotencyKey as string | undefined) ?? stageTransitionIdempotencyKey(lifecycle.id) };
}

export interface AutomaticExpenseSetGap {
  /** 'OPENING' ya da aşama geçişi. */
  kind: 'OPENING' | 'STAGE_TRANSITION';
  stageCode: string;
  stageName: string;
  /** Yalnız aşama geçişinde: `CaseLifecycle.id`. */
  transitionId?: string;
  occurredAt?: Date;
  reasonCode: string;
  message: string;
  /** Kullanıcı bu ekrandan oluşturabilir mi? (alacaklı yoksa ya da matrah dövizliyse hayır) */
  creatable: boolean;
}

export interface AutomaticExpenseSetStatus {
  caseId: string;
  target: { available: boolean; selectionRequired: boolean; candidates: Array<{ clientId: string; name: string }> };
  /** Yalnız kapalı / arşivdeki dosyada: set gerekçesiz oluşturulamaz (FINAL R03 K-EK-07); metin sunucudandır. */
  closedCase?: { message: string };
  gaps: AutomaticExpenseSetGap[];
}
