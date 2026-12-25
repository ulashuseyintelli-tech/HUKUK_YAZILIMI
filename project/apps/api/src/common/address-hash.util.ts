import { createHash } from "crypto";

/**
 * RFA-006 — DebtorAddress dedup altyapısı.
 *
 * Şemada `@@unique([debtorId, addressHash])` (debtor_address_hash_unique) ZATEN vardı ama
 * addressHash hiçbir yerde hesaplanmıyordu (DEAD-1) → null hep null, Postgres'te null≠null →
 * mükerrer adres yığılıyordu. Bu util adresi normalize edip SHA-256 hash üretir; tüm write
 * yolları (addAddress, AddressService, debtor.create inline, cross-file/institution/uyap discovery)
 * bunu kullanır → guard tek-kaynak (mantık 6 kez replike edilmez).
 *
 * NOT (kapsam): Bu PR yalnız BUNDAN SONRAKİ write'larda hash üretir. Mevcut null-hash satırlar
 * için backfill AYRI op'tur (PR sonrası, doğrulamalı).
 */

/** Türkçe/diakritik fold + noktalama temizliği + tek boşluk + uppercase. null/undefined güvenli. */
export function foldField(v: string | null | undefined): string {
  return String(v ?? "")
    .replace(/ı/g, "i")
    .replace(/İ/g, "i")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

export interface NormalizableAddress {
  street?: string | null;
  district?: string | null;
  city?: string | null;
  postalCode?: string | null;
  country?: string | null;
}

const TURKEY = foldField("Türkiye");

/**
 * Adresi tek normalize anahtara indirger (street|district|city|postalCode|country). Türkiye varsayılan ülkedir ve anahtara girmez:
 * ülkeyi göndermeyen yazma yolu ile varsayılanı açıkça yazan yol aynı adrese aynı özeti verir (R03D-08).
 */
export function normalizeAddress(a: NormalizableAddress): string {
  return joinAddress({ ...a, country: foldField(a.country) === TURKEY ? null : a.country });
}

const joinAddress = (a: NormalizableAddress): string =>
  [a.street, a.district, a.city, a.postalCode, a.country]
    .map((x) => foldField(x))
    .filter(Boolean)
    .join("|");

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Normalize adresten SHA-256 hash. False-positive guard: street VE city anlamlı değilse null döner
 * (eksik/kalitesiz adres yanlışlıkla başka eksik adrese eşleşmesin → null'lar Postgres'te çakışmaz).
 */
export function computeAddressHash(a: NormalizableAddress): string | null {
  if (!foldField(a?.street) || !foldField(a?.city)) return null;
  return sha256(normalizeAddress(a));
}

/** Aynı sokak, ilçe, il ve ülke; yazılmamış ülke Türkiye'dir. */
const sameText = (a: NormalizableAddress, b: NormalizableAddress) =>
  (["street", "district", "city"] as const).every((field) => foldField(a[field]) === foldField(b[field])) &&
  (foldField(a.country) || TURKEY) === (foldField(b.country) || TURKEY);

/**
 * Adres find-or-create (idempotent dedup). data.debtorId + adres alanlarından hash hesaplar:
 *  - hash hesaplanabiliyorsa (debtorId, addressHash) ile mevcut ara → varsa MEVCUDU döndür (yeni yok)
 *  - yoksa addressHash set ederek create
 *  - hash null (kalitesiz adres) → düz create (dedup yok; false-positive engellenir)
 * Race-safe: create P2002 alırsa tekrar findFirst → mevcut. 409 YOK (adres ekleme idempotent).
 *
 * `db` = PrismaService veya $transaction client (tx). `created` = yeni satır açıldı mı.
 */
export async function findOrCreateDebtorAddress(
  db: any,
  data: { debtorId: string } & NormalizableAddress & Record<string, any>,
): Promise<{ address: any; created: boolean }> {
  const hash = computeAddressHash(data);
  if (!hash) {
    const address = await db.debtorAddress.create({ data });
    return { address, created: true };
  }
  // Eski satırların bir bölümü özeti "TURKIYE" ile taşır; onlar da aynı adrestir.
  const hashes = foldField(data.country) && foldField(data.country) !== TURKEY ? [hash] : [hash, sha256(joinAddress({ ...data, country: TURKEY }))];
  const existing = await db.debtorAddress.findFirst({
    where: { debtorId: data.debtorId, addressHash: { in: hashes } },
  });
  if (existing && sameText(existing, data)) return { address: existing, created: false };
  // Satırın metni özeti yenilenmeden değiştirilmiş (R04 öncesi düzenleme): eski özet başka bir adresi yutmasın.
  if (existing) await db.debtorAddress.updateMany({ where: { id: existing.id, addressHash: existing.addressHash }, data: { addressHash: null } });
  try {
    const address = await db.debtorAddress.create({ data: { ...data, addressHash: hash } });
    return { address, created: true };
  } catch (e: any) {
    if (e?.code === "P2002") {
      const again = await db.debtorAddress.findFirst({
        where: { debtorId: data.debtorId, addressHash: hash },
      });
      if (again && sameText(again, data)) return { address: again, created: false };
    }
    throw e;
  }
}
