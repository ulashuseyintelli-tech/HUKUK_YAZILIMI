jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF kapsam dışı'); } }));

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { RequestMethod } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { getMetadataStorage } from 'class-validator';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_SCOPE_PARAM, CASE_VIEW_SCOPE_SOURCE } from '../../case/case-view-scope.guard';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

// Paketin tür tanımı olmayan iç deposu: iç içe DTO sınıfları buradan okunur.
const { defaultMetadataStorage } = require('class-transformer/cjs/storage');
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Dosya varlığı testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const NONE = 'cmolmayandosya0000000000';
/** Yoldaki öteki kimlikler: hiçbir kayda ait değildir. */
const FILL = 'cmbaskakimlik00000000000';
const CASE_FIELD = /^(?!external)(\w*c|c)aseIds?$/i;
const FLAGS = ['OFFICE_CASE_VIEW_SCOPE_ENABLED', 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED', 'OFFICE_TASK_VIEW_SCOPE_ENABLED'] as const;
const POA_VERSION = new Date('2026-11-01T09:00:00.000Z');
const FINANCE_DENIED = 'CLIENT_FINANCE_SCOPE_DENIED';
/** Ölçüm dosyası yalnız elle koşuda yazılır. */
const REPORT = process.env.CASE_EXISTENCE_REPORT;

type Target = { verb: string; route: string; label: string; build: (caseId: string) => { path: string; body: object | null } };

/**
 * Dosya görünürlüğü mali izinden ÖNCE sorulur: kapsam bayrağı açıkken dosyayı görmeyen kişi, dosyanın var olup olmadığını hiçbir uçtan
 * öğrenemez. Uçlar listeden değil çalışan uygulamanın denetleyicilerinden okunur (yeni uç kendiliğinden girer); dosya kimliği yolda,
 * sorguda ve gövdede denenir. Gövdeler DTO doğrulama kurallarından üretilir.
 */
(url ? describe : describe.skip)('görünmeyen dosya = olmayan dosya (HTTP + PostgreSQL)', () => {
  jest.setTimeout(1_200_000);
  const db = new PrismaClient({ datasources: { db: { url: url! } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const saved = Object.fromEntries(FLAGS.map((flag) => [flag, process.env[flag]]));
  const flags = (...values: boolean[]) => FLAGS.forEach((flag, i) => { process.env[flag] = values[i] ? 'true' : 'false'; });
  let outsider: Person; let elsewhere: Person; let viewer: Person; let member: Person; let expenseWide: Person;
  let poa = ''; let task = '';
  let foreignTenant = ''; let foreignCase = '';

  const make = async (name: string, role: string, lawyerRank: string | null): Promise<Person> => {
    const email = `${name}-${w.suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: name, role } as never });
    const card = lawyerRank ? await db.lawyer.create({ data: { tenantId: w.tenantId, userId: user.id, name: 'Sentetik', surname: name, lawyerRank } as never }) : null;
    const token = w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role, tokenVersion: user.tokenVersion });
    return { userId: user.id, lawyerId: card?.id ?? '', token };
  };

  beforeAll(async () => {
    flags(false, false, false);
    await w.start();
    await w.seedLateFinanceRecords();
    outsider = await make('gorevsiz', 'ADMIN', 'PARTNER');
    // B müvekkilini ortak dosyadan görür, mali izni tamdır; B'nin KB dosyasında görevi yoktur: müvekkil kapılarını geçip dosyaya ulaşır.
    elsewhere = await make('baska-dosyada', 'USER', 'PARTNER');
    await db.caseLawyer.create({ data: { caseId: w.kab, lawyerId: elsewhere.lawyerId } });
    viewer = await make('gorevsiz-izleyici', 'VIEWER', null);
    member = await make('gorevli-izinsiz', 'USER', 'PARTNER');
    await db.caseLawyer.create({ data: { caseId: w.kb, lawyerId: member.lawyerId } });
    for (const clientId of [w.a, w.b]) await w.allow(elsewhere, clientId);
    // Büro geneli MASRAF izni dosya izni değildir; mali izni de olmayan bu kişi görünmeyen dosyanın varlığını öğrenemez.
    expenseWide = await make('masraf-geneli', 'USER', 'PARTNER');
    await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: expenseWide.userId, permissionKey: 'office.expenses.view_all', effect: 'ALLOW', scope: 'GLOBAL' } as never });
    poa = (await db.clientPowerOfAttorney.create({ data: { tenantId: w.tenantId, clientId: w.b, updatedAt: POA_VERSION } as never })).id;
    task = (await db.task.create({ data: { tenantId: w.tenantId, caseId: w.kab, createdById: elsewhere.userId, title: 'Sentetik görev' } as never })).id;
    foreignTenant = (await db.tenant.create({ data: { name: 'Sentetik komşu', slug: `komsu-${randomUUID()}` } as never })).id;
    const client = await db.client.create({ data: { tenantId: foreignTenant, type: 'INDIVIDUAL', firstName: 'K', lastName: 'K', displayName: 'Komşu' } });
    const user = await db.user.create({ data: { tenantId: foreignTenant, email: `komsu-${randomUUID()}@example.test`, name: 'K', surname: 'K', role: 'ADMIN' } as never });
    foreignCase = (await db.case.create({ data: { tenantId: foreignTenant, fileNumber: 'K-1', type: 'GENERAL_EXECUTION', clientId: client.id, createdById: user.id } as never })).id;
  });
  afterAll(async () => {
    for (const flag of FLAGS) if (saved[flag] === undefined) delete process.env[flag]; else process.env[flag] = saved[flag];
    await db.case.deleteMany({ where: { tenantId: foreignTenant } });
    await db.client.deleteMany({ where: { tenantId: foreignTenant } });
    await db.user.deleteMany({ where: { tenantId: foreignTenant } });
    await db.tenant.deleteMany({ where: { id: foreignTenant } });
    await w.stop();
    await db.$disconnect();
  });

  /** DTO'nun zorunlu alanları ile dosya alanlarından, doğrulamadan geçecek gövde. */
  const sample = (type: any, caseId: string, depth = 0): Record<string, unknown> => {
    const byProperty = new Map<string, any[]>();
    for (const meta of getMetadataStorage().getTargetValidationMetadatas(type, '', false, false)) byProperty.set(meta.propertyName, [...(byProperty.get(meta.propertyName) ?? []), meta]);
    const out: Record<string, unknown> = {};
    for (const [name, metas] of byProperty) {
      const rule = (key: string) => metas.find((meta) => meta.name === key);
      if (!CASE_FIELD.test(name) && metas.some((meta) => meta.type === 'conditionalValidation' && !meta.constraints[0]({}, undefined))) continue;
      const nested = metas.some((meta) => meta.type === 'nestedValidation') ? defaultMetadataStorage.findTypeMetadata(type, name)?.typeFunction?.() : undefined;
      const choice = rule('isEnum') ?? rule('isIn');
      const list = rule('isArray') || Reflect.getMetadata('design:type', type.prototype, name) === Array;
      let value: unknown;
      if (CASE_FIELD.test(name)) value = caseId;
      else if (nested && depth < 3) value = sample(nested, caseId, depth + 1);
      else if (choice) value = Object.values(choice.constraints[0])[0];
      else if (rule('isBoolean') || rule('equals')) value = true;
      else if (rule('isObject')) value = {};
      else if (rule('isNumber') || rule('isInt') || rule('isPositive')) value = Math.min(Number(rule('max')?.constraints[0] ?? 5), Math.max(5, Number(rule('min')?.constraints[0] ?? 5)));
      else value = text(name);
      out[name] = list ? Array.from({ length: Math.max(1, Number(rule('arrayMinSize')?.constraints[0] ?? 1)) }, () => value) : value;
    }
    return out;
  };
  const text = (name: string): unknown => /hash/i.test(name) ? 'a'.repeat(64) : /url$/i.test(name) ? 'https://example.test/kaynak' : /ref$/i.test(name) ? 'REF-1' : /clientId$/i.test(name) ? w.b : /idempotency|requestKey|uuid/i.test(name) ? randomUUID() : /caseClientId$/i.test(name) ? w.ids.get('caseClient:KB')
    : /date|At$|until|period|from$|to$|day$/i.test(name) ? '2026-02-10' : /amount|total/i.test(name) ? '5.00' : /currency/i.test(name) ? 'TRY' : 'Sentetik gerekçe metni';
  /** Tipi sınıf olmayan gövdeler için ortak alanlar. */
  const loose = (caseId: string) => ({
    caseId, caseIds: [caseId], clientId: w.b, caseClientId: w.ids.get('caseClient:KB'), expectedPoaUpdatedAt: new Date(0).toISOString(), currentCaseId: caseId, idempotencyKey: randomUUID(), amount: 5, currency: 'TRY', reason: 'Sentetik gerekçe metni', note: 'Sentetik', title: 'Sentetik', description: 'Sentetik',
    date: '2026-02-10', periodStart: '2026-11-01', periodEnd: '2026-11-30', packageCode: 'TEBLIGAT', items: [{ itemCode: 'X', label: 'S', suggestedAmount: 5, finalAmount: 5, type: 'TEBLIGAT_GIDERI', description: 'S', amount: 5 }],
  });

  const targets = (): Target[] => {
    const found = new Map<string, Target>();
    for (const module of w.app.get(ModulesContainer).values()) for (const { metatype } of module.controllers.values()) {
      const controller = metatype as any;
      if (!controller?.prototype) continue;
      for (const key of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(controller.prototype, key)?.value;
        const method = typeof handler === 'function' ? Reflect.getMetadata('method', handler) : undefined;
        if (method === undefined) continue;
        const verb = RequestMethod[method].toLowerCase();
        const args = Object.entries(Reflect.getMetadata('__routeArguments__', controller, key) ?? {}) as [string, { index: number; data?: string }][];
        const types = Reflect.getMetadata('design:paramtypes', controller.prototype, key) ?? [];
        const bodyArg = args.find(([id, arg]) => id.startsWith('3:') && !arg.data);
        const bodyType = bodyArg && types[bodyArg[1].index];
        const typed = bodyType && ![Object, Array, String].includes(bodyType) && getMetadataStorage().getTargetValidationMetadatas(bodyType, '', false, false).length > 0;
        const body = (caseId: string) => verb === 'get' ? null : typed ? sample(bodyType, caseId) : bodyType && ![Object, Array, String].includes(bodyType) ? {} : loose(caseId);
        for (const base of [Reflect.getMetadata('path', controller)].flat()) for (const own of [Reflect.getMetadata('path', handler)].flat()) {
          const route = `/api/${[base, own].map((part) => String(part).replace(/^\/|\/$/g, '')).filter(Boolean).join('/')}`;
          if (/\/(auth|error-logs)(\/|$)|\/portal\/(?!admin)/.test(route)) continue; // kişinin dosyaya bağlı olmayan oturum / günlük uçları
          // Bildirim geçmişinin kendi kapısı vardır (K17, rota envanteri): yönetici görevi olmayan dosyanın bildirim DURUMUNU bilerek görür.
          if (verb === 'get' && route.startsWith('/api/client-notifications/')) continue;
          // Büronun ya da sistemin ortak kayıtlarını dolduran, dosya kimliği almayan bakım uçları: gövdesiz de iş yapar, burada çağrılmaz.
          if (verb !== 'get' && /^\/api\/(seed|scheduler|escalation|exchange-rate|tariffs|execution-offices|message-templates|greetings|lookups|claim-engine\/reload)(\/|$)/.test(route)) continue;
          const names = [...route.matchAll(/:(\w+)/g)].map(([, name]) => name);
          const scoped = Reflect.getMetadata(CASE_VIEW_SCOPE_SOURCE, handler) ? undefined : Reflect.getMetadata(CASE_VIEW_SCOPE_PARAM, handler);
          const inPath = names.find((name) => /^caseId$/i.test(name) || name === scoped) ?? (/^\/api\/cases\/:id(\/|$)/.test(route) ? 'id' : undefined);
          const fill = (caseId: string) => route.replace(/:(\w+)/g, (_all, name: string) => name === inPath ? caseId
            : name === 'clientId' ? w.b : /^caseClientId$/.test(name) ? w.ids.get('caseClient:KB')! : /currency/i.test(name) ? 'TRY' : FILL);
          const add = (label: string, build: Target['build']) => { const id = `${verb.toUpperCase()} ${route}${label}`; found.set(id, { verb, route, label: id, build }); };
          if (inPath) {
            add('', (caseId) => ({ path: fill(caseId), body: body(caseId) }));
            if (verb !== 'get') add(' [boş gövde]', (caseId) => ({ path: fill(caseId), body: {} }));
            continue;
          }
          // Sorgusunda dosya kimliği okumayan uç da bütün sorguyu alıyorsa denenir.
          const query = [...new Set([...(args.some(([id, arg]) => id.startsWith('4:') && !arg.data) ? ['caseId'] : []), ...args.filter(([id, arg]) => id.startsWith('4:') && arg.data && CASE_FIELD.test(arg.data)).map(([, arg]) => arg.data!),
            ...args.filter(([id, arg]) => id.startsWith('4:') && !arg.data && types[arg.index]?.prototype)
              .flatMap(([, arg]) => getMetadataStorage().getTargetValidationMetadatas(types[arg.index], '', false, false).map((meta) => meta.propertyName)).filter((name) => CASE_FIELD.test(name))])];
          if (verb === 'get') for (const name of query) add(` ?${name}`, (caseId) => ({ path: `${fill(caseId)}?${name}=${caseId}`, body: null }));
          else if (!names.length || JSON.stringify(body('ARANAN')).includes('ARANAN')) {
            add(' {gövde}', (caseId) => ({ path: fill(caseId), body: body(caseId) }));
            if (typed) add(' {yalnız dosya}', (caseId) => ({ path: fill(caseId), body: { caseId } }));
          }
        }
      }
    }
    // Dosyayı yalnız var olan bir üst kayıtla birlikte soran yazma uçları.
    const version = { expectedPoaUpdatedAt: POA_VERSION.toISOString() };
    for (const verb of ['put', 'delete']) found.set(`${verb} vekâletname bağı`, { verb, route: '', label: `${verb.toUpperCase()} /api/poa/:id/cases/:caseId [var olan vekâletname]`, build: (caseId) => ({ path: `/api/poa/${poa}/cases/${caseId}`, body: version }) });
    found.set('görev', { verb: 'put', route: '', label: 'PUT /api/tasks/:id [var olan görev]', build: (caseId) => ({ path: `/api/tasks/${task}`, body: { caseId } }) });
    return [...found.values()].sort((x, y) => x.label.localeCompare(y.label));
  };

  const ask = async (who: Person, target: Target, caseId: string): Promise<string> => {
    const { path, body } = target.build(caseId);
    const req = (request(w.server) as any)[target.verb](path).set('Authorization', `Bearer ${who.token}`).timeout(30_000);
    const res = await (body ? req.send(body) : req).catch((error: Error) => ({ status: 599, body: { message: error.message } }));
    const { timestamp: _t, path: _p, requestId: _r, generatedAt: _g, asOf: _a, ...rest } = Array.isArray(res.body) ? { list: res.body.map((row: unknown) => JSON.stringify(row)).sort() } as any : res.body ?? {};
    return JSON.stringify([res.status, rest]).split(caseId).join('<dosya>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<an>')
      // Her istekte yeni kayıt açan, dosyayla ilgisiz uçlar: satırın kendi kimliği ve sıra numarası.
      .replace(/"(id|version)":("[a-z0-9]+"|\d+)/g, '"$1":"<yeni>"');
  };

  const scan = async (who: Person, name: string) => {
    const differs: Record<string, string[]> = {};
    const hidden: Record<string, string> = {};
    for (const target of targets()) {
      const answers = async () => [await ask(who, target, w.kb), await ask(who, target, NONE), await ask(who, target, foreignCase)];
      let found = await answers();
      hidden[target.label] = found[0].slice(0, 260);
      // Kendiliğinden değişen yanıt (sayaç, yeni kimlik) ikinci soruda ayıklanır.
      if (new Set(found).size > 1) found = await answers();
      if (new Set(found).size > 1) differs[target.label] = found.map((answer) => answer.slice(0, 220));
    }
    if (REPORT) writeFileSync(`${REPORT}-${name}.json`, JSON.stringify({ differs, hidden }, null, 1));
    return differs;
  };

  const people = () => [['izinsiz', outsider], ['izinli', elsewhere], ['izleyici', viewer], ['masraf geneli', expenseWide]] as const;
  it.each([['yalnız dosya bayrağı', [true, false, false]], ['dosya + masraf bayrağı', [true, true, false]], ['üç bayrak', [true, true, true]]] as const)(
    '%s: dosyayı görmeyen kişi hiçbir uçta ayrım göremez', async (label, values) => {
      flags(...values);
      const differs: Record<string, unknown> = {};
      for (const [name, who] of people()) {
        expect((await w.get(who, `/cases/${w.kb}`)).status).toBe(404);
        Object.assign(differs, Object.fromEntries(Object.entries(await scan(who, `${values.map(Number).join('')}-${name}`)).map(([key, value]) => [`${name}: ${key}`, value])));
      }
      expect(differs).toEqual({});
    });

  /** Dosya kimliği İSTEMEYEN okumalar: liste, müvekkil düzeyi okuma ve kendi kimliğiyle açılan kayıt (KB dosyasının bütün kayıtlarıyla). */
  const readsWithoutCase = (): string[] => {
    const records = [...w.ids].filter(([name]) => name.endsWith(':KB')).map(([, id]) => id);
    const paths = new Set<string>();
    for (const module of w.app.get(ModulesContainer).values()) for (const { metatype } of module.controllers.values()) {
      const controller = metatype as any;
      if (!controller?.prototype) continue;
      for (const key of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(controller.prototype, key)?.value;
        if (typeof handler !== 'function' || Reflect.getMetadata('method', handler) !== RequestMethod.GET) continue;
        for (const base of [Reflect.getMetadata('path', controller)].flat()) for (const own of [Reflect.getMetadata('path', handler)].flat()) {
          const route = `/api/${[base, own].map((part) => String(part).replace(/^\/|\/$/g, '')).filter(Boolean).join('/')}`;
          // Bildirim geçmişinin kendi kapısı (K17) yukarıdaki taramada açıklandı.
          if (/\/(auth|error-logs)(\/|$)|\/portal\/(?!admin)|:caseId|^\/api\/cases\/:id(\/|$)|^\/api\/client-notifications\//.test(route)) continue;
          const known = route.replace(/:clientId/g, w.b).replace(/:caseClientId/g, w.ids.get('caseClient:KB')!).replace(/:\w*currency\w*/gi, 'TRY');
          for (const path of known.includes(':') ? [w.b, ...records].map((id) => known.replace(/:\w+/g, id)) : [known, `${known}?clientId=${w.b}`]) paths.add(path);
        }
      }
    }
    return [...paths];
  };

  it.each([['yalnız dosya bayrağı', [true, false, false]], ['dosya + masraf bayrağı', [true, true, false]], ['üç bayrak', [true, true, true]]] as const)(
    '%s: dosyayı görmeyen kişi dosya kimliği vermeden de onun kaydını okuyamaz', async (_label, values) => {
      flags(...values);
      const fileNumber = (await db.case.findUniqueOrThrow({ where: { id: w.kb } })).fileNumber;
      const found: string[] = [];
      for (const [name, who] of people()) {
        const queue = readsWithoutCase();
        await Promise.all(Array.from({ length: 6 }, async () => {
          for (let path = queue.shift(); path; path = queue.shift()) {
            const res = await request(w.server).get(path).set('Authorization', `Bearer ${who.token}`).timeout(30_000).catch(() => null);
            // Özel veri yetkisinin yönetimi (K7.3, rota envanteri): personel olmayan yönetici müvekkilin dosyalarını kapsam seçmek için görür.
            if (who === outsider && path.startsWith('/api/client-special-category-access/candidates')) continue;
            // İsteğin yankısı (yoldaki kimlik) bilgi değildir.
            const asked = path.split('?')[0].split('/').pop()!;
            const text = asked === w.b ? String(res?.text ?? '') : String(res?.text ?? '').split(asked).join('<sorulan>');
            if (res && res.status < 300 && [w.kb, `"${fileNumber}"`, `"${w.ids.get('expense:KB')}"`].some((mark) => text.includes(mark))) found.push(`${name}: ${path.split(w.b).join('<müvekkil>')}`);
          }
        }));
      }
      if (REPORT) writeFileSync(`${REPORT}-kimliksiz-${values.map(Number).join('')}.json`, JSON.stringify(found.sort(), null, 1));
      expect(found.sort()).toEqual([]);
    });

  it('görünmeyen dosyanın masraf talebi kendi kimliğiyle de olmayan taleple aynı 404 alır; dosyayı gören kişi okumayı sürdürür', async () => {
    const id = w.ids.get('expense:KB')!;
    const colleague = await make('gorevli-izinli', 'USER', 'PARTNER');
    await db.caseLawyer.create({ data: { caseId: w.kb, lawyerId: colleague.lawyerId } });
    await w.allow(colleague, w.b);
    flags(true, false, false);
    for (const tail of ['', '/three-view']) {
      const answers = [await w.get(elsewhere, `/expense-requests/${id}${tail}`), await w.get(elsewhere, `/expense-requests/${NONE}${tail}`)];
      expect(answers.map((res) => [res.status, res.body.message])).toEqual(Array(2).fill([404, 'Masraf talebi bulunamadı']));
      expect((await w.get(colleague, `/expense-requests/${id}${tail}`)).status).toBe(200);
    }
    const ids = async (who: Person, path: string) => ((await w.get(who, path).expect(200)).body as { id: string }[]).map((row) => row.id);
    for (const path of ['/expense-requests', `/expense-requests?clientId=${w.b}`]) {
      expect(await ids(colleague, path)).toContain(id);
      expect(await ids(elsewhere, path)).not.toContain(id);
      expect(await ids(elsewhere, path)).toContain(w.ids.get('expense:KAB-B') ?? w.ids.get('expense:KAB-A'));
    }
    // S2: büro geneli masraf izni ve müvekkilin mali izni tam olan kişi okumayı sürdürür; liste, tek kayıt ve dosya listesi aynı yanıtı verir.
    const wide = await make('masraf-geneli-izinli', 'USER', 'PARTNER');
    await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: wide.userId, permissionKey: 'office.expenses.view_all', effect: 'ALLOW', scope: 'GLOBAL' } as never });
    for (const clientId of [w.a, w.b]) await w.allow(wide, clientId);
    for (const expense of [false, true]) {
      flags(true, expense, false);
      for (const path of ['/expense-requests', `/expense-requests/by-case/${w.kb}`]) expect(await ids(wide, path)).toContain(id);
      expect((await w.get(wide, `/expense-requests/${id}`)).status).toBe(200);
      expect((await w.get(wide, `/expense-requests/by-case/${NONE}`)).status).toBe(404);
    }
    // Dosya bayrağı kapalıyken dosya bütün büroya açıktır: mali izinli kişi okur.
    flags(false, false, false);
    expect(await ids(elsewhere, '/expense-requests')).toContain(id);
    expect((await w.get(elsewhere, `/expense-requests/${id}`)).status).toBe(200);
  });

  it('dosyayı gören ama mali izni olmayan kişi bugünkü mali reddi almayı sürdürür', async () => {
    for (const values of [[false, false, false], [true, false, false], [false, true, false], [true, true, false]]) {
      flags(...values);
      for (const path of [`/expense-requests/by-case/${w.kb}`, `/expense-requests/case/${w.kb}/summary`, `/expense-block-reasons/case/${w.kb}`, `/client-approvals/case/${w.kb}`]) {
        const res = await w.get(member, path);
        expect([path, values, res.status, res.body.code]).toEqual([path, values, 403, FINANCE_DENIED]);
      }
    }
  });

  it('dosya bayrağı kapalıyken dosya bütün büroya açıktır: görevi olmayan kişi de mali reddi alır', async () => {
    for (const expense of [false, true]) {
      flags(false, expense, false);
      expect((await w.get(outsider, `/cases/${w.kb}`)).status).toBe(200);
      const res = await w.get(outsider, `/client-approvals/case/${w.kb}`);
      expect([res.status, res.body.code]).toEqual([403, FINANCE_DENIED]);
      const list = await w.get(outsider, `/expense-requests/by-case/${w.kb}`);
      expect([list.status, list.body.code]).toEqual([403, FINANCE_DENIED]);
    }
  });
});
