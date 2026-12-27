import 'reflect-metadata';
import { ExecutionContext, ForbiddenException, NotFoundException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { CpeRequiredGuard } from '../../policy-engine/decorators/cpe-required.guard';
import { ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import { ExpenseRequestController } from '../expense-request.controller';
import { CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { ExpenseRequestService } from '../expense-request.service';
import { EXPENSE_VIEW_SCOPE_FLAG } from '../expense-view-scope';
import { ExpenseWriteScopeGuard } from '../expense-write-scope.guard';
import { fakeFinanceGrants } from '../../../../test/finance-access';

/**
 * FINAL R03 K-EK-01 / K-EK-08 — hedef kapısının bağı ve kendi davranışı (saf; veritabanı yok).
 * Gerçek HTTP + PostgreSQL davranışı: expense-write-scope.http.db-gated.integration.spec.ts.
 */
const PREVIEW_MARK = 'allowViewerReadOnlyPost';
type Route = { name: string; path: string; handler: () => unknown };

function writeRoutes(): Route[] {
  return Object.getOwnPropertyNames(ExpenseRequestController.prototype).flatMap((name) => {
    const handler = (ExpenseRequestController.prototype as unknown as Record<string, () => unknown>)[name];
    const verb = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
    if (verb === undefined || verb === RequestMethod.GET) return [];
    return [{ name, path: String(Reflect.getMetadata(PATH_METADATA, handler)), handler }];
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

  // Yeni bir yazma rotası hedefsiz eklenirse bu envanter düşer: rota talebi (`:id`), dosyayı (`:caseId`) ya da gövdede dosyayı gösterir.
  it('her yazma rotasının hedefi bellidir; yalnız yazmayan hesap önizlemesi muaftır', () => {
    const routes = writeRoutes();
    const of = (test: (route: Route) => boolean) => routes.filter(test).map((route) => route.path).sort();
    const preview = (route: Route) => Reflect.getMetadata(PREVIEW_MARK, route.handler) === true;
    expect(of(preview)).toEqual(['calculate-preview']);
    expect(of((route) => /^:id(\/|$)/.test(route.path))).toEqual([
      ':id', ':id/approve', ':id/cancel', ':id/create-overdue-task', ':id/payment', ':id/payments/:paymentId/reverse',
      ':id/receive', ':id/reject', ':id/send-email', ':id/send-reminder',
    ]);
    expect(of((route) => route.path.startsWith('case/:caseId/'))).toEqual(['case/:caseId/opening', 'case/:caseId/stage/:stageCode']);
    // Dosya gövdede (`caseId`): elle talep ve paket talebi.
    expect(of((route) => !preview(route) && !route.path.includes(':'))).toEqual(['/', 'from-package']);
    expect(routes).toHaveLength(15);
  });
});

describe('ExpenseWriteScopeGuard — davranış', () => {
  const service = { assertRequestInWriteScope: jest.fn(), assertCaseInWriteScope: jest.fn() };
  const guard = new ExpenseWriteScopeGuard(service as never);
  const user = { id: 'user-1', tenantId: 'tenant-1' };
  const plainHandler = () => undefined;
  const run = (request: object, handler: () => unknown = plainHandler) => guard.canActivate({
    switchToHttp: () => ({ getRequest: () => request }), getHandler: () => handler,
  } as unknown as ExecutionContext);
  beforeEach(() => Object.values(service).forEach((mock) => mock.mockReset().mockResolvedValue(undefined)));
  const expectNoQuery = () => Object.values(service).forEach((mock) => expect(mock).not.toHaveBeenCalled());

  it.each(['GET', 'HEAD', 'OPTIONS'])('%s okumasında sorgu yapılmaz (okuma uçlarının kendi kapsam kapısı vardır)', async (method) => {
    await expect(run({ method, user, params: { id: 'exp-1' } })).resolves.toBe(true);
    expectNoQuery();
  });

  it('işaretli hesap önizlemesi muaftır; işaretsiz işleyici muaf değildir', async () => {
    const preview = () => undefined;
    Reflect.defineMetadata(PREVIEW_MARK, true, preview);
    await expect(run({ method: 'POST', user, params: {}, body: { claimAmount: 1 } }, preview)).resolves.toBe(true);
    expectNoQuery();
    await run({ method: 'POST', user, params: {}, body: { claimAmount: 1 } });
    expect(service.assertCaseInWriteScope.mock.calls).toEqual([['tenant-1', undefined, 'user-1']]);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', undefined])('%s: talep, aktörün kendi bürosu ve kimliğiyle denetlenir', async (method) => {
    await expect(run({ method, user, params: { id: 'exp-1' } })).resolves.toBe(true);
    expect(service.assertRequestInWriteScope.mock.calls).toEqual([['tenant-1', 'exp-1', 'user-1']]);
    expect(service.assertCaseInWriteScope).not.toHaveBeenCalled();
  });

  it.each([
    ['rotadaki dosya', { params: { caseId: 'case-1', stageCode: 'SEIZURE' }, body: { caseId: 'baska' } }],
    ['gövdedeki dosya', { params: {}, body: { caseId: 'case-1' } }],
  ])('%s denetlenir (gövde rotadaki dosyanın yerine geçemez)', async (_label, target) => {
    await expect(run({ method: 'POST', user, ...target })).resolves.toBe(true);
    expect(service.assertCaseInWriteScope.mock.calls).toEqual([['tenant-1', 'case-1', 'user-1']]);
    expect(service.assertRequestInWriteScope).not.toHaveBeenCalled();
  });

  it.each([
    ['açılış seti', { caseId: 'case-1' }, {}, undefined],
    ['stage/OPENING', { caseId: 'case-1', stageCode: 'OPENING' }, {}, undefined],
    ['aşama geçişinin seti', { caseId: 'case-1', stageCode: 'SEIZURE' }, { automationTransitionId: 'gecis-1' }, undefined],
    ['geçişsiz aşama seti', { caseId: 'case-1', stageCode: 'SEIZURE' }, { automationTransitionId: null }, 'muvekkil-1'],
  ])('%s: dosya ya da geçiş başına tek olan sette seçilen müvekkil kapıyı daraltmaz', async (_label, params, body, expected) => {
    await run({ method: 'POST', user, params, body: { clientId: 'muvekkil-1', ...body } });
    expect(service.assertCaseInWriteScope.mock.calls).toEqual([['tenant-1', 'case-1', 'user-1', expected]]);
  });

  it('görünmeyen hedefin 404 yanıtı değiştirilmeden iletilir', async () => {
    const request = new NotFoundException('Masraf talebi bulunamadı');
    const caseFile = new NotFoundException('Takip bulunamadı');
    service.assertRequestInWriteScope.mockRejectedValueOnce(request);
    service.assertCaseInWriteScope.mockRejectedValueOnce(caseFile);
    await expect(run({ method: 'POST', user, params: { id: 'exp-1' } })).rejects.toBe(request);
    await expect(run({ method: 'POST', user, params: { caseId: 'case-1' } })).rejects.toBe(caseFile);
  });

  it.each([
    ['kullanıcı yok', undefined], ['büro yok', { id: 'user-1' }], ['kimlik yok', { tenantId: 'tenant-1' }],
    ['büro boş', { id: 'user-1', tenantId: '' }], ['kimlik metin değil', { id: 1, tenantId: 'tenant-1' }],
  ])('%s: kapalı-hata 403; süzgeçsiz sorgu yapılmaz', async (_label, principal) => {
    for (const target of [{ params: { id: 'exp-1' } }, { params: { caseId: 'case-1' } }, { params: {}, body: { caseId: 'case-1' } }]) {
      const error = await run({ method: 'POST', user: principal, ...target }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED' });
    }
    expectNoQuery();
  });
});

describe('yazma kapsamı — bayrak kapalıyken yalnız mali izin aranır, servis eksikken kapalı-hata', () => {
  const findRequest = jest.fn();
  const findCase = jest.fn();
  const countCases = jest.fn(async () => 1);
  const grants = fakeFinanceGrants({ tenantId: 'tenant-1', views: { 'user-1': ['muvekkil-1'] } });
  const service = new ExpenseRequestService(
    { expenseRequest: { findFirst: findRequest }, case: { findFirst: findCase, count: countCases }, permissionGrant: grants, $queryRaw: jest.fn(async () => []) } as never,
    {} as never, {} as never, {} as never, {} as never, {} as never,
  );
  const saved = [EXPENSE_VIEW_SCOPE_FLAG, CASE_VIEW_SCOPE_FLAG].map((name) => [name, process.env[name]] as const);
  beforeEach(() => {
    [findRequest, findCase].forEach((mock) => mock.mockReset().mockResolvedValue({ id: 'hedef' }));
    saved.forEach(([name]) => delete process.env[name]);
  });
  afterAll(() => saved.forEach(([name, value]) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; }));

  it('iki bayrak kapalı: talep yalnız aktörün mali izinli müvekkilleriyle süzülür, dosya kapsamı aranmaz (owner kararı 27.12.2026, soru 17-B)', async () => {
    await service.assertRequestWritable('tenant-1', 'exp-1', 'user-1');
    await service.assertCaseInWriteScope('tenant-1', 'case-1', 'user-1');
    expect([findRequest, findCase].map((mock) => mock.mock.calls.length)).toEqual([1, 0]);
    await service.assertRequestInWriteScope('tenant-1', 'exp-1', 'user-1');
    const scoped = (clientIds: string[]) => [{ where: { id: 'exp-1', tenantId: 'tenant-1', AND: [{ AND: [{ clientId: { in: clientIds } }] }] }, select: { id: true } }];
    expect(findRequest.mock.calls).toEqual([scoped(['muvekkil-1']), scoped(['muvekkil-1'])]);
    // İzni olmayan aktörde süzgeç boştur: hiçbir talep eşleşmez.
    await service.assertRequestInWriteScope('tenant-1', 'exp-1', 'izinsiz');
    expect(findRequest.mock.calls[2]).toEqual(scoped([]));
  });

  it('dosya bayrağı açık, dosya kapsamı servisi yok: bütün yazma kapıları 403; süzgeçsiz sorgu yapılmaz', async () => {
    process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
    for (const run of [
      () => service.assertRequestInWriteScope('tenant-1', 'exp-1', 'user-1'),
      () => service.assertRequestWritable('tenant-1', 'exp-1', 'user-1'),
      () => service.assertCaseInWriteScope('tenant-1', 'case-1', 'user-1'),
    ]) {
      await expect(run()).rejects.toMatchObject({ status: 403, response: { code: 'CASE_VIEW_SCOPE_UNRESOLVED' } });
    }
    expect([findRequest, findCase].map((mock) => mock.mock.calls.length)).toEqual([0, 0]);
  });
});
