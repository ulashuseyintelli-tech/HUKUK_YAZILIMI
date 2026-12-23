import type { PrismaClient } from "@prisma/client";

/**
 * K-EK-09 testlerinin ortak yardımcısı (spec değil; yeni kural tanımlamaz) — verilen büroların BÜTÜN satırlarının özeti:
 * `tenantId` taşıyan her tablo + yalnız `caseId` taşıyan her tablo. Bir istekten önce ve sonra aynıysa istek hiçbir tabloya
 * yazmamıştır. Sayım değil satır İÇERİĞİ karşılaştırılır: değişen, silinen ve eklenen satır (denetim kaydı, onay talebi ve
 * geçmiş dahil) farkı ortaya çıkarır.
 */
export function officeFingerprint(db: () => PrismaClient, tenantIds: () => string[]): () => Promise<string> {
  let sql = "";
  return async () => {
    if (!sql) {
      const rows = await db().$queryRaw<Array<{ table_name: string; columns: string[] }>>`
        SELECT c.table_name::text AS table_name, array_agg(c.column_name::text) AS columns
        FROM information_schema.columns c
        JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = current_schema() AND c.column_name IN ('tenantId', 'caseId')
        GROUP BY c.table_name ORDER BY c.table_name`;
      if (rows.length < 150) throw new Error(`Satır özeti boş kanıt üretir: yalnız ${rows.length} tablo bulundu.`);
      sql = rows
        .map(({ table_name: name, columns }) => {
          const where = columns.includes("tenantId") ? `t."tenantId" = ANY($1)` : `t."caseId" IN (SELECT id FROM "Case" WHERE "tenantId" = ANY($1))`;
          return `SELECT '${name}' AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '-') AS h FROM "${name}" t WHERE ${where}`;
        })
        .join(" UNION ALL ");
    }
    const result = await db().$queryRawUnsafe<Array<{ n: string; h: string }>>(sql, tenantIds());
    return JSON.stringify(result.filter((r) => r.h !== "-").sort((a, b) => (a.n < b.n ? -1 : 1)));
  };
}
