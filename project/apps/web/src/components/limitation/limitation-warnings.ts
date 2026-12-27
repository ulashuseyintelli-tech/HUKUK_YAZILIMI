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

/** Zamanaşımı denetiminin girdisi: alacak kaleminin türü ve tarihi. */
export interface LimitationCheckInput {
  caseType: string;
  startDate: string;
  instrumentType?: string;
}

/** Kalemin denetimle ilgili alanları; `limitationCheckedKey` sonuç alınan son girdidir. */
interface LimitationItem {
  kalemTuru?: string;
  vadeTarihi?: string;
  limitationWarning?: LimitationWarningRef;
  limitationCheckedKey?: string;
}

const CHECK_KINDS: Record<string, Omit<LimitationCheckInput, "startDate">> = {
  CEK: { caseType: "KAMBIYO", instrumentType: "CEK" },
  SENET: { caseType: "KAMBIYO", instrumentType: "BONO" },
  ILAM: { caseType: "ILAMLI" },
  KIRA: { caseType: "KIRA" },
  ASIL_ALACAK: { caseType: "GENEL" },
  NAFAKA: { caseType: "NAFAKA" },
  NAFAKA_BIRIKIMIS: { caseType: "NAFAKA" },
  NAFAKA_ISLEYECEK: { caseType: "NAFAKA" },
};

/** Tarihi olmayan kalem denetlenmez (null). */
export function limitationCheckInputOf(item: unknown): LimitationCheckInput | null {
  const { kalemTuru = "", vadeTarihi } = (item ?? {}) as LimitationItem;
  const startDate = String(vadeTarihi ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return null;
  return { ...(CHECK_KINDS[kalemTuru] ?? { caseType: "ILAMSIZ" }), startDate };
}

export const limitationKeyOf = ({ caseType, instrumentType, startDate }: LimitationCheckInput): string => [caseType, instrumentType ?? "", startDate].join("|");

/** Bugünkü tür ve tarihi için denetim sonucu alınmamış kalemin girdisi; sonuç alınmışsa null. */
export function uncheckedLimitationInput(item: unknown): LimitationCheckInput | null {
  const input = limitationCheckInputOf(item);
  if (!input) return null;
  const { limitationWarning, limitationCheckedKey } = item as LimitationItem;
  return [limitationWarning?.key, limitationCheckedKey].includes(limitationKeyOf(input)) ? null : input;
}

/** Açılan dosyaya bağlanacak uyarılar: dosyaya giren kalemlerin bugünkü tür ve tarihi için taşıdığı kimlikler. */
export function limitationWarningIdsOf(items: readonly unknown[]): string[] {
  const ids = items.filter((item) => !uncheckedLimitationInput(item))
    .map((item) => (item as LimitationItem | null)?.limitationWarning?.id).filter((id): id is string => !!id);
  return [...new Set(ids)];
}

export const LIMITATION_LINK_FAILED =
  "Dosya oluşturuldu; ancak zamanaşımı uyarısı dosyaya kaydedilemedi ve takip görevi açılmadı. Uyarıyı ayrıca takip edin.";

/**
 * Dosya oluştuktan sonra çağrılır; hata dosyanın açılmasını geri almaz, kullanıcıya söylenecek metni döndürür. Denetlenmemiş
 * kalem ve sunucunun bulamadığı uyarının kalemi "denetlenemedi" olarak dosyaya yazılır, takip görevi açılır.
 */
export async function linkLimitationWarnings(caseId: string, items: readonly unknown[]): Promise<string | null> {
  const warningIds = limitationWarningIdsOf(items);
  const send = async (ids: string[], inputs: LimitationCheckInput[]) => {
    const unchecked = inputs.map((input) => ({ warningId: newLimitationWarningId(), ...input }));
    return (await api.post<{ missing?: string[] }>(`/limitation-engine/cases/${caseId}/warnings`, { warningIds: ids, ...(unchecked.length ? { unchecked } : {}) })).data?.missing ?? [];
  };
  const unchecked = items.map(uncheckedLimitationInput).filter((input): input is LimitationCheckInput => !!input);
  if (warningIds.length === 0 && unchecked.length === 0) return null;
  try {
    const missing = await send(warningIds, unchecked);
    const lost = items.filter((item) => missing.includes((item as LimitationItem | null)?.limitationWarning?.id ?? ""))
      .map(limitationCheckInputOf).filter((input): input is LimitationCheckInput => !!input);
    if (missing.length && (lost.length === 0 || (await send([], lost)).length)) return LIMITATION_LINK_FAILED;
    const count = unchecked.length + lost.length;
    return count ? `Dosya oluşturuldu. ${count} alacak kaleminin zamanaşımı denetlenemedi; bu kalemler dosyaya "denetlenemedi" olarak yazıldı ve takip görevi açıldı.` : null;
  } catch {
    return LIMITATION_LINK_FAILED;
  }
}
