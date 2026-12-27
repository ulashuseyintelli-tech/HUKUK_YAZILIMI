import type { Prisma, Tebligat } from "@prisma/client";
import { turkeyCalendarDate } from "@/common/turkey-calendar";
import { LegalDeadlineService } from "../legal-deadline/legal-deadline.service";
import { DELIVERY_STATUSES } from "./service-status-history";
import { isThirdPartyNotice } from "./tebligat-debtor-link";

/**
 * Borçlu kartındaki tebliğ tarihi ile tebligat kaydındaki farklı günse iki tarihi birlikte söyleyen uyarı.
 *
 * Kart elle düzeltilince tebligat kaydı değişmez; yasal süre (LegalDeadlineSnapshot, kanonik kesinleştirme günü) tebligattan, ekrandaki
 * kesinleşme geri sayımı karttan okunur. Hangi günün esas alınacağı hukuki karardır: burada seçilmez, hiçbir kayıt ve hesap değişmez.
 */
export interface ServiceDateConflict {
  /** Türkiye takvim günleri (YYYY-MM-DD). */
  cardDay: string;
  tebligatDay: string;
  tebligatId: string;
  text: string;
}

type Card = { id: string; serviceStatus?: string | null; deliveredAt?: Date | null };
type Notice = Pick<
  Tebligat,
  "id" | "caseDebtorId" | "tebligatType" | "channel" | "status" | "tk21Type" | "deliveredAt" | "muhtarlikDate" | "ilanDate" | "pttResultDate" | "tebligSayilmaDate" | "createdAt"
>;

/** Tebliğ yapılmış sayılan tebligat: iptal, iade, gönderilmemiş, sonuç bekleyen ve incelemedeki (rejimi yazılmamış) kayıt sayılmaz. */
const isServed = (row: Notice) =>
  row.status === "TESLIM_EDILDI" || row.status === "TEBLIG_EDILMIS_SAYILDI" || (row.status === "MUHTARLIGA_BIRAKILDI" && !!row.tk21Type);

/**
 * Tebligatın kendi tebliğ günü ve kartta görülmesi olağan olan günler. Elektronik ve ilanen tebliğde hukuki tebliğ günü teslimden / ilandan
 * sonradır, muhtar sonucunda kart posta sonuç gününü taşır, eski kuralla yazılmış kayıt +15'li tebliğ sayılma gününü taşır; bunlar çelişki
 * değildir. Günü tebligat satırından belirlenemeyen kayıt (ör. TK 20) karşılaştırılmaz.
 */
function daysOf(row: Notice): { day: string; expected: Set<string> } | null {
  const facts = LegalDeadlineService.buildLegalServiceDateFacts(row);
  const legal = LegalDeadlineService.determineLegalServiceDate(row);
  if (!facts || !legal) return null;
  const others = row.tk21Type ? [row.pttResultDate, row.tebligSayilmaDate] : [row.tebligSayilmaDate];
  const dates = [facts.baseDate, legal.legalServiceDate, ...others].filter((date): date is Date => !!date);
  return { day: turkeyCalendarDate(facts.baseDate), expected: new Set(dates.map(turkeyCalendarDate)) };
}

const show = (day: string) => day.split("-").reverse().join(".");

function describe(cardDay: string, tebligatDay: string): string {
  const used = process.env.LEGAL_TIME_CUTOVER === "true"
    ? "Yasal süre tebligat kaydından hesaplanır; borçlu kartındaki tarih süreyi değiştirmez."
    : "Yasal süre tebligat kaydından, borçlu kartındaki kesinleşme geri sayımı ise kart tarihinden hesaplanır.";
  return `Tebliğ tarihi iki kayıtta farklı: borçlu kartında ${show(cardDay)}, tebligat kaydında ${show(tebligatDay)}. ${used} Evrakı inceleyip doğru günü belirleyin; bu uyarı hiçbir kaydı ve hesabı değiştirmez.`;
}

/**
 * Verilen dosya borçlularından tarihi çelişenler. Kart günü borçlunun tebliğ edilmiş evrakından HERHANGİ biriyle uyuşuyorsa uyarı yoktur
 * (birden çok evrakta kart yalnız birinin gününü taşır); hiçbiriyle uyuşmuyorsa en son çıkarılan evrakın günü yazılır. Muhatabı üçüncü kişi
 * olan 89 ihbarnamesi çelişki sayılmaz. Borçlusu kayıtlı olmayan eski tebligat karşılaştırılmaz.
 * Çağrıldığı yerler: DebtorService (dosya borçluları listesi, borçlu ayrıntısı ve durum kaydının yanıtı), TebligatService (tebligat listeleri).
 */
export async function serviceDateConflicts(
  db: Pick<Prisma.TransactionClient, "tebligat">, tenantId: string, cards: Card[],
): Promise<Map<string, ServiceDateConflict>> {
  const conflicts = new Map<string, ServiceDateConflict>();
  const dated = cards.filter((card) => !!card.deliveredAt && DELIVERY_STATUSES.includes(card.serviceStatus ?? ""));
  if (!dated.length) return conflicts;
  const rows: Notice[] = await db.tebligat.findMany({ where: { tenantId, caseDebtorId: { in: dated.map((card) => card.id) } }, orderBy: { createdAt: "desc" } });
  for (const card of dated) {
    const cardDay = turkeyCalendarDate(card.deliveredAt!);
    const served = rows.flatMap((row) => {
      const days = row.caseDebtorId === card.id && isServed(row) ? daysOf(row) : null;
      return days ? [{ row, ...days }] : [];
    });
    if (served.some(({ expected }) => expected.has(cardDay))) continue;
    const latest = served.find(({ row }) => !isThirdPartyNotice(row.tebligatType));
    if (latest) conflicts.set(card.id, { cardDay, tebligatDay: latest.day, tebligatId: latest.row.id, text: describe(cardDay, latest.day) });
  }
  return conflicts;
}
