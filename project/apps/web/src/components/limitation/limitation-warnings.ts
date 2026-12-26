import { api } from "@/lib/api";

/** Uyarının sunucudaki izi; aynı tarih ve tür için tek kimlik kullanılır, kalemle birlikte taslakta taşınır (R06 / S30). */
export interface LimitationWarningRef {
  id: string;
  key: string;
}

export interface LimitationWarningState {
  recorded: boolean;
  canMarkSeen: boolean;
  seen: boolean;
}

export const newLimitationWarningId = (): string => crypto.randomUUID();

export async function createLimitationWarning(
  warningId: string, input: { caseType: string; startDate: string; instrumentType?: string },
): Promise<LimitationWarningState> {
  return (await api.post<LimitationWarningState>("/limitation-engine/warnings", { warningId, ...input })).data;
}

export async function recordLimitationWarning(warningId: string, event: "SHOWN" | "SEEN", caseId?: string): Promise<void> {
  await api.post(`/limitation-engine/warnings/${warningId}/events`, { event, ...(caseId ? { caseId } : {}) });
}

/** Açılan dosyaya bağlanacak uyarılar: dosyaya giren kalemlerin taşıdığı kimlikler. */
export function limitationWarningIdsOf(items: readonly unknown[]): string[] {
  const ids = items.map((item) => (item as { limitationWarning?: LimitationWarningRef } | null)?.limitationWarning?.id).filter((id): id is string => !!id);
  return [...new Set(ids)];
}

export const LIMITATION_LINK_FAILED =
  "Dosya oluşturuldu; ancak zamanaşımı uyarısı dosyaya kaydedilemedi ve takip görevi açılmadı. Uyarıyı ayrıca takip edin.";

/** Dosya oluştuktan sonra çağrılır; hata dosyanın açılmasını geri almaz, kullanıcıya söylenecek metni döndürür. */
export async function linkLimitationWarnings(caseId: string, items: readonly unknown[]): Promise<string | null> {
  const warningIds = limitationWarningIdsOf(items);
  if (warningIds.length === 0) return null;
  try {
    await api.post(`/limitation-engine/cases/${caseId}/warnings`, { warningIds });
    return null;
  } catch {
    return LIMITATION_LINK_FAILED;
  }
}
