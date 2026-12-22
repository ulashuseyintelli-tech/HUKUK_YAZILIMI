import { toActionErrorMessage, type ActionErrorContract } from "./action-error";
import type { ApiHttpError } from "./api-error";

export const TASK_LEAVE_QUESTION = "Bu kişi izinli. Yine de atamak istiyor musunuz?";

function leaveChallenge(error: unknown) {
  const body = (error as ApiHttpError | null)?.body as { code?: unknown; confirmation?: unknown } | undefined;
  return body?.code === "ON_LEAVE_CONFIRMATION_REQUIRED" ? body : undefined;
}

/** Yalnız manuel atamanın ilk 409 yanıtı için. Teyit formda veya oturumda saklanmaz. */
export function taskLeaveConfirmation(error: unknown, assigneeId?: string): string | null {
  if (!assigneeId?.trim() || (error as ApiHttpError | null)?.status !== 409) return null;
  const confirmation = leaveChallenge(error)?.confirmation;
  return typeof confirmation === "string" && confirmation.trim() ? confirmation : null;
}

export function staleLeaveConfirmation(error: unknown): boolean {
  const response = error as ApiHttpError | null;
  return response?.status === 409 && (response.body as { code?: unknown } | null)?.code === "ON_LEAVE_CONFIRMATION_STALE";
}

export function taskSaveErrorMessage(error: unknown, fallback: string): string {
  if (staleLeaveConfirmation(error)) return "Atama teyidi geçersiz. Atanan kişiyi yeniden seçin.";
  // Eksik veya yinelenen teyit yanıtının kişisel veri içerebilecek mesajını gösterme.
  return leaveChallenge(error) ? "Atama onayı doğrulanamadı." : toActionErrorMessage(error, fallback);
}

/** Liste ve Kanban yalnız durum gönderir. Kişiyi seçmeden izin teyidi verilemez. */
export function taskStatusErrorMessage(error: ActionErrorContract): string {
  return error.code === "ON_LEAVE_CONFIRMATION_REQUIRED"
    ? "Atamayı doğrulamak için görev listesinden görevi düzenleyin."
    : error.message;
}
