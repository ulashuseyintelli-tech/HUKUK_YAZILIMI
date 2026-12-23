import 'reflect-metadata';
import { ExecutionContext, ForbiddenException, NotFoundException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { CpeRequiredGuard } from '../../policy-engine/decorators/cpe-required.guard';
import { ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseWriteScopeGuard } from '../expense-write-scope.guard';

/**
 * FINAL R03 K-EK-08 — hedef kapısının bağı ve kendi davranışı (saf; veritabanı yok).
 * Gerçek HTTP + PostgreSQL davranışı: expense-write-scope.http.db-gated.integration.spec.ts.
 */
type Route = { name: string; path: string };

function writeRoutes(): Route[] {
  return Object.getOwnPropertyNames(ExpenseRequestController.prototype).flatMap((name) => {
    const handler = (ExpenseRequestController.prototype as unknown as Record<string, unknown>)[name];
    const verb = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
    if (verb === undefined || verb === RequestMethod.GET) return [];
    return [{ name, path: String(Reflect.getMetadata(PATH_METADATA, handler as object)) }];
  });
}

describe('ExpenseWriteScopeGuard — bağ', () => {
  it('kapı sınıf düzeyindedir: rol kapısından sonra, dosya politikası kapısından ÖNCE çalışır', () => {
    const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, ExpenseRequestController) ?? [];
    const position = guards.indexOf(ExpenseWriteScopeGuard);
    expect(position).toBeGreaterThan(guards.indexOf(ViewerWriteDenyGuard));
    expect(guards.indexOf(ViewerWriteDenyGuard)).toBeGreaterThan(0);
    expect(position).toBeLessThan(guards.indexOf(CpeRequiredGuard));
  });

  it('talebe yazan rotaların tamamı talebi `:id` ile gösterir', () => {
    expect(writeRoutes().filter((route) => route.path.startsWith(':')).map((route) => route.path).sort()).toEqual([
      ':id', ':id/approve', ':id/cancel', ':id/create-overdue-task', ':id/payment', ':id/payments/:paymentId/reverse',
      ':id/receive', ':id/reject', ':id/send-email', ':id/send-reminder',
    ]);
  });
});

describe('ExpenseWriteScopeGuard — davranış', () => {
  const service = { assertRequestInWriteScope: jest.fn() };
  const guard = new ExpenseWriteScopeGuard(service as never);
  const user = { id: 'user-1', tenantId: 'tenant-1' };
  const run = (request: object) => guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext);
  beforeEach(() => service.assertRequestInWriteScope.mockReset().mockResolvedValue(undefined));

  it.each(['GET', 'HEAD', 'OPTIONS'])('%s okumasında sorgu yapılmaz (okuma uçlarının kendi kapsam kapısı vardır)', async (method) => {
    await expect(run({ method, user, params: { id: 'exp-1' } })).resolves.toBe(true);
    expect(service.assertRequestInWriteScope).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', undefined])('%s: talep, aktörün kendi bürosu ve kimliğiyle denetlenir', async (method) => {
    await expect(run({ method, user, params: { id: 'exp-1' } })).resolves.toBe(true);
    expect(service.assertRequestInWriteScope.mock.calls).toEqual([['tenant-1', 'exp-1', 'user-1']]);
  });

  it('görünmeyen talebin 404 yanıtı değiştirilmeden iletilir', async () => {
    const hidden = new NotFoundException('Masraf talebi bulunamadı');
    service.assertRequestInWriteScope.mockRejectedValueOnce(hidden);
    await expect(run({ method: 'POST', user, params: { id: 'exp-1' } })).rejects.toBe(hidden);
  });

  it.each([
    ['kullanıcı yok', undefined], ['büro yok', { id: 'user-1' }], ['kimlik yok', { tenantId: 'tenant-1' }],
    ['büro boş', { id: 'user-1', tenantId: '' }], ['kimlik metin değil', { id: 1, tenantId: 'tenant-1' }],
  ])('%s: kapalı-hata 403; süzgeçsiz sorgu yapılmaz', async (_label, principal) => {
    const error = await run({ method: 'POST', user: principal, params: { id: 'exp-1' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED' });
    expect(service.assertRequestInWriteScope).not.toHaveBeenCalled();
  });
});
