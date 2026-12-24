/**
 * CodeQL js/unvalidated-dynamic-method-call (#51): işlem türü istek gövdesinden gelir.
 * Yalnız kayıtlı bir İŞLEV çağrılır; kayıt yoksa ya da işlev değilse aynı açık hata verilir.
 */
import { ActionHandlerService } from '../action-handler.service';

describe('ActionHandlerService.executeDirectly — dinamik çağrı denetimi', () => {
  const build = () => {
    const service: ActionHandlerService = Object.create(ActionHandlerService.prototype);
    const handlers = new Map<string, unknown>();
    Object.assign(service as object, {
      handlers,
      prisma: { case: { findFirst: jest.fn().mockResolvedValue({ id: 'case-1' }) } },
    });
    return { service, handlers };
  };
  const scope = { kind: 'tenant', tenantId: 'tenant-1' } as never;

  it('kayıtlı işlevi aynı verilerle çağırır', async () => {
    const { service, handlers } = build();
    const handler = jest.fn().mockResolvedValue(undefined);
    handlers.set('KNOWN', handler);
    await service.executeDirectly('KNOWN', { a: 1 }, 'case-1', scope);
    expect(handler).toHaveBeenCalledWith({ a: 1 }, 'case-1');
  });

  it.each(['UNKNOWN', 'constructor', '__proto__', 'toString'])('kayıtsız tür %s reddedilir', async (type) => {
    await expect(build().service.executeDirectly(type, {}, 'case-1', scope))
      .rejects.toThrow(`No handler for action type: ${type}`);
  });

  it('işlev olmayan kayıt çağrılmaz, aynı açık hata verilir', async () => {
    const { service, handlers } = build();
    handlers.set('BROKEN', { not: 'a function' });
    await expect(service.executeDirectly('BROKEN', {}, 'case-1', scope))
      .rejects.toThrow('No handler for action type: BROKEN');
  });
});
