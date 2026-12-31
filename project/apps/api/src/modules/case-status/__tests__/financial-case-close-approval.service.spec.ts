/** @jest-environment node */
import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
jest.mock('../../office-approval/office-approval.service', () => ({
  OfficeApprovalService: class OfficeApprovalService {},
}));

import { withCaseFinance } from '../../../common/__tests__/case-order-prisma.mock';
import { cleanCloseFinance } from '../../../common/__tests__/clean-close-finance.mock';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import { FinancialCaseCloseApprovalService } from '../financial-case-close-approval.service';
import {
  FINANCIAL_CASE_CLOSE_ACTION_CODE,
  FINANCIAL_CASE_CLOSE_INTENT_VERSION,
  FINANCIAL_CASE_CLOSE_TARGET_TYPE,
} from '../financial-case-close.constants';

const mk = (caseRow: unknown = { id: 'case-1' }, request: any = { id: 'req-1', status: 'PENDING_APPROVAL', payloadHash: 'x' }) => {
  const tx: any = { $executeRaw: jest.fn(), $queryRaw: jest.fn().mockResolvedValue([{ caseStatus: 'DERDEST', isAutomationEnabled: true }]) };
  const prisma: any = withCaseFinance({
    ...cleanCloseFinance(),
    case: { findFirst: jest.fn().mockResolvedValue(caseRow) },
    $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
  }, { tenantId: 't1', viewers: ['requester'] }); // mali izin: talep açan kişi
  const officeApproval: any = {
    createPendingRequestInTransaction: jest.fn().mockResolvedValue(request),
  };
  const svc = new FinancialCaseCloseApprovalService(prisma, officeApproval);
  return { svc, prisma, tx, officeApproval };
};

describe('OWN-29-C FinancialCaseCloseApprovalService', () => {
  it.each([
    'HITAM',
    'INFAZ',
    'MUVEKKILE_IADE',
    'ACIZ',
    'BATAK',
    'MAHSUP',
    'TEMLIK',
  ])('%s financial-close status kabul edilir', (status) => {
    const { svc } = mk();
    expect(svc.isFinancialCloseStatus(status as never)).toBe(true);
  });

  it.each(['AZIL', 'FERAGAT', 'SULH'])(
    '%s tek başına OWN-29-C financial-close değildir',
    (status) => {
      const { svc } = mk();
      expect(svc.isFinancialCloseStatus(status as never)).toBe(false);
    },
  );

  it('requestApproval yalnız OfficeApprovalRequest oluşturur; Case status mutation yapmaz', async () => {
    const { svc, prisma, tx, officeApproval } = mk();
    const res = await svc.requestApproval({
      actorUserId: 'requester',
      tenantId: 't1',
      caseId: 'case-1',
      status: 'HITAM' as never,
      reason: 'tam ödeme',
    });

    expect(prisma.case.findFirst).toHaveBeenCalledWith({
      where: { id: 'case-1', tenantId: 't1' },
      select: { id: true },
    });
    expect(officeApproval.createPendingRequestInTransaction).toHaveBeenCalledWith({
      tenantId: 't1',
      actionCode: FINANCIAL_CASE_CLOSE_ACTION_CODE,
      targetType: FINANCIAL_CASE_CLOSE_TARGET_TYPE,
      targetRef: 'case-1',
      requesterUserId: 'requester',
      savedIntent: {
        version: FINANCIAL_CASE_CLOSE_INTENT_VERSION,
        caseId: 'case-1',
        status: 'HITAM',
        reason: 'tam ödeme',
      },
      reason: 'Finansal dosya kapanışı yetkili onayı gerektirir.',
      idempotencyKey: 'financial-case-close:case-1',
    }, tx);
    // K-EK-04: talep, dosya satırı aynı işlemde kilitlendikten SONRA açılır.
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(officeApproval.createPendingRequestInTransaction.mock.invocationCallOrder[0]);
    expect(prisma.case.update).toBeUndefined();
    expect(res.outcome).toBe('APPROVAL_REQUIRED');
    expect(res.actionCode).toBe(FINANCIAL_CASE_CLOSE_ACTION_CODE);
    expect(res.approval).toEqual({ requestId: 'req-1', status: 'PENDING_APPROVAL' });
  });

  it.each([
    ['yeni talep', 'HITAM', 'FINANCIAL_CASE_CLOSE_REQUIRES_APPROVAL'],
    ['zaten bekleyen talep', 'INFAZ', 'FINANCIAL_CASE_CLOSE_PENDING_EXISTS'],
  ])('K-EK-03: tek kişilik büroda (%s) ileti nedeni ve ikinci onaycı çözümünü yazar; iki kişilik büroda bugünkü ileti kalır', async (_label, status, reasonCode) => {
    const pending = { id: 'req-1', status: 'PENDING_APPROVAL', payloadHash: stableJsonHash({ version: FINANCIAL_CASE_CLOSE_INTENT_VERSION, caseId: 'case-1', status: 'HITAM', reason: null }) };
    const close = (row: object) => mk(undefined, row).svc.requestApproval({ actorUserId: 'requester', tenantId: 't1', caseId: 'case-1', status: status as never });

    const alone = await close({ ...pending, independentApproverCount: 0, blockedReason: 'NO_INDEPENDENT_APPROVER' });
    expect([alone.reasonCode, alone.approval]).toEqual([reasonCode, { requestId: 'req-1', status: 'PENDING_APPROVAL', blockedReason: 'NO_INDEPENDENT_APPROVER' }]);
    expect(alone.message).toMatch(/^Uygun bağımsız onaycı yok\. .*İkinci onaycı ekleyin: .*Büro Ayarları/);

    const two = await close({ ...pending, independentApproverCount: 1 });
    expect([two.reasonCode, two.approval]).toEqual([reasonCode, { requestId: 'req-1', status: 'PENDING_APPROVAL' }]);
    expect(two.message).toBe('Finansal dosya kapanışı için yetkili onayı gerekiyor.');
  });

  it('case yoksa request açmaz', async () => {
    const { svc, prisma, officeApproval } = mk(null);
    await expect(
      svc.requestApproval({
        actorUserId: 'requester',
        tenantId: 't1',
        caseId: 'missing',
        status: 'HITAM' as never,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(officeApproval.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });
});
