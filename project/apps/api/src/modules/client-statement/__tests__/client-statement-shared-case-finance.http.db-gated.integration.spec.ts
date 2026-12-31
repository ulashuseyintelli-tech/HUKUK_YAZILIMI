/**
 * Soru 61 (A) + 50 (A) — genel ekstre müvekkilin BÜTÜN dosyalarını kapsar. Ortak dosyanın öteki müvekkilinde mali izni olmayan kişi
 * ekstre oluşturamaz, yenileyemez; yanıt ortak dosyada tahsilat olsun olmasın aynıdır (mahsupsuz eski tahsilatın varlığı reddin nedeninden
 * okunamaz). İzni tam olan kişi nedeni görür. Gerçek AppModule + HTTP + PostgreSQL; veri sentetik.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { Prisma, PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { buildMonthlyStatementSplitTask } from '../client-statement-monthly-split-trace';
import { CaseRecoveryWorld, RecoveryCase } from '../../work-scope-permission/__tests__/case-recovery-world.fixture';
import { Person } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Ortak dosyalı ekstre testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const PERIOD = { periodStart: '2026-08-01T00:00:00.000Z', periodEnd: '2026-08-31T23:59:59.999Z' };
const OLD_PERIOD = { periodStart: '2026-05-01T00:00:00.000Z', periodEnd: '2026-05-31T23:59:59.999Z' };
const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];
const UNLEDGERED = /mahsup kaydı olmayan eski tahsilat/;

dbDescribe('Soru 61 — genel ekstrenin yanıtı ortak dosyadaki tahsilatı söylemez', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CaseRecoveryWorld(db, url!, false);
  let old: string;

  beforeAll(async () => {
    await w.start();
    await w.allow(w.partner, w.a); // yalnız A
    for (const client of [w.a, w.b]) await w.allow(w.second, client);
    const made = await w.post(w.second, `/client-statements/client/${w.a}`, OLD_PERIOD);
    expect([made.status, made.body.message]).toEqual([201, undefined]);
    old = made.body.id;
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const ROUTES: Record<string, () => string> = {
    'genel ekstre': () => `/client-statements/client/${w.a}`,
    'genel ekstre yenileme': () => `/client-statements/${old}/supersede`,
    'para birimi başına ekstre': () => `/client-statement-sets/client/${w.a}`,
  };
  const answers = async (who: Person) => {
    const out: Record<string, [number, string]> = {};
    for (const [name, path] of Object.entries(ROUTES)) { const res = await w.post(who, path(), PERIOD); out[name] = [res.status, res.text]; }
    return out;
  };
  const unledgered = (target: RecoveryCase) => db.collection.create({ data: {
    tenantId: w.tenantId, caseId: target.id, caseDebtorId: target.caseDebtorId, amount: new Prisma.Decimal(8123.45), currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA',
    date: new Date('2026-08-10'), idempotencyKey: `u-${target.id}`, status: 'CONFIRMED', confirmedAt: new Date(),
  } as never });

  it('yalnız A izinli ortak, ortak dosyaya mahsupsuz tahsilat yazılmadan önce ve sonra aynı yanıtı alır; hiçbir ekstre yazılmaz', async () => {
    const count = () => Promise.all([db.clientStatement.count({ where: { tenantId: w.tenantId } }), db.clientStatementNativeSet.count({ where: { tenantId: w.tenantId } })]);
    const rows = await count();
    const before = await answers(w.partner);
    await unledgered(w.shared);
    const after = await answers(w.partner);
    expect(after).toEqual(before);
    for (const [name, [status, text]] of Object.entries(after)) expect([name, status, JSON.parse(text).code, UNLEDGERED.test(text)]).toEqual([name, ...DENIED, false]);
    expect(await count()).toEqual(rows);
    expect((await w.get(w.partner, `/client-statements/${old}`)).status).toBe(200); // var olan ekstreyi okuması değişmez
  });

  it('iki müvekkilde de izinli ortak nedeni görür', async () => {
    for (const [name, [status, text]] of Object.entries(await answers(w.second))) expect([name, status, UNLEDGERED.test(text)]).toEqual([name, 409, true]);
  });

  it('aylık koşunun gönderilmeyen ekstre için açtığı görev, mali izni olmayan kişiye tahsilatın varlığını söylemez', async () => {
    const task = buildMonthlyStatementSplitTask({ tenantId: w.tenantId, clientId: w.a, clientName: 'Sentetik Birinci', periodKey: '2026-08' });
    const { id } = await db.task.create({ data: task });
    const seen = await w.get(w.admin, `/tasks/${id}`);
    expect([seen.status, seen.text.includes('Aylık ekstre gönderilmedi')]).toEqual([200, true]); // ölçü duyarlıdır: görev izinsiz yöneticiye açıktır
    expect(seen.text).not.toMatch(/tahsil|mahsu[bp]|anapara|faiz/i);
  });

  it('aylık koşunun yanıtı, ortak dosyada mahsupsuz tahsilat olsun olmasın yalnız bir müvekkilde izinli ortağa aynıdır', async () => {
    const saved = process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY;
    process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = 'true';
    try {
      const client = async (name: string) => (await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', displayName: name, firstName: 'Sentetik', lastName: name, email: `${name.toLowerCase()}@example.test` } as never })).id;
      const [paid, unpaid, solo] = [await client('Tahsilatli'), await client('Tahsilatsiz'), await client('Tekbasina')];
      const target = await w.rich('TK1', [paid, w.b], 'NO_INTEREST');
      await w.rich('TK2', [unpaid, w.b], 'NO_INTEREST');
      await w.rich('TK3', [solo], 'NO_INTEREST');
      for (const id of [paid, unpaid, solo]) { await w.allow(w.partner, id); await w.allow(w.second, id); }
      const now = new Date();
      await db.collection.create({ data: {
        tenantId: w.tenantId, caseId: target.id, caseDebtorId: target.caseDebtorId, amount: new Prisma.Decimal(777.43), currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA',
        date: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 10)), idempotencyKey: `k-${target.id}`, status: 'CONFIRMED', confirmedAt: now,
      } as never });
      const outcomes = async (who: Person) => {
        const run = await w.post(who, '/client-statements/monthly-delivery/run-now', {});
        expect([run.status, run.body.result.enabled]).toEqual([201, true]);
        const of = (id: string) => run.body.result.targets.filter((row: { clientId: string }) => row.clientId === id).map((row: { outcome: string; reason?: string }) => [row.outcome, row.reason ?? null]);
        return { result: run.body.result, paid: of(paid), unpaid: of(unpaid), solo: of(solo) };
      };
      const limited = await outcomes(w.partner);
      expect(limited.paid).toEqual(limited.unpaid);
      expect(limited.paid).toEqual([]);
      expect(limited.solo).toHaveLength(1); // yalnız kendi dosyası olan müvekkilin satırı kalır
      expect([limited.result.incomplete, limited.result.reconciliationRequired, limited.result.scanned]).toEqual([true, 0, limited.result.targets.length]);
      const full = await outcomes(w.second); // ölçü duyarlıdır: bütün ilgililerde izinli kişi nedeni görür
      expect(full.paid).toEqual([['RECONCILIATION_REQUIRED', 'statement-collection-split-unverified']]);
      expect(full.unpaid[0][0]).not.toBe('RECONCILIATION_REQUIRED');
      // Z-5: koşunun yazdığı ekstre tahsilatsız ikizde vardır, ötekinde yoktur; liste bunu yalnız bütün ilgililerde izinli kişiye söyler.
      const listOf = async (who: Person, id: string) => { const res = await w.get(who, `/client-statements/client/${id}`); return [res.status, res.body.code ?? res.body.length]; };
      expect([await listOf(w.second, paid), await listOf(w.second, unpaid)]).toEqual([[200, 0], [200, 1]]);
      expect([await listOf(w.partner, paid), await listOf(w.partner, unpaid), await listOf(w.partner, solo)]).toEqual([DENIED, DENIED, [200, 1]]);
    } finally {
      if (saved === undefined) delete process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY; else process.env.CLIENT_STATEMENT_MONTHLY_DELIVERY = saved;
    }
  });

  it('dosyaları yalnız kendisinin olan müvekkilde izinli kişinin ekstresi etkilenmez', async () => {
    const { id: solo } = await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik Yalnız', firstName: 'Sentetik', lastName: 'Yalnız' } as never });
    await w.rich('TS', [solo], 'NO_INTEREST');
    await w.allow(w.partner, solo);
    const res = await w.post(w.partner, `/client-statements/client/${solo}`, PERIOD);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
  });
});
