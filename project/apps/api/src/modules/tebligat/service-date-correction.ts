import { BadRequestException } from "@nestjs/common";
import {
  Prisma, type ServiceCompletionMode, type ServiceOccurrenceRegimeCode, type ServiceOccurrenceServiceDateRole, type ServiceOccurrenceType, type SubstituteRecipientBasis,
  type Tebligat,
} from "@prisma/client";
import { calendarDay } from "../legal-deadline/execution-period";
import { type NoticeRecord, noticeRecordOf, withNoticeRecord } from "../legal-deadline/notice-record";
import { KEP_ARRIVED, publishedCode, TK_32_DECLARED, TK_32_UNDECLARED } from "../legal-deadline/service-occurrence-deadline-rule";
import { PUBLICATION_DELAY_DAYS } from "../legal-deadline/legal-service-date-rule-core";
import { legalServiceDayOf, type Notice } from "../debtor/service-term";
import { type CorrectServiceDateDto, Tk20CompletionMode } from "./dto/tebligat.dto";

export const isoDay = (day: Date | null | undefined) => (day ? calendarDay(day).toISOString().slice(0, 10) : null);

/** Girilen gün (Türkiye takvimi); boşsa undefined. İleri bir gün kabul edilmez. */
export function enteredDay(label: string, value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) throw new BadRequestException(`${label} geçerli bir tarih değil.`);
  const day = calendarDay(instant);
  if (day > calendarDay(new Date())) throw new BadRequestException(`${label} ileri bir gün olamaz; mazbatadaki günü yazın.`);
  return isoDay(day)!;
}

/** Kullanıcının açık "aynı gün" işareti; tek türetme yolu budur (soru 57). */
export function sameNoticeDay(muhtarlikDate: string | undefined, ilanDate: string | undefined): string {
  if (!muhtarlikDate) throw new BadRequestException('"Aynı gün" işareti için evrakın muhtara bırakıldığı günü yazın.');
  if (ilanDate && ilanDate !== muhtarlikDate) throw new BadRequestException('"Aynı gün" işaretli, ancak kapıya yapıştırma günü olarak başka bir gün yazılmış. Birini düzeltin.');
  return muhtarlikDate;
}

/** Evrakın düzeltme geçmişine yazılan günleri. */
export const recordedDays = (row: Notice & Pick<Tebligat, "pttResult" | "pttResultDate">): Record<string, string | null> => {
  const { tk20, irregular, publication } = noticeRecordOf(row.metadata);
  return {
    sonuc: row.pttResult,
    gonderim: isoDay(row.sentAt),
    teblig: isoDay(legalServiceDayOf(row)),
    muhtar: isoDay(row.muhtarlikDate),
    yapistirma: isoDay(row.ilanDate),
    teslim: isoDay(row.deliveredAt),
    postaSonucu: isoDay(row.pttResultDate),
    ...(tk20 && { tk20Bicim: tk20.mode, tk20Gun: tk20.day }),
    ...(publication && { ilanSuresi: String(publication.days) }),
    ...(irregular && { usulsuzBeyan: irregular.declaredDay ?? "beyan yok" }),
  };
};

const isElectronic = (channel: string) => channel === "UETS" || channel === "KEP";

/** Tebliğ sayılmadan önce günü doğrudan evrakta girilen kanallar: elektronik (ulaşma günü) ve ilanen (son ilan günü; TK 31, Yönetmelik m.52). */
export const entersOwnDay = (channel: string) => isElectronic(channel) || channel === "ILANEN";

/**
 * Düzeltmenin evraka yazacağı alanlar ve tebliğ kaydı. Yalnız evrakın kendi rejiminin günleri verilebilir; verilmeyen gün değişmez,
 * hiçbir gün ötekinden doldurulmaz. Usulsüz tebliğ (TK 32) işaretlenince mazbatadaki günler durur, esas alınan gün beyan günüdür.
 */
export function correctedNotice(row: Tebligat, dto: CorrectServiceDateDto): { data: Partial<Tebligat>; record: NoticeRecord } {
  const record = noticeRecordOf(row.metadata);
  const sentDate = enteredDay("Gönderim günü", dto.sentDate);
  const sent: Partial<Tebligat> = sentDate ? { sentAt: new Date(sentDate) } : {};
  const given = {
    deliveredDate: enteredDay(isElectronic(row.channel) ? "Elektronik adrese ulaştığı gün" : "Teslim günü", dto.deliveredDate),
    ilanDate: enteredDay(row.channel === "ILANEN" ? "Son ilan günü" : "Kapıya yapıştırma günü", dto.ilanDate),
    muhtarlikDate: enteredDay("Muhtara bırakılma günü", dto.muhtarlikDate),
    pttResultDate: enteredDay("Posta sonucu günü", dto.pttResultDate),
    tk20CompletionDate: enteredDay("TK 20 tamamlanma günü", dto.tk20CompletionDate),
    declaredDate: enteredDay("Beyan edilen öğrenme günü", dto.declaredDate),
  };
  const tk20 = !!(given.tk20CompletionDate || dto.tk20CompletionMode || dto.substituteRecipientBasis);
  const dayGiven = !!(given.deliveredDate || given.ilanDate || given.muhtarlikDate || given.pttResultDate || dto.noticeSameDay || dto.publicationDays || tk20);

  if (dto.irregular) {
    if (dayGiven) throw new BadRequestException("Usulsüz tebliğ işaretlenirken mazbatadaki günler değiştirilmez; yalnız beyan edilen öğrenme gününü yazın.");
    return { data: sent, record: { ...record, irregular: { declaredDay: given.declaredDate ?? null } } };
  }
  if (given.declaredDate) throw new BadRequestException("Beyan edilen öğrenme günü yalnız usulsüz tebliğde yazılır; önce tebliği usulsüz olarak işaretleyin.");
  if (record.irregular && dto.irregular !== false) {
    throw new BadRequestException('Evrak usulsüz tebliğ olarak işaretli. Mazbatadaki günleri değiştirmek için "Usulsüz tebliğ" işaretini kaldırın.');
  }
  const { irregular: _removed, ...regular } = record;
  if (dto.publicationDays && row.channel !== "ILANEN") throw new BadRequestException("İlan süresi yalnız ilanen tebligatta yazılır.");
  if (dto.publicationDays === PUBLICATION_DELAY_DAYS) delete regular.publication;
  else if (dto.publicationDays) {
    const evidence = dto.evidence?.trim();
    if (!evidence) throw new BadRequestException("Merciin yedi günden uzun süre belirlediği kararı yazın (tarih, sayı).");
    regular.publication = { days: dto.publicationDays, evidence };
  }

  const isTk20 = row.tk21Type === "TK_20";
  const isTk21 = row.tk21Type === "TK_21_1" || row.tk21Type === "TK_21_2";
  const postal = !entersOwnDay(row.channel);
  if (given.deliveredDate && (row.tk21Type || row.channel === "ILANEN")) throw new BadRequestException("Bu evrakta teslim günü yok; mazbatadaki yapıştırma, ilan ya da tamamlanma gününü yazın.");
  if ((given.ilanDate || dto.noticeSameDay) && !isTk21 && row.channel !== "ILANEN") throw new BadRequestException("Kapıya yapıştırma günü yalnız TK 21'e göre tebliğ edilen evrakta yazılır.");
  if (dto.noticeSameDay && !isTk21) throw new BadRequestException('"Aynı gün" işareti yalnız TK 21\'e göre tebliğ edilen evrakta kullanılır.');
  if (given.muhtarlikDate && !row.tk21Type) throw new BadRequestException("Muhtara bırakılma günü yalnız muhtara bırakılan evrakta yazılır.");
  if (given.pttResultDate && !postal) throw new BadRequestException("Posta sonucu günü yalnız postayla çıkan evrakta yazılır.");
  if (tk20 && !isTk20) throw new BadRequestException("TK 20 bilgileri yalnız TK 20'ye göre tebliğ edilen evrakta yazılır.");

  const data: Partial<Tebligat> = { ...sent };
  if (given.muhtarlikDate) data.muhtarlikDate = new Date(given.muhtarlikDate);
  const ilanDate = dto.noticeSameDay ? sameNoticeDay(given.muhtarlikDate ?? isoDay(row.muhtarlikDate) ?? undefined, given.ilanDate) : given.ilanDate;
  if (ilanDate) data.ilanDate = new Date(ilanDate);
  if (given.pttResultDate) data.pttResultDate = new Date(given.pttResultDate);
  if (given.deliveredDate) {
    data.deliveredAt = new Date(given.deliveredDate);
    // Postayla teslimde tek gün girilir: sonuç günü teslim günüydü, birlikte düzelir.
    if (postal && !given.pttResultDate && isoDay(row.pttResultDate) === isoDay(row.deliveredAt)) data.pttResultDate = data.deliveredAt;
  }
  if (!tk20) return { data, record: regular };

  const mode = dto.tk20CompletionMode ?? regular.tk20?.mode;
  const day = given.tk20CompletionDate ?? regular.tk20?.day;
  const basis = mode === Tk20CompletionMode.DELIVERED_TO_AUTHORIZED_PERSON ? dto.substituteRecipientBasis ?? regular.tk20?.basis ?? null : null;
  if (!mode || !day) throw new BadRequestException("TK 20'nin nasıl ve hangi gün tamamlandığını birlikte yazın.");
  if (mode === Tk20CompletionMode.DELIVERED_TO_AUTHORIZED_PERSON && !basis) throw new BadRequestException("TK 20'de evrakın hangi sıfatla teslim alındığını seçin.");
  if (mode === Tk20CompletionMode.NOTICE_POSTED) data.ilanDate = new Date(day);
  return { data, record: { ...regular, tk20: { mode, day, basis } } };
}

/** Olgunun türü kanaldan gelir; borçlu geçmişi yalnız posta sonuçlarını kart satırlarıyla eşler. */
export const occurrenceTypeOf = (channel: string): Exclude<ServiceOccurrenceType, "LEGACY_BASELINE"> =>
  isElectronic(channel) ? "ELECTRONIC_DELIVERY_RESULT" : channel === "ILANEN" ? "MANUAL_ATTESTATION" : "POSTAL_DELIVERY_RESULT";

/**
 * Tebliğ edilmiş evrakın olgu kaydı alanları; hukuki rejim evrakta yazılı olandır, yeniden yorumlanmaz. Elektronik ve ilanen tebliğde olgunun
 * günü ulaşma / ilan günüdür; tebliğ gününü ondan süre kuralı hesaplar (UETS, TK 7/a: izleyen beşinci gün; TK 31: yedi gün ya da merciin belirlediği süre). KEP olgusundan gün hesaplanmaz.
 */
export function serviceFactsOf(row: Tebligat): {
  sourceCode: string;
  occurredOn: Date;
  serviceDateRole?: ServiceOccurrenceServiceDateRole;
  serviceRegimeCode?: ServiceOccurrenceRegimeCode;
  serviceCompletionMode?: ServiceCompletionMode;
  substituteRecipientBasis?: SubstituteRecipientBasis;
} | null {
  const { irregular, tk20, publication } = noticeRecordOf(row.metadata);
  const regular = legalServiceDayOf({ ...row, metadata: withNoticeRecord(null, { tk20, publication }) as Prisma.JsonObject });
  if (irregular) {
    const day = irregular.declaredDay ? new Date(irregular.declaredDay) : regular ?? (row.channel === "KEP" && row.deliveredAt ? calendarDay(row.deliveredAt) : null);
    return day && { sourceCode: irregular.declaredDay ? TK_32_DECLARED : TK_32_UNDECLARED, occurredOn: day };
  }
  if (row.channel === "KEP") return row.deliveredAt && { sourceCode: KEP_ARRIVED, occurredOn: calendarDay(row.deliveredAt) }; // hukuki rejimi yazılmaz
  if (isElectronic(row.channel)) {
    return row.deliveredAt && { sourceCode: "ELEKTRONIK_ADRESE_ULASTI", occurredOn: calendarDay(row.deliveredAt), serviceDateRole: "DIRECT_DELIVERY", serviceRegimeCode: "ELECTRONIC" };
  }
  if (row.channel === "ILANEN") {
    return row.ilanDate && { sourceCode: publishedCode(publication?.days), occurredOn: calendarDay(row.ilanDate), serviceDateRole: "PUBLICATION", serviceRegimeCode: "PUBLICATION" };
  }
  if (row.tk21Type === "TK_20") {
    return tk20
      ? {
          sourceCode: row.pttResult ?? "MUHTARLIGA_BIRAKILDI", occurredOn: new Date(tk20.day), serviceDateRole: "MUHTAR_DELIVERY",
          serviceRegimeCode: "TK_20_TEMPORARY_ABSENCE", serviceCompletionMode: tk20.mode, substituteRecipientBasis: (tk20.basis as SubstituteRecipientBasis | null) ?? undefined,
        }
      : null;
  }
  if (!regular) return null;
  if (row.tk21Type) return { sourceCode: row.pttResult ?? "MUHTARLIGA_BIRAKILDI", occurredOn: regular, serviceDateRole: "MUHTAR_DELIVERY", serviceRegimeCode: row.tk21Type };
  const toOther = row.pttResult === "AYNI_KONUTTA_TESLIM" || row.pttResult === "ISYERINDE_TESLIM";
  return {
    sourceCode: row.pttResult ?? "TESLIM_EDILDI", occurredOn: regular, serviceDateRole: "DIRECT_DELIVERY",
    serviceRegimeCode: "IMMEDIATE_SERVICE", serviceCompletionMode: toOther ? "DELIVERED_TO_AUTHORIZED_PERSON" : "DIRECT_RECIPIENT_DELIVERY",
  };
}
