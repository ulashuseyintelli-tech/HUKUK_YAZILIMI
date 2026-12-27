/**
 * Owner kararı 27.12.2026, soru 17-B, 14-A ve 61-A — ret ve kabul yanıtından VARLIK sızmaz: mali kaydı olan dosya ile olmayan ikizi,
 * izni eksik kişiye aynı durum kodunu ve aynı gövdeyi verir. Okuma yanıtları kayıttan önce / sonra, yazma yanıtları iki ikizde aynı sırayla
 * ölçülür. Rota listesi çalışan uygulamadan okunur: yeni uç kendiliğinden ölçülür. Kayıtlar sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseRecoveryWorld, NOISE, RecoveryCase } from './case-recovery-world.fixture';
import { Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('İkiz yanıt testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SWITCH = 'OFFICE_CLIENT_FINANCE_SCOPE';
type Twin = RecoveryCase & { taskId: string; tag: string };
type Verb = 'post' | 'put' | 'patch' | 'delete';
/** Dosyaya değil büronun / sistemin bütününe işleyen ya da dış servise giden uçlar: ikiz ölçüsü bir şey söylemez. */
const SKIP = /internal-ops|\/calc\/|\/(playbooks|incidents|legal-holds|auth|tariffs|users|error-logs|office-lifecycle|execution-offices|groups|recorder|bundles|scenario|templates?|message-templates)(\/|$)/;

dbDescribe('Soru 17 / 61 — mali kaydı olan ve olmayan ikiz dosyanın yanıtları aynıdır (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(1_800_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CaseRecoveryWorld(db, url!, false);
  const saved = process.env[SWITCH];

  const twin = async (tag: string): Promise<Twin> => {
    const made = await w.rich(tag, [w.a, w.b], 'NO_INTEREST');
    await db.caseLawyer.updateMany({ where: { caseId: made.id }, data: { casePermissions: { canEditFinance: true } } });
    await db.claimItem.update({ where: { id: made.ids[0] }, data: { metadata: { dueSync: { sourceDueId: made.ids[1] } } } });
    const taskId = (await db.task.create({ data: { tenantId: w.tenantId, caseId: made.id, createdById: w.admin.userId, assigneeId: w.partner.userId, title: 'Sentetik görev' } as never })).id;
    return { ...made, taskId, tag };
  };
  /** B'nin parası: masraf, avans, dağıtım, ödeme, ücret, ekstre, sahibi bekleyen gider ve bekleyen masraf talebi. */
  const expenses = async (target: Twin) => {
    const link = await db.caseClient.findFirstOrThrow({ where: { caseId: target.id, clientId: w.b } });
    await (w as unknown as { finance(caseId: string, clientId: string, link: string, tag: string, secret: boolean): Promise<void> }).finance(target.id, w.b, link.id, target.tag, true);
    // Düzeneğin görev satırı ve mali olmayan türdeki bildirimi bilerek görünürdür; ikizde karşılıkları olmadığından ölçüden çıkarılır.
    await db.task.deleteMany({ where: { id: w.ids.get(`task:${target.tag}`)! } });
    await db.clientNotification.deleteMany({ where: { tenantId: w.tenantId, caseId: target.id, type: 'DIGER' } });
    await db.expenseRequest.create({ data: { tenantId: w.tenantId, caseId: target.id, clientId: w.b, createdById: w.second.userId, totalAmount: 777.43, gateType: 'BLOCKING', status: 'SENT' } as never });
    // Onayla "tahsil edildi" yapılmış kalem: durumun kendisi tahsilatı söyler.
    await db.claimItem.update({ where: { id: target.ids[0] }, data: { status: 'COLLECTED', collectedAmount: 60000 } });
    await db.unownedExpense.create({ data: {
      tenantId: w.tenantId, caseId: target.id, amount: 777.43, currency: 'TRY', expenseDate: new Date('2026-07-10'), description: 'SIZINTI', reason: 'SIZINTI',
      documentRef: `evrak-${target.id}`, approvalRequestId: `onay-${target.id}`, createdById: w.second.userId, approvedById: w.admin.userId,
    } });
  };
  beforeAll(async () => {
    delete process.env[SWITCH];
    await w.start();
    // Yönetici: hiçbir izin yok. Ortak: yalnız A. İkinci: ikisi de.
    await w.allow(w.partner, w.a);
    for (const client of [w.a, w.b]) await w.allow(w.second, client);
  });
  afterAll(async () => { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; await w.stop(); await db.$disconnect(); });

  it('okuma: hiçbir uç masraf, avans, dağıtım, ekstre ve sahibi bekleyen giderin varlığını ele vermez', async () => {
    const target = await twin('OK');
    const look = [w.admin, w.partner].map((who) => ({ who, urls: w.caseUrls(target, w.b).filter(({ url: path }) => path.includes(target.id) || target.ids.some((id) => path.includes(id)) || path.includes(target.caseDebtorId)) }));
    const before = [];
    for (const { who, urls } of look) { await w.snapshot(who, urls); before.push(await w.snapshot(who, urls)); }
    await expenses(target);
    const found: string[] = [];
    for (const [i, { who, urls }] of look.entries()) {
      const after = await w.snapshot(who, urls);
      for (const { route, url: path } of urls) if (!NOISE.test(route) && before[i].get(path) !== after.get(path)) {
        const [a, b] = [before[i].get(path)!, after.get(path)!];
        const at = [...a].findIndex((ch, k) => ch !== b[k]);
        found.push(`${who === w.admin ? 'izinsiz' : 'yalnız A'} ${route} … ${a.slice(Math.max(0, at - 60), at + 80)} → ${b.slice(Math.max(0, at - 60), at + 80)}`);
      }
    }
    expect(found).toEqual([]);
  });

  /** Uygulamanın bütün yazma rotaları (Express yönlendiricisinden). */
  const writeRoutes = (): [Verb, string][] => {
    const express = w.app.getHttpAdapter().getInstance();
    const stack = (express._router ?? express.router).stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    const order: Verb[] = ['post', 'patch', 'put', 'delete'];
    return stack.flatMap((layer) => order.filter((verb) => layer.route?.methods[verb]).map((verb) => [verb, layer.route!.path] as [Verb, string]))
      .filter(([, path]) => path.startsWith('/api') && path.includes(':') && !SKIP.test(path))
      .sort((x, y) => order.indexOf(x[0]) - order.indexOf(y[0]) || Number(/cancel|clear|stop/.test(x[1])) - Number(/cancel|clear|stop/.test(y[1])) || x[1].localeCompare(y[1]));
  };
  /** İkizde aynı sıradaki kimlikler: dosya, borçlu, borçlu bağı, görev, kalem, dosya kalemi, üçüncü kişi, haricî dosya. */
  const idsOf = (t: Twin) => [t.id, t.debtorId, t.caseDebtorId, t.taskId, ...t.ids];
  const paths = (route: string, t: Twin): string[] => {
    const [claim, due, third, external] = t.ids;
    const pick = (name: string): string[] => /^caseId$/i.test(name) ? [t.id] : /caseDebtor/i.test(name) ? [t.caseDebtorId] : /debtorId/i.test(name) ? [t.debtorId] : /dueId/i.test(name) ? [due]
      : /taskId/i.test(name) ? [t.taskId] : name !== 'id' ? ['olmayan-kayit']
      : /^\/api\/cases\//.test(route) || /automation\/cases/.test(route) ? [t.id] : /claim-items/.test(route) ? [claim] : /third-parties/.test(route) ? [third] : /external-cases/.test(route) ? [external]
      : /\/tasks\//.test(route) ? [t.taskId] : /case-debtors/.test(route) ? [t.caseDebtorId] : /debtors/.test(route) ? [t.debtorId] : idsOf(t);
    let out = [route.replace(/^\/api/, '')];
    for (const [, name] of route.matchAll(/:(\w+)/g)) out = out.flatMap((path) => pick(name).map((value) => path.replace(`:${name}`, value)));
    return out;
  };
  const day = '2026-11-12';
  /** Boş gövdenin doğrulamada kaldığı uçlara geçerli gövde: denetimin arkasındaki kural da ölçülsün. */
  const bodies: Record<string, object[]> = {
    'patch /api/cases/:id/dues/:dueId': [{ description: 'Sentetik not' }, { amount: 100 }, { type: 'EXPENSE' }],
    'post /api/cases/:id/dues': [{ type: 'PRINCIPAL', amount: 100, dueDate: day, description: 'Sentetik ek' }],
    'put /api/claim-items/:id': [{ description: 'Sentetik not' }, { amount: 100 }, { itemType: 'EXPENSE' }],
    'put /api/tasks/:id': [{ title: 'Sentetik yeni ad' }, { caseId: null }],
    'post /api/tasks/:id/review-requirement': [{ required: true }, { required: false, reason: 'Sentetik' }],
    'post /api/tasks/:id/cancel': [{ reason: 'Sentetik neden' }],
    'post /api/case-status/:caseId/change': ['SULH', 'FERAGAT', 'AZIL', 'INFAZ', 'HITAM', 'DERKENAR'].map((status) => ({ status, reason: 'Sentetik kapanış' })),
    'patch /api/cases/:id': [{ isArchived: true }],
    'put /api/cases/:id': [{ status: 'CLOSED' }, { status: 'SUSPENDED' }],
    'post /api/cases/:caseId/stage-trigger': [{ stageCode: 'HACIZ' }, { stage: 'HACIZ' }, { stageCode: 'OPENING' }],
    'post /api/cases/:caseId/uyap/prepare': [{ actionCode: 'BANK_QUERY' }, { operation: 'BANK_QUERY' }],
    'post /api/cases/:caseId/operations': [{ operationCode: 'BANK_QUERY' }, { type: 'BANK_QUERY' }],
    'post /api/expense-requests/case/:caseId/stage/:stageCode': [{}],
    'post /api/expense-block-reasons/case/:caseId': [{ blockedActionCode: 'BANK_QUERY', reasonCode: 'PAYMENT_NOT_RECEIVED' }],
    'post /api/client-statements/case/:caseId': [{ clientId: 'A', periodStart: '2026-11-01', periodEnd: '2026-11-30' }],
    'put /api/case-debtors/:id': [{ role: 'ADI_KEFIL' }],
  };

  it.each(['izinsiz yönetici', 'yalnız A izinli ortak'])('yazma: %s iki ikizde aynı yanıtı alır', async (name) => {
    const who: Person = name === 'izinsiz yönetici' ? w.admin : w.partner;
    const short = who === w.admin ? 'Y' : 'O';
    const [plain, secret] = [await twin(`W${short}1`), await twin(`W${short}2`)];
    await w.collect(w.second, secret, { receipt: 71777.43, external: 95555.61 });
    await expenses(secret);
    const send = async (verb: Verb, path: string, body: object, t: Twin) => {
      const res = await request(w.server)[verb](`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(JSON.parse(JSON.stringify(body).replace('"A"', `"${w.a}"`))).timeout(60_000)
        .catch((error: Error) => ({ status: 599, text: error.message }));
      let text = res.text ?? '';
      for (const [i, id] of idsOf(t).entries()) text = text.split(id).join(`<k${i}>`);
      text = text.split(t.tag).join('<ikiz>')
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z?/g, '<an>').replace(/\bc[a-z0-9]{24}\b|[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{64}\b/g, '<kimlik>')
        .replace(/"(\w*[dD]urationMs|elapsedMs|requestId|traceId|correlationId)":("[^"]*"|[\d.]+)/g, '"$1":0');
      return `${res.status} ${text}`;
    };
    const found: string[] = [];
    const reached = new Set<string>();
    const handmade: string[] = [];
    let requests = 0;
    for (const [verb, route] of writeRoutes()) {
      for (const body of [...(bodies[`${verb} ${route}`] ?? []), {}]) {
        const [one, two] = [paths(route, plain), paths(route, secret)];
        for (const [i, path] of one.entries()) {
          const [a, b] = [await send(verb, path, body, plain), await send(verb, two[i], body, secret)];
          requests += 2;
          if (!/^(400|404) /.test(a)) reached.add(`${verb} ${route}`);
          if (Object.keys(body).length) handmade.push(`${verb} ${route} ${JSON.stringify(body)} → ${a.slice(0, 230)}`);
          if (a !== b) found.push(`${verb.toUpperCase()} ${route} ${JSON.stringify(body)}\n      yok: ${a.slice(0, 400)}\n      var: ${b.slice(0, 400)}`);
        }
      }
    }
    console.info(`${name}: ${requests} istek; doğrulamayı geçen ${reached.size} yazma ucu; fark ${found.length}\n${found.join('\n')}\nElle yazılan gövdeler:\n${handmade.join('\n')}`);
    expect(reached.size).toBeGreaterThan(40);
    expect(found).toEqual([]);
  });

  it('masrafa bağlı görev: kart da ret de mali izni olmayana masrafı söylemez; izinliye gerçek neden yazılır', async () => {
    const target = await twin('GRV');
    await db.task.update({ where: { id: target.taskId }, data: { assigneeId: null } });
    await db.expenseRequest.create({ data: { tenantId: w.tenantId, caseId: target.id, clientId: w.b, createdById: w.second.userId, totalAmount: 777.43, taskId: target.taskId, status: 'SENT' } as never });
    const call = (who: Person, verb: Verb, path: string, body: object) => request(w.server)[verb](`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
    const ask = async (who: Person) => [await call(who, 'put', `/tasks/${target.taskId}`, { caseId: null }), await call(who, 'post', `/tasks/${target.taskId}/review-requirement`, { required: true })];
    for (const res of await ask(w.admin)) {
      expect([res.status, res.body.message]).toEqual([409, expect.stringContaining('başka bir kayda bağlı')]);
      expect(res.text).not.toMatch(/masraf|expense|777/i);
    }
    await db.task.update({ where: { id: target.taskId }, data: { createdById: w.second.userId } });
    for (const res of await ask(w.second)) expect([res.status, res.body.message]).toEqual([409, expect.stringMatching(/masraf talebine bağlı/i)]);
  });

  it('"tahsil edildi" kalem: izinli kişi gerçek durumu ve gerçek reddi görür', async () => {
    const target = await twin('TAH');
    await db.claimItem.update({ where: { id: target.ids[0] }, data: { status: 'COLLECTED', collectedAmount: 60000 } });
    expect((await w.get(w.second, `/claim-items/${target.ids[0]}`)).body.data).toMatchObject({ status: 'COLLECTED', collectedAmount: '60000' });
    expect((await w.get(w.second, `/claim-items/case/${target.id}`)).body.data).toEqual([]);
    const res = await request(w.server).put(`/api/claim-items/${target.ids[0]}`).set('Authorization', `Bearer ${w.second.token}`).send({ description: 'Sentetik not' });
    expect([res.status, res.body.code]).toEqual([409, 'CLAIM_ITEM_TERMINAL_MUTATION_FORBIDDEN']);
  });

  it('bildirim merkezi sayaçları gizli mali bildirimle değişmez; daraltıldığı izne göre yazılır', async () => {
    const stats = async (who: Person) => { const { data } = (await w.get(who, '/client-notifications/overview')).body; return [data.stats.last24hFailed, data.financeNotice]; };
    const before = await stats(w.admin);
    await db.clientNotification.create({ data: { tenantId: w.tenantId, clientId: w.b, channel: 'EMAIL', type: 'MASRAF_ISTEK', subject: 'SIZINTI', body: 'SIZINTI', status: 'FAILED', sentById: w.second.userId } });
    expect(await stats(w.admin)).toEqual(before);
    expect(before[1]).toContain('yalnız izinli olduğunuz müvekkiller');
    await w.allow(w.admin, w.a);
    await w.allow(w.admin, w.b);
    const full = await stats(w.admin);
    expect([full[0] > before[0], full[1]]).toEqual([true, null]);
  });
});
