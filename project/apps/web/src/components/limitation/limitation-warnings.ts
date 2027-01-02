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

const WARNING_NOT_FOUND = "Zamanaşımı uyarısı bulunamadı";

/** Sunucu listede kullanıcının olmayan bir uyarı buldu: hiçbir kayıt yazılmadı, yeniden istemek çift kayıt doğurmaz. */
const refusedByForeignWarning = (error: unknown): boolean => {
  const { status, message } = (error ?? {}) as { status?: number; message?: string };
  return status === 404 && message === WARNING_NOT_FOUND;
};

/**
 * Dosya oluştuktan sonra çağrılır; hata dosyanın açılmasını geri almaz, kullanıcıya söylenecek metni döndürür. Denetlenmemiş
 * kalem "denetlenemedi" olarak dosyaya yazılır, takip görevi açılır.
 *
 * Sunucu, listede kullanıcının olmayan tek uyarı varsa hiçbirini bağlamaz (owner kararı 27.12.2026, soru 4, satır 87). Hangisinin
 * yabancı olduğu söylenmediği için bütün uyarılar yeni kimlikle yeniden hesaplatılır ve bir kez daha bağlanır; böylece öteki kalemlerin
 * takip görevi de açılır. Başka hatada kendiliğinden yeniden denenmez.
 */
export async function linkLimitationWarnings(caseId: string, items: readonly unknown[]): Promise<string | null> {
  const warningIds = limitationWarningIdsOf(items);
  const unchecked = items.map(uncheckedLimitationInput).filter((input): input is LimitationCheckInput => !!input);
  if (warningIds.length === 0 && unchecked.length === 0) return null;
  const send = (ids: string[], inputs: LimitationCheckInput[]) => api.post(`/limitation-engine/cases/${caseId}/warnings`, {
    warningIds: ids, ...(inputs.length ? { unchecked: inputs.map((input) => ({ warningId: newLimitationWarningId(), ...input })) } : {}),
  });
  const notes: string[] = [];
  try {
    try {
      await send(warningIds, unchecked);
    } catch (error) {
      if (warningIds.length === 0 || !refusedByForeignWarning(error)) return LIMITATION_LINK_FAILED;
      const renewed: string[] = [];
      for (const id of warningIds) {
        const input = limitationCheckInputOf(items.find((item) => (item as LimitationItem | null)?.limitationWarning?.id === id));
        if (!input) return LIMITATION_LINK_FAILED;
        const warningId = newLimitationWarningId();
        const recorded = await createLimitationWarning(warningId, input).then((state) => state.recorded, () => false);
        if (recorded) renewed.push(warningId);
        else unchecked.push(input);
      }
      await send(renewed, unchecked);
      if (renewed.length) notes.push('Zamanaşımı uyarıları dosyaya yeniden kaydedildi ve takip görevi açıldı; daha önce verdiğiniz "gördüm" yanıtını dosya sayfasında yeniden verin.');
    }
  } catch {
    return LIMITATION_LINK_FAILED;
  }
  if (unchecked.length) notes.push(`${unchecked.length} alacak kaleminin zamanaşımı denetlenemedi; bu kalemler dosyaya "denetlenemedi" olarak yazıldı ve takip görevi açıldı.`);
  return notes.length ? `Dosya oluşturuldu. ${notes.join(" ")}` : null;
}
