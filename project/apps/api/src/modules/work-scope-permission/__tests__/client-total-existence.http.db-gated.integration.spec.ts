/**
 * Soru 17 (B) — müvekkil toplamı veren uçlar, mali izni olmayan kişiye müvekkilin var olup olmadığını söylemez: dosya görünüm kapsamı
 * açıkken de var olan, başka bürodaki ve olmayan müvekkilde yanıt (durum, kod, ileti) aynıdır. İzinli kişinin yanıtı değişmez: dosyalarını
 * göremiyorsa toplam reddini alır. Tutar vermeyen mali bildirim, özel veri yetkisi ve banka hesabı uçları da müvekkil kartını göremeyen
 * kişiye (salt okuma rolü dahil) aynı ölçüyle yanıt verir. Gerçek AppModule + HTTP + PostgreSQL; kayıtlar sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, FINANCE_KEY, Person } from './client-finance-world.fixture';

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
const IBAN = 'TR330006100519786457841326';
/** Tutar vermeyen, ama müvekkil kimliği alan uçlar. */
const CARD_ROUTES: [string, 'get' | 'post' | 'put', (client: string) => string, object?][] = [
  ['mali bildirim listesi', 'get', (c) => `/client-financial-disclosures/office/clients/${c}`],
  ['mali bildirim hazırlık kaynakları', 'get', (c) => `/client-financial-disclosures/office/clients/${c}/preparation-sources`],
  ['özel veri yetkisi', 'get', (c) => `/client-special-category-access/capabilities?clientId=${c}`],
  ['banka hesapları', 'get', (c) => `/clients/${c}/bank-accounts`],
  ['banka hesabı ekleme', 'post', (c) => `/clients/${c}/bank-accounts`, { bankName: 'Sentetik Banka', iban: IBAN }],
  ['banka hesabı değiştirme', 'put', (c) => `/clients/${c}/bank-accounts/${NONE}`, { bankName: 'Sentetik Banka' }],
];

dbDescribe('soru 17 (B) — müvekkil toplamı uçları izinsiz kişiye müvekkilin varlığını söylemez', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
  const people: [string, Person][] = [];
  let foreign: string;

  const make = async (name: string, role: 'ADMIN' | 'USER' | 'VIEWER', rank: 'PARTNER' | 'LAWYER' | 'INTERN' | 'PERSONEL' = 'PARTNER'): Promise<Person> => {
    const email = `${name}-${w.suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: name, role } });
    const card = rank === 'PERSONEL'
      ? await db.staffMember.create({ data: { tenantId: w.tenantId, userId: user.id, firstName: 'Sentetik', lastName: name, staffType: 'MUHASEBE' } as never })
      : await db.lawyer.create({ data: { tenantId: w.tenantId, userId: user.id, name: 'Sentetik', surname: name, lawyerRank: rank } as never });
    return { userId: user.id, lawyerId: card.id, token: w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role, tokenVersion: user.tokenVersion }) };
  };
  const call = async (who: Person, [, verb, path, body]: (typeof CARD_ROUTES)[number], client: string) => {
    const res = verb === 'get' ? await w.get(who, path(client)) : verb === 'post' ? await w.post(who, path(client), body!)
      : await request(w.server).put(`/api${path(client)}`).set('Authorization', `Bearer ${who.token}`).send(body);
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

  it.each(['true', 'false'])('kapsam=%s: müvekkil kartını göremeyen kişi tutar vermeyen uçlarda da müvekkilin varlığını öğrenemez', async (flag) => {
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = flag;
    const blind: [string, Person][] = [['yönetici', await make(`y-${flag}`, 'ADMIN')], ['ortak', await make(`o-${flag}`, 'USER')], ['avukat', await make(`a-${flag}`, 'USER', 'LAWYER')],
      ['stajyer', await make(`s-${flag}`, 'USER', 'INTERN')], ['personel', await make(`p-${flag}`, 'USER', 'PERSONEL')], ['salt okuma', await make(`i-${flag}`, 'VIEWER', 'LAWYER')]];
    const different: unknown[] = [];
    for (const [who, person] of blind) {
      expect([who, (await w.get(person, `/clients/${w.b}`)).status]).toEqual([who, who === 'salt okuma' ? 403 : 404]);
      for (const route of CARD_ROUTES) {
        // Yetki dağıtımını yöneten yönetici, yetki verebilmek için müvekkili bilerek görür.
        if (who === 'yönetici' && route[0] === 'özel veri yetkisi') continue;
        const [existing, neighbour, missing] = [await call(person, route, w.b), await call(person, route, foreign), await call(person, route, NONE)];
        if (existing !== missing || neighbour !== missing || !/^\[40[34],/.test(missing) || /Cannot /.test(missing)) different.push([who, route[0], existing.slice(0, 160), neighbour.slice(0, 160), missing.slice(0, 160)]);
      }
      // Dosya kimliği eklenince müvekkil–dosya bağı da söylenmez.
      if (who !== 'yönetici') {
        const scoped = (caseId: string): (typeof CARD_ROUTES)[number] => ['', 'get', (c) => `/client-special-category-access/capabilities?clientId=${c}&caseId=${caseId}`];
        const [linked, unlinked] = [await call(person, scoped(w.kb), w.b), await call(person, scoped(w.ka), w.b)];
        if (linked !== unlinked) different.push([who, 'özel veri yetkisi, dosya bağı', linked, unlinked]);
      }
    }
    expect(different).toEqual([]);
    expect(await db.clientBankAccount.count({ where: { clientId: w.b, iban: IBAN } })).toBe(0);
  });

  it.each(['true', 'false'])('kapsam=%s: müvekkili gören ya da mali izni olan kişinin yanıtı değişmez', async (flag) => {
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = flag;
    const [list, sources, special, bank] = CARD_ROUTES;
    const assigned = await make(`gorevli-${flag}`, 'USER', 'LAWYER');
    await db.caseLawyer.create({ data: { caseId: w.kb, lawyerId: assigned.lawyerId } });
    const allowed = await make(`izinli-${flag}`, 'USER');
    await w.allow(allowed, w.b);
    expect(await db.permissionGrant.count({ where: { subjectUserId: assigned.userId, permissionKey: FINANCE_KEY(w.b) } })).toBe(0);
    for (const route of [list, sources]) {
      expect([route[0], await call(assigned, route, w.b)]).toEqual([route[0], expect.stringMatching(/^\[200,.*"items":\[\]/)]);
      expect([route[0], await call(allowed, route, w.b)]).toEqual([route[0], expect.stringMatching(/^\[200,/)]);
    }
    for (const route of [special, bank]) expect([route[0], await call(assigned, route, w.b)]).toEqual([route[0], expect.stringMatching(/^\[200,/)]);
    const admin = await make(`yonetim-${flag}`, 'ADMIN');
    expect([await call(admin, special, w.b), await call(admin, special, NONE)]).toEqual([expect.stringMatching(/^\[200,.*"canManage":true/), expect.stringMatching(/^\[404,/)]);
  });
});
