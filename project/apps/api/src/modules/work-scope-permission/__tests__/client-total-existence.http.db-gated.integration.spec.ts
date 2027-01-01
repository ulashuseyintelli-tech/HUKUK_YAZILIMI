/**
 * Soru 17 (B) — müvekkil toplamı veren uçlar, mali izni olmayan kişiye müvekkilin var olup olmadığını söylemez: dosya görünüm kapsamı
 * açıkken de var olan, başka bürodaki ve olmayan müvekkilde yanıt (durum, kod, ileti) aynıdır. İzinli kişinin yanıtı değişmez: dosyalarını
 * göremiyorsa toplam reddini alır. Gerçek AppModule + HTTP + PostgreSQL; kayıtlar sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Müvekkil varlığı testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const PERIOD = { periodStart: '2026-10-01', periodEnd: '2026-10-31' };
const NONE = 'cmolmayankayit0000000000';
const ROUTES: [string, 'get' | 'post', (client: string) => string, object?][] = [
  ['genel ekstre listesi', 'get', (c) => `/client-statements/client/${c}`],
  ['genel ekstre üretme', 'post', (c) => `/client-statements/client/${c}`, PERIOD],
  ['genel ekstre üretme, dönemsiz istek', 'post', (c) => `/client-statements/client/${c}`, {}],
  ['belge seti listesi', 'get', (c) => `/client-statement-sets/client/${c}`],
  ['belge seti üretme', 'post', (c) => `/client-statement-sets/client/${c}`, PERIOD],
  ['cari özet', 'get', (c) => `/clients/${c}/accounting/summary`],
  ['cari özet, para birimi başına', 'get', (c) => `/clients/${c}/accounting/summary/by-currency`],
  ['cari hareketler', 'get', (c) => `/clients/${c}/accounting/movements`],
  ['mahsup listesi', 'get', (c) => `/client-offsets/client/${c}`],
  ['mahsup uygunluğu', 'get', (c) => `/client-offsets/client/${c}/eligibility`],
  ['mizan, müvekkil süzgeci', 'get', (c) => `/accounting-journal/trial-balance?clientId=${c}`],
];

dbDescribe('soru 17 (B) — müvekkil toplamı uçları izinsiz kişiye müvekkilin varlığını söylemez', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
  const people: [string, Person][] = [];
  let foreign: string;

  const make = async (name: string, role: 'ADMIN' | 'USER'): Promise<Person> => {
    const email = `${name}-${w.suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: name, role } });
    const card = await db.lawyer.create({ data: { tenantId: w.tenantId, userId: user.id, name: 'Sentetik', surname: name, lawyerRank: 'PARTNER' } as never });
    return { userId: user.id, lawyerId: card.id, token: w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role, tokenVersion: user.tokenVersion }) };
  };
  const call = async (who: Person, [, verb, path, body]: (typeof ROUTES)[number], client: string) => {
    const res = verb === 'get' ? await w.get(who, path(client)) : await w.post(who, path(client), body!);
    const { timestamp: _t, path: _p, requestId: _r, ...rest } = res.body ?? {};
    return JSON.stringify([res.status, rest]).split(client).join('<müvekkil>');
  };

  beforeAll(async () => {
    await w.start();
    people.push(['görevsiz yönetici', await make('gorevsiz-yonetici', 'ADMIN')], ['görevsiz ortak', await make('gorevsiz-ortak', 'USER')]);
    const other = await db.tenant.create({ data: { name: 'Sentetik komşu', slug: `komsu-${randomUUID().slice(0, 8)}` } as never });
    foreign = (await db.client.create({ data: { tenantId: other.id, type: 'INDIVIDUAL', firstName: 'Komşu', lastName: 'Kişi', displayName: 'Komşu Kişi' } })).id;
  });
  afterEach(() => { if (saved === undefined) delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED; else process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = saved; });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  it.each(['true', 'false'])('dosya görünüm kapsamı=%s: izinsiz kişi var olan, başka bürodaki ve olmayan müvekkilde aynı yanıtı alır', async (flag) => {
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = flag;
    const different: unknown[] = [];
    for (const [who, person] of people) for (const route of ROUTES) {
      const [existing, neighbour, missing] = [await call(person, route, w.b), await call(person, route, foreign), await call(person, route, NONE)];
      if (existing !== missing || neighbour !== missing) different.push([who, route[0], existing.slice(0, 160), neighbour.slice(0, 160), missing.slice(0, 160)]);
      if (/^\[404,.*Cannot /.test(missing)) different.push([route[0], 'rota yok']);
    }
    expect(different).toEqual([]);
  });

  it('mali izinli ama dosyaları göremeyen kişi toplam reddini almayı sürdürür', async () => {
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
    const person = await make('izinli-ortak', 'USER');
    await w.allow(person, w.b); await w.allow(person, w.a);
    for (const route of ROUTES.filter(([name]) => !/^(belge seti|mizan)/.test(name))) {
      expect([route[0], await call(person, route, w.b)]).toEqual([route[0], expect.stringMatching(/^\[403,.*"CASE_VIEW_SCOPE_CLIENT_TOTAL"/)]);
    }
  });
});
