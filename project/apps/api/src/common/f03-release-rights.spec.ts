/**
 * Kısıtlı profilin tek hak listesi (K-YETKI): R06 migration'larının açtığı her tablo ve sütun sınıflıdır; operatör dosyası listeyle birebir aynıdır.
 * Migration'lar dosyadan okunur: yeni tablo ya da sütun, sınıflanana kadar bu testi düşürür.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma } from '@prisma/client';
import { F03_CLOSED_READ_COLUMNS, F03_DB_READ_RIGHTS } from './__tests__/f03-read-rights';
import { F03_RELEASE_CLOSED, F03_RELEASE_FIRST_MIGRATION, F03_RELEASE_RIGHTS, releaseGrants } from './f03-release-rights';
import { F03_DB_WRITE_RIGHTS } from './f03-write-matrix';

const root = resolve(__dirname, '../..');
const migrations = readdirSync(resolve(root, 'prisma/migrations')).filter((name) => /^\d/.test(name) && name >= F03_RELEASE_FIRST_MIGRATION)
  .map((name) => readFileSync(resolve(root, 'prisma/migrations', name, 'migration.sql'), 'utf8').replace(/--.*$/gm, ''));
const created = migrations.flatMap((sql) => [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"(\w+)"/g)].map(([, table]) => table));
const added = migrations.flatMap((sql) => [...sql.matchAll(/ALTER TABLE "(\w+)"([^;]*)/g)].flatMap(([, table, body]) => [...body.matchAll(/ADD COLUMN\s+(?:IF NOT EXISTS )?"(\w+)"/g)].map(([, column]) => [table, column] as const)));
const model = Object.fromEntries(Prisma.dmmf.datamodel.models.map((item) => [
  item.dbName ?? item.name, item.fields.filter((field) => field.kind !== 'object').map((field) => field.dbName ?? field.name),
]));

describe('F03 kısıtlı profil — R06 yeni tablo ve sütunlarının tek hak listesi', () => {
  it('migration dosyaları gerçekten okundu', () => {
    expect(created).toEqual(expect.arrayContaining(['CaseSecurityDeposit', 'OwnerConfirmation', 'rate_proposal']));
    expect(added.map((item) => item.join('.'))).toEqual(expect.arrayContaining(['ClaimItem.nafakaPeriodKey', 'rate_schedule.proposalId', 'Collection.designationBasis']));
  });

  it('her yeni tablo ya istenen dar hakla ya da nedeniyle kapalı yazılıdır; ikisi birden değil', () => {
    expect(created.filter((table) => Number(table in F03_RELEASE_RIGHTS) + Number(table in F03_RELEASE_CLOSED) !== 1)).toEqual([]);
    expect(Object.keys(F03_RELEASE_CLOSED).filter((table) => !created.includes(table))).toEqual([]);
    expect(Object.keys(F03_RELEASE_CLOSED).filter((table) => table in F03_DB_READ_RIGHTS || table in F03_DB_WRITE_RIGHTS)).toEqual([]);
  });

  it('eklenen her sütun ya okunur ya adıyla kapalıdır ya da okunmayan tablodadır', () => {
    const open = added.filter(([table, column]) => {
      const reads = F03_DB_READ_RIGHTS[table];
      if (!reads || reads === true) return false; // tablo hiç okunmuyor ya da bütün okunuyor
      return !(F03_RELEASE_RIGHTS[table]?.SELECT ?? []).includes(column) && !(F03_CLOSED_READ_COLUMNS[table] ?? []).includes(column);
    });
    expect(open.map((item) => item.join('.'))).toEqual([]);
  });

  it('istenen haklar modeldeki sütunlardır; silme, tablo düzeyi ve politikada zaten olan okuma istenmez', () => {
    for (const [table, rights] of Object.entries(F03_RELEASE_RIGHTS)) {
      for (const [operation, columns] of Object.entries(rights)) {
        expect(['SELECT', 'INSERT', 'UPDATE']).toContain(operation);
        expect(columns.filter((column) => !model[table]?.includes(column))).toEqual([]);
      }
      const known = F03_DB_READ_RIGHTS[table];
      expect((rights.SELECT ?? []).filter((column) => known === true || known?.includes(column))).toEqual([]);
    }
    expect(Object.entries(F03_RELEASE_RIGHTS).filter(([, rights]) => rights.UPDATE).map(([table, rights]) => [table, rights.UPDATE])).toEqual([['PermissionGrant', ['updatedAt', 'validUntil']]]);
  });

  it('operatör dosyasındaki haklar ve kapalı tablolar listeyle birebir aynıdır', () => {
    const sql = readFileSync(resolve(root, 'scripts/f03-rights-r06.sql'), 'utf8').replace(/\r/g, '');
    expect([...sql.matchAll(/^ {4}'((?:SELECT|INSERT|UPDATE) .*)',?$/gm)].map(([, line]) => line)).toEqual(releaseGrants());
    const closed = /closed_tables\s+text\[\] := ARRAY\[([^\]]*)\]/.exec(sql)![1];
    expect([...closed.matchAll(/'(\w+)'/g)].map(([, table]) => table)).toEqual(Object.keys(F03_RELEASE_CLOSED));
  });
});
