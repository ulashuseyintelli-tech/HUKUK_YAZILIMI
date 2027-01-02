import type { Prisma, Tebligat } from "@prisma/client";
import { limited } from "@/common/f03-boundary";
import { calendarDay, showDay } from "../legal-deadline/execution-period";
import { LegalDeadlineService } from "../legal-deadline/legal-deadline.service";
import type { LegalPeriodCalculationService, PeriodDb } from "../legal-deadline/legal-period-calculation.service";
import { noticeRecordOf } from "../legal-deadline/notice-record";
import { DELIVERY_STATUSES, writesDebtorCard } from "./service-status-history";
import { isOneHeirNotice, storedDecision } from "../tebligat/recipient-decision";
import { separateReviewOf, tk212Closed } from "./tk212-review";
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
  /** Kanuni son gün; büro içi güvenli işlem günü bunun yerine geçmez. */
  lastDay: string | null;
  /** Yalnız OK iken: büro içi güvenli işlem günü (S35-A). Belirlenemiyorsa null. */
  safeDay?: string | null;
  /** Süre hesaplandı ama kullanılan tatil takvimini yetkili kişi henüz onaylamadı (S35-A). */
  calendarNote?: string | null;
  /** Son gün itiraz süresinindir; kuralında itiraz olmayan takipte (ilamlı) kuralın öteki süresidir. */
  objection: boolean;
  holidayNote: string | null;
  tebligatId: string | null;
  text: string;
}

type Periods = Pick<LegalPeriodCalculationService, "termFor"> | undefined;
export type Notice = Pick<
  Tebligat,
  "id" | "caseId" | "caseDebtorId" | "tebligatType" | "channel" | "status" | "tk21Type" | "addressId" | "addressText" | "deliveredAt" | "ilanDate" | "tebligSayilmaDate" | "metadata" | "createdAt" | "sentAt" | "muhtarlikDate" | "pttResultDate"
>;

const iso = (day: Date) => day.toISOString().slice(0, 10);
const show = (day: string) => day.split("-").reverse().join(".");

const review = (reason: string, tebligatId: string | null, serviceDay: string | null = null): ServiceTerm => ({
  status: "REVIEW", serviceDay, firstDay: null, lastDay: null, objection: false, holidayNote: null, tebligatId, text: `${NOT_CALCULATED} ${reason} ${NOT_STOPPED}`,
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
  if (row.channel === "KEP" && row.deliveredAt) {
    return `Evrak KEP adresine ${showDay(calendarDay(row.deliveredAt))} günü ulaştı. KEP iletisinde tebliğ gününün nasıl belirleneceği programda kayıtlı değil; tebliğ gününü ve son günü görevli avukat belirlesin.`;
  }
  return row.channel === "ILANEN" ? "Son ilan günü evrakta kayıtlı değil." : "Tebliğ günü evrakta kayıtlı değil.";
}

/** İnceleme muhatap kararıyla kapandı (soru 26/A), ancak evraka tebliğ günü yazılmadı: süre hâlâ belirsizdir. */
const closedWithoutDay = (row: Pick<Notice, "status" | "tk21Type" | "metadata">) =>
  row.status === "MUHTARLIGA_BIRAKILDI" && !row.tk21Type && !!storedDecision(row.metadata, "recipientReview");
const CLOSED_WITHOUT_DAY = "Muhatap kararı kaydedildi, ancak evrakta tebliğ günü yazılı değil; süreyi görevli avukat belirlesin.";

/**
 * Evrakta yazılı günler gerçekleşme sırasına uymuyorsa hangisinin yanlış olduğu seçilmez; iki gün birlikte söylenir. Sıra: gönderim, sonra
 * muhtara bırakma, sonra kapıya yapıştırma, en son posta sonucu (TK 21 ve TK 20); öteki yollarda gönderim, sonra teslim / ulaşma / ilan / beyan.
 * Yazılmamış gün aranmaz.
 */
function dayOrderProblem(row: Notice): string | null {
  const { irregular, tk20 } = noticeRecordOf(row.metadata);
  const muhtar: DayInOrder = ["muhtara bırakılma günü", row.muhtarlikDate];
  const outcome: DayInOrder = ["posta sonucu günü", row.pttResultDate];
  const own: DayInOrder[] = irregular
    ? [["beyan edilen öğrenme günü", irregular.declaredDay ? new Date(irregular.declaredDay) : null]]
    : row.tk21Type === "TK_20"
      ? tk20?.mode === "NOTICE_POSTED"
        ? [muhtar, ["kapıya yapıştırma günü", new Date(tk20.day)], outcome]
        : [["evrakın verildiği gün", tk20 ? new Date(tk20.day) : null], outcome]
      : row.tk21Type
        ? [muhtar, ["kapıya yapıştırma günü", row.ilanDate], outcome]
        : row.channel === "ILANEN"
          ? [["son ilan günü", row.ilanDate]]
          : [[row.channel === "UETS" || row.channel === "KEP" ? "elektronik adrese ulaştığı gün" : "teslim günü", row.deliveredAt]];
  const days = [["gönderim günü", row.sentAt] as DayInOrder, ...own].flatMap(([label, day]) => (day ? [{ label, day: iso(calendarDay(day)) }] : []));
  for (const [index, later] of days.entries()) {
    const earlier = days.slice(0, index).find(({ day }) => day > later.day);
    if (earlier) return `Evrakta ${earlier.label} ${show(earlier.day)}, ${later.label} ${show(later.day)} yazıyor; bu sıra mümkün değil. Mazbataya bakıp yanlış günü düzeltin.`;
  }
  return null;
}
type DayInOrder = [label: string, day: Date | null | undefined];

type TermDb = Pick<Prisma.TransactionClient, "caseDebtor" | "debtorAddress" | "debtorAddressHistory" | "debtor">;

/** Günü belli görünse de süresi hesaplanmayacak evrakın nedeni; ekran, kayıtlı süre ve görev aynı nedeni kullanır. Neden yoksa null. */
export async function withheldTermOf(db: TermDb, tenantId: string, row: Notice): Promise<{ reason: string; serviceDay: Date | null } | null> {
  const disorder = dayOrderProblem(row);
  if (disorder) return { reason: disorder, serviceDay: null };
  const serviceDay = legalServiceDayOf(row);
  // Eski kuralla yazılmış ya da sonradan bozulmuş kayıt: iki günden biri seçilmez.
  const stored = row.tk21Type && !noticeRecordOf(row.metadata).irregular ? row.tebligSayilmaDate : null;
  if (serviceDay && stored && iso(calendarDay(stored)) !== iso(serviceDay)) {
    return { reason: `Evrakta iki ayrı tebliğ günü duruyor: ${showDay(serviceDay)} ve ${showDay(calendarDay(stored))}.`, serviceDay: null };
  }
  const closed = !limited && row.tk21Type === "TK_21_2" && !noticeRecordOf(row.metadata).irregular ? await tk212Closed(db, tenantId, row) : null;
  if (closed) {
    const why = closed === "COMPANY" ? "borçlu özel hukuk tüzel kişisi; TK 21/2 uygulanmaz" : "adres için TK 21/2 uygulanamaz kararı kayıtlı";
    return { reason: `Evrak TK 21/2'ye göre tebliğ edilmiş yazılı, ancak ${why}.`, serviceDay: null };
  }
  // Ölüm hâlinde takip geri kalır ve süreler uzayabilir (İİK m.53 ve m.56, TMK m.606); ölüm günü evrakta yoktur, son gün tahmin edilmez.
  if (!limited && TO_DEBTOR_TYPES.includes(row.tebligatType) && (await separateReviewOf(db, tenantId, row))?.type === "ESTATE") {
    return {
      reason: `${serviceDay ? `Tebliğ günü ${showDay(serviceDay)}. ` : ""}Borçlu tereke: ölüm günü ve mirası ret süresi bilinmeden son gün hesaplanmaz (İİK m.53, TMK m.606). Son günü görevli avukat belirlesin.`,
      serviceDay,
    };
  }
  return null;
}

/** Tebliğ yapılmış sayılan evrakın süresi; tebliğ yapılmamışsa null. Muhatap kararıyla kapanan incelemede gün belirsiz olduğu söylenir. */
export async function noticeTerm(db: TermDb & PeriodDb, periods: Periods, tenantId: string, row: Notice): Promise<ServiceTerm | null> {
  if (closedWithoutDay(row)) return review(CLOSED_WITHOUT_DAY, row.id);
  if (!isServed(row)) return null;
  const legal = legalServiceDayOf(row);
  if (!legal) return review((row.channel === "KEP" && dayOrderProblem(row)) || missingDay(row), row.id);
  const withheld = await withheldTermOf(db, tenantId, row);
  if (withheld) return review(withheld.reason, row.id, withheld.serviceDay && iso(withheld.serviceDay));
  const serviceDay = iso(legal);
  if (!TO_DEBTOR_TYPES.includes(row.tebligatType)) {
    return {
      status: "DAY_ONLY", serviceDay, firstDay: null, lastDay: null, objection: false, holidayNote: null, tebligatId: row.id,
      text: `Tebliğ günü ${show(serviceDay)}. Bu evrakın süresini program hesaplamaz; avukat belirlesin.`,
    };
  }
  if (limited || !periods) return review("Bu kurulumda süre hesaplanmaz.", row.id, serviceDay);
  const term = await periods.termFor(tenantId, row.caseId, legal, db);
  if (!term) return review(`Tebliğ günü ${show(serviceDay)}, ancak bu takip türünün süresi programda kayıtlı değil.`, row.id, serviceDay);
  const objection = term.objectionDays != null;
  const days = `Tebliğ günü ${showDay(legal)}, ilk hesap günü ${showDay(term.firstDay)}, ${objection ? "itiraz için " : ""}kanuni son gün ${showDay(term.lastDay)}.`;
  const safe = term.safeDay ? `Büro içi güvenli işlem günü ${showDay(term.safeDay)}.` : "Büro içi güvenli işlem günü belirlenemedi; işlemi son güne bırakmayın.";
  return {
    status: "OK", serviceDay, firstDay: iso(term.firstDay), lastDay: iso(term.lastDay), safeDay: term.safeDay ? iso(term.safeDay) : null, objection, holidayNote: term.holidayNote, tebligatId: row.id,
    ...(term.calendarNote && { calendarNote: term.calendarNote }),
    text: [days, term.holidayNote, safe].filter(Boolean).join(" "),
  };
}

type Card = { id: string; caseId: string; serviceStatus?: string | null; deliveredAt?: Date | null };

/**
 * Dosya borçlularının süresi. Yalnız takibi başlatan evraklara (ödeme, icra, tahliye emri) bakılır. Birden çok evrakta farklı gün, inceleme
 * bekleyen evrak, karttaki günün evraktan farklı olması ve evraka dayanmayan kart tarihi avukat incelemesidir: gün seçilmez.
 */
export async function serviceTermsOf(
  db: Pick<Prisma.TransactionClient, "tebligat" | "caseDebtor" | "debtorAddress" | "debtorAddressHistory" | "debtor"> & PeriodDb, periods: Periods, tenantId: string, caseId: string, cards: Card[],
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
    // Kart, borçluya sonradan tebliğ edilen başka bir evrakın (kıymet takdiri, satış ilanı) gününü taşıyor olabilir; bu bir çelişki değildir. Tek mirasçının evrakı ve 89 ihbarnamesi karta yazmaz.
    const laterNotice = cardDay ? all.find((row) => row.caseDebtorId === card.id && !rows.includes(row) && isServed(row) && writesDebtorCard(row) && iso(legalServiceDayOf(row) ?? new Date(0)) === cardDay) : undefined;
    if (unlinked.length && !soleDebtor) {
      terms.set(card.id, review("Dosyada hangi borçluya çıkarıldığı kayıtlı olmayan tebligat var.", unlinked[0].id));
      continue;
    }
    if (!own.length) {
      if (laterNotice) terms.set(card.id, (await noticeTerm(db, periods, tenantId, laterNotice))!);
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
    const found = await Promise.all(own.map(async (row) => (await noticeTerm(db, periods, tenantId, row))!));
    const days = [...new Set(found.map((term) => term.serviceDay))];
    const undated = found.find((term) => !term.serviceDay);
    if (undated) terms.set(card.id, undated);
    else if (days.length > 1) {
      terms.set(card.id, review(`Borçlunun evraklarında farklı tebliğ günleri var: ${days.map((day) => show(day!)).sort().join(", ")}. Hangisinin süreyi başlattığını avukat belirlesin.`, found[0].tebligatId));
    } else if (cardDay !== days[0] && !laterNotice) {
      terms.set(card.id, review(`Borçlu kartında ${cardDay ? show(cardDay) : "tebliğ günü yok"}, evrakta ${show(days[0]!)} yazıyor.`, found[0].tebligatId, days[0]));
    } else terms.set(card.id, found.find((term) => term.status === "REVIEW") ?? found[0]);
  }
  return terms;
}
