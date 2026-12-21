import type { Prisma } from '@prisma/client';

/**
 * F06 R03 PR-6 (owner kararı CL-R06) — "bir müvekkilin dosyası" kuralının TEK kaynağı.
 *
 * Kural: dosya müvekkile aittir ⇔ `Case.clientId` o müvekkildir YA DA `CaseClient` tablosunda o müvekkil
 * ALACAKLI / ORTAK_ALACAKLI rolüyle kayıtlıdır. Ortak alacaklı yalnız `CaseClient`'ta bulunur (`Case.clientId`
 * yalnız ilk alacaklıdır); bu yüzden yalnız `Case.clientId`'ye bakan okuma ortak alacaklının dosyasını göremez.
 *
 * Kapsam: yalnız ölçülmüş okuma noktaları (müvekkil listesi dosya sayısı, müvekkilin dosyaları okuması).
 * Müvekkil portalı ve ekstre bu kuralın DIŞINDADIR. Yetki / kapsam ÜRETMEZ; yalnız üyelik süzgecidir.
 *
 * Rol sabiti neden burada: `CaseClient.role` şemada serbest `String`'tir (enum yok) ve depoda dışa açık ortak bir
 * sabit yoktur — `expense-request/expense-target.ts` aynı iki değeri dosya içi sabit dizi olarak taşır (dışa
 * verilmez; ayrıca masraf modülü başka fazın dosyasıdır, müvekkil modülünün ona bağlanması ters bağımlılık olur).
 * Bu yüzden müvekkil modülü kendi tek sabitini tanımlar.
 *
 * Bu dosyadaki sorgularda `NOT` / `not` / `notIn` YOKTUR: `Case.clientId` boş (NULL) olan dosyalar "eşit değil"
 * süzgeciyle düşmesin diye örtüşme (aynı dosya iki yoldan bağlı) bellekte, açık eşitlikle ayıklanır.
 *
 * @remarks Çağrıldığı yerler:
 *  - ClientService.findAll / search → GET /clients (`_count.cases`) — countClientCases
 *  - ClientCasesReadService.listClientCases → GET /clients/:clientId/cases — clientCaseMembershipWhere, resolveClientCaseRole
 */
export const CLIENT_CASE_MEMBERSHIP_ROLES = ['ALACAKLI', 'ORTAK_ALACAKLI'] as const;
export type ClientCaseMembershipRole = (typeof CLIENT_CASE_MEMBERSHIP_ROLES)[number];

export function isClientCaseMembershipRole(role: unknown): role is ClientCaseMembershipRole {
  return typeof role === 'string' && (CLIENT_CASE_MEMBERSHIP_ROLES as readonly string[]).includes(role);
}

/** Tek müvekkil için dosya üyelik süzgeci. Büro sınırı (tenantId) çağıranın `where`'inde AYRICA yer alır. */
export function clientCaseMembershipWhere(clientId: string): Prisma.CaseWhereInput {
  if (typeof clientId !== 'string' || !clientId) {
    // Prisma `undefined` süzgeci yok sayar; boş kimlik bütün dosyalarla eşleşmemeli.
    throw new Error('clientCaseMembershipWhere: clientId zorunlu');
  }
  return {
    OR: [
      { clientId },
      { caseClients: { some: { clientId, role: { in: [...CLIENT_CASE_MEMBERSHIP_ROLES] } } } },
    ],
  };
}

/**
 * Müvekkilin dosyadaki rolü. `CaseClient`'ta alacaklı rolüyle satırı varsa o rol; yalnız `Case.clientId` ile
 * bağlıysa (satır yok ya da satırın rolü alacaklı rollerinden biri değil) ALACAKLI.
 */
export function resolveClientCaseRole(caseClientRoles: ReadonlyArray<string | null | undefined>): ClientCaseMembershipRole {
  if (caseClientRoles.includes('ALACAKLI')) return 'ALACAKLI';
  if (caseClientRoles.includes('ORTAK_ALACAKLI')) return 'ORTAK_ALACAKLI';
  return 'ALACAKLI';
}

export interface ClientCasePrimaryCountRow {
  clientId: string | null;
  count: number;
}
export interface ClientCaseMembershipRow {
  clientId: string;
  caseId: string;
  /** Aynı dosyanın `Case.clientId` değeri (boş olabilir). */
  casePrimaryClientId: string | null;
}

/**
 * Saf birleştirme: müvekkil başına AYRIK dosya sayısı = `Case.clientId` sayısı + `Case.clientId`'si BU müvekkil
 * OLMAYAN (başka müvekkil ya da boş) ayrık alacaklı `CaseClient` dosyaları. İstenen her müvekkil sonuçta yer alır (0 dahil).
 */
export function mergeClientCaseCounts(
  clientIds: readonly string[],
  primary: readonly ClientCasePrimaryCountRow[],
  memberships: readonly ClientCaseMembershipRow[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of clientIds) counts.set(id, 0);
  for (const row of primary) {
    if (row.clientId && counts.has(row.clientId)) counts.set(row.clientId, (counts.get(row.clientId) ?? 0) + row.count);
  }
  const seen = new Set<string>();
  for (const row of memberships) {
    if (!counts.has(row.clientId)) continue;
    // Dosya zaten `Case.clientId` yoluyla sayıldı → ikinci kez sayılmaz (açık eşitlik; boş değer eşleşmez, satır kalır).
    if (row.casePrimaryClientId === row.clientId) continue;
    const key = `${row.clientId}\u0000${row.caseId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts.set(row.clientId, (counts.get(row.clientId) ?? 0) + 1);
  }
  return counts;
}

type ClientCaseCountDb = Pick<Prisma.TransactionClient, 'case' | 'caseClient'>;

/**
 * Bir müvekkil kümesi için kurala göre dosya sayısı — küme büyüklüğünden bağımsız İKİ sorgu (müvekkil başına sorgu yok).
 * Değişmeyen mevcut davranış (`_count.cases` ile aynı): arşivli dosyalar SAYILIR, dosya görünüm kapsamı UYGULANMAZ.
 * Büro sınırı her iki sorguda da açıktır (`CaseClient`'ta tenantId yok → bağlı dosyadan).
 */
export async function countClientCases(
  db: ClientCaseCountDb,
  tenantId: string,
  clientIds: readonly string[],
): Promise<Map<string, number>> {
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('countClientCases: tenantId zorunlu');
  const ids = [...new Set(clientIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return new Map();
  const [primary, memberships] = await Promise.all([
    db.case.groupBy({
      by: ['clientId'],
      where: { tenantId, clientId: { in: ids } },
      _count: { _all: true },
    }),
    db.caseClient.findMany({
      where: { clientId: { in: ids }, role: { in: [...CLIENT_CASE_MEMBERSHIP_ROLES] }, case: { tenantId } },
      select: { clientId: true, caseId: true, case: { select: { clientId: true } } },
    }),
  ]);
  return mergeClientCaseCounts(
    ids,
    primary.map((row) => ({ clientId: row.clientId, count: row._count._all })),
    memberships.map((row) => ({ clientId: row.clientId, caseId: row.caseId, casePrimaryClientId: row.case.clientId })),
  );
}

/** Liste satırlarına kurala göre `_count.cases` yazar; yanıt biçimi (`_count: { cases }`) değişmez. */
export async function withClientCaseCounts<T extends { id: string }>(
  db: ClientCaseCountDb,
  tenantId: string,
  clients: T[],
): Promise<Array<T & { _count: { cases: number } }>> {
  const counts = await countClientCases(db, tenantId, clients.map((client) => client.id));
  return clients.map((client) => ({ ...client, _count: { cases: counts.get(client.id) ?? 0 } }));
}
