import { countSql, liveImpactCountItems, renderPsqlFile } from '../live-impact-count.core';

/** S4 / S14 / S51: sayım dosyası yalnız sayı döndürür ve yazamaz. Sayıların doğruluğu db-gated testtedir. */
describe('canlı etki sayımı — üretilen psql dosyası', () => {
  const items = liveImpactCountItems();
  const file = renderPsqlFile(items);
  const withoutComments = file.split('\n').filter((line) => !line.startsWith('--') && !line.startsWith('\\')).join('\n');

  it('talimattaki sekiz konuyu ve FAIZ / BELGE yayın notlarının istediği iki sayımı kapsar', () => {
    expect(items.map((item) => item.key)).toEqual(['ORAN', 'ORAN_HESAP', 'BAKIYE', 'IPTAL', 'ESKI_TAHSILAT', 'MAHSUP', 'KAPANIS', 'MUVEKKIL', 'TK21', 'CELISKILI_FAIZ', 'FAIZ_DURUS', 'KART_KALEM']);
  });

  it('her ölçüt sabit ad ve tek sayımdır; sütun değeri döndüren ölçüt yazılamaz', () => {
    for (const item of items) {
      expect(new Set(item.measures.map(([label]) => label)).size).toBe(item.measures.length);
      for (const [, count] of item.measures) expect(count).toMatch(/^count\((\*|DISTINCT \w+)\) FROM /);
      const final = countSql(item).slice(item.source.length);
      expect(final.match(/::bigint AS adet/g)).toHaveLength(item.measures.length);
    }
  });

  it('tek salt okunur işlemdir, ROLLBACK ile biter, yazan komut taşımaz', () => {
    expect(withoutComments.match(/\bBEGIN\b/g)).toHaveLength(1);
    expect(withoutComments).toContain('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;');
    expect(withoutComments.trim().endsWith('ROLLBACK;')).toBe(true);
    // Ölçüt adları ('…') komut değildir: "doğrulanmış" sözcüğündeki "do" yanlış eşleşir
    expect(withoutComments.replace(/'(?:[^']|'')*'/g, "''")).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY|COMMIT|CALL|DO|NOTIFY|nextval|setval|dblink)\b/i);
  });

  it('hata metni veri sızdırmaz: yalnız hata kodu yazılır, okunamayan kalem BİLİNMİYOR olur', () => {
    expect(file).toContain('\\set VERBOSITY sqlstate');
    expect(file).toContain('\\set SHOW_CONTEXT never');
    for (const item of items) expect(file).toContain(`\\echo ${item.key}'|BİLİNMİYOR|hata' :SQLSTATE`);
  });
});
