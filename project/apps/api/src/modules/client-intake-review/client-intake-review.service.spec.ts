import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { PrismaModule } from '@/prisma/prisma.module';
import { CaseViewScopeModule } from '../case/case-view-scope.module';
import { ClientIntakeReviewService } from './client-intake-review.service';
import { ClientIntakeReviewModule } from './client-intake-review.module';

const TENANT = 'tenant-1';
const USER = 'user-1';

// Kanonik modeller mock'ta VAR — review sonrası HİÇ çağrılmamalı (davranışsal sınır).
const mockPrisma: any = {
  clientIntakeSubmission: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  clientIntakeField: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  clientIntelStatement: { create: jest.fn() },
  asset: { create: jest.fn() },
  debtorAddress: { create: jest.fn() },
  debtorCommunication: { create: jest.fn() },
  $queryRaw: jest.fn().mockResolvedValue([{ id: 'sub-1' }]),
  $transaction: jest.fn(async (callback: any) => callback(mockPrisma)),
};

describe('ClientIntakeReviewService', () => {
  let service: ClientIntakeReviewService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.clientIntakeSubmission.update.mockResolvedValue({ id: 'sub-1', status: 'IN_REVIEW' });
    mockPrisma.clientIntakeField.update.mockResolvedValue({ id: 'f-1' });
    mockPrisma.clientIntakeField.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.clientIntakeField.findMany.mockResolvedValue([]);
    mockPrisma.clientIntakeField.count.mockResolvedValue(0);
    const module: TestingModule = await Test.createTestingModule({
      providers: [ClientIntakeReviewService, { provide: PrismaService, useValue: mockPrisma }],
    }).compile();
    service = module.get(ClientIntakeReviewService);
  });

  const assertNoCanonicalWrite = () => {
    expect(mockPrisma.clientIntelStatement.create).not.toHaveBeenCalled();
    expect(mockPrisma.asset.create).not.toHaveBeenCalled();
    expect(mockPrisma.debtorAddress.create).not.toHaveBeenCalled();
    expect(mockPrisma.debtorCommunication.create).not.toHaveBeenCalled();
  };

  describe('claim', () => {
    it('CLIENT_SUBMITTED → IN_REVIEW (+claimedById/At)', async () => {
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'CLIENT_SUBMITTED' });
      await service.claim(TENANT, 'sub-1', USER);
      expect(mockPrisma.clientIntakeSubmission.update).toHaveBeenCalledWith({
        where: { id: 'sub-1', tenantId: TENANT },
        data: expect.objectContaining({ status: 'IN_REVIEW', claimedById: USER, claimedAt: expect.any(Date) }),
      });
      assertNoCanonicalWrite();
    });

    it('CLIENT_SUBMITTED olmayan claim reddedilir (ikinci personel)', async () => {
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'IN_REVIEW' });
      await expect(service.claim(TENANT, 'sub-1', USER)).rejects.toThrow(BadRequestException);
    });
  });

  describe('reviewField', () => {
    it('IN_REVIEW + promote edilmemiş → APPROVED', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue({ id: 'f-1', promotedRefId: null, reviewStatus: 'PENDING', submission: { id: 'sub-1', status: 'IN_REVIEW' } });
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', fields: [] }); // getOne
      await service.reviewField(TENANT, 'f-1', USER, 'APPROVE', 'uygun');
      // F08 R03 PR-4 (§3.9): yazım KOŞULLUDUR — okunan durum hâlâ aynıysa yazılır.
      expect(mockPrisma.clientIntakeField.updateMany).toHaveBeenCalledWith({ where: { id: 'f-1', submissionId: 'sub-1', promotedRefId: null, reviewStatus: 'PENDING' }, data: { reviewStatus: 'APPROVED', reviewNote: 'uygun' } });
      assertNoCanonicalWrite();
    });

    it('F08 §3.9: koşullu yazım hiçbir satıra uymazsa 409 (sessiz ezme yok)', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue({ id: 'f-1', promotedRefId: null, reviewStatus: 'PENDING', submission: { id: 'sub-1', status: 'IN_REVIEW' } });
      mockPrisma.clientIntakeField.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.reviewField(TENANT, 'f-1', USER, 'APPROVE')).rejects.toMatchObject({ status: 409, response: { reasonCode: 'CLIENT_INTAKE_FIELD_REVIEW_CONFLICT' } });
      expect(mockPrisma.clientIntakeSubmission.update).not.toHaveBeenCalled();
    });

    it('F08 §3.9: çağıranın gördüğü durum güncel durumla uyuşmuyorsa 409; yazım yok', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue({ id: 'f-1', promotedRefId: null, reviewStatus: 'APPROVED', submission: { id: 'sub-1', status: 'IN_REVIEW' } });
      await expect(service.reviewField(TENANT, 'f-1', USER, 'REJECT', undefined, { expectedReviewStatus: 'PENDING' })).rejects.toMatchObject({ status: 409 });
      expect(mockPrisma.clientIntakeField.updateMany).not.toHaveBeenCalled();
    });

    it('F08 §3.11: kısmen aktarılmış gönderimde kalan alan kararlanır; bekleyen kalmayınca ortak kural COMPLETED hesaplar', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue({ id: 'f-2', promotedRefId: null, reviewStatus: 'PENDING', submission: { id: 'sub-1', status: 'PARTIALLY_PROMOTED' } });
      mockPrisma.clientIntakeField.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1).mockResolvedValueOnce(1); // bekleyen 0, onaylı 1, aktarılmış 1
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', fields: [] });
      await service.reviewField(TENANT, 'f-2', USER, 'REJECT');
      expect(mockPrisma.clientIntakeSubmission.update).toHaveBeenCalledWith({ where: { id: 'sub-1', tenantId: TENANT }, data: expect.objectContaining({ status: 'COMPLETED', reviewedById: USER }) });
    });

    it('submission IN_REVIEW değilse reddedilir (claim şart)', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue({ id: 'f-1', promotedRefId: null, submission: { id: 'sub-1', status: 'CLIENT_SUBMITTED' } });
      await expect(service.reviewField(TENANT, 'f-1', USER, 'APPROVE')).rejects.toThrow(BadRequestException);
    });

    it('PROMOTE edilmiş alan değiştirilemez', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue({ id: 'f-1', promotedRefId: 'cis-9', submission: { id: 'sub-1', status: 'IN_REVIEW' } });
      await expect(service.reviewField(TENANT, 'f-1', USER, 'REJECT')).rejects.toThrow(BadRequestException);
      expect(mockPrisma.clientIntakeField.update).not.toHaveBeenCalled();
    });

    it('alan bulunamazsa NotFound', async () => {
      mockPrisma.clientIntakeField.findFirst.mockResolvedValue(null);
      await expect(service.reviewField(TENANT, 'f-1', USER, 'APPROVE')).rejects.toThrow(NotFoundException);
    });
  });

  describe('bulkReviewFields', () => {
    it('IN_REVIEW → yalniz bu submissionin promote edilmemis alanlari', async () => {
      mockPrisma.clientIntakeSubmission.findFirst
        .mockResolvedValueOnce({ id: 'sub-1', status: 'IN_REVIEW' }) // findOwned
        .mockResolvedValue({ id: 'sub-1', fields: [] }); // getOne
      mockPrisma.clientIntakeField.findMany.mockResolvedValue([
        { id: 'f-1', reviewStatus: 'PENDING', promotedRefId: null },
        { id: 'f-2', reviewStatus: 'PENDING', promotedRefId: null },
      ]);
      mockPrisma.clientIntakeField.updateMany.mockResolvedValue({ count: 2 });
      const res = await service.bulkReviewFields(TENANT, 'sub-1', USER, ['f-1', 'f-2'], 'APPROVE');
      expect(mockPrisma.clientIntakeField.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['f-1', 'f-2'] }, submissionId: 'sub-1', promotedRefId: null },
        data: { reviewStatus: 'APPROVED', reviewNote: null },
      });
      expect(res.bulkResult).toEqual({ requested: 2, applied: 2, rejected: 0, rejectedFields: [] });
      assertNoCanonicalWrite();
    });

    it('F08 §3.9: eşleşmeyen alan sessizce atlanmaz — uygulanan ve reddedilen ayrı sayılır', async () => {
      mockPrisma.clientIntakeSubmission.findFirst
        .mockResolvedValueOnce({ id: 'sub-1', status: 'IN_REVIEW' })
        .mockResolvedValue({ id: 'sub-1', fields: [] });
      mockPrisma.clientIntakeField.findMany.mockResolvedValue([
        { id: 'f-1', reviewStatus: 'PENDING', promotedRefId: null },
        { id: 'f-2', reviewStatus: 'APPROVED', promotedRefId: 'cis-1' },
      ]);
      const res = await service.bulkReviewFields(TENANT, 'sub-1', USER, ['f-1', 'f-2', 'f-yok', 'f-1'], 'REJECT');
      expect(mockPrisma.clientIntakeField.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['f-1'] }, submissionId: 'sub-1', promotedRefId: null },
        data: { reviewStatus: 'REJECTED', reviewNote: null },
      });
      expect(res.bulkResult).toEqual({
        requested: 3,
        applied: 1,
        rejected: 2,
        rejectedFields: [{ fieldId: 'f-2', reason: 'PROMOTED' }, { fieldId: 'f-yok', reason: 'NOT_IN_SUBMISSION' }],
      });
    });

    it('F08 §3.9: hiçbir alan uygulanamazsa 409 + sayım; yazım ve damga yok', async () => {
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'IN_REVIEW' });
      mockPrisma.clientIntakeField.findMany.mockResolvedValue([]);
      await expect(service.bulkReviewFields(TENANT, 'sub-1', USER, ['f-yok'], 'APPROVE')).rejects.toMatchObject({
        status: 409,
        response: { reasonCode: 'CLIENT_INTAKE_FIELD_REVIEW_CONFLICT', bulkResult: { requested: 1, applied: 0, rejected: 1 } },
      });
      expect(mockPrisma.clientIntakeField.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.clientIntakeSubmission.update).not.toHaveBeenCalled();
    });

    it('IN_REVIEW değilse reddedilir', async () => {
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'CLIENT_SUBMITTED' });
      await expect(service.bulkReviewFields(TENANT, 'sub-1', USER, ['f-1'], 'APPROVE')).rejects.toThrow(BadRequestException);
    });
  });

  describe('rejectSubmission', () => {
    it('→ REJECTED + PENDING alanlar REJECTED (APPROVEDa dokunmaz)', async () => {
      mockPrisma.clientIntakeSubmission.findFirst
        .mockResolvedValueOnce({ id: 'sub-1', status: 'IN_REVIEW' }) // findOwned
        .mockResolvedValue({ id: 'sub-1', fields: [] }); // getOne
      const res = await service.rejectSubmission(TENANT, 'sub-1', USER, 'eksik');
      expect(mockPrisma.clientIntakeSubmission.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sub-1', tenantId: TENANT }, data: expect.objectContaining({ status: 'REJECTED' }) }));
      // YALNIZ PENDING → REJECTED; F08 R03 PR-4 (§3.10): gerekçe reddedilen alanların mevcut not alanına yazılır.
      expect(mockPrisma.clientIntakeField.updateMany).toHaveBeenCalledWith({
        where: { submissionId: 'sub-1', reviewStatus: 'PENDING', promotedRefId: null },
        data: { reviewStatus: 'REJECTED', reviewNote: 'eksik' },
      });
      expect(res.rejection).toEqual({ rejectedFieldCount: 1, noteStoredOn: 'FIELDS', rejectedFieldIds: [] });
      assertNoCanonicalWrite();
    });

    it('gerekçe verilmezse alan notuna dokunulmaz (eski yazım biçimi)', async () => {
      mockPrisma.clientIntakeSubmission.findFirst
        .mockResolvedValueOnce({ id: 'sub-1', status: 'IN_REVIEW' })
        .mockResolvedValue({ id: 'sub-1', fields: [] });
      const res = await service.rejectSubmission(TENANT, 'sub-1', USER);
      expect(mockPrisma.clientIntakeField.updateMany).toHaveBeenCalledWith({
        where: { submissionId: 'sub-1', reviewStatus: 'PENDING', promotedRefId: null },
        data: { reviewStatus: 'REJECTED' },
      });
      expect(res.rejection.noteStoredOn).toBe('NONE');
    });

    it('F08 §3.10: reddedilecek bekleyen alan yoksa gerekçe denetim kaydına yönlendirilir', async () => {
      mockPrisma.clientIntakeSubmission.findFirst
        .mockResolvedValueOnce({ id: 'sub-1', status: 'IN_REVIEW' })
        .mockResolvedValue({ id: 'sub-1', fields: [] });
      mockPrisma.clientIntakeField.updateMany.mockResolvedValue({ count: 0 });
      const res = await service.rejectSubmission(TENANT, 'sub-1', USER, 'eksik');
      expect(res.rejection).toEqual({ rejectedFieldCount: 0, noteStoredOn: 'AUDIT', rejectedFieldIds: [] });
    });

    it('terminal submission reddedilemez', async () => {
      mockPrisma.clientIntakeSubmission.findFirst.mockResolvedValue({ id: 'sub-1', status: 'REJECTED' });
      await expect(service.rejectSubmission(TENANT, 'sub-1', USER)).rejects.toThrow(BadRequestException);
    });
  });

  describe('listQueue', () => {
    it('default CLIENT_SUBMITTED + IN_REVIEW', async () => {
      mockPrisma.clientIntakeSubmission.findMany.mockResolvedValue([]);
      await service.listQueue(TENANT, {});
      expect(mockPrisma.clientIntakeSubmission.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { tenantId: TENANT, status: { in: ['CLIENT_SUBMITTED', 'IN_REVIEW'] } },
      }));
    });
  });

  describe('⛔ MİMARİ SINIR (yapısal)', () => {
    it('ReviewQueueModule YALNIZ PrismaModule import eder (promote/kanonik YOK)', () => {
      const imports = Reflect.getMetadata('imports', ClientIntakeReviewModule) || [];
      // F02 P3 tarama S5 (owner kararı 09.11.2026): okuma uçlarının dosya görünüm kapısı için CaseViewScopeModule eklendi.
      // Sınırın amacı değişmedi: promote / kanonik modüller (aşağıdaki ad denetimi) yine YOK.
      expect(imports).toEqual([CaseViewScopeModule, PrismaModule]);
      const names = imports.map((m: any) => m?.name || '');
      expect(names.some((n: string) => /Promotion|IntelStatement|Debtor|Asset/.test(n))).toBe(false);
    });

    it('servis kanonik create metodu ÇAĞIRMAZ (davranışsal)', () => {
      // service yalnız PrismaService'e bağlı — provider grafiğinde kanonik/promote yok.
      expect((service as any).intelStatement).toBeUndefined();
      expect((service as any).promotion).toBeUndefined();
    });
  });
});
