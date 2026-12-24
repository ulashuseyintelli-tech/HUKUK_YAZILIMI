import type { Prisma, ServiceHistory, ServiceStatus } from "@prisma/client";

/** Tebligat sonucunun yazdığı ServiceHistory satırının notu. */
export const TEBLIGAT_SYNC_NOTE = "Tebligat sonucu senkronu (D5-b-1)";
/** Aynı tebligata sonradan girilen sonucun, önceki TK 21/2 kaydını geri aldığını yazan satırın notu. */
export const TK212_WITHDRAWAL_NOTE = "TK 21/2 kaydı geri alındı: muhtar sonucunun yazdığı tebliğ durumu artık geçerli değil";

type Db = Pick<Prisma.TransactionClient, "serviceHistory" | "serviceOccurrence">;
/** `tebligatId`: satırı yazan posta sonucunun tebligatı (bulunamıyorsa boş). `inForce`: satır borçlunun durumunu hâlâ belirleyebilir. */
export type ServiceStatusRow = ServiceHistory & { tebligatId?: string; inForce: boolean };
export type ServiceState = { status: ServiceStatus; deliveredAt: Date | null };

/**
 * Dosya borçlularının tebliğ geçmişi, eskiden yeniye. Bir tebligatın yalnız son sonucu geçerlidir: sonradan yeniden girilen ya da TK 21/2
 * kararı yüzünden incelemeye düşen sonucun eski satırı geçmişte kalır, ama durum belirlemez.
 *
 * Satır tebligatı taşımaz. Her posta sonucu aynı işlemde önce satırını, sonra olgu kaydını yazar ve dosya borçlusunun satır kilidini tuttuğu
 * için sonuçlar sıralıdır: olgu kaydının satırı, ondan önce yazılmış son boş satırdır. Olgusu olmayan satır (elle, UETS / KEP, eski) olduğu
 * gibi geçerli sayılır.
 */
export async function loadServiceStatusHistory(db: Db, tenantId: string, caseDebtorIds: string[]): Promise<ServiceStatusRow[]> {
  const rows: ServiceStatusRow[] = (
    await db.serviceHistory.findMany({
      where: { caseDebtorId: { in: caseDebtorIds }, caseDebtor: { case: { tenantId } } },
      orderBy: { createdAt: "desc" },
    })
  ).map((row) => ({ ...row, inForce: row.note !== TK212_WITHDRAWAL_NOTE }));
  const occurrences = await db.serviceOccurrence.findMany({
    where: { tenantId, caseDebtorId: { in: caseDebtorIds }, occurrenceType: "POSTAL_DELIVERY_RESULT" },
    orderBy: { recordedAt: "desc" },
  });

  const unmatched = rows.filter((row) => row.note === TEBLIGAT_SYNC_NOTE && row.channel === "NORMAL");
  const seen = new Set<string>();
  for (const { sourceTebligatId, sourceCode, serviceRegimeCode, caseDebtorId, recordedAt } of occurrences) {
    const isLatest = !seen.has(sourceTebligatId);
    seen.add(sourceTebligatId);
    if (sourceCode === "MUHTARLIGA_BIRAKILDI" && !serviceRegimeCode) continue; // incelemeye düştü, durum yazmadı
    const index = unmatched.findIndex((row) => row.caseDebtorId === caseDebtorId && row.createdAt <= recordedAt);
    if (index < 0) continue;
    const [row] = unmatched.splice(index, 1);
    row.tebligatId = sourceTebligatId;
    row.inForce = isLatest;
  }
  return rows.reverse();
}

/** Tek dosya borçlusunun verilen satırlara göre durumu. Satırı yazılmamış durum değişikliği sonraki satırın `fromStatus` alanından okunur. */
export function serviceStateFrom(rows: ServiceStatusRow[], applies: (row: ServiceStatusRow) => boolean): ServiceState {
  const state: ServiceState = { status: "NOT_STARTED", deliveredAt: null };
  let previous: ServiceStatus = "NOT_STARTED";
  for (const row of rows) {
    if (row.fromStatus && row.fromStatus !== previous) state.status = row.fromStatus;
    previous = row.toStatus;
    if (!applies(row)) continue;
    state.status = row.toStatus;
    if (["DELIVERED", "MUHTAR", "ANNOUNCEMENT"].includes(row.toStatus)) state.deliveredAt = row.actionDate;
    if (row.toStatus === "READY") state.deliveredAt = null; // yeni deneme tarihleri sıfırlar
  }
  return state;
}

/** Adres denemelerinden geçerli olanlar. Geçmiş yalnız tebligat sonucunun yazdığı satır varsa okunur. */
export async function attemptsInForce<T extends Pick<ServiceHistory, "id" | "caseDebtorId" | "note">>(db: Db, tenantId: string, rows: T[]): Promise<T[]> {
  const caseDebtorIds = new Set(rows.filter((row) => row.note === TEBLIGAT_SYNC_NOTE).map((row) => row.caseDebtorId));
  if (!caseDebtorIds.size) return rows;
  const history = await loadServiceStatusHistory(db, tenantId, [...caseDebtorIds]);
  const outdated = new Set(history.filter((row) => !row.inForce).map((row) => row.id));
  return rows.filter((row) => !outdated.has(row.id));
}
