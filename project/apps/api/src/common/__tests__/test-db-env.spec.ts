/**
 * Test-infra fail-safe guard — resolveTestDatabaseUrl (DB-free unit).
 * Kabul: default skip · dev hukuk_db throw · non-test isim throw · güvenli disposable runs.
 */
import { resolveTestDatabaseUrl, workerDatabaseUrl } from '../../../test/test-db-env';

describe('resolveTestDatabaseUrl (test-infra fail-safe)', () => {
  it('TEST_DATABASE_URL yok → "" (gelen DATABASE_URL/.env yok sayılır)', () => {
    expect(
      resolveTestDatabaseUrl({
        DATABASE_URL: 'postgresql://postgres:1@localhost:5432/hukuk_db?schema=public',
      } as any),
    ).toBe('');
  });

  it('TEST_DATABASE_URL dev hukuk_db → THROW', () => {
    expect(() =>
      resolveTestDatabaseUrl({
        TEST_DATABASE_URL: 'postgresql://postgres:1@localhost:5432/hukuk_db?schema=public',
      } as any),
    ).toThrow(/hukuk_db|dev/i);
  });

  it('TEST_DATABASE_URL non-test isim (hukuk_prod) → THROW', () => {
    expect(() =>
      resolveTestDatabaseUrl({
        TEST_DATABASE_URL: 'postgresql://postgres:1@localhost:5432/hukuk_prod',
      } as any),
    ).toThrow(/güvenli değil|test\/gate/i);
  });

  it('TEST_DATABASE_URL güvenli disposable (hukuk_test_gate) → kendisi', () => {
    const u = 'postgresql://postgres:1@localhost:5432/hukuk_test_gate?schema=public';
    expect(resolveTestDatabaseUrl({ TEST_DATABASE_URL: u } as any)).toBe(u);
  });

  it('hukuk_*_gate kalıbı kabul edilir', () => {
    const u = 'postgresql://postgres:1@localhost:5432/hukuk_bridge_gate';
    expect(resolveTestDatabaseUrl({ TEST_DATABASE_URL: u } as any)).toBe(u);
  });

  it('yolda ikinci parça (hukuk_db/test) → THROW: Prisma ilk parçaya, yani hukuk_db\'ye bağlanırdı', () => {
    expect(() =>
      resolveTestDatabaseUrl({ TEST_DATABASE_URL: 'postgresql://postgres:1@localhost:5432/hukuk_db/test' } as any),
    ).toThrow(/yalnız veritabanı adı/);
  });

  it('geçersiz URL → THROW', () => {
    expect(() => resolveTestDatabaseUrl({ TEST_DATABASE_URL: 'not-a-url' } as any)).toThrow();
  });
});

describe('workerDatabaseUrl (CI manifest işçisi başına veritabanı)', () => {
  const base = 'postgresql://postgres:1@localhost:5432/hukuk_test?schema=public';

  it('her işçi ayrı ad alır; adresin kalanı değişmez ve ad güvenli sayılır', () => {
    const urls = [1, 2, 3].map((worker) => workerDatabaseUrl(base, worker, 3));
    expect(urls).toEqual([1, 2, 3].map((worker) => `postgresql://postgres:1@localhost:5432/hukuk_test_w${worker}?schema=public`));
    for (const url of urls) expect(resolveTestDatabaseUrl({ TEST_DATABASE_URL: url } as any)).toBe(url);
  });

  it.each([[0, 3], [4, 3], [NaN, 3], [1.5, 3], [1, 0], [1, NaN]])('işçi %p / %p → THROW (iki işçi aynı veritabanına düşemez)', (worker, workers) => {
    expect(() => workerDatabaseUrl(base, worker, workers)).toThrow(/işçi/);
  });
});
