import {
  CLIENT_CASE_MEMBERSHIP_ROLES,
  clientCaseCountSql,
  clientCaseMembershipWhere,
  countClientCases,
  isClientCaseMembershipRole,
  mergeClientCaseCounts,
  resolveClientCaseRole,
  withClientCaseCounts,
} from '../client-case-membership';

/**
 * F06 R03 PR-6 (owner kararı CL-R06) — müvekkil dosya üyelik kuralının saf sözleşmesi.
 * Gerçek veritabanı davranışı (boş `Case.clientId`, büro sınırı, görünüm kapsamı) ayrı db-gated spec'te ölçülür.
 */
describe('CL-R06 müvekkil dosya üyeliği — saf yardımcılar', () => {
  it('rol kümesi yalnız ALACAKLI ve ORTAK_ALACAKLI', () => {
    expect([...CLIENT_CASE_MEMBERSHIP_ROLES]).toEqual(['ALACAKLI', 'ORTAK_ALACAKLI']);
    expect(isClientCaseMembershipRole('ALACAKLI')).toBe(true);
    expect(isClientCaseMembershipRole('ORTAK_ALACAKLI')).toBe(true);
    for (const other of ['alacakli', 'MUDAHIL', '', null, undefined, 1]) expect(isClientCaseMembershipRole(other)).toBe(false);
  });

  it('tek müvekkil süzgeci: Case.clientId YA DA alacaklı rollü CaseClient; NOT içermez', () => {
    const where = clientCaseMembershipWhere('c-1');
    expect(where).toEqual({
      OR: [
        { clientId: 'c-1' },
        { caseClients: { some: { clientId: 'c-1', role: { in: ['ALACAKLI', 'ORTAK_ALACAKLI'] } } } },
      ],
    });
    expect(JSON.stringify(where)).not.toMatch(/"NOT"|"not"|"notIn"/);
  });

  it('boş müvekkil kimliği süzgeç ÜRETMEZ (Prisma undefined süzgeci yok sayar → bütün dosyalar eşleşmemeli)', () => {
    for (const bad of ['', undefined, null]) expect(() => clientCaseMembershipWhere(bad as never)).toThrow();
  });

  it('rol çözümü: CaseClient alacaklı rolü varsa o; yalnız Case.clientId ile bağlıysa ALACAKLI', () => {
    expect(resolveClientCaseRole(['ORTAK_ALACAKLI'])).toBe('ORTAK_ALACAKLI');
    expect(resolveClientCaseRole(['ALACAKLI'])).toBe('ALACAKLI');
    expect(resolveClientCaseRole([])).toBe('ALACAKLI');
    expect(resolveClientCaseRole(['MUDAHIL'])).toBe('ALACAKLI');
    expect(resolveClientCaseRole([null, undefined])).toBe('ALACAKLI');
  });

  it('sayım birleştirme: istenen her müvekkil yer alır (satırsız 0); istenmeyen / boş kimlik yok sayılır', () => {
    const counts = mergeClientCaseCounts(['a', 'b', 'c'], [
      { clientId: 'a', count: 4 },
      { clientId: 'b', count: 1 },
      { clientId: 'x', count: 5 },
      { clientId: null as never, count: 9 },
    ]);
    expect([...counts.entries()]).toEqual([['a', 4], ['b', 1], ['c', 0]]);
  });

  it('sayım sorgusu: büro iki dalda da parametre; kimlikler TEK dizi parametresi; roller sabitten; boş Case.clientId düşmez', () => {
    const query = clientCaseCountSql('t-1', ['a', 'b'], null);
    // Parametre sırası: [büro, kimlik dizisi] × 2 dal + roller. Kimlik listesi öğe başına parametreye AÇILMAZ.
    expect(query.values).toEqual(['t-1', ['a', 'b'], 't-1', ['a', 'b'], 'ALACAKLI', 'ORTAK_ALACAKLI']);
    const text = query.sql.replace(/\s+/g, ' ');
    expect(text).toContain('FROM "Case" c WHERE c."tenantId" = ? AND c."clientId" = ANY(?::text[])');
    expect(text).toContain('FROM "CaseClient" cc JOIN "Case" c ON c."id" = cc."caseId" WHERE c."tenantId" = ? AND cc."clientId" = ANY(?::text[]) AND cc."role" IN (?,?) AND c."clientId" IS DISTINCT FROM cc."clientId"');
    expect(text).toContain('COUNT(DISTINCT m."caseId")::int AS "count"');
    expect(text).toContain('GROUP BY m."clientId"');
    // Değerler metne gömülmez (yalnız parametre); "eşit değil" karşılaştırması (NULL satırı düşürür) kullanılmaz.
    for (const literal of ['t-1', "'a'", 'ALACAKLI']) expect(query.sql).not.toContain(literal);
    expect(text).not.toMatch(/<>|!=|NOT IN/);
    // 40 000 kimlik de tek parametre (bağlama parametresi sınırı: 32 767).
    expect(clientCaseCountSql('t-1', Array.from({ length: 40_000 }, (_, n) => `c-${n}`), null).values).toHaveLength(6);
  });

  it('D05-5 sayım sorgusu: arşivli dosya İKİ dalda da sayılmaz; görünür dosya kümesi verilirse iki dalda da TEK dizi parametresi', () => {
    const flat = (query: { sql: string }) => query.sql.replace(/\s+/g, ' ');
    const open = flat(clientCaseCountSql('t-1', ['a'], null));
    expect(open.match(/AND c\."isArchived" = false/g)).toHaveLength(2);
    expect(open).not.toContain('c."id" = ANY');

    const scoped = clientCaseCountSql('t-1', ['a'], ['k-1', 'k-2']);
    expect(flat(scoped).match(/AND c\."isArchived" = false AND c\."id" = ANY\(\?::text\[\]\)/g)).toHaveLength(2);
    expect(scoped.values).toEqual(['t-1', ['a'], ['k-1', 'k-2'], 't-1', ['a'], 'ALACAKLI', 'ORTAK_ALACAKLI', ['k-1', 'k-2']]);
    // Hiç görünür dosya yoksa süzgeç KALKMAZ (boş dizi hiçbir dosyayla eşleşmez).
    const none = clientCaseCountSql('t-1', ['a'], []);
    expect(flat(none).match(/c\."id" = ANY\(\?::text\[\]\)/g)).toHaveLength(2);
    expect(none.values.filter((value) => Array.isArray(value) && value.length === 0)).toHaveLength(2);
  });

  it('D05-5 countClientCases: kapsam verilince görünür dosyalar büro + arşivsiz + kapsamla BİR kez okunur ve sayıma geçer', async () => {
    const viewScope = { createdBy: { id: 'u-1' } };
    const queryRaw = jest.fn().mockResolvedValue([{ clientId: 'a', count: 1 }]);
    const findMany = jest.fn().mockResolvedValue([{ id: 'k-1' }]);
    const db = { $queryRaw: queryRaw, case: { findMany } } as never;

    expect([...(await countClientCases(db, 't-1', ['a', 'b'], viewScope)).entries()]).toEqual([['a', 1], ['b', 0]]);
    expect(findMany.mock.calls).toEqual([[{ where: { tenantId: 't-1', isArchived: false, AND: [viewScope] }, select: { id: true } }]]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw.mock.calls[0][0].values).toEqual(clientCaseCountSql('t-1', ['a', 'b'], ['k-1']).values);

    // Sayılacak müvekkil yoksa hiçbir okuma yapılmaz; kapsam verilmemişse (undefined) sayım SÜZMESİZ yürümez.
    expect((await countClientCases(db, 't-1', [], viewScope)).size).toBe(0);
    expect([findMany.mock.calls.length, queryRaw.mock.calls.length]).toEqual([1, 1]);
    await expect(countClientCases({ $queryRaw: queryRaw } as never, 't-1', ['a'], undefined as never)).rejects.toThrow();
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('countClientCases: boş küme sorgu yapmaz; dolu küme TEK sorgu; yinelenen / boş kimlik ayıklanır; büro zorunlu', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ clientId: 'a', count: 2 }]);
    const db = { $queryRaw: queryRaw } as never;

    expect((await countClientCases(db, 't-1', [], null)).size).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();

    const counts = await countClientCases(db, 't-1', ['a', 'b', 'a', ''], null);
    expect([...counts.entries()]).toEqual([['a', 2], ['b', 0]]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw.mock.calls[0]).toHaveLength(1);
    expect(queryRaw.mock.calls[0][0].values).toEqual(['t-1', ['a', 'b'], 't-1', ['a', 'b'], 'ALACAKLI', 'ORTAK_ALACAKLI']);
    await expect(countClientCases(db, '', ['a'], null)).rejects.toThrow();
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('withClientCaseCounts: satır alanları korunur, yanıt biçimi `_count.cases`; müvekkil sayısından bağımsız TEK sorgu', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ clientId: 'c-7', count: 3 }]);
    const db = { $queryRaw: queryRaw } as never;
    const clients = Array.from({ length: 50 }, (_, i) => ({ id: `c-${i}`, name: `Sentetik ${i}` }));
    const rows = await withClientCaseCounts(db, 't-1', clients, null);
    expect(rows).toHaveLength(50);
    expect(rows[0]).toEqual({ id: 'c-0', name: 'Sentetik 0', _count: { cases: 0 } });
    expect(rows[7]).toEqual({ id: 'c-7', name: 'Sentetik 7', _count: { cases: 3 } });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw.mock.calls[0][0].values[1]).toHaveLength(50);
  });
});
