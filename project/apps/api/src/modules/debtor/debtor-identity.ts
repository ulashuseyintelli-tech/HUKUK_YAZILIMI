import { BadRequestException } from "@nestjs/common";
import { DebtorType, Prisma } from "@prisma/client";

/** Borçlunun kesin kimlik alanları. Tereke borçlusunda kimlik, murisin TCKN'sidir. */
export const DEBTOR_IDENTITY_FIELDS = ["tckn", "vkn", "detsisNo", "deceasedTckn"] as const;
export type DebtorIdentityField = (typeof DEBTOR_IDENTITY_FIELDS)[number];
export type DebtorIdentity = Partial<Record<DebtorIdentityField, string>>;

/** Tür → o türün kimlik numarasının yazıldığı alan(lar). */
const FIELDS_BY_TYPE: Record<DebtorType, readonly DebtorIdentityField[]> = {
  INDIVIDUAL: ["tckn"],
  COMPANY: ["vkn"],
  PUBLIC_INSTITUTION: ["detsisNo", "vkn"],
  ESTATE: ["deceasedTckn"],
};

/** Yazım farkını (boşluk, nokta, kısa çizgi, eğik çizgi) kaldırır: aynı numara tek biçimde karşılaştırılır, kilitlenir ve yazılır. */
export function normalizeDebtorIdentityNo(value: string | null | undefined): string {
  return typeof value === "string" ? value.replace(/[\s./-]+/g, "") : "";
}

/** Dolu kimlik alanlarının normalleştirilmiş hâli; boş alan sonuçta yer almaz. */
export function debtorIdentityOf(row: { [K in DebtorIdentityField]?: string | null }): DebtorIdentity {
  const identity: DebtorIdentity = {};
  for (const field of DEBTOR_IDENTITY_FIELDS) {
    const value = normalizeDebtorIdentityNo(row[field]);
    if (value) identity[field] = value;
  }
  return identity;
}

/** Türü ve numarası bilinen borçlunun bakılacak kimlik alanları (ilk alan önceliklidir). */
export function debtorIdentitiesOfType(type: DebtorType, identityNo: string | null | undefined): DebtorIdentity[] {
  const value = normalizeDebtorIdentityNo(identityNo);
  return value ? (FIELDS_BY_TYPE[type] ?? []).map((field) => ({ [field]: value })) : [];
}

/**
 * Kimliği taşıyan borçluların koşulu; kimlik yoksa `null`. TCKN / VKN her zaman yalnız rakamla saklanır; DETSİS'in eski kayıtları ayraçlı
 * olabildiği için saklı yazımlar büro içinden toplanır.
 */
export async function debtorIdentityWhere(
  db: Prisma.TransactionClient, tenantId: string, identity: DebtorIdentity,
): Promise<Prisma.DebtorWhereInput | null> {
  const or: Prisma.DebtorWhereInput[] = [];
  for (const field of DEBTOR_IDENTITY_FIELDS) {
    const value = identity[field];
    if (!value) continue;
    if (field !== "detsisNo") {
      or.push({ [field]: value });
      continue;
    }
    const stored = await db.debtor.findMany({ where: { tenantId, detsisNo: { not: null } }, select: { detsisNo: true }, distinct: ["detsisNo"] });
    or.push({ detsisNo: { in: [value, ...stored.map((row) => row.detsisNo!).filter((no) => no !== value && normalizeDebtorIdentityNo(no) === value)] } });
  }
  return or.length ? { tenantId, OR: or } : null;
}

/** Kimlik kilidini tutan işlemin süre sınırı: bekleyen istek, kilidi tutan dosya açılışının (20 sn) bitmesini bekleyebilmelidir. */
export const DEBTOR_IDENTITY_TX_OPTIONS = { maxWait: 15_000, timeout: 25_000 } as const;

/**
 * Büro + kimlik numarası başına işlem ömürlü danışma kilidi: aynı kimliği aynı anda yazan istekler sıraya girer, ikincisi birincinin kaydını
 * görür. Benzersiz kısıt EKLENMEZ (mevcut veride mükerrer olabilir). Birden çok kimlikte kilitler sabit sırayla alınır (karşılıklı bekleme yok).
 *
 * Çağrıldığı yerler:
 * - DebtorService.create() → POST /debtors ve dosya açılışının satır içi borçlusu; DebtorService.update() → PUT /debtors/:id
 * - CaseService.resolveInlinePartiesInTx() → POST /cases (satır içi borçluların hepsi, ilk borçlu yazılmadan önce)
 */
export async function lockDebtorIdentitiesInTx(
  tx: Prisma.TransactionClient, tenantId: string, identityNos: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  for (const no of [...new Set(identityNos.map(normalizeDebtorIdentityNo).filter(Boolean))].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`debtor-identity:${tenantId}:${no}`}, 0))`;
  }
}

/**
 * Büro + normalleştirilmiş ad başına işlem ömürlü danışma kilidi: kimliksiz borçluyu aynı adla aynı anda ekleyen istekler sıraya girer, ikincisi
 * birincinin kaydını görüp "benzer isim" incelemesine düşer.
 *
 * Çağrıldığı yerler:
 * - DebtorService.create() → POST /debtors (kimlik numarası yok, `forceCreate` yok)
 */
export async function lockDebtorNameInTx(tx: Prisma.TransactionClient, tenantId: string, normalizedName: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`debtor-name:${tenantId}:${normalizedName}`}, 0))`;
}

/** Gün ya da tam zaman taşıyan ISO tarihini Prisma'nın beklediği Date'e çevirir; verilmeyen alan `undefined`, silinen alan `null` kalır. */
export function debtorDateInput(value: string | null | undefined, label: string): Date | null | undefined {
  if (value === undefined || value === null) return value;
  const day = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(value);
  const date = new Date(value);
  const calendar = day ? new Date(Date.UTC(+day[1], +day[2] - 1, +day[3])) : null;
  // Date, 30 Şubat gibi günleri sonraki aya kaydırır; gün takvimde yoksa reddedilir.
  if (!calendar || Number.isNaN(date.getTime()) || calendar.getUTCMonth() !== +day![2] - 1 || calendar.getUTCDate() !== +day![3]) {
    throw new BadRequestException(`${label} geçerli bir tarih değil (YYYY-AA-GG)`);
  }
  return date;
}
