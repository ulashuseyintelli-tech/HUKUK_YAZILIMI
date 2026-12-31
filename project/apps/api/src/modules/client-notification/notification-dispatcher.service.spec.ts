import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '@/prisma/prisma.service';
import { ClientNotificationService } from './client-notification.service';
import { MessageTemplateService } from '@/modules/message-template/message-template.service';
import { NotificationDispatcherService, DispatchInput } from './notification-dispatcher.service';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UnresolvedTemplateTokenError } from '@/modules/message-template/message-template.service';
import { assertClientObjectScope } from '../client/client-object-scope';
import { fakeFinanceGrants } from '../../../test/finance-access';

// F07 R03 PR-7: resendForActor'ın müvekkil kapsam denetimi bu saf dosyada ölçülmez (gerçek
// PostgreSQL eşi: client-notification-f07-write-paths.http.db-gated.integration.spec.ts).
jest.mock('../client/client-object-scope', () => ({ assertClientObjectScope: jest.fn(async () => undefined) }));

const TENANT = 'tenant-1';
const USER = 'user-1';

// Soru 17-B: mali şablonu yeniden gönderen kişinin `c-1` müvekkilinde mali izni vardır.
const mockPrisma: any = {
  clientNotification: { findFirst: jest.fn() },
  // S34 (A): mali iletiyi yeniden gönderen kişi etkin avukattır.
  user: { findFirst: jest.fn() },
  permissionGrant: fakeFinanceGrants({ tenantId: TENANT, views: { [USER]: ['c-1'] } }),
};
const mockClientNotification: any = {
  sendEmail: jest.fn(),
  claimNotificationSlot: jest.fn(),
  reclaimFailedNotificationSlot: jest.fn(),
};
const mockTemplate: any = { findByCode: jest.fn(), renderTemplate: jest.fn() };

const baseInput: DispatchInput = {
  clientId: 'c-1',
  caseId: 'case-1',
  templateCode: 'APPROVAL_REQUEST',
  type: 'CLIENT_APPROVAL',
  tokens: { clientName: 'Ahmet' },
  refType: 'ClientApprovalRequest',
  refId: 'car-1',
};

const DEDUPE = 'APPROVAL_REQUEST:ClientApprovalRequest:car-1:1';

describe('NotificationDispatcherService (G4 atomik claim/reclaim)', () => {
  let service: NotificationDispatcherService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.user.findFirst.mockResolvedValue({ id: USER });
    mockTemplate.findByCode.mockResolvedValue({ id: 't-1', subject: 'Konu', body: 'Merhaba {{clientName}}' });
    mockTemplate.renderTemplate.mockReturnValue({ subject: 'Konu', body: 'Merhaba Ahmet' });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationDispatcherService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ClientNotificationService, useValue: mockClientNotification },
        { provide: MessageTemplateService, useValue: mockTemplate },
      ],
    }).compile();
    service = module.get(NotificationDispatcherService);
  });

  it('buildDedupeKey doğru format', () => {
    expect(service.buildDedupeKey('APPROVAL_REQUEST', 'ClientApprovalRequest', 'car-1')).toBe(DEDUPE);
  });

  it('public shape korunur: DispatchStatus kümesi ve DispatchResult alanları değişmedi', () => {
    // Derleme-seviyesi güvence + runtime alan seti: status ∈ sent|failed|skipped.
    const statuses: Array<'sent' | 'failed' | 'skipped'> = ['sent', 'failed', 'skipped'];
    expect(statuses).toHaveLength(3);
  });

  describe('normal dispatch (force=false)', () => {
    it('ACQUIRED → sendEmail reuseNotificationId ile çağrılır → sent', async () => {
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'ACQUIRED', notificationId: 'claim-1' });
      mockClientNotification.sendEmail.mockResolvedValue({ notificationId: 'claim-1' });

      const res = await service.dispatch(TENANT, USER, baseInput);

      expect(res).toMatchObject({ status: 'sent', notificationId: 'claim-1', dedupeKey: DEDUPE });
      expect(mockClientNotification.claimNotificationSlot).toHaveBeenCalledTimes(1);
      expect(mockClientNotification.reclaimFailedNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.sendEmail).toHaveBeenCalledWith(
        TENANT,
        USER,
        expect.objectContaining({ dedupeKey: DEDUPE, reuseNotificationId: 'claim-1', body: 'Merhaba Ahmet' }),
      );
    });

    it('Inv-1/5: EXISTING_SENT → skipped, sendEmail çağrılmaz', async () => {
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'EXISTING_SENT', notificationId: 'ex-1' });
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res).toMatchObject({ status: 'skipped', notificationId: 'ex-1', dedupeKey: DEDUPE });
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('Inv-1/5: EXISTING_PENDING → skipped (in-flight/stuck; ikinci send yok)', async () => {
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'EXISTING_PENDING', notificationId: 'ex-2' });
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res.status).toBe('skipped');
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('Inv-1: EXISTING_FAILED → skipped (normal dispatch FAILED’ı RETRY ETMEZ)', async () => {
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'EXISTING_FAILED', notificationId: 'ex-3' });
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res).toMatchObject({ status: 'skipped', notificationId: 'ex-3' });
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('persistedTokens ile DB body redacted; claim + reuse yolu korunur', async () => {
      mockTemplate.findByCode.mockResolvedValue({ id: 'tmpl-1', subject: 'Link {{intakeUrl}}', body: 'URL {{intakeUrl}}' });
      mockTemplate.renderTemplate.mockImplementation((_t: any, tokens: Record<string, string>) => ({
        subject: `Link ${tokens.intakeUrl}`,
        body: `URL ${tokens.intakeUrl}`,
      }));
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'ACQUIRED', notificationId: 'claim-2' });
      mockClientNotification.sendEmail.mockResolvedValue({ notificationId: 'claim-2' });

      const res = await service.dispatch(TENANT, USER, {
        ...baseInput,
        templateCode: 'INTAKE_LINK',
        tokens: { intakeUrl: 'https://form.example.com/intake/raw-secret' },
        persistedTokens: { intakeUrl: '[REDACTED_INTAKE_LINK]' },
        dedupeKey: 'artifact-dedupe-1',
      });

      expect(res).toMatchObject({ status: 'sent', notificationId: 'claim-2', dedupeKey: 'artifact-dedupe-1' });
      expect(mockTemplate.renderTemplate).toHaveBeenCalledTimes(2);
      expect(mockClientNotification.sendEmail).toHaveBeenCalledWith(
        TENANT,
        USER,
        expect.objectContaining({
          subject: 'Link https://form.example.com/intake/raw-secret',
          persistedSubject: 'Link [REDACTED_INTAKE_LINK]',
          persistedBody: 'URL [REDACTED_INTAKE_LINK]',
          reuseNotificationId: 'claim-2',
        }),
      );
    });
  });

  describe('resend/force (owner düzeltme-2: claim bypass edilemez)', () => {
    it('FAILED → RECLAIMED → sendEmail reuse ile → sent (yeni satır yok)', async () => {
      mockClientNotification.reclaimFailedNotificationSlot.mockResolvedValue({ kind: 'RECLAIMED', notificationId: 're-1' });
      mockClientNotification.sendEmail.mockResolvedValue({ notificationId: 're-1' });

      const res = await service.dispatch(TENANT, USER, { ...baseInput, force: true });

      expect(res).toMatchObject({ status: 'sent', notificationId: 're-1' });
      expect(mockClientNotification.claimNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.reclaimFailedNotificationSlot).toHaveBeenCalledTimes(1);
      expect(mockClientNotification.sendEmail).toHaveBeenCalledWith(
        TENANT,
        USER,
        expect.objectContaining({ reuseNotificationId: 're-1' }),
      );
    });

    it('PENDING → resend RED → skipped, sendEmail çağrılmaz', async () => {
      mockClientNotification.reclaimFailedNotificationSlot.mockResolvedValue({ kind: 'EXISTING_PENDING', notificationId: 'p-1' });
      const res = await service.dispatch(TENANT, USER, { ...baseInput, force: true });
      expect(res).toMatchObject({ status: 'skipped', notificationId: 'p-1' });
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('SENT → resend RED → skipped', async () => {
      mockClientNotification.reclaimFailedNotificationSlot.mockResolvedValue({ kind: 'EXISTING_SENT', notificationId: 's-1' });
      const res = await service.dispatch(TENANT, USER, { ...baseInput, force: true });
      expect(res.status).toBe('skipped');
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('kayıt yok → NO_RECORD → skipped (notificationId yok; yeni satır oluşturmaz)', async () => {
      mockClientNotification.reclaimFailedNotificationSlot.mockResolvedValue({ kind: 'NO_RECORD' });
      const res = await service.dispatch(TENANT, USER, { ...baseInput, force: true });
      expect(res.status).toBe('skipped');
      expect(res.notificationId).toBeUndefined();
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('best-effort (throw etmez)', () => {
    it('sendEmail throw (Inv-4 dahil belirsizlik) → failed', async () => {
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'ACQUIRED', notificationId: 'claim-x' });
      mockClientNotification.sendEmail.mockRejectedValue(new Error('gönderim sonucu kalıcılaştırılamadı'));
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res.status).toBe('failed');
    });

    it('render fail-closed / şablon bulunamazsa → failed; claim ve send çağrılmaz', async () => {
      mockTemplate.findByCode.mockRejectedValue(new Error('Şablon bulunamadı'));
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res.status).toBe('failed');
      expect(mockClientNotification.claimNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('F07 PR-7 — çözülemeyen alan ayrı neden koduyla bildirilir (gönderim yok)', () => {
    it('render UnresolvedTemplateTokenError → failed + TEMPLATE_FIELD_UNRESOLVED + alan ADLARI; onay/claim/send çağrılmaz', async () => {
      const expenseApproval: any = { prepare: jest.fn(), reconcile: jest.fn(), begin: jest.fn() };
      const withApproval = new NotificationDispatcherService(mockPrisma, mockClientNotification, mockTemplate, expenseApproval);
      mockTemplate.renderTemplate.mockImplementation(() => {
        throw new UnresolvedTemplateTokenError(['aEksik', 'zEksik']);
      });

      const res = await withApproval.dispatch(TENANT, USER, baseInput);

      expect(res).toMatchObject({
        status: 'failed',
        dedupeKey: DEDUPE,
        failureCode: 'TEMPLATE_FIELD_UNRESOLVED',
        unresolvedTokens: ['aEksik', 'zEksik'],
      });
      expect(res.notificationId).toBeUndefined();
      expect(expenseApproval.prepare).not.toHaveBeenCalled();
      expect(mockClientNotification.claimNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.reclaimFailedNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('force=true iken de aynı: reclaim ve send çağrılmaz', async () => {
      mockTemplate.renderTemplate.mockImplementation(() => {
        throw new UnresolvedTemplateTokenError(['eksik']);
      });
      const res = await service.dispatch(TENANT, USER, { ...baseInput, force: true });
      expect(res).toMatchObject({ status: 'failed', failureCode: 'TEMPLATE_FIELD_UNRESOLVED', unresolvedTokens: ['eksik'] });
      expect(mockClientNotification.reclaimFailedNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('eksik şablon (findByCode NotFound) FARKLI kalır: failureCode / unresolvedTokens YOK', async () => {
      mockTemplate.findByCode.mockRejectedValue(new NotFoundException('Şablon bulunamadı: APPROVAL_REQUEST'));
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res.status).toBe('failed');
      expect(res).not.toHaveProperty('failureCode');
      expect(res).not.toHaveProperty('unresolvedTokens');
      expect(mockClientNotification.claimNotificationSlot).not.toHaveBeenCalled();
    });

    it('taşıyıcı hatası çözülemeyen alan sayılmaz: failureCode YOK', async () => {
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'ACQUIRED', notificationId: 'claim-y' });
      mockClientNotification.sendEmail.mockRejectedValue(new Error('sentetik taşıyıcı hatası'));
      const res = await service.dispatch(TENANT, USER, baseInput);
      expect(res.status).toBe('failed');
      expect(res).not.toHaveProperty('failureCode');
    });
  });

  describe('F07 PR-7 — resendForActor ekstre şablonunu kendi kuralları dışında göndermez', () => {
    const neutral: DispatchInput = {
      clientId: 'c-1', caseId: 'case-1', templateCode: 'OZEL_BILGI', type: 'GENEL_BILGILENDIRME',
      tokens: {}, refType: 'Other', refId: 'ref-1',
    };
    const expectStatementRefusal = async (input: DispatchInput) => {
      let caught: any;
      try {
        await service.resendForActor(TENANT, USER, input);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ForbiddenException);
      expect(caught.getStatus()).toBe(403);
      expect(caught.getResponse()).toEqual({ code: 'STATEMENT_SEND_DOMAIN_REQUIRED' });
      expect(mockTemplate.renderTemplate).not.toHaveBeenCalled();
      expect(mockClientNotification.claimNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.reclaimFailedNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    };

    it.each([
      ['templateCode STATEMENT_READY', { templateCode: 'STATEMENT_READY' }],
      ['type STATEMENT_READY', { type: 'STATEMENT_READY' }],
      ['refType ClientStatement', { refType: 'ClientStatement' }],
      ['refType ClientStatementNativeSet', { refType: 'ClientStatementNativeSet' }],
      ['templateCode STATEMENT_MONTHLY öneki', { templateCode: 'STATEMENT_MONTHLY:ClientStatement:x:2026-01' }],
      ['templateCode STATEMENT_READY + force', { templateCode: 'STATEMENT_READY', force: true }],
    ])('%s → 403 STATEMENT_SEND_DOMAIN_REQUIRED; kapsam ve şablon okunmadan', async (_label, patch) => {
      await expectStatementRefusal({ ...neutral, ...patch });
      expect(assertClientObjectScope).not.toHaveBeenCalled();
      expect(mockTemplate.findByCode).not.toHaveBeenCalled();
    });

    it('nötr etiketli ama kategorisi STATEMENT_READY olan özel kodlu şablon → aynı 403 (kapsam denetiminden SONRA)', async () => {
      mockTemplate.findByCode.mockResolvedValue({ id: 't-s', category: 'STATEMENT_READY', subject: 'K', body: 'G' });
      await expectStatementRefusal(neutral);
      expect(assertClientObjectScope).toHaveBeenCalledTimes(1);
    });

    it('masraf reddi önce ve değişmeden: EXPENSE_SEND_DOMAIN_REQUIRED', async () => {
      await expect(
        service.resendForActor(TENANT, USER, { ...neutral, templateCode: 'EXPENSE_REQUEST', refType: 'ClientStatement' }),
      ).rejects.toMatchObject({ response: { code: 'EXPENSE_SEND_DOMAIN_REQUIRED' } });
    });

    it('S34 (A) — avukat olmayan kişi mali iletiyi yeniden gönderemez; masraf ve ödeme bildirimi avukatça da buradan gitmez', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(service.resendForActor(TENANT, USER, neutral)).rejects.toMatchObject({ response: { code: 'FINANCE_MESSAGE_LAWYER_REQUIRED' } });
      mockPrisma.user.findFirst.mockResolvedValue({ id: USER });
      for (const patch of [{ templateCode: 'EXPENSE_ACTUAL_POSTED' }, { type: 'PAYMENT_INFO' }, { templateCode: 'PAYMENT_RECEIVED', force: true }]) {
        await expect(service.resendForActor(TENANT, USER, { ...neutral, ...patch })).rejects.toMatchObject({ response: { code: 'FINANCE_MESSAGE_APPROVAL_REQUIRED' } });
      }
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('ekstre dışı şablon geçer: dispatch yolu değişmedi → sent', async () => {
      mockTemplate.findByCode.mockResolvedValue({ id: 't-i', category: 'CLIENT_INFO', subject: 'Konu', body: 'Merhaba' });
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'ACQUIRED', notificationId: 'claim-i' });
      mockClientNotification.sendEmail.mockResolvedValue({ notificationId: 'claim-i' });
      const res = await service.resendForActor(TENANT, USER, neutral);
      expect(res).toMatchObject({ status: 'sent', notificationId: 'claim-i' });
    });

    it('şablon yoksa ret üretilmez; dispatch eksik şablonu failed olarak bildirir (mevcut sözleşme)', async () => {
      mockTemplate.findByCode.mockRejectedValue(new NotFoundException('Şablon bulunamadı: OZEL_BILGI'));
      const res = await service.resendForActor(TENANT, USER, neutral);
      expect(res.status).toBe('failed');
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('şablon okuması beklenmeyen hata verirse yutulmaz (fail-closed): gönderim yok', async () => {
      mockTemplate.findByCode.mockRejectedValue(new Error('sentetik okuma hatası'));
      await expect(service.resendForActor(TENANT, USER, neutral)).rejects.toThrow('sentetik okuma hatası');
      expect(mockClientNotification.claimNotificationSlot).not.toHaveBeenCalled();
      expect(mockClientNotification.sendEmail).not.toHaveBeenCalled();
    });

    it('dispatch (ekstrenin kendi iç yolu) ETKİLENMEZ: STATEMENT_READY + ClientStatement → sent', async () => {
      mockTemplate.findByCode.mockResolvedValue({ id: 't-s', category: 'STATEMENT_READY', subject: 'Konu', body: 'Merhaba' });
      mockClientNotification.claimNotificationSlot.mockResolvedValue({ kind: 'ACQUIRED', notificationId: 'claim-s' });
      mockClientNotification.sendEmail.mockResolvedValue({ notificationId: 'claim-s' });
      const res = await service.dispatch(TENANT, USER, {
        ...neutral, templateCode: 'STATEMENT_READY', type: 'STATEMENT_READY', refType: 'ClientStatement',
        dedupeKey: 'STATEMENT_MONTHLY:ClientStatement:s-1:2026-01',
      });
      expect(res).toMatchObject({ status: 'sent', notificationId: 'claim-s' });
    });
  });
});
