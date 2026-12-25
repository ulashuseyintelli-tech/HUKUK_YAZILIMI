import { INTERACTIVE_ONLY } from '../../common/interactive-only';

export interface CaseTaskEscalationStatus {
  /** Ayar açık VE bu süreçte zamanlayıcı çalışıyor. */
  enabled: boolean;
  /** Bu süreçte biten son turun anı. `null`: süreç başladığından beri biten tur yok, son çalışma bilinmiyor. */
  lastRunAt: string | null;
  lastRunFailed: boolean;
}

/** Süreç belleğindedir: yeniden başlayınca silinir, eski süreçten "çalışıyor" bilgisi taşınmaz. */
let lastRun: { at: string; failed: boolean } | null = null;

/** CASE_TASK_ESCALATION_ENABLED varsayılan kapalıdır; çalışırken okunur. Zamanlayıcısı kapalı kipte motor çalışmaz. */
export const isCaseTaskEscalationEnabled = (): boolean =>
  process.env.CASE_TASK_ESCALATION_ENABLED === 'true' && !INTERACTIVE_ONLY;

/** Çağrıldığı yer: CaseTaskEscalationService.scheduledRun(). */
export function recordCaseTaskEscalationRun(failed: boolean): void {
  lastRun = { at: new Date().toISOString(), failed };
}

/** Çağrıldığı yer: WorkManagementService.getWorkManagement() → yalnız yöneticiye (owner kararı 2-A). Salt okunur. */
export function caseTaskEscalationStatus(): CaseTaskEscalationStatus {
  return { enabled: isCaseTaskEscalationEnabled(), lastRunAt: lastRun?.at ?? null, lastRunFailed: lastRun?.failed ?? false };
}
