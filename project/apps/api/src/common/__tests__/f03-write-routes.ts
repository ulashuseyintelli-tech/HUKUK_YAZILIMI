/** Yazma uçlarını uygulamanın gerçek modül grafiğinden okur (K-EK-12 testleri). Rota elle yazılmaz: yeni uç kendiliğinden ölçülür. */
import { NestInterceptor, RequestMethod, Type } from '@nestjs/common';
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_INTERCEPTOR } from '@nestjs/core';

export type WriteRoute = {
  /** `FİİL /yol` — matristeki anahtarla aynı biçim. */
  key: string;
  method: string;
  controller: Type<unknown>;
  handler: () => unknown;
  /** `@AllowViewerReadOnlyPost()` ile yazmadığı doğrulanmış önizleme. */
  readOnlyPost: boolean;
};

/** `imports` ağacını dolaşır; dinamik modülleri ve `forwardRef` sarmalını da açar. */
export function moduleGraph(root: unknown) {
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

const paths = (target: object): string[] => [Reflect.getMetadata(PATH_METADATA, target) ?? ''].flat();
const join = (...parts: string[]) => `/${parts.flatMap((part) => part.split('/')).filter(Boolean).join('/')}`;

function handlersOf(controller: Type<unknown>) {
  const names = new Set<string>();
  for (let proto = controller.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    Object.getOwnPropertyNames(proto).forEach((name) => names.add(name));
  }
  return [...names].map((name) => controller.prototype[name]).filter((handler) => typeof handler === 'function');
}

/** Okuma fiili (GET / HEAD / OPTIONS) olmayan bütün uçlar. */
export function writeRoutesOf(controllers: Type<unknown>[]): WriteRoute[] {
  const reads = [RequestMethod.GET, RequestMethod.HEAD, RequestMethod.OPTIONS];
  return controllers.flatMap((controller) => handlersOf(controller).flatMap((handler) => {
    const verb: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
    if (verb === undefined || reads.includes(verb)) return [];
    const method = RequestMethod[verb];
    const readOnlyPost = method === 'POST' && Reflect.getMetadata('allowViewerReadOnlyPost', handler) === true;
    return paths(controller).flatMap((prefix) =>
      paths(handler).map((path) => ({ key: `${method} ${join(prefix, path)}`, method, controller, handler, readOnlyPost })));
  }));
}
