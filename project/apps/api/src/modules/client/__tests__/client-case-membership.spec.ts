import {
  CLIENT_CASE_MEMBERSHIP_ROLES,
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

  it('sayım birleştirme: iki yoldan bağlı dosya BİR kez; boş Case.clientId düşmez; istenen her müvekkil yer alır', () => {
    const counts = mergeClientCaseCounts(
      ['a', 'b', 'c'],
      [
        { clientId: 'a', count: 2 },
        { clientId: 'b', count: 1 },
        { clientId: null, count: 9 }, // boş birincil müvekkil kimseye yazılmaz
        { clientId: 'x', count: 5 }, // istenmeyen müvekkil yok sayılır
      ],
      [
        { clientId: 'a', caseId: 'k1', casePrimaryClientId: 'a' }, // zaten birincil yoldan sayıldı
        { clientId: 'a', caseId: 'k2', casePrimaryClientId: 'b' }, // ortak alacaklı
        { clientId: 'a', caseId: 'k3', casePrimaryClientId: null }, // boş birincil → sayılır
        { clientId: 'a', caseId: 'k3', casePrimaryClientId: null }, // yinelenen satır bir kez
        { clientId: 'b', caseId: 'k2', casePrimaryClientId: 'b' },
        { clientId: 'x', caseId: 'k9', casePrimaryClientId: null },
      ],
    );
    expect([...counts.entries()]).toEqual([['a', 4], ['b', 1], ['c', 0]]);
  });

  it('countClientCases: boş küme sorgu yapmaz; dolu küme TAM iki sorgu; her sorguda büro sınırı açık; NOT yok', async () => {
    const groupBy = jest.fn().mockResolvedValue([{ clientId: 'a', _count: { _all: 1 } }]);
    const findMany = jest.fn().mockResolvedValue([{ clientId: 'a', caseId: 'k2', case: { clientId: null } }]);
    const db = { case: { groupBy }, caseClient: { findMany } } as never;

    expect((await countClientCases(db, 't-1', [])).size).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();

    const counts = await countClientCases(db, 't-1', ['a', 'b', 'a', '']);
    expect([...counts.entries()]).toEqual([['a', 2], ['b', 0]]);
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(groupBy.mock.calls[0][0].where).toEqual({ tenantId: 't-1', clientId: { in: ['a', 'b'] } });
    expect(findMany.mock.calls[0][0].where).toEqual({
      clientId: { in: ['a', 'b'] },
      role: { in: ['ALACAKLI', 'ORTAK_ALACAKLI'] },
      case: { tenantId: 't-1' },
    });
    expect(JSON.stringify([groupBy.mock.calls[0][0], findMany.mock.calls[0][0]])).not.toMatch(/"NOT"|"not"|"notIn"/);
    await expect(countClientCases(db, '', ['a'])).rejects.toThrow();
  });

  it('withClientCaseCounts: satır alanları korunur, yanıt biçimi `_count.cases`; müvekkil sayısından bağımsız iki sorgu', async () => {
    const groupBy = jest.fn().mockResolvedValue([]);
    const findMany = jest.fn().mockResolvedValue([]);
    const db = { case: { groupBy }, caseClient: { findMany } } as never;
    const clients = Array.from({ length: 50 }, (_, i) => ({ id: `c-${i}`, name: `Sentetik ${i}` }));
    const rows = await withClientCaseCounts(db, 't-1', clients);
    expect(rows).toHaveLength(50);
    expect(rows[0]).toEqual({ id: 'c-0', name: 'Sentetik 0', _count: { cases: 0 } });
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
