import type { Prisma, Tebligat } from "@prisma/client";
import { limited } from "@/common/f03-boundary";
import { calendarDay, showDay } from "../legal-deadline/execution-period";
import { LegalDeadlineService } from "../legal-deadline/legal-deadline.service";
import type { LegalPeriodCalculationService } from "../legal-deadline/legal-period-calculation.service";
import { noticeRecordOf } from "../legal-deadline/notice-record";
import { DELIVERY_STATUSES } from "./service-status-history";
import { storedDecision } from "../tebligat/recipient-decision";
import { tk212Closed } from "./tk212-review";
import { debtorLinkOf, TO_DEBTOR_TYPES } from "./tebligat-debtor-link";

/** Süresi hesaplanamayan tebliğde her yerde aynı ifade (owner kararı 27.12.2026, soru 27); tahmini son gün gösterilmez. */
export const NOT_CALCULATED = "Hesaplanamadı, mazbatayı hemen inceleyin.";
export const NOT_STOPPED = "İnceleme beklemek süreyi durdurmaz.";

/**
 * Tebliğ günü ve sürenin günleri (YYYY-MM-DD). Tek kaynak evrakın kendi doğrulanmış tarihidir; borçlu kartı, geri sayım, görev ve kayıtlı
 * süre aynı kuraldan okur (soru 57 ve 71).
 * - OK: üç gün de belli. Süresinin dolması kesinleşme değildir; dosya kendiliğinden kesinleşmez.
 * - DAY_ONLY: tebliğ günü belli, bu evrakın süresini program hesaplamaz.
 * - REVIEW: gün ya da süre belirlenemedi; avukat incelemesi ister.
 */
export interface ServiceTerm {
  status: "OK" | "DAY_ONLY" | "REVIEW";
  serviceDay: string | null;
  firstDay: string | null;
  lastDay: string | null;
  holidayNote: string | null;
  tebligatId: string | null;
  text: string;
}

type Periods = Pick<LegalPeriodCalculationService, "termFor"> | undefined;
export type Notice = Pick<
  Tebligat,
  "id" | "caseId" | "caseDebtorId" | "tebligatType" | "channel" | "status" | "tk21Type" | "addressId" | "addressText" | "deliveredAt" | "ilanDate" | "tebligSayilmaDate" | "metadata" | "createdAt"
>;

const iso = (day: Date) => day.toISOString().slice(0, 10);
const show = (day: string) => day.split("-").reverse().join(".");

const review = (reason: string, tebligatId: string | null, serviceDay: string | null = null): ServiceTerm => ({
  status: "REVIEW", serviceDay, firstDay: null, lastDay: null, holidayNote: null, tebligatId, text: `${NOT_CALCULATED} ${reason} ${NOT_STOPPED}`,
});

/** Tebliğ yapılmış sayılan tebligat: iptal, iade, gönderilmemiş, sonuç bekleyen ve incelemedeki (rejimi yazılmamış) kayıt sayılmaz. */
export const isServed = (row: Pick<Notice, "status" | "tk21Type">) =>
  row.status === "TESLIM_EDILDI" || row.status === "TEBLIG_EDILMIS_SAYILDI" || (row.status === "MUHTARLIGA_BIRAKILDI" && !!row.tk21Type);

/** Evrakın hukuki tebliğ günü; kendi kaydından belirlenemiyorsa null. */
export function legalServiceDayOf(row: Pick<Notice, "tk21Type" | "channel" | "ilanDate" | "deliveredAt" | "metadata">): Date | null {
  const legal = LegalDeadlineService.determineLegalServiceDate(row);
  return legal && calendarDay(legal.legalServiceDate);
}

function missingDay(row: Notice): string {
  if (noticeRecordOf(row.metadata).irregular) return "Usulsüz tebliğde muhatabın beyan ettiği öğrenme günü kayıtlı değil.";
  if (row.tk21Type === "TK_20") return "TK 20'nin nasıl ve hangi gün tamamlandığı evrakta kayıtlı değil.";
  if (row.tk21Type) return "İhbarnamenin kapıya yapıştırıldığı gün evrakta kayıtlı değil.";
  return row.channel === "ILANEN" ? "İlan günü evrakta kayıtlı değil." : "Tebliğ günü evrakta kayıtlı değil.";
}

/** İnceleme muhatap kararıyla kapandı (soru 26/A), ancak evraka tebliğ günü yazılmadı: süre hâlâ belirsizdir. */
const closedWithoutDay = (row: Pick<Notice, "status" | "tk21Type" | "metadata">) =>
  row.status === "MUHTARLIGA_BIRAKILDI" && !row.tk21Type && !!storedDecision(row.metadata, "recipientReview");
const CLOSED_WITHOUT_DAY = "Muhatap kararı kaydedildi, ancak evrakta tebliğ günü yazılı değil; süreyi görevli avukat belirlesin.";

/** Tereke evrakı tek mirasçıya çıkarıldı: tebliği borçlu kartına, yani öteki mirasçılara geçmez (soru 26/A). */
export const isOneHeirNotice = (row: Pick<Notice, "metadata">) => storedDecision(row.metadata, "recipientDecision")?.kind === "ESTATE";

/** Tebliğ yapılmış sayılan evrakın süresi; tebliğ yapılmamışsa null. Muhatap kararıyla kapanan incelemede gün belirsiz olduğu söylenir. */
export async function noticeTerm(periods: Periods, tenantId: string, row: Notice): Promise<ServiceTerm | null> {
  if (closedWithoutDay(row)) return review(CLOSED_WITHOUT_DAY, row.id);
  if (!isServed(row)) return null;
  const legal = legalServiceDayOf(row);
  if (!legal) return review(missingDay(row), row.id);
  const serviceDay = iso(legal);
  // Eski kuralla yazılmış ya da sonradan bozulmuş kayıt: iki günden biri seçilmez.
  const stored = row.tk21Type && row.tebligSayilmaDate ? iso(calendarDay(row.tebligSayilmaDate)) : serviceDay;
  if (stored !== serviceDay && !noticeRecordOf(row.metadata).irregular) {
    return review(`Evrakta iki ayrı tebliğ günü duruyor: ${show(serviceDay)} ve ${show(stored)}.`, row.id);
  }
  if (!TO_DEBTOR_TYPES.includes(row.tebligatType)) {
    return {
      status: "DAY_ONLY", serviceDay, firstDay: null, lastDay: null, holidayNote: null, tebligatId: row.id,
      text: `Tebliğ günü ${show(serviceDay)}. Bu evrakın süresini program hesaplamaz; avukat belirlesin.`,
    };
  }
  if (limited || !periods) return review("Bu kurulumda süre hesaplanmaz.", row.id, serviceDay);
  const term = await periods.termFor(tenantId, row.caseId, legal);
  if (!term) return review(`Tebliğ günü ${show(serviceDay)}, ancak bu takip türünün süresi programda kayıtlı değil.`, row.id, serviceDay);
  const days = `Tebliğ günü ${showDay(legal)}, ilk hesap günü ${showDay(term.firstDay)}, son gün ${showDay(term.lastDay)}.`;
  return {
    status: "OK", serviceDay, firstDay: iso(term.firstDay), lastDay: iso(term.lastDay), holidayNote: term.holidayNote, tebligatId: row.id,
    text: term.holidayNote ? `${days} ${term.holidayNote}` : days,
  };
}

type Card = { id: string; caseId: string; serviceStatus?: string | null; deliveredAt?: Date | null };

/**
 * Dosya borçlularının süresi. Yalnız takibi başlatan evraklara (ödeme, icra, tahliye emri) bakılır. Birden çok evrakta farklı gün, inceleme
 * bekleyen evrak, karttaki günün evraktan farklı olması ve evraka dayanmayan kart tarihi avukat incelemesidir: gün seçilmez.
 */
export async function serviceTermsOf(
  db: Pick<Prisma.TransactionClient, "tebligat" | "caseDebtor" | "debtorAddress" | "debtorAddressHistory" | "debtor">, periods: Periods, tenantId: string, caseId: string, cards: Card[],
): Promise<Map<string, ServiceTerm>> {
  const terms = new Map<string, ServiceTerm>();
  if (!cards.length) return terms;
  const all: Notice[] = await db.tebligat.findMany({ where: { tenantId, caseId }, orderBy: { createdAt: "desc" } });
  const rows = all.filter((row) => TO_DEBTOR_TYPES.includes(row.tebligatType));
  const concerned = rows.filter((row) => isServed(row) || (row.status === "MUHTARLIGA_BIRAKILDI" && !row.tk21Type));
  const unlinked = concerned.filter((row) => !row.caseDebtorId);
  const soleDebtor = unlinked.length ? (await debtorLinkOf(db, tenantId, unlinked[0]))?.id : undefined;

  for (const card of cards) {
    const own = concerned.filter((row) => (row.caseDebtorId ?? soleDebtor) === card.id);
    const cardDay = card.deliveredAt && DELIVERY_STATUSES.includes(card.serviceStatus ?? "") ? iso(calendarDay(card.deliveredAt)) : null;
    // Kart, borçluya sonradan tebliğ edilen başka bir evrakın (kıymet takdiri, satış ilanı) gününü taşıyor olabilir; bu bir çelişki değildir.
    const laterNotice = cardDay ? all.find((row) => row.caseDebtorId === card.id && !rows.includes(row) && isServed(row) && iso(legalServiceDayOf(row) ?? new Date(0)) === cardDay) : undefined;
    if (unlinked.length && !soleDebtor) {
      terms.set(card.id, review("Dosyada hangi borçluya çıkarıldığı kayıtlı olmayan tebligat var.", unlinked[0].id));
      continue;
    }
    if (!own.length) {
      if (laterNotice) terms.set(card.id, (await noticeTerm(periods, tenantId, laterNotice))!);
      else if (DELIVERY_STATUSES.includes(card.serviceStatus ?? "")) {
        terms.set(card.id, review(`Karttaki tebliğ bilgisi${cardDay ? ` (${show(cardDay)})` : ""} hiçbir evraka dayanmıyor; sonucunu evrakın üzerinden girin.`, null));
      }
      continue;
    }
    const awaiting = own.find((row) => !isServed(row));
    if (awaiting) {
      terms.set(card.id, review(closedWithoutDay(awaiting) ? CLOSED_WITHOUT_DAY : "Muhtara bırakılan evrak avukat incelemesi bekliyor.", awaiting.id));
      continue;
    }
    const oneHeir = own.find(isOneHeirNotice);
    if (oneHeir) {
      terms.set(card.id, review("Evrak yalnız muhatap mirasçıya tebliğ edildi; öteki mirasçılara tebliğ edilmiş sayılmaz. Mirasçıların sürelerini görevli avukat ayrı ayrı izlesin.", oneHeir.id));
      continue;
    }
    for (const row of limited ? [] : own.filter((notice) => notice.tk21Type === "TK_21_2" && !noticeRecordOf(notice.metadata).irregular)) {
      const closed = await tk212Closed(db, tenantId, row);
      if (!closed) continue;
      const why = closed === "COMPANY" ? "borçlu özel hukuk tüzel kişisi; TK 21/2 uygulanmaz" : "adres için TK 21/2 uygulanamaz kararı kayıtlı";
      terms.set(card.id, review(`Evrak TK 21/2'ye göre tebliğ edilmiş yazılı, ancak ${why}.`, row.id));
    }
    if (terms.has(card.id)) continue;
    const found = await Promise.all(own.map(async (row) => (await noticeTerm(periods, tenantId, row))!));
    const days = [...new Set(found.map((term) => term.serviceDay))];
    const undated = found.find((term) => !term.serviceDay);
    if (undated) terms.set(card.id, undated);
    else if (days.length > 1) {
      terms.set(card.id, review(`Borçlunun evraklarında farklı tebliğ günleri var: ${days.map((day) => show(day!)).sort().join(", ")}. Hangisinin süreyi başlattığını avukat belirlesin.`, found[0].tebligatId));
    } else if (cardDay !== days[0] && !laterNotice) {
      terms.set(card.id, review(`Borçlu kartında ${cardDay ? show(cardDay) : "tebliğ günü yok"}, evrakta ${show(days[0]!)} yazıyor.`, found[0].tebligatId, days[0]));
    } else terms.set(card.id, found[0]);
  }
  return terms;
}
