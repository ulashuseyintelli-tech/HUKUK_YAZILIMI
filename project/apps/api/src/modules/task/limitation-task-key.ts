/** Zamanaşımı uyarısı görevinin kimliği (soru 30). Bu dosya kullanım profilini (`f03-boundary`) yüklemez; masraf modülü de okur. */
export const LIMITATION_WARNING_TASK_SOURCE = "LIMITATION_WARNING";
export const LIMITATION_TASK_PREFIX = `${LIMITATION_WARNING_TASK_SOURCE}:`;

export const limitationTaskKey = (warningId: string): string => `${LIMITATION_TASK_PREFIX}${warningId}`;

/** Görev bir zamanaşımı uyarısının göreviyse uyarının kimliği, değilse null. */
export const limitationWarningIdOf = (task: { dedupeKey?: string | null }): string | null =>
  task.dedupeKey?.startsWith(LIMITATION_TASK_PREFIX) ? task.dedupeKey.slice(LIMITATION_TASK_PREFIX.length) : null;
