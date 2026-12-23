import { Prisma } from '@prisma/client';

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
 * Bu dosyadaki sorgularda Prisma `NOT` / `not` / `notIn` YOKTUR. Sayımdaki örtüşme (aynı dosya iki yoldan bağlı)
 * SQL `IS DISTINCT FROM` ile ayıklanır: boş (NULL) `Case.clientId` "eşit değil" karşılaştırmasındaki gibi DÜŞMEZ.
 *
 * @remarks Çağrıldığı yerler:
 *  - ClientService.findAll / search → GET /clients (`_count.cases`) — withClientCaseCounts
 *  - ClientCasesReadService.listClientCases → GET /clients/:clientId/cases — clientCaseMembershipWhere, resolveClientCaseRole
 *  - CaseService.findAll → GET /cases?clientId= (dosya listesi müvekkil süzgeci; FINAL-R01 B13-a1) — clientCaseMembershipWhere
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

export interface ClientCaseCountRow {
  clientId: string;
  count: number;
}

/** Saf birleştirme: istenen her müvekkil sonuçta yer alır (satırı olmayan 0); istenmeyen kimlik yok sayılır. */
export function mergeClientCaseCounts(clientIds: readonly string[], rows: readonly ClientCaseCountRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of clientIds) counts.set(id, 0);
  for (const row of rows) {
    if (typeof row.clientId === 'string' && counts.has(row.clientId)) counts.set(row.clientId, Number(row.count));
  }
  return counts;
}

/** Sayımın kullandığı istemci yüzeyi (PrismaService ya da transaction istemcisi). */
export type ClientCaseCountDb = Pick<Prisma.TransactionClient, '$queryRaw' | 'case'>;

/**
 * Sayım sorgusu (saf kurucu; testler metni ve parametreleri ölçer). Tablo / kolon adları şemadaki model adlarıdır
 * (`Case`, `CaseClient`; @@map / @map yok). Kimlik listesi TEK dizi parametresidir (bağlama parametresi sınırına takılmaz).
 *  - 1. dal: `Case.clientId` yoluyla bağlı dosyalar;
 *  - 2. dal: alacaklı rollü `CaseClient` dosyaları, `Case.clientId` BU müvekkil OLMAYANLAR. `IS DISTINCT FROM` boş (NULL)
 *    `Case.clientId`'yi "farklı" sayar → boş birincil müvekkilli dosya DÜŞMEZ; müvekkilin kendi birincil dosyası ikinci kez sayılmaz.
 * Büro sınırı iki dalda da dosya satırından (`CaseClient`'ta tenantId yok).
 * D05-5: iki dal da arşivli dosyayı saymaz; `visibleCaseIds` verilirse yalnız o dosyalar sayılır (`null` → süzme yok,
 * boş dizi → hiçbir dosya). Kimlikler tek dizi parametresidir.
 */
export function clientCaseCountSql(tenantId: string, clientIds: readonly string[], visibleCaseIds: readonly string[] | null): Prisma.Sql {
  const roles = Prisma.join([...CLIENT_CASE_MEMBERSHIP_ROLES]);
  const visible = visibleCaseIds === null ? Prisma.empty : Prisma.sql`AND c."id" = ANY(${[...visibleCaseIds]}::text[])`;
  return Prisma.sql`
    SELECT m."clientId" AS "clientId", COUNT(DISTINCT m."caseId")::int AS "count"
    FROM (
      SELECT c."clientId" AS "clientId", c."id" AS "caseId"
      FROM "Case" c
      WHERE c."tenantId" = ${tenantId} AND c."clientId" = ANY(${[...clientIds]}::text[])
        AND c."isArchived" = false ${visible}
      UNION ALL
      SELECT cc."clientId" AS "clientId", cc."caseId" AS "caseId"
      FROM "CaseClient" cc
      JOIN "Case" c ON c."id" = cc."caseId"
      WHERE c."tenantId" = ${tenantId}
        AND cc."clientId" = ANY(${[...clientIds]}::text[])
        AND cc."role" IN (${roles})
        AND c."clientId" IS DISTINCT FROM cc."clientId"
        AND c."isArchived" = false ${visible}
    ) m
    GROUP BY m."clientId"`;
}

/**
 * Bir müvekkil kümesi için kurala göre AYRIK dosya sayısı — küme büyüklüğünden bağımsız TEK sorgu; sayım veritabanında
 * yapılır (belleğe `CaseClient` satırı çekilmez; müvekkil listesi sayfalamasız olduğundan bu önemlidir).
 *
 * D05-5 (seçenek B) — sayı, müvekkil ekranı (GET /clients/:clientId/cases) ve dosya listesiyle (GET /cases?clientId=)
 * AYNI tanımdır: arşivli dosya hariç + aktörün görebildiği dosyalar. `viewScope` o iki okumanın kullandığı süzgeçtir
 * (CaseViewScopeService.scopeWhere; `null` → bayrak kapalı ya da büro geneli izin, süzme yok). Zorunlu parametredir:
 * kapsamı çözmeyen çağrı derlenmez, kapsam dışı dosyanın varlığı sayıyla sızmaz. Kapsam SQL'de yeniden YAZILMAZ:
 * görünür dosya kimlikleri tek kaynaktan bir kez okunur.
 */
export async function countClientCases(
  db: ClientCaseCountDb,
  tenantId: string,
  clientIds: readonly string[],
  viewScope: Prisma.CaseWhereInput | null,
): Promise<Map<string, number>> {
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('countClientCases: tenantId zorunlu');
  const ids = [...new Set(clientIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return new Map();
  const visibleCaseIds = viewScope === null
    ? null
    : (await db.case.findMany({ where: { tenantId, isArchived: false, AND: [viewScope] }, select: { id: true } })).map((row) => row.id);
  const rows = await db.$queryRaw<ClientCaseCountRow[]>(clientCaseCountSql(tenantId, ids, visibleCaseIds));
  return mergeClientCaseCounts(ids, rows);
}

/** Liste satırlarına kurala göre `_count.cases` yazar; yanıt biçimi (`_count: { cases }`) değişmez. */
export async function withClientCaseCounts<T extends { id: string }>(
  db: ClientCaseCountDb,
  tenantId: string,
  clients: T[],
  viewScope: Prisma.CaseWhereInput | null,
): Promise<Array<T & { _count: { cases: number } }>> {
  const counts = await countClientCases(db, tenantId, clients.map((client) => client.id), viewScope);
  return clients.map((client) => ({ ...client, _count: { cases: counts.get(client.id) ?? 0 } }));
}
