import { randomUUID } from "node:crypto";

/**
 * Zamanlayıcının açtığı 89 ve dış dosya hatırlatmalarının kaynağı. Aynı dosyada iki borçlunun aynı adlı üçüncü kişisi ya da aynı numaralı dış
 * dosyası olabilir; görev başlığı ikisini ayırmaz. Kaynak görevin `dedupeKey` alanına yazılır; alan tekil olduğundan sona rastgele ek konur:
 * görev kapandıktan sonra iş sürüyorsa yenisi açılabilir.
 */
export const thirdPartyTaskSource = (thirdPartyId: string): string => `THIRD_PARTY_NOTICE:${thirdPartyId}:`;
export const externalCaseTaskSource = (externalCaseId: string): string => `EXTERNAL_CASE_FOLLOWUP:${externalCaseId}:`;
export const newTaskKey = (source: string): string => `${source}${randomUUID()}`;

const NOTICE_TITLE = "İhbarname Gönder - ";
export const noticeTaskTitle = (notice: string, thirdPartyName: string): string => `${notice} ${NOTICE_TITLE}${thirdPartyName}`;
/** Açıklamanın başı; kaynağı yazılmamış eski görevin borçlusu yalnız buradan bellidir. */
export const noticeTaskLead = (fileNumber: string, debtorName: string | null | undefined, thirdPartyName: string): string =>
  `${fileNumber} dosyasında ${debtorName || "borçlu"} için ${thirdPartyName}'a `;

/** Başlığı ve kaynağı zamanlayıcınınkine uyan 89 görevinin hazırlanacak ihbarnamesi; başka görevde null. Çağrıldığı yerler: noticeTaskNotesOf(). */
export function noticeTaskStage(task: { title: string; dedupeKey: string | null }): "89_2" | "89_3" | null {
  const stage = /^THIRD_PARTY_NOTICE:[^:]+:(89_[23]):/.exec(task.dedupeKey ?? "")?.[1] ?? /^(89\/[23]) İhbarname Gönder - /.exec(task.title)?.[1].replace("/", "_");
  return (stage as "89_2" | "89_3" | undefined) ?? null;
}

export interface NoticeParty { id: string; name: string; debtorName: string | null }

/**
 * Görev bu üçüncü kişinin 89 işi mi: kaynağı yazılıysa kaynağa, değilse ada bakılır. Adı başka bir üçüncü kişinin adının içinde geçiyorsa öteki
 * ad sayılmaz. Kimsenin adını taşımayan 89 görevi de bağlı sayılır.
 *
 * <remarks>Çağrıldığı yerler: warnTasksOfServiceDate(), noticeTaskNotesOf().</remarks>
 */
export function isTaskOfThirdParty(task: { title: string; description: string | null; dedupeKey: string | null }, party: NoticeParty, otherNames: readonly string[]): boolean {
  if (task.dedupeKey?.startsWith("THIRD_PARTY_NOTICE:")) return task.dedupeKey.startsWith(thirdPartyTaskSource(party.id));
  const at = task.title.indexOf(NOTICE_TITLE);
  if (task.title.startsWith("89/") && at > 0) {
    if (task.title.slice(at + NOTICE_TITLE.length) !== party.name) return false;
    return !otherNames.includes(party.name) || !task.description?.includes(" dosyasında ") || task.description.includes(` dosyasında ${party.debtorName} için `);
  }
  const longer = otherNames.filter((name) => name !== party.name && name.includes(party.name)).sort((a, b) => b.length - a.length);
  const rest = longer.reduce((title, name) => title.split(name).join(" "), task.title);
  return rest.includes(party.name) || (task.title.includes("89/") && !otherNames.some((name) => task.title.includes(name)));
}
