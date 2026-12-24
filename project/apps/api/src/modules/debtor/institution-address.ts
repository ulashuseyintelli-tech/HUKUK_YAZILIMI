import { AddressSource } from "@prisma/client";
import { computeAddressHash, findOrCreateDebtorAddress, foldField } from "@/common/address-hash.util";
import type { PrismaService } from "@/prisma/prisma.service";
import { addressConfidenceScore, isInstitutionAddressSource } from "./address-verification-basis";

export interface InstitutionAddress {
  debtorId: string;
  street: string;
  city: string;
  district?: string;
  postalCode?: string;
  fullText: string;
  source: AddressSource;
  /** Yanıtın referansı: 'UYAP <kod> - <sorgu>' ya da 'Kurum Yazısı - <yazı>' */
  verifiedSource: string;
}

/** Yanıtta ili gelmeyen adresin il değeri. */
export const UNKNOWN_CITY = "Bilinmiyor";

const TEXT_FIELDS = ["street", "city", "district"] as const;
const isBlank = (value?: string | null) => !foldField(value) || foldField(value) === foldField(UNKNOWN_CITY);

/**
 * Kurumun bildirdiği adresi doğrulanmış kaydeder (FINAL R03 düzeltmesi 2-C, Y-30). Aynı adres satırların GÜNCEL sokak / il / ilçe / ülke
 * metniyle aranır; metni sonradan değiştirilmiş satır eski özetiyle eşleşmez.
 * - Aynı metinde doğrulanmış satır varsa hiçbir şey yazılmaz.
 * - Yoksa bir doğrulanmamış satır (önce birincil, sonra en eski) bu yanıtla doğrulanır. Kurum etiketi yanıt veren kurumunkiyle
 *   değişir; sözleşme / müvekkil gibi kurum dışı kaynak ve satırın türü korunur.
 * - Son saha sonucu "adreste bulunamadı" olan satır doğrulanmaz ve aynı adres ikinci kez açılmaz: çelişkiyi yeni saha sonucu çözer.
 * - Yanıttan sonra değişmiş satır da doğrulanmaz: eski yanıtın yeniden işlenmesi yeni yanıt değildir.
 */
export async function recordInstitutionAddress(
  db: PrismaService,
  data: InstitutionAddress,
  respondedAt: Date | null,
): Promise<{ address: { id: string }; recorded: boolean }> {
  const rows = await db.debtorAddress.findMany({
    where: { debtorId: data.debtorId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  const same = foldField(data.street)
    ? rows.filter((row) => TEXT_FIELDS.every((field) => foldField(row[field]) === foldField(data[field])) && foldField(row.country) === foldField("Türkiye"))
    : [];

  if (same.length) {
    const target = same.find((row) => row.verified) ?? same[0];
    if (target.verified || !respondedAt || target.updatedAt > respondedAt) return { address: target, recorded: false };
    const visits = await db.debtorIntelligence.findMany({
      where: { addressId: { in: same.map((row) => row.id) }, result: { in: ["VERIFIED_PRESENT", "VERIFIED_ABSENT"] } },
      orderBy: { createdAt: "desc" },
      distinct: ["addressId"],
      select: { result: true },
    });
    if (visits.some((visit) => visit.result === "VERIFIED_ABSENT")) return { address: target, recorded: false };

    const source = isInstitutionAddressSource(target.source) ? data.source : target.source;
    // `updatedAt` koşulu: okuma ile yazma arasında değişen satır doğrulanmaz, güncel hâliyle yeniden değerlendirilir.
    const { count } = await db.debtorAddress.updateMany({
      where: { id: target.id, verified: false, updatedAt: target.updatedAt },
      data: {
        source,
        verified: true,
        verifiedAt: new Date(),
        verifiedSource: data.verifiedSource,
        confidenceScore: addressConfidenceScore(source, true),
      },
    });
    return count ? { address: target, recorded: true } : recordInstitutionAddress(db, data, respondedAt);
  }

  const addressHash = computeAddressHash(data);
  const holder = addressHash ? rows.find((row) => row.addressHash === addressHash) : undefined;
  if (holder) {
    // Kurumun boş bıraktığı alan sonradan doldurulmuş: aynı eksik yanıt ne satırı doğrular ne mükerrerini açar.
    if (TEXT_FIELDS.every((field) => isBlank(data[field]) || foldField(holder[field]) === foldField(data[field]))) return { address: holder, recorded: false };
    // Satırın metni artık başka; eski özeti kurumun bildirdiği adresin kaydını engellemesin.
    await db.debtorAddress.updateMany({ where: { id: holder.id, addressHash }, data: { addressHash: null } });
  }
  const { address, created } = await findOrCreateDebtorAddress(db, { ...data, type: "DECLARED", verified: true, verifiedAt: new Date() });
  return { address, recorded: created };
}
