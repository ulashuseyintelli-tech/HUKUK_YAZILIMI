/**
 * WorkflowEngine remaining tenant boundaries — calculateNextActionTime / updateCaseStage.
 *
 * GO-ANALYZE bulgusu: calculateNextActionTime `AutomationController.getNextAction()` üzerinden
 * doğrudan HTTP-erişilebilir bir CONFIRMED CROSS-TENANT IDOR idi (endpoint hiç tenantId almıyordu).
 * updateCaseStage ise bugün yalnız tenant-doğrulanmış `executeRule` zincirinden çağrılıyor
 * (INTERNAL TRUSTED CALL CHAIN), ama method-level guard'ı yoktu (DEFENSE-IN-DEPTH GAP).
 * Fix: her iki metot da buildContext/createEnforcementAction ile aynı desen — `Case.findFirst
 * ({id, tenantId})` + generic NotFoundException (enumeration yok).
 */

import { NotFoundException } from '@nestjs/common';
import { WorkflowEngine } from '../workflow-engine.service';
import { withCaseOrderTransaction } from '../../../common/__tests__/case-order-prisma.mock';

const validCaseRow = {
  id: 'case1',
  tenantId: 'tenant1',
  workflowStage: 'ENFORCEMENT',
  notifications: [],
};

function buildEngine(caseFindFirstResult: any, movedCount = 1) {
  const prisma: any = {
    case: {
      findFirst: jest.fn().mockResolvedValue(caseFindFirstResult),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: movedCount }),
    },
    caseLifecycle: {
      create: jest.fn().mockResolvedValue({ id: 'gecis-1' }),
    },
  };
  // Aşama değişikliği tek etkileşimli transaction'dır: geri çağrı aynı istemciyle koşar (koşullu güncelleme + geçiş satırı)
  withCaseOrderTransaction(prisma);
  const expenseRequestService: any = {
    createStageExpenseSet: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new WorkflowEngine(prisma, {} as any, expenseRequestService);
  return { svc, prisma, expenseRequestService };
}

describe('WorkflowEngine.calculateNextActionTime tenant guard', () => {
  it('same-tenant: doğru caseId + tenantId ile nextActionAt doğru döner', async () => {
    const { svc, prisma } = buildEngine(validCaseRow); // ENFORCEMENT → +1 gün

    const result = await svc.calculateNextActionTime('case1', 'tenant1');

    expect(result).toBeInstanceOf(Date);
    expect(prisma.case.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'case1', tenantId: 'tenant1' } }),
    );
  });

  it('cross-tenant: başka tenanta ait caseId için generic NotFoundException fırlatılır (enumeration yok)', async () => {
    const { svc } = buildEngine(null); // findFirst({id, tenantId}) hiçbir şey bulamaz

    await expect(svc.calculateNextActionTime('case1', 'other-tenant')).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.calculateNextActionTime('case1', 'other-tenant')).rejects.toThrow(
      'Dosya bulunamadı',
    );
  });

  it('non-existent: var olmayan caseId için de aynı generic NotFoundException fırlatılır (INV-4)', async () => {
    const { svc } = buildEngine(null);

    await expect(svc.calculateNextActionTime('nonexistent', 'tenant1')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('caseId ile ARANMAZ; sorgu her zaman id+tenantId ikilisiyle (composite) yapılır', async () => {
    const { svc, prisma } = buildEngine(validCaseRow);

    await svc.calculateNextActionTime('case1', 'tenant1');

    const call = prisma.case.findFirst.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'case1', tenantId: 'tenant1' });
    expect(Object.keys(call.where)).toHaveLength(2);
  });

  it('response contract korunur: Case bulunup workflowStage eşleşmezse hâlâ null döner (Exception değil)', async () => {
    const { svc } = buildEngine({ ...validCaseRow, workflowStage: 'OBJECTION' });

    const result = await svc.calculateNextActionTime('case1', 'tenant1');

    expect(result).toBeNull();
  });
});

describe('WorkflowEngine.updateCaseStage tenant guard', () => {
  it('same-tenant: stage update + lifecycle kaydı PASS (tek $transaction içinde)', async () => {
    const { svc, prisma } = buildEngine({ tenantId: 'tenant1', clientId: null });

    await svc.updateCaseStage('case1', 'tenant1', 'SEIZURE' as any, 'test reason');

    expect(prisma.case.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'case1', tenantId: 'tenant1' } }),
    );
    // Koşullu Case güncellemesi + CaseLifecycle.create tek transaction içinde — atomik davranış korunur
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.case.updateMany).toHaveBeenCalledWith({
      where: { id: 'case1', tenantId: 'tenant1', workflowStage: { not: 'SEIZURE' } },
      data: { workflowStage: 'SEIZURE' },
    });
    expect(prisma.caseLifecycle.create).toHaveBeenCalledTimes(1);
  });

  it('F06 R03 PR-2: set bekleyen geçiş işaret taşır ve masraf seti geçiş satırının kimliğinden türeyen anahtarla istenir', async () => {
    const { svc, prisma, expenseRequestService } = buildEngine({ tenantId: 'tenant1', clientId: null });

    await svc.updateCaseStage('case1', 'tenant1', 'SEIZURE' as any, 'test reason');

    expect(prisma.caseLifecycle.create.mock.calls[0][0].data.metadata).toEqual({ automationExpenseSet: { stageCode: 'SEIZURE' } });
    expect(expenseRequestService.createStageExpenseSet).toHaveBeenCalledWith('case1', 'SEIZURE', 'tenant1', 'system', {
      idempotencyKey: 'automation:STAGE_TRANSITION:gecis-1',
    });
  });

  it('F06 R03 PR-2: dosya zaten o aşamadaysa (koşullu güncelleme 0 satır) geçiş satırı ve masraf seti YOK', async () => {
    const { svc, prisma, expenseRequestService } = buildEngine({ tenantId: 'tenant1', clientId: null }, 0);

    await svc.updateCaseStage('case1', 'tenant1', 'SEIZURE' as any, 'test reason');

    expect(prisma.caseLifecycle.create).not.toHaveBeenCalled();
    expect(expenseRequestService.createStageExpenseSet).not.toHaveBeenCalled();
  });

  it('cross-tenant: generic NotFoundException fırlatılır ve mutation GERÇEKLEŞMEZ ($transaction hiç çağrılmaz)', async () => {
    const { svc, prisma } = buildEngine(null); // findFirst({id, tenantId}) hiçbir şey bulamaz

    await expect(
      svc.updateCaseStage('case1', 'other-tenant', 'SEIZURE' as any, 'test reason'),
    ).rejects.toThrow(NotFoundException);
    await expect(
      svc.updateCaseStage('case1', 'other-tenant', 'SEIZURE' as any, 'test reason'),
    ).rejects.toThrow('Dosya bulunamadı');

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.case.update).not.toHaveBeenCalled();
    expect(prisma.caseLifecycle.create).not.toHaveBeenCalled();
  });

  it('non-existent: var olmayan caseId için de aynı generic NotFoundException fırlatılır', async () => {
    const { svc } = buildEngine(null);

    await expect(
      svc.updateCaseStage('nonexistent', 'tenant1', 'SEIZURE' as any, 'test reason'),
    ).rejects.toThrow(NotFoundException);
  });

  it('caseId ile ARANMAZ; sorgu her zaman id+tenantId ikilisiyle (composite) yapılır', async () => {
    const { svc, prisma } = buildEngine({ tenantId: 'tenant1', clientId: null });

    await svc.updateCaseStage('case1', 'tenant1', 'SEIZURE' as any, 'test reason');

    const call = prisma.case.findFirst.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'case1', tenantId: 'tenant1' });
    expect(Object.keys(call.where)).toHaveLength(2);
  });
});

describe('WorkflowEngine.executeRule → updateCaseStage tenant propagation', () => {
  it('executeRule, context.tenantId değerini updateCaseStage çağrısına aktarır', async () => {
    const { prisma } = buildEngine({
      id: 'case1',
      tenantId: 'tenant1',
      workflowStage: 'PAYMENT_ORDER',
      principalAmount: 1000,
      isAutoMode: true,
      formType: null,
      collections: [],
      debtors: [],
      lifecycleEvents: [],
    _count: { lifecycleEvents: 0 },
      enforcementActions: [],
      notifications: [],
    });
    prisma.decisionLog = { create: jest.fn().mockResolvedValue({}) };
    const ruleEngine: any = {
      evaluateRules: jest.fn().mockResolvedValue([
        {
          shouldTrigger: true,
          action: 'UPDATE_STAGE',
          reason: 'otomatik geçiş',
          nextStage: 'SEIZURE',
        },
      ]),
      checkNotificationExpiry: jest.fn().mockResolvedValue(null),
    };
    const svcWithRuleEngine = new (WorkflowEngine as any)(
      prisma,
      ruleEngine,
      { createStageExpenseSet: jest.fn().mockResolvedValue(undefined) },
    );

    await svcWithRuleEngine.processCase('case1', 'tenant1');

    // findFirst: buildContext(1) + processCase ikinci sorgu(1) + updateCaseStage(1) = 3
    const updateCaseStageCall = prisma.case.findFirst.mock.calls.find(
      (call: any[]) => call[0].select?.tenantId === true,
    );
    expect(updateCaseStageCall).toBeDefined();
    expect(updateCaseStageCall![0].where).toEqual({ id: 'case1', tenantId: 'tenant1' });
    // S18 (EK-E23): aşama geçişi, geçiş satırı ve kural sayacı TEK işlemdedir; sayaç ayrıca yazılmaz.
    expect(prisma.$transaction.mock.calls.map(([work]: any[]) => typeof work)).toEqual(['function']);
    expect(prisma.case.updateMany).toHaveBeenCalledWith({
      where: { id: 'case1', tenantId: 'tenant1', workflowStage: { not: 'SEIZURE' } },
      data: { workflowStage: 'SEIZURE' },
    });
    expect(prisma.case.update).toHaveBeenCalledTimes(1);
    expect(prisma.case.update).toHaveBeenCalledWith({ where: { id: 'case1' }, data: { autoActionsCount: { increment: 1 }, lastAutoActionAt: expect.any(Date) } });
  });

  it('S18 (EK-E23): dosya zaten o aşamadaysa geçiş yazılmaz ama işlem sayacı bir kez yazılır', async () => {
    const { svc, prisma } = buildEngine(validCaseRow);
    prisma.case.updateMany.mockResolvedValue({ count: 0 });
    prisma.decisionLog = { create: jest.fn().mockResolvedValue({}) };
    await (svc as any).executeRule('case1', { action: 'UPDATE_STAGE', reason: 'x', nextStage: 'SEIZURE' }, { tenantId: 'tenant1' });
    expect(prisma.caseLifecycle.create).not.toHaveBeenCalled();
    expect(prisma.case.update).toHaveBeenCalledTimes(1);
    expect(prisma.case.update.mock.calls[0][0].data.autoActionsCount).toEqual({ increment: 1 });
  });
});
