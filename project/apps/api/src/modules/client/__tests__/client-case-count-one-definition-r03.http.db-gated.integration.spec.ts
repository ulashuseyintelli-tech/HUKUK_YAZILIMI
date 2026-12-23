// CaseModule grafiği pdf-poppler'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { ScopeWorld, buildScopeApp, createScopeWorld, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditModule } from '../../audit/audit.module';
import { AuditService } from '../../audit/audit.service';
import { CaseModule } from '../../case/case.module';
import { ClientModule } from '../client.module';
import { ClientService } from '../client.service';

/**
 * FINAL-R03 D05-5 (seçenek B) — müvekkilin dosya sayısı üç yüzeyde TEK tanım (gerçek HTTP + tek kullanımlık PostgreSQL;
 * bütün veri sentetiktir).
 *
 * Kabul: "Aynı sentetik müvekkil ve kullanıcı için üç yüzeyde eşit sayı; arşivli ve kapsam dışı dosya karşı örnekleriyle."
 * Yüzeyler: müvekkil listesi (GET /clients `_count.cases`, arama dahil) · müvekkil ekranı (GET /clients/:id/cases `total`) ·
 * dosya listesi (GET /cases?clientId= `meta.total`). Modüller gerçektir; kapsam servisi bağımlılık kurulumundan gelir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('D05-5 client case count requires TEST_DATABASE_URL in CI.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Counted = { id: string; _count?: { cases: number } };

describeDb('FINAL-R03 D05-5 — müvekkil dosya sayısı üç yüzeyde tek tanım (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  const flag = scopeFlag();
  const http = scopeHttp(() => app);
  const client: Record<'A' | 'B' | 'F', string> = { A: '', B: '', F: '' };
  const k: Record<string, string> = {};
  const lawyerOf: Record<string, string> = {};

  /** Aynı kullanıcı + müvekkil için yüzeylerin bildirdiği sayılar ve iki dosya listesinin kümeleri. */
  async function surfaces(actor: string, clientId: string) {
    const rowIn = (rows: Counted[]) => rows.find((row) => row.id === clientId)?._count?.cases;
    const list = await http.get(actor, '/clients').expect(200);
    const search = await http.get(actor, `/clients?search=${w.suffix}`).expect(200);
    const screen = await http.get(actor, `/clients/${clientId}/cases?limit=100`).expect(200);
    const cases = await http.get(actor, `/cases?clientId=${clientId}&limit=100`).expect(200);
    const keys = (rows: Array<{ id: string }>) => rows.map((row) => Object.keys(k).find((key) => k[key] === row.id) ?? row.id).sort();
    return {
      counts: { list: rowIn(list.body.data), search: rowIn(search.body.data), screen: screen.body.total, cases: cases.body.meta.total },
      screenKeys: keys(screen.body.cases),
      caseListKeys: keys(cases.body.data),
    };
  }
  const equal = (n: number) => ({ list: n, search: n, screen: n, cases: n });
  async function expectSame(actor: string, clientId: string, keys: string[]) {
    const result = await surfaces(actor, clientId);
    expect(result).toEqual({ counts: equal(keys.length), screenKeys: [...keys].sort(), caseListKeys: [...keys].sort() });
  }

  beforeAll(async () => {
    flag.off(); // varsayılan: bayrak KAPALI
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL! } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, ClientModule, CaseModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, 'd055');

    const mkClient = async (key: 'A' | 'B' | 'F', tenantId: string) => {
      client[key] = (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', name: `Sentetik ${key} ${w.suffix}` } })).id;
    };
    await mkClient('A', w.tA);
    await mkClient('B', w.tA);
    await mkClient('F', w.tB);

    for (const key of ['link', 'deny', 'resp'] as const) lawyerOf[key] = w.lawyer[key];
    for (const key of ['allow', 'creator'] as const) {
      lawyerOf[key] = (await db.lawyer.create({ data: { tenantId: w.tA, userId: w.u[key], name: 'Av', surname: 'P3', isActive: true } })).id;
    }

    const mkCase = async (
      key: string,
      primary: string | null,
      links: Array<[string, string]>,
      opts: { tenantId?: string; archived?: boolean; createdById?: string; lawyers?: string[]; staff?: string[] } = {},
    ) => {
      const row = await db.case.create({
        data: {
          tenantId: opts.tenantId ?? w.tA,
          fileNumber: `D055-${key}-${w.suffix}`,
          type: 'GENERAL_EXECUTION',
          clientId: primary,
          isArchived: opts.archived ?? false,
          createdById: opts.createdById ?? null,
        } as never,
      });
      k[key] = row.id;
      for (const [clientId, role] of links) await db.caseClient.create({ data: { caseId: row.id, clientId, role } });
      for (const name of opts.lawyers ?? []) await db.caseLawyer.create({ data: { caseId: row.id, lawyerId: lawyerOf[name] } });
      for (const staffMemberId of opts.staff ?? []) {
        await db.caseStaff.create({ data: { caseId: row.id, staffMemberId, roleOnCase: 'KONTROL', canView: true } });
      }
    };
    // link: p1, p2, o1, o2 görünür. staff: yalnız p1. deny: yalnız o2. creator: p1 (avukat) + h1 (oluşturan). resp: yalnız arşivli ar1.
    await mkCase('p1', client.A, [[client.A, 'ALACAKLI']], { lawyers: ['link', 'allow', 'creator'], staff: [w.staff.staff] });
    await mkCase('p2', client.A, [], { lawyers: ['link'] }); // yalnız Case.clientId; CaseClient satırı yok
    await mkCase('o1', client.B, [[client.B, 'ALACAKLI'], [client.A, 'ORTAK_ALACAKLI']], { lawyers: ['link'] });
    await mkCase('o2', null, [[client.A, 'ORTAK_ALACAKLI']], { lawyers: ['link', 'deny'] }); // boş birincil müvekkil
    // Kapsam dışı karşı örnekler (link için): biri birincil, biri ortak alacaklı. h1 ve ar1'de B de ortak alacaklıdır.
    await mkCase('h1', client.A, [[client.A, 'ALACAKLI'], [client.B, 'ORTAK_ALACAKLI']], { createdById: w.u.creator });
    await mkCase('h2', null, [[client.A, 'ORTAK_ALACAKLI']]);
    // Arşivli karşı örnekler: link ikisinde de avukat.
    await mkCase('ar1', client.A, [[client.A, 'ALACAKLI'], [client.B, 'ORTAK_ALACAKLI']], { archived: true, lawyers: ['link', 'resp'] });
    await mkCase('ar2', null, [[client.A, 'ORTAK_ALACAKLI']], { archived: true, lawyers: ['link'] });
    // Alacaklı olmayan rol ve başka büro: hiçbir yüzeyde sayılmaz.
    await mkCase('m1', client.B, [[client.B, 'ALACAKLI'], [client.A, 'MUDAHIL']], { lawyers: ['link'] });
    await mkCase('f1', client.F, [[client.F, 'ALACAKLI'], [client.A, 'ORTAK_ALACAKLI']], { tenantId: w.tB, lawyers: ['link'] });
  });

  afterAll(async () => {
    flag.restore();
    await app?.close();
    await w?.cleanup(async (tenants) => {
      for (const tenantId of tenants) {
        await db.caseClient.deleteMany({ where: { case: { tenantId } } }).catch(() => undefined);
      }
      for (const tenantId of tenants) {
        await db.case.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await db.client.deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
    });
    await db?.$disconnect();
  });
  afterEach(() => flag.off());

  const ALL_OPEN = ['p1', 'p2', 'o1', 'o2', 'h1', 'h2'];

  describe('dosya görünüm kapsamı AÇIK', () => {
    beforeEach(() => flag.on());

    it.each([
      ['dosyada avukat', () => w.u.link, ['p1', 'p2', 'o1', 'o2']],
      ['dosyada personel (canView)', () => w.u.staff, ['p1']],
      ['avukat + oluşturan', () => w.u.creator, ['p1', 'h1']],
      ['büro geneli izin + DENY (yalnız ilişkisi)', () => w.u.deny, ['o2']],
      ['büro geneli izin', () => w.u.allow, ALL_OPEN],
    ] as Array<[string, () => string, string[]]>)('%s: üç yüzeyde aynı sayı ve aynı dosyalar', async (_label, actor, keys) => {
      await expectSame(actor(), client.A, keys);
    });

    it('yalnız arşivli dosyada görevli kullanıcı: müvekkili görür, üç yüzeyde sayı 0', async () => {
      await expectSame(w.u.resp, client.A, []);
    });

    it('aynı listedeki ikinci müvekkilin sayısı da kendi ekranıyla aynıdır (onun gizli ve arşivli dosyası sayılmaz)', async () => {
      await expectSame(w.u.link, client.B, ['o1', 'm1']);
    });

    it('kapsam dışı karşı örnek: dosyaya atanınca sayı üç yüzeyde birlikte artar; başka kullanıcının sayısı değişmez', async () => {
      await expectSame(w.u.link, client.A, ['p1', 'p2', 'o1', 'o2']);
      const row = await db.caseLawyer.create({ data: { caseId: k.h2, lawyerId: lawyerOf.link } });
      try {
        await expectSame(w.u.link, client.A, ['p1', 'p2', 'o1', 'o2', 'h2']);
        await expectSame(w.u.staff, client.A, ['p1']);
      } finally {
        await db.caseLawyer.delete({ where: { id: row.id } });
      }
      await expectSame(w.u.link, client.A, ['p1', 'p2', 'o1', 'o2']);
    });

    it('müvekkil sayısından bağımsız sabit sorgu: görünür dosyalar bir kez okunur, sayım TEK sorgudur', async () => {
      const prisma = app.get(PrismaService, { strict: false });
      const raw = jest.spyOn(prisma, '$queryRaw');
      const find = jest.spyOn(prisma.case, 'findMany');
      const count = jest.spyOn(prisma.case, 'count');
      try {
        const rows: Counted[] = (await http.get(w.u.link, '/clients').expect(200)).body.data;
        expect(rows.map((row) => row.id).sort()).toEqual([client.A, client.B].sort());
        expect([raw.mock.calls.length, find.mock.calls.length, count.mock.calls.length]).toEqual([1, 1, 0]);
      } finally {
        raw.mockRestore();
        find.mockRestore();
        count.mockRestore();
      }
    });

    it('kapsam servisi yoksa liste ve arama 403 (fail-closed); kapsamsız sayı dönmez', async () => {
      const prisma = app.get(PrismaService, { strict: false });
      const bare = new ClientService(prisma, new AuditService(prisma), {} as never);
      const raw = jest.spyOn(prisma, '$queryRaw');
      try {
        const denied = { status: 403, response: { code: 'CASE_VIEW_SCOPE_UNRESOLVED' } };
        await expect(bare.readInternalClients(w.tA, w.u.link)).rejects.toMatchObject(denied);
        await expect(bare.readInternalClients(w.tA, w.u.link, undefined, w.suffix)).rejects.toMatchObject(denied);
        expect(raw).not.toHaveBeenCalled();
      } finally {
        raw.mockRestore();
      }
    });
  });

  describe('dosya görünüm kapsamı KAPALI (bugünkü varsayılan)', () => {
    it.each([
      ['dosyada avukat', () => w.u.link],
      ['dosyada personel (canView)', () => w.u.staff],
      ['yalnız arşivli dosyada görevli', () => w.u.resp],
    ] as Array<[string, () => string]>)('%s: üç yüzeyde büronun arşivsiz dosyaları', async (_label, actor) => {
      await expectSame(actor(), client.A, ALL_OPEN);
    });

    it('arşivli karşı örnek: arşive alınan dosya üç yüzeyden birlikte düşer, geri alınınca birlikte döner', async () => {
      await expectSame(w.u.link, client.A, ALL_OPEN);
      await db.case.update({ where: { id: k.p2 }, data: { isArchived: true } });
      try {
        await expectSame(w.u.link, client.A, ALL_OPEN.filter((key) => key !== 'p2'));
      } finally {
        await db.case.update({ where: { id: k.p2 }, data: { isArchived: false } });
      }
      await expectSame(w.u.link, client.A, ALL_OPEN);
      // Arşivli dosyalar vardır ve bu kullanıcıya görünürdür; yalnız "arşiv dahil" istenince listeye girer.
      const withArchive = await http.get(w.u.link, `/cases?clientId=${client.A}&includeArchived=true&limit=100`).expect(200);
      expect(withArchive.body.meta.total).toBe(ALL_OPEN.length + 2);
    });

    it('başka büronun kullanıcısı yalnız kendi müvekkilini ve kendi dosyasını sayar', async () => {
      const own = await db.lawyer.create({ data: { tenantId: w.tB, userId: w.v.nobody, name: 'Av', surname: 'P3', isActive: true } });
      await db.caseLawyer.create({ data: { caseId: k.f1, lawyerId: own.id } });
      await expectSame(w.v.nobody, client.F, ['f1']);
      const rows: Counted[] = (await http.get(w.v.nobody, '/clients').expect(200)).body.data;
      expect(rows.map((row) => row.id)).toEqual([client.F]);
    });
  });
});
