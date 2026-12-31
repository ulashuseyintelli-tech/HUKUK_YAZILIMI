// Existing action/lifecycle/response unit fixture explicitly has object access.
// The real intersection and transaction checks are exercised without this mock in client-object-scope-1b.http.db-gated.integration.spec.ts.
jest.mock('../client/client-object-scope', () => ({
  ...jest.requireActual('../client/client-object-scope'),
  assertClientObjectScope: jest.fn(async () => undefined),
  clientObjectScope: jest.fn(async () => ({})),
  isClientObjectInScope: jest.fn(async () => true),
}));
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationDispatcherService } from '@/modules/client-notification/notification-dispatcher.service';
import { OfficeService } from '@/modules/office/office.service';
import { ClientApprovalService } from './client-approval.service';
import { CreateClientApprovalRequestDto } from './dto/client-approval.dto';

const TENANT = 'tenant-1';
const CASE = 'case-1';
const CLIENT = 'client-1';
const USER = 'user-1';

const mockPrisma: any = {
  case: { findFirst: jest.fn() },
  client: { findFirst: jest.fn() },
  expenseRequest: { findFirst: jest.fn() },
  clientApprovalRequest: {
    create: jest.fn(),
    update: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
  clientApprovalEvent: { create: jest.fn() },
  clientNotification: { updateMany: jest.fn(async () => ({ count: 0 })) },
  $queryRaw: jest.fn(async () => []),
  $transaction: jest.fn((fn: any) => fn(mockPrisma)),
};
const mockDispatcher: any = { dispatch: jest.fn().mockResolvedValue({ status: 'sent' }) };
const mockOffice: any = { getOfficeIdentity: jest.fn().mockResolvedValue({ name: 'Test Büro' }) };

describe('ClientApprovalService', () => {
  let service: ClientApprovalService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDispatcher.dispatch.mockResolvedValue({ status: 'sent' });
    mockOffice.getOfficeIdentity.mockResolvedValue({ name: 'Test Büro' });
    // F08 R03 PR-3: aktiflik artık işlem içinde okunur; varsayılan kurulum AKTİF müvekkildir.
    mockPrisma.client.findFirst.mockResolvedValue({ id: CLIENT, isActive: true });
    mockPrisma.expenseRequest.findFirst.mockResolvedValue({ id: 'er-1', totalAmount: 1500, currency: 'TRY' });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClientApprovalService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: NotificationDispatcherService, useValue: mockDispatcher },
        { provide: OfficeService, useValue: mockOffice },
      ],
    }).compile();
    service = module.get(ClientApprovalService);
  });

  const dto: CreateClientApprovalRequestDto = {
    clientId: CLIENT,
    subjectType: 'EXPENSE_REQUEST' as any,
    subjectId: 'er-1',
  };

  describe('create', () => {
    it('DRAFT oluşturur + CREATED event yazar + ER soft-validate', async () => {
      mockPrisma.case.findFirst.mockResolvedValue({ id: CASE });
      mockPrisma.clientApprovalRequest.create.mockResolvedValue({ id: 'car-1', status: 'DRAFT' });

      const res = await service.create(TENANT, CASE, USER, dto);

      expect(mockPrisma.clientApprovalRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: TENANT,
            caseId: CASE,
            clientId: CLIENT,
            status: 'DRAFT',
            requestedById: USER,
            subjectLabel: expect.stringContaining('Masraf talebi'),
          }),
        }),
      );
      expect(mockPrisma.clientApprovalEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ eventType: 'CREATED', toStatus: 'DRAFT' }),
        }),
      );
      expect(res.status).toBe('DRAFT');
    });

    // F08 R03 PR-3 (§3.15): eski "gevşek bağ" kalktı. Konu masraf talebi AYNI dosya + müvekkilde
    // aranır; bulunamazsa kayıt OLUŞMAZ.
    it('ER aynı dosya + müvekkilde bulunamazsa REDDEDER — kayıt ve olay oluşmaz', async () => {
      mockPrisma.case.findFirst.mockResolvedValue({ id: CASE });
      mockPrisma.expenseRequest.findFirst.mockResolvedValue(null);

      await expect(service.create(TENANT, CASE, USER, dto)).rejects.toThrow(NotFoundException);
      expect(mockPrisma.expenseRequest.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'er-1', tenantId: TENANT, caseId: CASE, clientId: CLIENT } }),
      );
      expect(mockPrisma.clientApprovalRequest.create).not.toHaveBeenCalled();
      expect(mockPrisma.clientApprovalEvent.create).not.toHaveBeenCalled();
    });

    it('etiketteki para birimi masraf talebinden gelir (sabit TRY değil)', async () => {
      mockPrisma.case.findFirst.mockResolvedValue({ id: CASE });
      mockPrisma.expenseRequest.findFirst.mockResolvedValue({ id: 'er-1', totalAmount: 250, currency: 'EUR' });
      mockPrisma.clientApprovalRequest.create.mockResolvedValue({ id: 'car-1', status: 'DRAFT' });

      await service.create(TENANT, CASE, USER, dto);
      const label = mockPrisma.clientApprovalRequest.create.mock.calls[0][0].data.subjectLabel as string;
      expect(label).toContain('250 EUR');
      expect(label).not.toContain('TRY');
    });

    it('pasif müvekkil → 409; kayıt, olay ve masraf talebi okuması yok', async () => {
      mockPrisma.case.findFirst.mockResolvedValue({ id: CASE });
      mockPrisma.client.findFirst.mockResolvedValue({ id: CLIENT, isActive: false });

      await expect(service.create(TENANT, CASE, USER, dto)).rejects.toMatchObject({
        status: 409,
        response: { reasonCode: 'CLIENT_APPROVAL_CLIENT_INACTIVE' },
      });
      expect(mockPrisma.expenseRequest.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.clientApprovalRequest.create).not.toHaveBeenCalled();
      expect(mockPrisma.clientApprovalEvent.create).not.toHaveBeenCalled();
    });

    it('boş / yalnız boşluk konu kimliği NULL saklanır (boş dize ile doğrulama atlanıp "" yazılmaz)', async () => {
      mockPrisma.case.findFirst.mockResolvedValue({ id: CASE });
      mockPrisma.clientApprovalRequest.create.mockResolvedValue({ id: 'car-1', status: 'DRAFT' });
      await service.create(TENANT, CASE, USER, { ...dto, subjectId: '   ' });
      expect(mockPrisma.clientApprovalRequest.create.mock.calls[0][0].data.subjectId).toBeNull();
      expect(mockPrisma.expenseRequest.findFirst).not.toHaveBeenCalled();
    });

    it('bulunamayan case reddedilir', async () => {
      mockPrisma.case.findFirst.mockResolvedValue(null);
      await expect(service.create(TENANT, CASE, USER, dto)).rejects.toThrow(NotFoundException);
    });

    it('bulunamayan client reddedilir', async () => {
      mockPrisma.case.findFirst.mockResolvedValue({ id: CASE });
      mockPrisma.client.findFirst.mockResolvedValue(null);
      await expect(service.create(TENANT, CASE, USER, dto)).rejects.toThrow(NotFoundException);
    });
  });

  describe('F08 R03 PR-3 — pasif müvekkilde gönder / karar reddi', () => {
    const armRow = (status: string) =>
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue({ id: 'car-1', status, clientId: CLIENT, caseId: CASE });

    it('send: pasif müvekkil → 409; durum yazımı, olay ve e-posta yok', async () => {
      armRow('DRAFT');
      mockPrisma.client.findFirst.mockResolvedValue({ id: CLIENT, isActive: false });
      await expect(service.send(TENANT, 'car-1', USER)).rejects.toMatchObject({
        status: 409,
        response: { reasonCode: 'CLIENT_APPROVAL_CLIENT_INACTIVE' },
      });
      expect(mockPrisma.clientApprovalRequest.update).not.toHaveBeenCalled();
      expect(mockPrisma.clientApprovalEvent.create).not.toHaveBeenCalled();
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('decision: pasif müvekkil → 409; durum yazımı, olay ve e-posta yok', async () => {
      armRow('SENT');
      mockPrisma.client.findFirst.mockResolvedValue({ id: CLIENT, isActive: false });
      await expect(service.decision(TENANT, 'car-1', USER, { decision: 'APPROVE' as any })).rejects.toMatchObject({ status: 409 });
      expect(mockPrisma.clientApprovalRequest.update).not.toHaveBeenCalled();
      expect(mockPrisma.clientApprovalEvent.create).not.toHaveBeenCalled();
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('cancel: pasif müvekkilde de AÇIK kalır (aktiflik yalnız gönder ve kararda aranır)', async () => {
      armRow('SENT');
      mockPrisma.client.findFirst.mockResolvedValue({ id: CLIENT, isActive: false });
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'CANCELLED' });
      await expect(service.cancel(TENANT, 'car-1', USER)).resolves.toMatchObject({ status: 'CANCELLED' });
    });
  });

  describe('geçişler', () => {
    const arm = (status: string) =>
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue({ id: 'car-1', status });

    it('send: DRAFT → SENT (+SENT event, sentAt)', async () => {
      arm('DRAFT');
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'SENT' });
      const res = await service.send(TENANT, 'car-1', USER);
      expect(mockPrisma.clientApprovalRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'SENT', sentAt: expect.any(Date) }) }),
      );
      expect(mockPrisma.clientApprovalEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ eventType: 'SENT', fromStatus: 'DRAFT', toStatus: 'SENT' }) }),
      );
      expect(res.status).toBe('SENT');
    });

    it('decision APPROVE: SENT → APPROVED', async () => {
      arm('SENT');
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'APPROVED' });
      const res = await service.decision(TENANT, 'car-1', USER, { decision: 'APPROVE' as any, note: 'olur' });
      expect(mockPrisma.clientApprovalRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'APPROVED', decision: 'APPROVE' }) }),
      );
      expect(res.status).toBe('APPROVED');
    });

    it('decision REJECT: SENT → REJECTED', async () => {
      arm('SENT');
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'REJECTED' });
      const res = await service.decision(TENANT, 'car-1', USER, { decision: 'REJECT' as any });
      expect(res.status).toBe('REJECTED');
    });

    it('cancel: SENT → CANCELLED', async () => {
      arm('SENT');
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'CANCELLED' });
      const res = await service.cancel(TENANT, 'car-1', USER, 'vazgeçildi');
      expect(res.status).toBe('CANCELLED');
    });

    it('expire: SENT → EXPIRED', async () => {
      arm('SENT');
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'EXPIRED' });
      const res = await service.expire(TENANT, 'car-1', USER);
      expect(res.status).toBe('EXPIRED');
    });

    it('terminal sonrası geçiş reddedilir (APPROVED → send)', async () => {
      arm('APPROVED');
      await expect(service.send(TENANT, 'car-1', USER)).rejects.toThrow(BadRequestException);
      expect(mockPrisma.clientApprovalRequest.update).not.toHaveBeenCalled();
    });

    it('geçersiz geçiş reddedilir (DRAFT → decision)', async () => {
      arm('DRAFT');
      await expect(service.decision(TENANT, 'car-1', USER, { decision: 'APPROVE' as any })).rejects.toThrow(BadRequestException);
    });

    it('cross-tenant kayıt görünmez (NotFound)', async () => {
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue(null);
      await expect(service.send(TENANT, 'car-1', USER)).rejects.toThrow(NotFoundException);
    });

    it('a lost observed-state update returns 409 without an event or notification', async () => {
      arm('SENT');
      mockPrisma.clientApprovalRequest.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('synthetic lost transition', { code: 'P2025', clientVersion: Prisma.prismaVersion.client }),
      );
      await expect(service.decision(TENANT, 'car-1', USER, { decision: 'APPROVE' as any })).rejects.toThrow(ConflictException);
      expect(mockPrisma.clientApprovalRequest.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'car-1', tenantId: TENANT, status: 'SENT' } }));
      expect(mockPrisma.clientApprovalEvent.create).not.toHaveBeenCalled();
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('an unrelated database failure remains an error and produces no success event', async () => {
      arm('DRAFT');
      const error = new Error('synthetic storage failure');
      mockPrisma.clientApprovalRequest.update.mockRejectedValueOnce(error);
      await expect(service.send(TENANT, 'car-1', USER)).rejects.toBe(error);
      expect(mockPrisma.clientApprovalEvent.create).not.toHaveBeenCalled();
      expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('read', () => {
    it('listByCase default tüm statüler (filtre yok)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({ id: 'client-1' });
      mockPrisma.clientApprovalRequest.findMany.mockResolvedValue([]);
      await service.listByCase(TENANT, CASE);
      expect(mockPrisma.clientApprovalRequest.findMany).toHaveBeenCalledWith({
        where: { tenantId: TENANT, caseId: CASE, client: { AND: [{}] } },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('findOne event geçmişini içerir', async () => {
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue({ id: 'car-1', events: [] });
      await service.findOne(TENANT, 'car-1');
      expect(mockPrisma.clientApprovalRequest.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ include: { events: { orderBy: { createdAt: 'asc' } } } }),
      );
    });
  });

  describe('mail tetiği (3.4) — best-effort, state değiştirmez', () => {
    it('send → dispatcher APPROVAL_REQUEST ile çağrılır', async () => {
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue({ id: 'car-1', status: 'DRAFT' });
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'SENT', clientId: CLIENT, caseId: CASE, subjectLabel: 'Haciz onayı', decision: null });
      const res = await service.send(TENANT, 'car-1', USER);
      expect(res.status).toBe('SENT');
      expect(mockDispatcher.dispatch).toHaveBeenCalledWith(
        TENANT, USER,
        expect.objectContaining({ templateCode: 'APPROVAL_REQUEST', type: 'CLIENT_APPROVAL', refType: 'ClientApprovalRequest', refId: 'car-1' }),
      );
    });

    it('decision → dispatcher APPROVAL_RESULT ile çağrılır', async () => {
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue({ id: 'car-1', status: 'SENT' });
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'APPROVED', clientId: CLIENT, caseId: CASE, subjectLabel: 'Haciz', decision: 'APPROVE' });
      await service.decision(TENANT, 'car-1', USER, { decision: 'APPROVE' as any });
      expect(mockDispatcher.dispatch).toHaveBeenCalledWith(
        TENANT, USER,
        expect.objectContaining({ templateCode: 'APPROVAL_RESULT' }),
      );
    });

    it('mail dispatch reddedilse bile send state SAĞLAM döner (throw yok)', async () => {
      mockPrisma.clientApprovalRequest.findFirst.mockResolvedValue({ id: 'car-1', status: 'DRAFT' });
      mockPrisma.clientApprovalRequest.update.mockResolvedValue({ id: 'car-1', status: 'SENT', clientId: CLIENT, caseId: CASE, subjectLabel: null, decision: null });
      mockDispatcher.dispatch.mockRejectedValue(new Error('mail patladı'));
      const res = await service.send(TENANT, 'car-1', USER);
      expect(res.status).toBe('SENT');
    });
  });

  describe('immutability', () => {
    it('servis içerik update/delete metodu SUNMAZ', () => {
      expect((service as any).update).toBeUndefined();
      expect((service as any).delete).toBeUndefined();
      expect((service as any).patchContent).toBeUndefined();
    });
  });
});
