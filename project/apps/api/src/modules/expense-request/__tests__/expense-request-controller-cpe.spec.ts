import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { ExpenseRequestController } from '../expense-request.controller';
import { ExpenseRequestService } from '../expense-request.service';
import { ExpenseGateService } from '../expense-gate.service';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseViewService } from '../expense-view.service';
import { ExpenseCalculatorService } from '../expense-calculator.service';
import { CpeRequiredGuard } from '../../policy-engine/decorators/cpe-required.guard';
import { CasePolicyEngine } from '../../policy-engine/case-policy-engine.service';
import { ActionCode } from '../../policy-engine/types/action-code.enum';
import { PrismaService } from '../../../prisma/prisma.service';

// DEBTOR-CPE-TENANT-HARDENING-P1-I01: mock JwtAuthGuard'in atadigi varsayilan principal tenant.
const TEST_TENANT_ID = 'tenant-1';

jest.mock('@nestjs/passport', () => ({
  AuthGuard: jest.fn(() => class MockJwtAuthGuard {
    canActivate(context: any) {
      const req = context.switchToHttp().getRequest();
      req.user = {
        id: req.headers['x-user-id'] ?? 'user-1',
        tenantId: req.headers['x-tenant-id'] ?? 'tenant-1',
        role: req.headers['x-user-role'] ?? 'USER',
      };
      return true;
    }
  }),
}));

describe('ExpenseRequestController CPE runtime enforcement (MVR-006)', () => {
  let app: INestApplication;
  let service: {
    assertRequestInWriteScope: jest.Mock;
    approveForDistribution: jest.Mock;
    rejectForDistribution: jest.Mock;
    recordPayment: jest.Mock;
    markAsReceived: jest.Mock;
  };
  let cpe: { canPerformAction: jest.Mock };
  let prisma: { expenseRequest: { findFirst: jest.Mock } };

  beforeEach(async () => {
    service = {
      assertRequestInWriteScope: jest.fn().mockResolvedValue(undefined),
      approveForDistribution: jest.fn().mockResolvedValue({ id: 'exp-1', status: 'APPROVED' }),
      rejectForDistribution: jest.fn().mockResolvedValue({ id: 'exp-1', status: 'REJECTED' }),
      recordPayment: jest.fn().mockResolvedValue({ id: 'payment-1' }),
      markAsReceived: jest.fn().mockResolvedValue({ id: 'payment-1' }),
    };
    cpe = { canPerformAction: jest.fn().mockResolvedValue({ allowed: true, code: 'OK' }) };
    prisma = { expenseRequest: { findFirst: jest.fn().mockResolvedValue({ caseId: 'case-1' }) } };

    const moduleRef = await Test.createTestingModule({
      controllers: [ExpenseRequestController],
      providers: [
        CpeRequiredGuard,
        { provide: ExpenseRequestService, useValue: service },
        { provide: ExpenseGateService, useValue: {} },
        { provide: ExpenseNotificationService, useValue: {} },
        { provide: ExpenseViewService, useValue: {} },
        { provide: ExpenseCalculatorService, useValue: {} },
        { provide: CasePolicyEngine, useValue: cpe },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  // K-EK-08: görünmeyen talep (var olmayan / başka büro / kapsam dışı) politika kapısına ulaşmadan 404 alır.
  it.each([
    ['approve', 'approveForDistribution'], ['reject', 'rejectForDistribution'], ['payment', 'recordPayment'], ['receive', 'markAsReceived'],
  ] as const)('%s: görünmeyen talep -> 404; politika kapısı ve komut çalışmaz', async (endpoint, command) => {
    service.assertRequestInWriteScope.mockRejectedValueOnce(new NotFoundException('Masraf talebi bulunamadı'));

    const response = await request(app.getHttpServer())
      .post(`/expense-requests/exp-cross/${endpoint}`)
      .set('x-tenant-id', 'tenant-2')
      .send({})
      .expect(404);

    expect(response.body).toEqual({ statusCode: 404, message: 'Masraf talebi bulunamadı', error: 'Not Found' });
    expect(service.assertRequestInWriteScope).toHaveBeenCalledWith('tenant-2', 'exp-cross', 'user-1');
    expect(prisma.expenseRequest.findFirst).not.toHaveBeenCalled();
    expect(cpe.canPerformAction).not.toHaveBeenCalled();
    expect(service[command]).not.toHaveBeenCalled();
  });

  it('politika kapısının kendi hedef çözümü korunur: hedef kapısından sonra kaybolan talep -> 403, komut çalışmaz', async () => {
    prisma.expenseRequest.findFirst.mockResolvedValueOnce(null);

    await request(app.getHttpServer())
      .post('/expense-requests/exp-cross/approve')
      .set('x-tenant-id', 'tenant-2')
      .send({})
      .expect(403);

    expect(prisma.expenseRequest.findFirst).toHaveBeenCalledWith({
      where: { id: 'exp-cross', tenantId: 'tenant-2' },
      select: { caseId: true },
    });
    expect(cpe.canPerformAction).not.toHaveBeenCalled();
    expect(service.approveForDistribution).not.toHaveBeenCalled();
  });

  it('CPE denied -> 403 and service is not called', async () => {
    cpe.canPerformAction.mockResolvedValueOnce({
      allowed: false,
      code: 'GATE_BLOCKED',
      reason: 'Not allowed',
      blockedBy: { gateCode: 'TEST_DENIED' },
      decisionId: 'decision-1',
      traceId: 'trace-1',
    });

    await request(app.getHttpServer())
      .post('/expense-requests/exp-1/approve')
      .send({})
      .expect(403);

    // I04: CpeRequiredGuard context'e SERVER-AUTHORITATIVE aktör bağlamı ekler
    // (tenantId/authenticatedUserId/evaluatedAt); scopeResolver çıktısı korunur.
    expect(cpe.canPerformAction).toHaveBeenCalledWith(
      TEST_TENANT_ID,
      'case-1',
      ActionCode.APPROVE_EXPENSE,
      expect.objectContaining({ expenseId: 'exp-1' }),
    );
    expect(service.approveForDistribution).not.toHaveBeenCalled();
  });

  it.each([
    ['approve', '/expense-requests/exp-1/approve', {}, ActionCode.APPROVE_EXPENSE, 'approveForDistribution'],
    ['reject', '/expense-requests/exp-1/reject', { note: 'no' }, ActionCode.APPROVE_EXPENSE, 'rejectForDistribution'],
    ['payment', '/expense-requests/exp-1/payment', { amount: 100, paymentDate: '2026-07-05', method: 'BANKA' }, ActionCode.RECORD_EXPENSE_PAYMENT, 'recordPayment'],
    ['receive', '/expense-requests/exp-1/receive', { idempotencyKey: 'stable-key', paidAmount: 100, paymentDate: '2026-07-05', method: 'BANKA' }, ActionCode.RECORD_EXPENSE_PAYMENT, 'markAsReceived'],
  ] as const)('%s endpoint runs CPE before service method', async (_name, url, body, actionCode, serviceMethod) => {
    await request(app.getHttpServer())
      .post(url)
      .send(body)
      .expect(201);

    // I04: guard aktör bağlamını ekler (bkz. yukarıdaki not).
    expect(cpe.canPerformAction).toHaveBeenCalledWith(
      TEST_TENANT_ID,
      'case-1',
      actionCode,
      expect.objectContaining({ expenseId: 'exp-1' }),
    );
    expect(service[serviceMethod]).toHaveBeenCalledTimes(1);
  });

  it.each(['payment', 'receive'])('%s rejects VIEWER before CPE or command execution', async endpoint => {
    await request(app.getHttpServer()).post(`/expense-requests/exp-1/${endpoint}`)
      .set('x-user-role', 'VIEWER').send({ idempotencyKey: 'key', amount: 1, paidAmount: 1, paymentDate: '2026-10-01', method: 'CASH' }).expect(403);
    expect(cpe.canPerformAction).not.toHaveBeenCalled();
    expect(service.recordPayment).not.toHaveBeenCalled(); expect(service.markAsReceived).not.toHaveBeenCalled();
  });

  it.each(['payment', 'receive'])('%s preserves a CPE rejection without invoking either payment alias', async endpoint => {
    cpe.canPerformAction.mockResolvedValue({ allowed: false, code: 'GATE_BLOCKED' });
    await request(app.getHttpServer()).post(`/expense-requests/exp-1/${endpoint}`)
      .send({ idempotencyKey: 'key', amount: 1, paidAmount: 1, paymentDate: '2026-10-01', method: 'CASH' }).expect(403);
    expect(service.recordPayment).not.toHaveBeenCalled(); expect(service.markAsReceived).not.toHaveBeenCalled();
  });
});
