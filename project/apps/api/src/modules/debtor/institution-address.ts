import { ConflictException } from "@nestjs/common";
import { AddressSource, DebtorAddress, Prisma } from "@prisma/client";
import type { PrismaService } from "@/prisma/prisma.service";
import { computeAddressHash, findOrCreateDebtorAddress, foldField } from "@/common/address-hash.util";

import { recordAddressHistory } from "./address-edit";
import { typeDerivedFields } from "./address-legal-rules";
import { addressConfidenceScore, isInstitutionAddressSource, recordedOriginAfter, unattributedResponseReference } from "./address-verification-basis";

export interface InstitutionAddress {
  tenantId: string;
  debtorId: string;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  fullText: string;
  source: AddressSource;
  /** Yanıtın referansı: 'UYAP <kod> - <sorgu>' ya da 'Kurum Yazısı - <yazı>' */
  verifiedSource: string;
  /** Yanıt borçlunun kendi adresini bildirmiyorsa bildirdiği adresin tanımı; doluysa hiçbir satır doğrulanmaz */
  notDebtorAddress?: string;
}

/** Kurumun bildirdiği adres neden doğrulanmadı; yanıt gövdesinde döner ve ekranda gösterilir. */
export type AddressNoticeCode = "ADDED_UNVERIFIED" | "NOT_DEBTOR_ADDRESS" | "FIELD_VISIT_ABSENT" | "STALE_RESPONSE" | "INCOMPLETE_RESPONSE";
export interface AddressNotice {
  address: string;
  code: AddressNoticeCode;
  message: string;
}

const noticeMessage = (code: AddressNoticeCode, about?: string): string =>
  ({
    ADDED_UNVERIFIED: `Adres doğrulanmamış olarak eklendi. Yanıtın bildirdiği: ${about}.`,
    NOT_DEBTOR_ADDRESS: `Kayıtlı adres bu yanıtla doğrulanmadı. Yanıtın bildirdiği: ${about}.`,
    FIELD_VISIT_ABSENT: 'Adres doğrulanmadı: son saha sonucu "adreste bulunamadı". Doğrulama için yeni saha sonucu gerekir.',
    STALE_RESPONSE: "Adres doğrulanmadı: kayıt bu yanıttan sonra değiştirilmiş ya da yanıtın tarihi kayıtlı değil.",
    INCOMPLETE_RESPONSE: "Adres doğrulanmadı: yanıtta il ya da ilçe eksik, kayıtlı adreste dolu.",
  })[code];

const RESPONSE_ATTEMPTS = 3;
const RECORD_ATTEMPTS = 5;

/**
 * Kurum yanıtının durumu ile bildirdiği adresler tek işlemde yazılır (FINAL R04, R03D-10): biri yazılamazsa hiçbiri kalmaz. Aynı
 * borçlunun yanıtları sıraya girer. Bu sırayı beklemeyen elle ekleme aynı adresi tam bu arada açarsa işlem baştan çalışır.
 */
export async function inResponseTransaction<T>(prisma: PrismaService, debtorId: string, run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Debtor" WHERE "id" = ${debtorId} FOR NO KEY UPDATE`;
        return run(tx);
      });
    } catch (e: any) {
      // Tekillik çakışması işlemi düşürür; ardından gelen sorgu 25P02 ("transaction is aborted") ile döner.
      const collided = e?.code === "P2002" || /25P02|transaction is aborted/.test(String(e?.message));
      if (!collided || attempt === RESPONSE_ATTEMPTS) throw e;
    }
  }
}

/** Yanıtta ili gelmeyen adresin il değeri. */
export const UNKNOWN_CITY = "Bilinmiyor";

const TEXT_FIELDS = ["street", "city", "district"] as const;
const inTurkey = (row: { country: string }) => foldField(row.country) === foldField("Türkiye"); // yanıtlar ülke taşımaz
const isBlank = (value?: string | null) => !foldField(value) || foldField(value) === foldField(UNKNOWN_CITY);

/** Bildirilen metin bir satırın geçmişteki metniyse o satır: özet düzenlemede yenilendiği için eski metin geçmişten aranır. */
async function editedFrom(db: Prisma.TransactionClient, tenantId: string, data: InstitutionAddress, rows: DebtorAddress[]) {
  const past = await db.debtorAddressHistory.findMany({ where: { tenantId, debtorId: data.debtorId, event: "TEXT_CHANGED" }, orderBy: { createdAt: "desc" } });
  const from = past.find((row) => inTurkey(row) && TEXT_FIELDS.every((field) => foldField(row[field]) === foldField(data[field])));
  return from && rows.find((row) => row.id === from.addressId);
}

/**
 * Kurumun bildirdiği adresi kaydeder (FINAL R03 düzeltmesi 2-C, Y-30); yanıt borçlunun kendi adresini bildiriyorsa doğrulanmış.
 * Aynı adres satırların GÜNCEL sokak / il / ilçe / ülke metniyle aranır; metni sonradan değiştirilmiş satır eski özetiyle eşleşmez.
 * - Aynı metinde doğrulanmış satır varsa hiçbir şey yazılmaz.
 * - Yoksa bir doğrulanmamış satır (önce birincil, sonra en eski) bu yanıtla doğrulanır. Kurum etiketi yanıt veren kurumunkiyle
 *   değişir; sözleşme / müvekkil gibi kurum dışı kaynak ve satırın türü korunur.
 * - Son saha sonucu "adreste bulunamadı" olan satır doğrulanmaz ve aynı adres ikinci kez açılmaz: çelişkiyi yeni saha sonucu çözer.
 * - Yanıttan sonra değişmiş satır da doğrulanmaz: eski yanıtın yeniden işlenmesi yeni yanıt değildir.
 * - `notDebtorAddress` doluysa mevcut satır değişmez, yeni satır doğrulanmamış açılır ve kime ait yanıttan geldiğini taşır.
 * Doğrulanmamış kalan adreste nedeni `notice` söyler.
 */
export async function recordInstitutionAddress(
  db: Prisma.TransactionClient,
  data: InstitutionAddress,
  respondedAt: Date | null,
  attempt = 1,
): Promise<{ address: { id: string }; recorded: boolean; notice?: AddressNotice }> {
  if (attempt > RECORD_ATTEMPTS) throw new ConflictException("Kurum yanıtındaki adres aynı anda başka bir işlemle değiştiriliyor. Yanıtı yeniden kaydedin.");
  const { notDebtorAddress, tenantId, ...fields } = data;
  const notice = (code: AddressNoticeCode): AddressNotice => ({ address: data.fullText, code, message: noticeMessage(code, notDebtorAddress) });
  const rows = await db.debtorAddress.findMany({
    where: { debtorId: data.debtorId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  const same = foldField(data.street)
    ? rows.filter((row) => TEXT_FIELDS.every((field) => foldField(row[field]) === foldField(data[field])) && inTurkey(row))
    : [];

  if (same.length) {
    const target = same.find((row) => row.verified) ?? same[0];
    if (target.verified) return { address: target, recorded: false };
    if (notDebtorAddress) return { address: target, recorded: false, notice: notice("NOT_DEBTOR_ADDRESS") };
    if (!respondedAt || target.updatedAt > respondedAt) return { address: target, recorded: false, notice: notice("STALE_RESPONSE") };
    const visits = await db.debtorIntelligence.findMany({
      where: { addressId: { in: same.map((row) => row.id) }, result: { in: ["VERIFIED_PRESENT", "VERIFIED_ABSENT"] } },
      orderBy: { createdAt: "desc" },
      distinct: ["addressId"],
      select: { result: true },
    });
    if (visits.some((visit) => visit.result === "VERIFIED_ABSENT")) return { address: target, recorded: false, notice: notice("FIELD_VISIT_ABSENT") };

    const source = isInstitutionAddressSource(target.source) ? data.source : target.source;
    // `updatedAt` koşulu: okuma ile yazma arasında değişen satır doğrulanmaz, güncel hâliyle yeniden değerlendirilir.
    const { count } = await db.debtorAddress.updateMany({
      where: { id: target.id, verified: false, updatedAt: target.updatedAt },
      data: {
        source,
        canApply21_2: typeDerivedFields(target.type).canApply21_2,
        verified: true,
        verifiedAt: new Date(),
        verifiedSource: data.verifiedSource,
        recordedOrigin: recordedOriginAfter(target), // doğrulama, satırı açan yanıtın ne bildirdiğini silmez
        confidenceScore: addressConfidenceScore(source, true),
      },
    });
    if (!count) return recordInstitutionAddress(db, data, respondedAt, attempt + 1);
    await recordAddressHistory(db, tenantId, target, "VERIFIED", true);
    return { address: target, recorded: true };
  }

  const addressHash = computeAddressHash(data);
  const holder =
    (addressHash ? rows.find((row) => row.addressHash === addressHash) : undefined) ?? (await editedFrom(db, tenantId, data, rows));
  if (holder) {
    // Kurumun boş bıraktığı alan sonradan doldurulmuş: aynı eksik yanıt ne satırı doğrular ne mükerrerini açar.
    if (inTurkey(holder) && TEXT_FIELDS.every((field) => isBlank(data[field]) || foldField(holder[field]) === foldField(data[field]))) {
      return { address: holder, recorded: false, notice: holder.verified ? undefined : notice(notDebtorAddress ? "NOT_DEBTOR_ADDRESS" : "INCOMPLETE_RESPONSE") };
    }
    // Satırın metni artık başka; eski özeti kurumun bildirdiği adresin kaydını engellemesin.
    if (holder.addressHash === addressHash) await db.debtorAddress.updateMany({ where: { id: holder.id, addressHash }, data: { addressHash: null } });
  }
  const { address, created } = await findOrCreateDebtorAddress(db, {
    ...fields,
    type: "DECLARED",
    ...(notDebtorAddress
      ? { verified: false, verifiedSource: unattributedResponseReference(notDebtorAddress, data.verifiedSource), recordedOrigin: notDebtorAddress, confidenceScore: addressConfidenceScore(data.source, false) }
      : { verified: true, verifiedAt: new Date() }),
  });
  // Aynı anda işlenen başka yanıt satırı önce açtı: güncel hâliyle yeniden değerlendirilir.
  if (!created) return recordInstitutionAddress(db, data, respondedAt, attempt + 1);
  return { address, recorded: true, notice: notDebtorAddress ? notice("ADDED_UNVERIFIED") : undefined };
}
