/**
 * R06b S27 — tarife yazımı: yetki, dayanak, önceki sürüm, denetim izi. Gerçek HTTP, gerçek PostgreSQL ve geçici tarife dizini.
 * Tarife verisi sentetiktir; depodaki tarife dosyalarına dokunulmaz.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as yaml from 'js-yaml';
import * as request from 'supertest';
import { buildScopeApp, createScopeWorld, ScopeWorld } from '../../../../test/p3-scope-world';
import { appointFinanceManager } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditModule } from '../../audit/audit.module';
import { AuditService } from '../../audit/audit.service';
import { ExpenseCalculatorService } from '../../expense-request/expense-calculator.service';
import { TariffModule } from '../tariff.module';
import { TariffService } from '../tariff.service';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Tarife değişikliği testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

/** Kural Türkiye takvimine bakar; sunucu saati UTC olsa da yıl aynı çıkmalı. */
const NOW = Number(new Intl.DateTimeFormat('en', { timeZone: 'Europe/Istanbul', year: 'numeric' }).format(new Date()));
const NEXT = NOW + 1;
const BASIS = 'Sentetik Resmî Gazete 1';
const tariff = (year: number, amount: number, version = 3) => ({
  version, year, effective_date: `${year}-01-01`,
  fixed_fees: { application_fee: { amount, label: 'Sentetik', item_type: 'FEE', applies_to: ['ILAMSIZ'] } },
  rate_fees: {}, postage: { NORMAL: { amount, label: 'Sentetik', description: 'Sentetik' } }, interest_rates: {}, penalties: {},
});

describeDb('R06b S27 — tarife değişikliği (gerçek HTTP + PostgreSQL + geçici dizin)', () => {
  jest.setTimeout(120_000);
  const env = { data: process.env.HUKUK_DATA_ROOT, ocr: process.env.HUKUK_OCR_MODELS_ROOT };
  const roots = ['data', 'ocr'].map((name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `s27-${name}-`))));
  const dir = path.join(roots[0], 'tariffs');
  const file = (name: string) => path.join(dir, name);
  const text = (name: string) => fs.readFileSync(file(name), 'utf8');
  const listing = () => Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, text(name)]));
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;

  const send = (actor: string, verb: 'post' | 'put' | 'delete', url: string, body: object = {}) =>
    request(app.getHttpServer())[verb](url).set('x-test-user-id', actor).send(body);
  const trail = () => db.auditLog.findMany({ where: { tenantId: w.tA, entityType: 'TARIFF' }, orderBy: { createdAt: 'asc' } });
  const WRITES = [
    ['oluştur', 'post', `/tariffs/${NEXT}/create`, {}],
    ['güncelle', 'put', `/tariffs/${NOW}`, tariff(NOW, 200)],
    ['içe aktar', 'post', `/tariffs/${NOW}/import`, tariff(NOW, 200)],
    ['sil', 'delete', `/tariffs/${NOW}`, {}],
  ] as const;

  beforeAll(async () => {
    Object.assign(process.env, { HUKUK_DATA_ROOT: roots[0], HUKUK_OCR_MODELS_ROOT: roots[1] });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(`${NOW}.yaml`), yaml.dump(tariff(NOW, 100)));
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [AuditModule, TariffModule]);
    app.useLogger(false);
    w = await createScopeWorld(db, 'tarife');
    // `admin`: ADMIN hesap + ortak kartı + büronun mali yetki sahibi. `link`: ortak ama ADMIN değil. `resp`: ADMIN ama kartı ortak / yönetici değil.
    await db.lawyer.create({ data: { tenantId: w.tA, userId: w.u.admin, name: 'Av', surname: 'Ortak', lawyerRank: 'PARTNER', isActive: true } });
    await db.lawyer.update({ where: { id: w.lawyer.link }, data: { lawyerRank: 'PARTNER' } });
    await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { lawyerRank: 'LAWYER' } });
    await db.user.update({ where: { id: w.u.resp }, data: { role: 'ADMIN' } });
  });

  beforeEach(async () => {
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(file(name));
    fs.writeFileSync(file(`${NOW}.yaml`), yaml.dump(tariff(NOW, 100)));
    const cache = (app.get(TariffService, { strict: false }) as unknown as { tariffs: Map<number, unknown> }).tariffs;
    cache.clear();
    cache.set(NOW, tariff(NOW, 100));
    await db.auditLog.deleteMany({ where: { tenantId: w.tA } });
    await appointFinanceManager(db, w.tA, w.u.admin);
  });

  afterAll(async () => {
    try {
      await app?.close();
      await w?.cleanup();
      await db?.$disconnect();
    } finally {
      for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
      for (const [key, value] of [['HUKUK_DATA_ROOT', env.data], ['HUKUK_OCR_MODELS_ROOT', env.ocr]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.each(WRITES)('%s: ADMIN rolü tek başına, ortak konumu tek başına ve salt okuma rolü yetmez; dosya ve iz değişmez', async (_name, verb, url, body) => {
    const before = listing();
    for (const actor of [w.u.link, w.u.resp, w.u.nobody, w.u.viewer]) {
      expect((await send(actor, verb, url, { ...body, basis: BASIS })).status).toBe(403);
    }
    expect({ files: listing(), trail: await trail() }).toEqual({ files: before, trail: [] });
  });

  it.each(WRITES)('%s: mali yetki sahibi olmayan yönetici ortak yazamaz (KARAR 36); sahip hiç yoksa da kimse yazamaz', async (_name, verb, url, body) => {
    const before = listing();
    const attempt = async () => { const res = await send(w.u.admin, verb, url, { ...body, basis: BASIS }); return [res.status, res.body.code]; };
    await appointFinanceManager(db, w.tA, w.u.link);
    expect(await attempt()).toEqual([403, 'TARIFF_WRITE_FORBIDDEN']);
    await db.permissionGrant.deleteMany({ where: { tenantId: w.tA } });
    expect(await attempt()).toEqual([403, 'TARIFF_WRITE_FORBIDDEN']);
    expect({ files: listing(), trail: await trail() }).toEqual({ files: before, trail: [] });
  });

  it.each(WRITES)('%s: dayanak yazılmazsa 400; dosya ve iz değişmez', async (_name, verb, url, body) => {
    const before = listing();
    for (const basis of [undefined, '', '   ', 5]) {
      const response = await send(w.u.admin, verb, url, { ...body, basis });
      expect([response.status, response.body.code]).toEqual([400, 'TARIFF_BASIS_REQUIRED']);
    }
    expect({ files: listing(), trail: await trail() }).toEqual({ files: before, trail: [] });
  });

  it('güncelleme ve içe aktarma önceki metni aynen saklar; kim, ne zaman, hangi sürüm ve dayanak denetim izinde kalır', async () => {
    const first = text(`${NOW}.yaml`);
    await send(w.u.admin, 'put', `/tariffs/${NOW}`, { ...tariff(NOW, 200), basis: ` ${BASIS} ` }).expect(200);
    const second = text(`${NOW}.yaml`);
    await send(w.u.admin, 'post', `/tariffs/${NOW}/import`, { ...tariff(NOW, 300), basis: 'Sentetik düzeltme' }).expect(201);
    expect(text(`${NOW}.v3.onceki`)).toBe(first);
    expect(text(`${NOW}.v4.onceki`)).toBe(second);
    const current = yaml.load(text(`${NOW}.yaml`)) as Record<string, any>;
    expect([current.version, current.fixed_fees.application_fee.amount, 'basis' in current]).toEqual([5, 300, false]);
    expect((await trail()).map((row) => [row.action, row.userId, row.entityId, row.oldValues, row.newValues, row.metadata, row.createdAt instanceof Date])).toEqual([
      ['TARIFF_UPDATE', w.u.admin, String(NOW), { version: 3 }, { version: 4 }, { basis: BASIS }, true],
      ['TARIFF_IMPORT', w.u.admin, String(NOW), { version: 4 }, { version: 5 }, { basis: 'Sentetik düzeltme' }, true],
    ]);
    // Saklanan metin yeni bir yıl tarifesi gibi yüklenmez.
    expect(new TariffService(app.get(TariffService, { strict: false })['storage']).getAvailableYears()).toEqual([NOW]);
  });

  it('var olan yıl "oluştur" ile ezilmez; yeni yıl açılır', async () => {
    const before = listing();
    const refused = await send(w.u.admin, 'post', `/tariffs/${NOW}/create`, { basis: BASIS });
    expect([refused.status, refused.body.code, listing(), await trail()]).toEqual([409, 'TARIFF_EXISTS', before, []]);
    const created = await send(w.u.admin, 'post', `/tariffs/${NEXT}/create`, { basis: BASIS });
    expect([created.status, created.body.tariff.version, (await trail()).map((row) => row.action)]).toEqual([201, 1, ['TARIFF_CREATE']]);
  });

  it('kullanılan yılın tarifesi geri çekilemez; gelecek yılınki çekilir, metni ve sürüm sırası korunur', async () => {
    const refused = await send(w.u.admin, 'delete', `/tariffs/${NOW}`, { basis: BASIS });
    expect([refused.status, refused.body.code, fs.existsSync(file(`${NOW}.yaml`))]).toEqual([409, 'TARIFF_IN_USE', true]);
    await send(w.u.admin, 'post', `/tariffs/${NEXT}/create`, { basis: BASIS }).expect(201);
    const kept = text(`${NEXT}.yaml`);
    await send(w.u.admin, 'delete', `/tariffs/${NEXT}`, { basis: 'Sentetik geri çekme' }).expect(200);
    expect([fs.existsSync(file(`${NEXT}.yaml`)), text(`${NEXT}.v1.onceki`)]).toEqual([false, kept]);
    const again = await send(w.u.admin, 'post', `/tariffs/${NEXT}/create`, { basis: BASIS });
    expect(again.body.tariff.version).toBe(2);
    expect((await trail()).map((row) => row.action)).toEqual(['TARIFF_CREATE', 'TARIFF_RETIRE', 'TARIFF_CREATE']);
  });

  /** Silme yasağı eksik veriyle dolanılamaz: hesap koddaki sabit tutara geçmez, tarife okunabilir kalır. */
  const { rate_fees: _rates, interest_rates: _interest, penalties: _penalties, ...twoSections } = tariff(NOW, 200);
  it.each([
    ['yalnız dayanak', {}],
    ['üç bölüm eksik', twoSections],
    ['harç ve posta boş', { ...tariff(NOW, 200), fixed_fees: {}, postage: {} }],
    ['harç boş', { ...tariff(NOW, 200), fixed_fees: {} }],
    ['posta boş', { ...tariff(NOW, 200), postage: {} }],
    ['bölüm dizi', { ...tariff(NOW, 200), rate_fees: [] }],
    ['bölüm null', { ...tariff(NOW, 200), penalties: null }],
    ['tutarsız harç', { ...tariff(NOW, 200), fixed_fees: { application_fee: { label: 'Sentetik' } } }],
    ['tutar metin', { ...tariff(NOW, 200), fixed_fees: { application_fee: { amount: '200', label: 'Sentetik' } } }],
    ['harç kaydı null', { ...tariff(NOW, 200), fixed_fees: { application_fee: null } }],
    ['posta kaydı null', { ...tariff(NOW, 200), postage: { NORMAL: null } }],
    ['okunamayan faiz listesi', { ...tariff(NOW, 200), interest_rates: { TRY: { YASAL: 24 } } }],
    ['yürürlükteki harç kalemi düşmüş', { ...tariff(NOW, 200), fixed_fees: { baska: { amount: 1, label: 'Sentetik', item_type: 'FEE', applies_to: [] } } }],
  ])('eksik tarife yazılmaz (%s): güncelleme ve içe aktarma 400; dosya, iz ve hesap değişmez', async (_name, body) => {
    const calculator = new ExpenseCalculatorService(app.get(TariffService, { strict: false }));
    const before = listing();
    for (const [verb, url] of [['put', `/tariffs/${NOW}`], ['post', `/tariffs/${NOW}/import`]] as const) {
      const response = await send(w.u.admin, verb, url, { ...body, basis: BASIS });
      expect([url, response.status, response.body.code]).toEqual([url, 400, 'TARIFF_DATA_INVALID']);
    }
    expect({ files: listing(), trail: await trail(), fee: calculator.calculateBasvurmaHarci(0).toNumber() }).toEqual({ files: before, trail: [], fee: 100 });
    expect((await request(app.getHttpServer()).get('/tariffs/active').set('x-test-user-id', w.u.admin)).status).toBe(200);
  });

  it('posta tutarı bilinmiyorsa (null) tarife yine yazılır', async () => {
    await send(w.u.admin, 'put', `/tariffs/${NOW}`, { ...tariff(NOW, 200), postage: { NORMAL: { amount: null, label: 'Sentetik', description: 'Sentetik' } }, basis: BASIS }).expect(200);
  });

  it('eşzamanlı altı güncelleme: her başarılı yazmanın bir izi ve bir saklanan öncesi var; kaybedenler 409 alır', async () => {
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => send(w.u.admin, 'put', `/tariffs/${NOW}`, { ...tariff(NOW, 1000 + n), basis: BASIS })));
    const done = answers.filter((answer) => answer.status === 200).length;
    expect(done).toBeGreaterThan(0);
    expect(answers.filter((answer) => answer.status !== 200).map((answer) => [answer.status, answer.body.code])).toEqual(Array(6 - done).fill([409, 'TARIFF_CHANGED']));
    expect(await trail()).toHaveLength(done);
    expect(fs.readdirSync(dir).sort()).toEqual([...Array.from({ length: done }, (_, i) => `${NOW}.v${3 + i}.onceki`), `${NOW}.yaml`].sort());
    expect((yaml.load(text(`${NOW}.yaml`)) as { version: number }).version).toBe(3 + done);
  });

  it('denetim izi yazılamazsa tarife değişmez; tarife yazılamazsa iz kalmaz', async () => {
    const before = listing();
    const audit = app.get(AuditService, { strict: false });
    const broken = jest.spyOn(audit, 'logInTransaction').mockRejectedValueOnce(new Error('sentetik'));
    expect((await send(w.u.admin, 'put', `/tariffs/${NOW}`, { ...tariff(NOW, 200), basis: BASIS })).status).toBe(500);
    broken.mockRestore();
    expect(listing()).toEqual(before);
    fs.writeFileSync(file(`${NOW}.yaml.lock`), '');
    const locked = await send(w.u.admin, 'put', `/tariffs/${NOW}`, { ...tariff(NOW, 200), basis: BASIS });
    fs.unlinkSync(file(`${NOW}.yaml.lock`));
    expect([locked.status, locked.body.code, listing(), await trail()]).toEqual([409, 'TARIFF_CHANGED', before, []]);
  });

  it('kaydedilmiş hesap yenilenmez: tarife değişince kayıtlı masraf aynı kalır, yalnız yeni hesap yeni tutarı alır', async () => {
    const calculator = new ExpenseCalculatorService(app.get(TariffService, { strict: false }));
    const client = await db.client.create({ data: { tenantId: w.tA, type: 'COMPANY', name: 'Sentetik', displayName: 'Sentetik' } });
    const stored = await db.expenseRequest.create({
      data: { tenantId: w.tA, caseId: w.c.c4, clientId: client.id, totalAmount: calculator.calculateBasvurmaHarci(0), createdById: w.u.admin },
    });
    try {
      const [row] = await db.$queryRaw<object[]>`SELECT xmin::text, * FROM "ExpenseRequest" WHERE id = ${stored.id}`;
      await send(w.u.admin, 'put', `/tariffs/${NOW}`, { ...tariff(NOW, 250), basis: BASIS }).expect(200);
      expect(await db.$queryRaw`SELECT xmin::text, * FROM "ExpenseRequest" WHERE id = ${stored.id}`).toEqual([row]);
      expect([Number(stored.totalAmount), calculator.calculateBasvurmaHarci(0).toNumber()]).toEqual([100, 250]);
    } finally {
      await db.expenseRequest.delete({ where: { id: stored.id } });
      await db.client.delete({ where: { id: client.id } });
    }
  });
});
