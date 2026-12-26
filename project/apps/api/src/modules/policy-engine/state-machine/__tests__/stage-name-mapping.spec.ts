import { WorkflowStage } from '@prisma/client';
import { ActionCode } from '../../types/action-code.enum';
import { IcraType } from '../state-machine.types';
import { StateMachineService } from '../state-machine.service';

/**
 * S3: politika motorunun eski aşama adlarından yalnız anlamı ve adı AYNI olan (INITIAL) dosya aşamasıdır. Ötekilerin karşılığı hukuki
 * soru taşır ve teyit bekler; hiçbiri tahminle eşlenmez, veritabanına da gönderilmez.
 */
describe('Politika motoru aşama adı ↔ dosya aşaması (S3)', () => {
  const make = (workflowStage: string, targetState: string) => {
    const update = jest.fn().mockResolvedValue({ workflowStage: targetState, updatedAt: new Date(1) });
    const create = jest.fn().mockResolvedValue({});
    const prisma: any = {
      case: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', workflowStage, type: 'GENERAL_EXECUTION', subType: null, updatedAt: new Date(0) }), update },
      caseLifecycle: { create },
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction = jest.fn((run: any) => (typeof run === 'function' ? run(prisma) : Promise.all(run)));
    const engine = new StateMachineService(prisma);
    jest.spyOn(engine, 'canTransition').mockReturnValue({ allowed: true, targetState } as never);
    return { engine, update };
  };
  const names = [...new Set([IcraType.ILAMSIZ_GENEL, IcraType.ILAMSIZ_KAMBIYO].flatMap((type) => new StateMachineService({} as never).getAllStages(type).map((s) => s.code)))];
  const PENDING = ['UYAP_SENT', 'PAYMENT_ORDER_SENT', 'NOTIFICATION_DELIVERED', 'WAITING_OBJECTION_PERIOD', 'ENFORCEMENT_REQUESTED', 'HACIZ_APPLIED',
    'SALE_REQUESTED', 'COLLECTION_PENDING', 'CLOSED_PAID', 'CLOSED_SETTLED', 'CLOSED_WITHDRAWN', 'ARCHIVED'];

  it('iki akışın adlarından yalnız INITIAL dosya aşamasıdır', () => {
    expect(names.filter((name) => name in WorkflowStage)).toEqual(['INITIAL']);
    expect(names.filter((name) => !(name in WorkflowStage)).sort()).toEqual([...PENDING].sort());
  });

  it('INITIAL kendisine eşlenir ve yazılır', async () => {
    const { engine, update } = make('CLOSED', 'INITIAL');
    await expect(engine.applyTransition('c1', ActionCode.REOPEN_CASE)).resolves.toMatchObject({ success: true, newState: 'INITIAL' });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ workflowStage: 'INITIAL' }) }));
  });

  it.each(PENDING)('teyit bekleyen ad açıkça reddedilir, yazma denenmez: %s', async (name) => {
    const { engine, update } = make('INITIAL', name);
    const result = await engine.applyTransition('c1', ActionCode.UYAP_SEND);
    expect(result).toMatchObject({ success: false, code: 'INVALID_TRANSITION', previousState: 'INITIAL' });
    expect(result.errorMessage).not.toContain(name);
    expect(update).not.toHaveBeenCalled();
  });
});
