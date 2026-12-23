/**
 * K-EK-12 — kısıtlı profilde varsayılan ret: her yazma ucu ya belgeli izin matrisindedir ya 403 F03_READ_ONLY döner.
 *
 * Rotalar elle yazılmaz: gerçek `AppModule` grafiğindeki bütün denetleyicilerden okunur ve AppModule'e gerçekten kayıtlı
 * genel ara katmanlar her yazma ucu için çalıştırılır. Yeni bir uç eklendiğinde test onu kendiliğinden ölçer.
 * Uygulama açılmaz, veritabanı yoktur; kısıtlı rolle gerçek yazma `f03-restricted-role` HTTP testindedir.
 */
// CaseController grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CallHandler, ExecutionContext, ForbiddenException, NestInterceptor, RequestMethod, Type } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { EMPTY } from 'rxjs';
import { AppModule } from '../app.module';
import * as policy from './f03-boundary';
import { F03ReadGuard } from './f03-read.guard';
import { F03_DB_WRITE_RIGHTS, F03_WRITE_ROUTES } from './f03-write-matrix';

type Verb = 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Route = { key: string; method: Verb; controller: Type<unknown>; handler: () => unknown; readOnlyPost: boolean };

/** AppModule'ün `imports` ağacını dolaşır; dinamik modülleri ve `forwardRef` sarmalını da açar. */
function moduleGraph(root: unknown) {
  const controllers = new Set<Type<unknown>>();
  const interceptors = new Set<Type<NestInterceptor>>();
  const seen = new Set<unknown>();
  const visit = (entry: any) => {
    const ref = typeof entry?.forwardRef === 'function' ? entry.forwardRef() : entry;
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    const type = ref.module ?? ref;
    const read = (field: string) => [...(ref.module ? ref[field] ?? [] : []), ...(Reflect.getMetadata(field, type) ?? [])];
    read(MODULE_METADATA.CONTROLLERS).forEach((controller) => controllers.add(controller));
    read(MODULE_METADATA.PROVIDERS).forEach((provider) => {
      if (provider?.provide === APP_INTERCEPTOR) interceptors.add(provider.useClass);
    });
    if (ref.module) visit(type);
    read(MODULE_METADATA.IMPORTS).forEach(visit);
  };
  visit(root);
  return { controllers: [...controllers], interceptors: [...interceptors] };
}

const paths = (value: unknown): string[] => (Array.isArray(value) ? value : [value ?? '']);
const join = (...parts: string[]) => `/${parts.flatMap((part) => part.split('/')).filter(Boolean).join('/')}`;

function handlersOf(controller: Type<unknown>) {
  const names = new Set<string>();
  for (let proto = controller.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    Object.getOwnPropertyNames(proto).forEach((name) => names.add(name));
  }
  return [...names].map((name) => controller.prototype[name]).filter((handler) => typeof handler === 'function');
}

const { controllers, interceptors } = moduleGraph(AppModule);
const verbs = new Set<number>();
const writeRoutes: Route[] = controllers.flatMap((controller) => handlersOf(controller).flatMap((handler) => {
  const verb: number | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
  if (verb === undefined) return [];
  verbs.add(verb);
  if (verb === RequestMethod.GET || verb === RequestMethod.HEAD || verb === RequestMethod.OPTIONS) return [];
  const method = RequestMethod[verb] as Verb;
  return paths(Reflect.getMetadata(PATH_METADATA, controller)).flatMap((prefix) =>
    paths(Reflect.getMetadata(PATH_METADATA, handler)).map((path) => ({
      key: `${method} ${join(prefix, path)}`,
      method,
      controller,
      handler,
      readOnlyPost: method === 'POST' && Reflect.getMetadata('allowViewerReadOnlyPost', handler) === true,
    })));
}));

/** Uca takılı F03 koruması ile AppModule'e kayıtlı genel ara katmanların verdiği karar: geçen uç 'GECER', yoksa ret kodu. */
function verdict(route: Route): string {
  const context = {
    getType: () => 'http',
    getClass: () => route.controller,
    getHandler: () => route.handler,
    switchToHttp: () => ({ getRequest: () => ({ method: route.method }) }),
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => EMPTY };
  try {
    const guards = [route.controller, route.handler].flatMap((target) => Reflect.getMetadata(GUARDS_METADATA, target) ?? []);
    if (guards.includes(F03ReadGuard)) new F03ReadGuard().canActivate(context);
    interceptors.forEach((Interceptor) => new Interceptor().intercept(context, next));
    return 'GECER';
  } catch (error) {
    return error instanceof ForbiddenException ? String((error.getResponse() as { code?: string }).code) : `BEKLENMEYEN ${String(error)}`;
  }
}

const listed = (route: Route) => route.key in F03_WRITE_ROUTES;

describe('F03 kısıtlı profil — yazma izin matrisi ile rotaların karşılaştırılması (K-EK-12)', () => {
  it('rotalar gerçek uygulama grafiğinden okundu; her fiil tanınıyor', () => {
    expect(controllers.length).toBeGreaterThan(110);
    expect(writeRoutes.length).toBeGreaterThan(550);
    expect([...verbs].map((verb) => RequestMethod[verb]).sort()).toEqual(['DELETE', 'GET', 'PATCH', 'POST', 'PUT']);
    expect(writeRoutes.map((route) => route.key)).toEqual(expect.arrayContaining(['POST /tasks', 'POST /cases', 'DELETE /cases/:id', 'POST /seed/clients']));
  });

  it('her yazma ucu ya matriste (ya da yazmadığı işaretli önizleme) ya da 403 F03_READ_ONLY', () => {
    const open = writeRoutes.filter((route) => !listed(route) && !route.readOnlyPost && verdict(route) !== 'F03_READ_ONLY');
    expect(open.map((route) => `${route.key} → ${verdict(route)}`)).toEqual([]);
  });

  it('matristeki her uç ve işaretli her önizleme açık kalır', () => {
    const closed = writeRoutes.filter((route) => (listed(route) || route.readOnlyPost) && verdict(route) !== 'GECER');
    expect(closed.map((route) => `${route.key} → ${verdict(route)}`)).toEqual([]);
  });

  it('matristeki her satır uygulamada tam bir uca karşılık gelir', () => {
    const count = (key: string) => writeRoutes.filter((route) => route.key === key).length;
    expect(Object.keys(F03_WRITE_ROUTES).filter((key) => count(key) !== 1)).toEqual([]);
  });

  it('matris yalnız belgeli veritabanı haklarını kullanır: başka tablo, silme ya da silme ucu yok', () => {
    const undocumented = Object.entries(F03_WRITE_ROUTES).flatMap(([key, { writes }]) => writes
      .filter((write) => {
        const [table, operation] = write.split(':');
        return !F03_DB_WRITE_RIGHTS[table]?.[operation as 'INSERT' | 'UPDATE'];
      })
      .map((write) => `${key} → ${write}`));
    expect(undocumented).toEqual([]);
    expect(Object.keys(F03_WRITE_ROUTES).filter((key) => key.startsWith('DELETE '))).toEqual([]);
  });

  it('belgeli haklar şemayla uyumlu: her tablo ve sütun şemada var; mali yetki sütunları listede yok', () => {
    const schema = readFileSync(resolve(__dirname, '../../prisma/schema.prisma'), 'utf8');
    const model = (table: string) => new RegExp(`^model ${table} \\{([\\s\\S]*?)^\\}`, 'm').exec(schema)?.[1] ?? '';
    const missing = Object.entries(F03_DB_WRITE_RIGHTS).flatMap(([table, rights]) => [rights.INSERT, rights.UPDATE]
      .flatMap((columns) => (Array.isArray(columns) ? columns : []))
      .filter((column) => !new RegExp(`^\\s+${column}\\s`, 'm').test(model(table)))
      .map((column) => `${table}.${column}`));
    expect(missing).toEqual([]);
    expect(Object.keys(F03_DB_WRITE_RIGHTS).filter((table) => model(table) === '')).toEqual([]);
    expect(JSON.stringify(F03_DB_WRITE_RIGHTS)).not.toMatch(/canSeeFinance|canApproveFinance|canPrepareCollectionDisposition|password/i);
  });

  it('profil kapalıyken hiçbir yazma ucu etkilenmez', () => {
    Object.assign(policy, { limited: false });
    try {
      expect(writeRoutes.filter((route) => verdict(route) !== 'GECER').map((route) => route.key)).toEqual([]);
    } finally {
      Object.assign(policy, { limited: true });
    }
  });
});
