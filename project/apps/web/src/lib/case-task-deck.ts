import { z } from "zod/v3";

/**
 * F03-B2 (OFP-02; owner kararı K2-a, 25.11.2026) — dosyaya bağlı Task satırı → Operasyon Masası "Yapılacaklar" görevi.
 *
 * Dosya sayfasındaki iş listesi üç AYRI kaynaktan beslenir ve eylemleri birbirine karışmaz:
 *   - adres görevi            → `/address-tasks/*`
 *   - masraf talebinden türev → eylem yok (`taskType: "EXPENSE_REQUEST"`)
 *   - Task satırı (bu dosya)  → `/tasks/*` (`taskType: CASE_TASK_DECK_TYPE`)
 * Bu dönüştürücü saf işlevdir; sunucu durumu yalnız `TaskStatus` değerleridir (PENDING / IN_PROGRESS / COMPLETED / CANCELLED).
 */
export const CASE_TASK_DECK_TYPE = "TASK";

/** Dosya görevleri okunurken durum başına çekilen en çok sayfa (sayfa boyu 100). Aşılırsa liste kısaltılmış sayılır. */
export const CASE_TASK_MAX_PAGES = 5;
export const CASE_TASK_PAGE_SIZE = 100;
/** Dosyada "bekleyen iş" sayılan sunucu durumları. */
export const CASE_TASK_OPEN_STATUSES = ["PENDING", "IN_PROGRESS"] as const;

const caseTaskRow = z.object({
  id: z.string().min(1),
  title: z.string(),
  description: z.string().nullish(),
  status: z.string(),
  priority: z.string().nullish(),
  dueDate: z.string().datetime({ offset: true }).nullish(),
  createdById: z.string().nullish(),
  caseId: z.string().nullish(),
  scopeRestricted: z.boolean().optional(),
  assigneeId: z.string().nullish(),
  assigneeRestricted: z.boolean().optional(),
  assignee: z.object({ id: z.string(), name: z.string(), surname: z.string() }).nullish(),
  reviewRequired: z.boolean().nullish(),
  reviewStatus: z.string().nullish(),
});
export type CaseTaskRow = z.infer<typeof caseTaskRow>;

export interface CaseDeckTask {
  id: string;
  title: string;
  description?: string;
  source: "SISTEM" | "MANUEL";
  taskType: string;
  status: "BEKLIYOR" | "YAPILDI" | "IPTAL";
  dueDate?: string;
  priority: "HIGH" | "MEDIUM" | "LOW";
  /** Görevin KENDİ öncelik etiketi (Görevler ekranındaki adla aynı). Liste üç kademeli rozete indirger; etiket indirgenmez. */
  priorityLabel: string;
  assigneeLabel: string;
  canCancel: boolean;
  category: "SURE_BAGLI";
  /** Doluysa satırda tamamlama eylemi SUNULMAZ; bu metin gösterilir (F03-C: kontrolde bekleyen görev). */
  passiveText?: string;
  /** F03-C: görev "kontrol gerekli" işaretli (tamamlanınca kontrole gider). */
  reviewRequired?: boolean;
}

const DECK_STATUS: Record<string, CaseDeckTask["status"]> = {
  PENDING: "BEKLIYOR",
  IN_PROGRESS: "BEKLIYOR",
  COMPLETED: "YAPILDI",
  CANCELLED: "IPTAL",
};

/** Kontrolde bekleyen görev doğrudan tamamlanamaz. Gerekçeli iptal ayrı bir yetkidir. */
export const CASE_TASK_AWAITING_REVIEW_TEXT = "Kontrolde; karar Görevler ekranından verilir";
/** "Kontrol gerekli" görev dosyadan tamamlanınca gösterilen bilgi (Görevler ekranıyla aynı cümle). */
export const CASE_TASK_REVIEW_SUBMITTED_TEXT = "Görev kontrole gönderildi; onaylanınca tamamlanmış sayılır.";

const DECK_PRIORITY: Record<string, CaseDeckTask["priority"]> = {
  URGENT: "HIGH",
  HIGH: "HIGH",
  MEDIUM: "MEDIUM",
  LOW: "LOW",
};

/**
 * Kaynağın öncelik değerinin dosya ekranı karşılığı (üç kademe + kaynağın kendi adı). Tanınmayan değer için null döner:
 * çağıran kendi varsayılanını korur. Masraf talebinden türeyen görevlerde de kullanılır (gecikmiş talep `URGENT` → "Acil").
 */
export function deckPriorityOf(priority: unknown): Pick<CaseDeckTask, "priority" | "priorityLabel"> | null {
  const key = typeof priority === "string" ? priority : "";
  if (!Object.hasOwn(DECK_PRIORITY, key)) return null;
  return { priority: DECK_PRIORITY[key], priorityLabel: TASK_PRIORITY_LABEL[key] };
}

/** Görevler ekranındaki öncelik adları (tasks/page.tsx formu): dosyada "Yüksek" görev "Acil" diye görünmez. */
const TASK_PRIORITY_LABEL: Record<string, string> = {
  URGENT: "Acil",
  HIGH: "Yüksek",
  MEDIUM: "Orta",
  LOW: "Düşük",
};

/** Bilinmeyen durum "bekliyor" SAYILMAZ: satır listeye girmez (null). Ekran API'nin vermediği bir durumu uydurmaz. */
export function taskRowToDeckTask(row: CaseTaskRow, actor?: { id: string; role: string }): CaseDeckTask | null {
  if (!row || typeof row.id !== "string" || !row.id || !Object.hasOwn(DECK_STATUS, row.status)) return null;
  const status = DECK_STATUS[row.status];
  const assignee = row.assigneeRestricted ? null : row.assignee;
  const name = row.assigneeId && assignee?.id === row.assigneeId
    ? [assignee.name, assignee.surname].join(" ").trim() : "";
  return {
    id: row.id,
    assigneeLabel: !row.assigneeRestricted && row.assigneeId === null && !assignee
      ? "Atanmamış" : name || "Atanan bilgisi görüntülenemiyor",
    canCancel: status === "BEKLIYOR" && !!actor?.id
      && (actor.role === "ADMIN" || (actor.role === "USER" && row.createdById === actor.id)),
    title: row.scopeRestricted && row.title !== "Masraf takibi" ? "Kapsamı sınırlı görev" : row.title.trim() ? row.title : "Başlıksız görev",
    description: row.scopeRestricted ? undefined : row.description ?? undefined,
    // Kullanıcının açtığı görev `createdById` taşır; sistem üreticileri taşımaz.
    source: row.createdById ? "MANUEL" : "SISTEM",
    taskType: CASE_TASK_DECK_TYPE,
    status,
    dueDate: row.dueDate ?? undefined,
    priority: DECK_PRIORITY[String(row.priority ?? "")] ?? "MEDIUM",
    priorityLabel: TASK_PRIORITY_LABEL[String(row.priority ?? "")] ?? TASK_PRIORITY_LABEL.MEDIUM,
    category: "SURE_BAGLI",
    ...(row.status === "IN_PROGRESS" && row.reviewStatus === "AWAITING" ? { passiveText: CASE_TASK_AWAITING_REVIEW_TEXT } : {}),
    ...(row.reviewRequired ? { reviewRequired: true } : {}),
  };
}

const caseTaskList = z.object({
  data: z.array(caseTaskRow.extend({
    tenantId: z.string().min(1),
    case: z.object({ id: z.string() }),
  })).max(CASE_TASK_PAGE_SIZE),
  meta: z.object({
    page: z.number().int().positive(),
    limit: z.literal(CASE_TASK_PAGE_SIZE),
    total: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
  }),
});

/** GET /tasks için yalnız istenen kapsam ve sayfa kabul edilir. Geçersiz yanıt boş liste sayılmaz. */
export function taskRowsFromListResponse(
  res: unknown,
  scope: { tenantId: string; caseId: string; status: typeof CASE_TASK_OPEN_STATUSES[number]; page: number },
): { rows: CaseTaskRow[]; totalPages: number } | null {
  const parsed = caseTaskList.safeParse(res);
  if (!parsed.success) return null;
  const { data: rows, meta } = parsed.data;
  const remaining = meta.total - (meta.page - 1) * meta.limit;
  if (meta.page !== scope.page || meta.totalPages !== Math.ceil(meta.total / meta.limit)
    || rows.length !== Math.min(meta.limit, remaining) || (meta.page > 1 && !rows.length)) return null;
  if (new Set(rows.map(row => row.id)).size !== rows.length) return null;
  if (rows.some(row => row.tenantId !== scope.tenantId || row.caseId !== scope.caseId
    || row.case.id !== scope.caseId || row.status !== scope.status)) return null;
  return { rows, totalPages: meta.totalPages };
}
