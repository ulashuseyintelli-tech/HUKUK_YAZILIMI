import type { Prisma, ServiceHistory, ServiceStatus } from "@prisma/client";
import { isOneHeirNotice } from "../tebligat/recipient-decision";
import { isThirdPartyNotice } from "./tebligat-debtor-link";

/** Tebligat sonucunun yazdığı ServiceHistory satırının notu. */
export const TEBLIGAT_SYNC_NOTE = "Tebligat sonucu senkronu (D5-b-1)";
const WITHDRAWN = " kaydı geri alındı: ";
const NO_LONGER = " sonucunun yazdığı tebliğ durumu artık geçerli değil";
/** Aynı tebligata sonradan girilen sonucun, önceki muhtar (TK 21/1, 21/2, TK 20) ya da teslim kaydını geri aldığını yazan satırın notu. */
export const withdrawalNote = (regime = "TK 21/2") => `${regime}${WITHDRAWN}${regime.startsWith("TK ") ? "muhtar" : "teslim"}${NO_LONGER}`;
const isWithdrawalNote = (note: string | null) => !!note?.includes(WITHDRAWN) && note.endsWith(NO_LONGER);
const isSyncNote = (note: string | null) => !!note?.startsWith(TEBLIGAT_SYNC_NOTE);
/** Tarih düzeltmesinin yazdığı satırın notu (soru 71). */
export const correctionNote = (text: string) => `${TEBLIGAT_SYNC_NOTE} - ${text}`;
/** Düzeltmede karttaki günün kaldırıldığını söyleyen not (usulsüz tebliğ, beyan günü yok). */
export const DATE_REMOVED = "Tebliğ tarihi kaldırıldı";
/** Sonuç karta tebliğ günü olmadan yazıldı: gün evrakta çelişkili ya da belirsiz, avukat incelemesinde. */
export const DATE_UNKNOWN_NOTE = `${TEBLIGAT_SYNC_NOTE}; tebliğ günü belirlenemedi`;
const isDateRemoved = (note: string | null) => note === DATE_UNKNOWN_NOTE || !!note?.startsWith(correctionNote(DATE_REMOVED));
/** Karta dokunmayan tarih düzeltmesinin olgu kaydı; tebliğ geçmişinde satırı yoktur. */
export const CARD_KEPT = "DATE_CORRECTED_CARD_KEPT";
export const CARD_FOLLOWED = "DATE_CORRECTED";

/** 89 ihbarnamesinin olgu notu bu önekle başlar: muhatap üçüncü kişidir, sonuç borçlu kartına yazılmadı. */
export const THIRD_PARTY_NOTE = "Muhatap üçüncü kişi; borçlu kartına yazılmadı";
/** Evrakın sonucu borçlu kartını değiştirir mi: tek mirasçıya çıkan tereke evrakı (soru 26/A) ve üçüncü kişiye çıkan 89 ihbarnamesi değiştirmez. */
export const writesDebtorCard = (row: Parameters<typeof isOneHeirNotice>[0] & { tebligatType: string }) => !isOneHeirNotice(row) && !isThirdPartyNotice(row.tebligatType);

/** Borçluya tebliğ tarihi yazan durumlar. */
export const DELIVERY_STATUSES: readonly string[] = ["DELIVERED", "MUHTAR", "ANNOUNCEMENT"];

/**
 * Dosya borçlusunun satır kilidi ve kilit altındaki tebliğ durumu; satır yoksa boş. Durumu ya da geçmişini yazan her işlem (tebligat sonucu,
 * elle durum, yeni deneme, geri alma) durumu okumadan ÖNCE alır: geçmiş satırının `fromStatus` alanı bayat kalmaz.
 *
 * Sıra: tebligat satırı → dosya borçlusu → olgu kaydı ve olay. `NO KEY`: dosya borçlusuna bağlanan yeni kayıtların (tebligat, tahsilat)
 * yabancı anahtar denetimini bekletmez; `FOR UPDATE` bu kayıtlarla karşılıklı beklerdi.
 */
export async function lockServiceStatus(tx: Pick<Prisma.TransactionClient, "$queryRaw">, caseDebtorId: string): Promise<ServiceStatus | undefined> {
  const [row] = await tx.$queryRaw<{ serviceStatus: ServiceStatus | null }[]>`
    SELECT "serviceStatus"::text AS "serviceStatus" FROM "CaseDebtor" WHERE "id" = ${caseDebtorId} FOR NO KEY UPDATE`;
  return row && (row.serviceStatus ?? "NOT_STARTED");
}

/**
 * Geçmiş satırının bağlanacağı adres; silinmişse boş. Tebligat, silinen adresin kimliğini taşımaya devam eder; satır o kimlikle yazılamaz.
 * Kilit, satır yazılana kadar adresin silinmesini bekletir; satırın kendi yabancı anahtarı da aynı kilidi alır.
 */
export async function lockHistoryAddress(tx: Pick<Prisma.TransactionClient, "$queryRaw" | "debtorAddress">, addressId: string) {
  await tx.$queryRaw`SELECT "id" FROM "DebtorAddress" WHERE "id" = ${addressId} FOR KEY SHARE`;
  return tx.debtorAddress.findUnique({ where: { id: addressId }, select: { type: true, street: true, district: true, city: true } });
}

type Db = Pick<Prisma.TransactionClient, "serviceHistory" | "serviceOccurrence">;
/** `tebligatId`: satırı yazan posta sonucunun tebligatı (bulunamıyorsa boş). `inForce`: satır borçlunun durumunu hâlâ belirleyebilir. */
export type ServiceStatusRow = ServiceHistory & { tebligatId?: string; inForce: boolean };
/** `statusRow` / `dateRow`: durumu ve tebliğ tarihini yazan satır; satırı yoksa boş. */
export type ServiceState = { status: ServiceStatus; deliveredAt: Date | null; statusRow?: ServiceStatusRow; dateRow?: ServiceStatusRow };

/** Satırın hangi kayda ait olduğu belli mi: elle yazılmıştır ya da tebligatı bulunmuştur. Olgu kaydı olmayan tebligat satırı belirsizdir. */
export const isSourceKnown = (row: ServiceStatusRow | undefined): boolean => !!row && (!isSyncNote(row.note) || !!row.tebligatId);

/**
 * Dosya borçlularının tebliğ geçmişi, eskiden yeniye. Bir tebligatın yalnız son sonucu geçerlidir: sonradan yeniden girilen ya da TK 21/2
 * kararı yüzünden incelemeye düşen sonucun eski satırı geçmişte kalır, ama durum belirlemez.
 *
 * Satır tebligatı taşımaz. Her posta sonucu aynı işlemde önce satırını, sonra olgu kaydını yazar ve dosya borçlusunun satır kilidini tuttuğu
 * için sonuçlar sıralıdır: olgu kaydının satırı, ondan önce yazılmış son boş satırdır. Olgusu olmayan satır (elle, UETS / KEP, eski) olduğu
 * gibi geçerli sayılır. Tek mirasçıya çıkan evrakın hiçbir sonucu karta satır yazmaz (soru 26/A); olguları eşleştirmeye girmez, yoksa
 * terekenin başka evrakının satırını üstlenirdi. 89 ihbarnamesi de karta yazmaz; eskiden yazmış olanın satırı eşlenir, yoksa geri alınamazdı.
 */
export async function loadServiceStatusHistory(db: Db, tenantId: string, caseDebtorIds: string[]): Promise<ServiceStatusRow[]> {
  const rows: ServiceStatusRow[] = (
    await db.serviceHistory.findMany({
      where: { caseDebtorId: { in: caseDebtorIds }, caseDebtor: { case: { tenantId } } },
      orderBy: { createdAt: "desc" },
    })
  ).map((row) => ({ ...row, inForce: !isWithdrawalNote(row.note) }));
  const occurrences = await db.serviceOccurrence.findMany({
    where: { tenantId, caseDebtorId: { in: caseDebtorIds }, occurrenceType: "POSTAL_DELIVERY_RESULT" },
    orderBy: { recordedAt: "desc" },
    include: { sourceTebligat: { select: { metadata: true, tebligatType: true } } },
  });

  // Olgu kaydı olmayan elektronik / ilanen tebliğin düzeltilmiş satırı, kendinden önceki satırın yerine geçer (satırlar yeniden eskiye).
  rows.forEach((row, index) => {
    if (row.channel === "NORMAL" || !row.note?.startsWith(correctionNote(""))) return;
    const previous = rows.slice(index + 1).find((older) => older.caseDebtorId === row.caseDebtorId && older.channel === row.channel && isSyncNote(older.note));
    if (previous) previous.inForce = false;
  });
  const unmatched = rows.filter((row) => isSyncNote(row.note) && row.channel === "NORMAL");
  const seen = new Set<string>();
  for (const { sourceTebligatId, sourceCode, serviceRegimeCode, caseDebtorId, recordedAt, correctionReasonCode, sourceNote, sourceTebligat } of occurrences) {
    if (isOneHeirNotice(sourceTebligat)) continue;
    if (isThirdPartyNotice(sourceTebligat.tebligatType) && sourceNote?.startsWith(THIRD_PARTY_NOTE)) { // sonraki sonuç, eski satırı da geçersiz kılar
      seen.add(sourceTebligatId);
      continue;
    }
    if (correctionReasonCode === CARD_KEPT) continue; // karta yazılmadı, satırı yok; önceki satır geçerliliğini korur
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

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Satırın borçluya yazdığı tebliğ tarihi. Elle kayıtta tarih girilmemişse satır yalnız kayıt anını taşır; o an tebliğ tarihi değildir ve boş
 * döner. Girilen tarih gün başıdır (saatsiz), kayıt anıyla karışmaz.
 */
const deliveryDateOf = ({ toStatus, note, actionDate, createdAt }: ServiceStatusRow): Date | undefined => {
  if (!DELIVERY_STATUSES.includes(toStatus) || isDateRemoved(note)) return undefined;
  const entryMoment = actionDate.getTime() % DAY_MS !== 0 && Math.abs(createdAt.getTime() - actionDate.getTime()) < 60_000;
  return !isSyncNote(note) && entryMoment ? undefined : actionDate;
};

/** Tek dosya borçlusunun verilen satırlara göre durumu. Satırı yazılmamış durum değişikliği sonraki satırın `fromStatus` alanından okunur. */
export function serviceStateFrom(rows: ServiceStatusRow[], applies: (row: ServiceStatusRow) => boolean): ServiceState {
  const state: ServiceState = { status: "NOT_STARTED", deliveredAt: null };
  let previous: ServiceStatus = "NOT_STARTED";
  for (const row of rows) {
    if (row.fromStatus && row.fromStatus !== previous) Object.assign(state, { status: row.fromStatus, statusRow: undefined });
    previous = row.toStatus;
    if (!applies(row)) continue;
    Object.assign(state, { status: row.toStatus, statusRow: row });
    const deliveredAt = deliveryDateOf(row);
    if (deliveredAt) Object.assign(state, { deliveredAt, dateRow: row }); // tarihsiz kayıt borçludaki tarihi değiştirmemiştir
    if (row.toStatus === "READY" || isDateRemoved(row.note)) Object.assign(state, { deliveredAt: null, dateRow: undefined }); // yeni deneme tarihleri sıfırlar
  }
  return state;
}

/** Adres denemelerinden geçerli olanlar; geri alma satırı deneme değildir. Geçmiş yalnız tebligat sonucunun yazdığı satır varsa okunur. */
export async function attemptsInForce<T extends Pick<ServiceHistory, "id" | "caseDebtorId" | "note">>(db: Db, tenantId: string, rows: T[]): Promise<T[]> {
  const caseDebtorIds = new Set(rows.filter((row) => isSyncNote(row.note) || isWithdrawalNote(row.note)).map((row) => row.caseDebtorId));
  if (!caseDebtorIds.size) return rows;
  const history = await loadServiceStatusHistory(db, tenantId, [...caseDebtorIds]);
  const outdated = new Set(history.filter((row) => !row.inForce).map((row) => row.id));
  return rows.filter((row) => !outdated.has(row.id));
}
