import type { Prisma, Task } from "@prisma/client";
import { limited } from "../../common/f03-boundary";
import { previousNoticeBlock } from "../debtor/garnishment-notice-period";
import { isTaskOfThirdParty, noticeTaskStage } from "./reminder-source";

/**
 * Zamanlayıcının açtığı "89/2 (89/3) İhbarname Gönder" görevi sonradan gereksiz kalabilir: üçüncü kişi süresinde cevap vermiştir ya da kaydı
 * silinmiştir. Not OKURKEN hesaplanır, yazılmaz: cevap silinir ya da düzeltilirse kendiliğinden kalkar. Görev kapatılmaz; kararı kişi verir.
 */
type Db = Pick<Prisma.TransactionClient, "thirdParty" | "task">;
type Row = Pick<Task, "id" | "status">;
const CLOSING = "Bu görev artık gerekmeyebilir; kontrol edip kapatın.";

/** <remarks>Çağrıldığı yerler: withNoticeTaskNotes().</remarks> */
async function noticeTaskNotesOf(db: Db, tenantId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  if (limited || !ids.length) return notes;
  // Kart kaynağı taşımaz (`dedupeKey` ekrana gitmez); görev satırı buradan okunur
  const tasks = (await db.task.findMany({
    where: { tenantId, id: { in: [...ids] }, caseId: { not: null } }, select: { id: true, title: true, description: true, dedupeKey: true, caseId: true },
  })).flatMap((task) => { const stage = noticeTaskStage(task); return stage ? [{ ...task, stage }] : []; });
  if (!tasks.length) return notes;
  const parties = await db.thirdParty.findMany({
    where: { tenantId, caseDebtor: { caseId: { in: [...new Set(tasks.map((task) => task.caseId!))] } } },
    select: {
      id: true, name: true, responseDate: true, ihbarname89_1_date: true, ihbarname89_1_served_on: true, ihbarname89_2_date: true, ihbarname89_2_served_on: true, ihbarname89_3_date: true,
      caseDebtor: { select: { caseId: true, debtor: { select: { name: true } } } },
    },
  });
  for (const task of tasks) {
    const inCase = parties.filter((party) => party.caseDebtor.caseId === task.caseId);
    const own = inCase.filter((party) => isTaskOfThirdParty(
      task, { id: party.id, name: party.name, debtorName: party.caseDebtor.debtor?.name ?? null }, inCase.filter(({ id }) => id !== party.id).map(({ name }) => name),
    ));
    // Kaynağı yazılmamış görev yalnız adla eşlenir: ad düzeltilmiş ya da elle yazılmış olabilir, kişinin silindiği söylenemez
    if (own.length === 0 && !task.dedupeKey?.startsWith("THIRD_PARTY_NOTICE:") && inCase.length > 0) {
      notes.set(task.id, `Görevde yazan üçüncü kişi adı (${task.title.slice(task.title.indexOf(" - ") + 3)}) bu dosyadaki kayıtların hiçbiriyle eşleşmiyor: ad sonradan düzeltilmiş ya da kayıt silinmiş olabilir. Görevi kapatmadan önce dosyanın üçüncü kişilerini kontrol edin.`);
      continue;
    }
    if (own.length === 0) {
      notes.set(task.id, `Görevin üçüncü kişisi (${task.title.slice(task.title.indexOf(" - ") + 3)}) bu dosyada artık kayıtlı değil. ${CLOSING}`);
      continue;
    }
    // Kaynağı yazılmamış eski görev birden çok kişiye uyuyorsa hiçbiri için hüküm verilmez
    const block = own.length === 1 ? previousNoticeBlock(own[0], task.stage) : null;
    if (block?.code === "IHBARNAMEYE_CEVAP_VAR") notes.set(task.id, `${block.message} ${CLOSING}`);
  }
  return notes;
}

/**
 * Açık görev kartlarına, 89 işi gereksiz kaldıysa nedenini ekler; kapsamı sınırlı karta yazılmaz.
 *
 * <remarks>Çağrıldığı yerler: TaskService.findAll, TaskService.findOneForActor.</remarks>
 */
export async function withNoticeTaskNotes<T extends Row & { title: string; scopeRestricted: boolean }>(db: Db, tenantId: string, cards: T[]): Promise<Array<T & { noticeTaskNote?: string }>> {
  const open = cards.filter((card) => !card.scopeRestricted && (card.status === "PENDING" || card.status === "IN_PROGRESS") && card.title.includes("89/"));
  const notes = await noticeTaskNotesOf(db, tenantId, open.map(({ id }) => id));
  return cards.map((card) => (notes.has(card.id) ? { ...card, noticeTaskNote: notes.get(card.id) } : card));
}
