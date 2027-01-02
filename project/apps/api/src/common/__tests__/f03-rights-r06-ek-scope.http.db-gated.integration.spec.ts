/**
 * `scripts/f03-rights-r06-ek.sql` OKUMA bölümü, bütün GET rotaları taranarak: dosyanın başlığı açılan her ucu adıyla yazar (ne eksik ne
 * fazla) ve açılan uçlar müvekkil ayrımını korur. Sahibi dosyaya bağlı olmayan avans hareketi, o müvekkile mali izni olmayana açılmaz.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler yok'); } }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { NOISE } from '../../modules/work-scope-permission/__tests__/case-recovery-world.fixture';
import { ClientFinanceWorld, type Person } from '../../modules/work-scope-permission/__tests__/client-finance-world.fixture';
import { seedRestrictedReads } from './f03-rights-r06-ek.fixture';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 ek hak kapsam testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const sql = (name: string) => readFileSync(resolve(__dirname, `../../../scripts/${name}`), 'utf8');
/** Dosyaya bağlı olmayan B müvekkilinin avans hareketi: kuruşu başka hiçbir kayıtta yoktur. */
const STRANGER = 4444.37;
const STRANGER_TEXT = /4\.?444[.,]37/;
/** Dosya başlığındaki uç listesi. */
const listed = (title: string) => (sql('f03-rights-r06-ek.sql').split(title)[1] ?? '').split('\n').slice(1)
  .reduce<{ open: boolean; rows: string[] }>((all, line) => {
    const route = /^-- {3}GET (\/\S+)/.exec(line)?.[1];
    if (!all.open || !route) return { ...all, open: false };
    return { open: true, rows: [...all.rows, route] };
  }, { open: true, rows: [] }).rows.sort();

describeDb('F03 ek hak dosyası — açılan uçlar ve müvekkil ayrımı', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const w = new ClientFinanceWorld(db, TEST_DB_URL!, true);
  let role: string;
  let seeded: Awaited<ReturnType<typeof seedRestrictedReads>>;
  let jobs: { route: string; url: string }[];
  let opened: { route: string; url: string }[];
  /** Avans hareketi olmayan dosya. */
  let bare: string;

  const run = (file: string, section = '') => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('f03.app_role', ${role}, true), set_config('f03.owner_izni', '2027-01-01 sentetik izin', true), set_config('f03.ek_hak_bolum', ${section}, true)`;
    await tx.$executeRawUnsafe(sql(file));
  });

  /** Dünyanın B dosyası için ürettiği adresler A'nın dosyalarına çevrilir: izinli kişinin gerçekten yanıt alacağı kayıtlar. */
  const ownUrls = () => {
    const swap = new Map([[w.kb, w.ka], [w.kab, w.kaa], [w.b, w.a]]);
    for (const [key, value] of w.ids) {
      const own = key.endsWith(':KB') ? w.ids.get(key.replace(/:KB$/, ':KA')) : undefined;
      if (own) swap.set(value, own);
    }
    const found = new Map<string, { route: string; url: string }>();
    for (const route of w.getRoutes()) {
      const urls = w.urls(route);
      if (/expense/.test(route) && (route.match(/:/g) ?? []).length === 1) urls.push(route.replace(/^\/api/, '').replace(/:\w+/, seeded.expenseId));
      for (let url of urls) {
        for (const [from, to] of swap) url = url.split(from).join(to);
        found.set(url, { route: route.replace(/^\/api/, ''), url });
      }
    }
    return [...found.values()];
  };
  const plain = (text: string) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'AN').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/"(inputHash|snapshotHash)":"\w+"/g, '');
  const sweep = async (who: Person) => {
    const out = new Map<string, { status: number; text: string }>();
    const queue = [...jobs];
    const next = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const res = await w.get(who, job.url).buffer(true).timeout(30_000).catch((error: Error) => ({ status: 599, headers: {} as Record<string, string>, text: error.message }));
        out.set(job.url, { status: res.status, text: /json|text|html|csv/.test(String(res.headers['content-type'] ?? '')) ? plain(res.text ?? '') : '' });
      }
    };
    await Promise.all(Array.from({ length: 5 }, next));
    return out;
  };

  beforeAll(async () => {
    await w.start();
    role = (w as unknown as { f03: { role: string } }).f03.role;
    seeded = await seedRestrictedReads(db, w);
    await w.allow(w.admin, w.b);
    await w.allow(w.partner, w.a);
    // B'nin dosya bağı yoktur; avansı ve gerçekleşen masrafı A'nın dosyasında kalmıştır
    const account = await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.ka } });
    const key = `yabanci-${w.suffix}`;
    for (const row of [
      { type: 'CREDIT', amount: new Prisma.Decimal(STRANGER), source: 'manual' },
      { type: 'DEBIT', amount: new Prisma.Decimal(-STRANGER), entryKind: 'EXPENSE_ACTUAL', postingKey: key, source: `expense_actual:${key}`, sourceId: key },
    ]) {
      const ledger = await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: account.id, createdById: w.admin.userId, ...row } as never });
      await db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: ledger.id, clientId: w.b, basis: 'SELECTED', createdById: w.admin.userId } });
    }
    bare = (await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `AVANSSIZ-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: w.a, createdById: w.admin.userId } as never })).id;
    await db.caseClient.create({ data: { caseId: bare, clientId: w.a, role: 'ALACAKLI' } });
    await db.caseLawyer.createMany({ data: [w.admin, w.partner].map((who) => ({ caseId: bare, lawyerId: who.lawyerId })) });
    await run('f03-rights-r06.sql');
    jobs = ownUrls();
    for (const { route, url } of jobs.filter((job) => job.url.includes(w.kaa))) jobs.push({ route, url: url.replace(w.kaa, bare) });
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  it('dosyanın başlığı, açtığı ve içeriğini değiştirdiği bütün uçları adıyla yazar', async () => {
    const before = await sweep(w.admin);
    await run('f03-rights-r06-ek.sql', 'OKUMA');
    const after = await sweep(w.admin);
    opened = jobs.filter(({ url }) => before.get(url)!.status !== after.get(url)!.status);
    expect(opened.filter(({ url }) => before.get(url)!.status !== 403 || after.get(url)!.status !== 200).map(({ url }) => [url, before.get(url)!.status, after.get(url)!.status])).toEqual([]);
    const routes = (rows: { route: string }[]) => [...new Set(rows.map((row) => row.route))].sort();
    const changed = jobs.filter(({ route, url }) => !NOISE.test(`/api${route}`) && before.get(url)!.status === 200 && after.get(url)!.status === 200 && before.get(url)!.text !== after.get(url)!.text);
    expect({ opened: routes(opened), changed: routes(changed) }).toEqual({ opened: listed('-- AÇILAN UÇLAR'), changed: listed('-- İÇERİĞİ DEĞİŞEN UÇLAR') });
  });

  it('sahibi dosyaya bağlı olmayan avans hareketi, o müvekkile izni olmayana hiçbir uçta görünmez', async () => {
    const seen = await sweep(w.partner);
    expect([...seen].filter(([, answer]) => STRANGER_TEXT.test(answer.text)).map(([url]) => url)).toEqual([]);
    // Dosya düzeyindeki uçlar bu dosyada kapalı, yabancı hareketi olmayan dosyada açıktır
    const byCase = (caseId: string) => opened.filter(({ url }) => url.includes(caseId)).map(({ route, url }) => [route, seen.get(url)!.status, /"code":"(\w+)"/.exec(seen.get(url)!.text)?.[1]]);
    expect(byCase(w.ka).length).toBeGreaterThan(8);
    expect(byCase(w.ka).filter(([, status, code]) => status !== 403 || code !== 'CLIENT_FINANCE_SCOPE_DENIED')).toEqual([]);
    expect(byCase(w.kaa).filter(([, status]) => status !== 200)).toEqual([]);
    // Masrafın kendi ucu açıktır; dosya toplamının eksiye düşeceği yazılmaz
    const options = await w.get(w.partner, `/expense-requests/${seeded.expenseId}/payments/reversal-options`);
    expect(options.status).toBe(200);
    expect(options.text).toContain('Avans tutarı bu kurulumda gösterilmez');
    expect(options.text).not.toMatch(/advanceBefore|advanceAfter|openAmount|fileNegative|Dosyanın avans bakiyesi/);
    // Avans hareketi olmayan dosyada defter boş listedir; hareketi olan dosyada kapalı kalır
    expect((await w.get(w.partner, `/cases/${bare}/balance/ledger`)).body).toEqual([]);
    expect((await w.get(w.partner, `/cases/${w.kaa}/balance/ledger`)).body.code).toBe('ADVANCE_OWNER_UNREADABLE');
  });

  it('sahip okuması tek başına geri alınırsa dosya açık kalmaz, kapanır', async () => {
    const path = `/cases/${w.ka}/balance/expense-actual-summary`;
    expect((await w.get(w.admin, path)).body.totals).toEqual([expect.objectContaining({ amount: '4444.37', count: 1 })]);
    await db.$executeRawUnsafe(`REVOKE SELECT ("clientId") ON public."BalanceLedgerOwner" FROM "${role}"`);
    for (const who of [w.partner, w.admin]) {
      const res = await w.get(who, path);
      expect([res.status, res.body.code]).toEqual([403, 'F03_ROLE_DENIED']);
    }
    await db.$executeRawUnsafe(`GRANT SELECT ("clientId") ON public."BalanceLedgerOwner" TO "${role}"`);
  });
});
