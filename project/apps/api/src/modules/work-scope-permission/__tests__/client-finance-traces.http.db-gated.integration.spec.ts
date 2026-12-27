/**
 * Owner kararı 27.12.2026, soru 17 (B) — tutar yazmadan da B'yi ele veren izler (bağımsız inceleme Y1–Y4 ve incelemede ölçülmeyen yerler).
 * Ölçü: yalnız A izinli kişi, B'nin mali kaydı varken ve yokken AYNI yanıtı alır. Düzenek: `client-finance-world.fixture.ts`.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { automationExpenseSetMetadata } from '../../expense-request/automatic-stage-expense-set';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Müvekkil mali iz testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';
const MONTHLY = 'CLIENT_STATEMENT_MONTHLY_DELIVERY';
const MISSING = 'cmolmayankayit00000000000';
const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];

dbDescribe('Soru 17 — müvekkil mali kaydının varlığını açan izler (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = { [SWITCH]: process.env[SWITCH], [MONTHLY]: process.env[MONTHLY] };
  const id = (key: string) => w.ids.get(key)!;
  const kind = (res: request.Response) => [res.status, res.body.code];

  beforeAll(() => w.start());
  afterAll(async () => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await w.stop();
    await db.$disconnect();
  });
  beforeEach(async () => { delete process.env[SWITCH]; await w.revokeAll(); });

  const nativeSet = async (clientId: string) => (await db.clientStatementNativeSet.create({ data: {
    tenantId: w.tenantId, clientId, periodStart: new Date('2026-10-31T21:00:00Z'), periodEnd: new Date('2026-11-30T20:59:59.999Z'), sourceCutAt: new Date(),
    sourceCaseIds: [], memberCount: 1, memberHash: 'a'.repeat(64), generatedById: w.admin.userId,
  } })).id;

  it('Y1 — bildirim merkezi: başarısız aylık teslim yalnız izinli müvekkilde görünür', async () => {
    for (const [tag, clientId] of [['KA', w.a], ['KB', w.b]] as const) await db.clientStatementDeliveryLedger.create({ data: {
      tenantId: w.tenantId, clientId, statementId: id(`clientStatement:${tag}`), periodKey: '2026-11', dedupeKey: `teslim-${tag}-${w.suffix}`,
      status: 'FAILED', attempts: 2, recipientEmail: `${tag.toLowerCase()}@example.test`,
    } });
    const seen = async () => {
      const res = await w.get(w.admin, '/client-notifications/overview');
      expect(res.status).toBe(200);
      const rows: Array<{ statementId: string }> = res.body.data.monthlyDeliveries;
      return ['KA', 'KB'].filter((tag) => rows.some((row) => row.statementId === id(`clientStatement:${tag}`)));
    };
    expect(await seen()).toEqual([]);
    await w.allow(w.admin, w.a);
    expect(await seen()).toEqual(['KA']);
    await w.allow(w.admin, w.b);
    expect(await seen()).toEqual(['KA', 'KB']);
  });

  it('Y2 — dosya ekstre listesi: ekstre olsun olmasın, hangi durum sorulursa sorulsun aynı ret', async () => {
    for (const who of [w.partner, w.admin]) {
      await w.allow(who, w.a);
      for (const status of ['', '?status=ACTIVE', '?status=VOID', '?status=SUPERSEDED']) {
        for (const caseId of [w.kb, w.kab]) expect(kind(await w.get(who, `/client-statements/case/${caseId}${status}`))).toEqual(DENIED);
        expect((await w.get(who, `/client-statements/case/${w.ka}${status}`)).status).toBe(200);
      }
    }
  });
});
