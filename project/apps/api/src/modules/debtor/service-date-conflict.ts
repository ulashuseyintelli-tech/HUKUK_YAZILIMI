import type { Prisma } from "@prisma/client";
import { turkeyCalendarDate } from "@/common/turkey-calendar";
import { DELIVERY_STATUSES } from "./service-status-history";
import { isOneHeirNotice } from "../tebligat/recipient-decision";
import { isServed, legalServiceDayOf, type Notice } from "./service-term";
import { isThirdPartyNotice } from "./tebligat-debtor-link";

/**
 * Borçlu kartındaki tebliğ tarihi ile tebligat kaydındaki farklı günse iki tarihi birlikte söyleyen uyarı.
 *
 * Kaynak evraktır, kart onu izler (owner kararı 27.12.2026, soru 71); eski kayıtlar kendiliğinden değişmediği için fark kalmış olabilir.
 * Fark sürerken süre gösterilmez (service-term). Hangi günün doğru olduğu burada seçilmez, hiçbir kayıt değişmez.
 */
export interface ServiceDateConflict {
  /** Türkiye takvim günleri (YYYY-MM-DD). */
  cardDay: string;
  tebligatDay: string;
  tebligatId: string;
  text: string;
}

type Card = { id: string; serviceStatus?: string | null; deliveredAt?: Date | null };

const show = (day: string) => day.split("-").reverse().join(".");

const describe = (cardDay: string, tebligatDay: string): string =>
  `Tebliğ tarihi iki kayıtta farklı: borçlu kartında ${show(cardDay)}, evrakta ${show(tebligatDay)}. Süre bu yüzden gösterilmiyor. Mazbatayı hemen inceleyin; doğru günü evraktaki "Tebliğ tarihini düzelt" ile kaydedin, kart evrakı izler.`;

/**
 * Verilen dosya borçlularından tarihi çelişenler. Kart günü borçlunun tebliğ edilmiş evrakından HERHANGİ biriyle uyuşuyorsa uyarı yoktur
 * (birden çok evrakta kart yalnız birinin gününü taşır); hiçbiriyle uyuşmuyorsa en son çıkarılan evrakın günü yazılır. Muhatabı üçüncü kişi
 * olan 89 ihbarnamesi ve tek mirasçıya çıkan tereke evrakı (soru 26/A) çelişki sayılmaz; mirasçının evrakı var olan çelişkiyi de kapatmaz. Borçlusu kayıtlı olmayan eski tebligat karşılaştırılmaz.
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
      const legal = row.caseDebtorId === card.id && isServed(row) ? legalServiceDayOf(row) : null;
      return legal ? [{ row, day: legal.toISOString().slice(0, 10) }] : [];
    });
    if (served.some(({ row, day }) => day === cardDay && !isOneHeirNotice(row))) continue;
    const latest = served.find(({ row }) => !isThirdPartyNotice(row.tebligatType) && !isOneHeirNotice(row));
    if (latest) conflicts.set(card.id, { cardDay, tebligatDay: latest.day, tebligatId: latest.row.id, text: describe(cardDay, latest.day) });
  }
  return conflicts;
}
