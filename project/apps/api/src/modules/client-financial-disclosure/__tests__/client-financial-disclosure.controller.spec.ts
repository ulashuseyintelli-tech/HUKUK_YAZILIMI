/** @jest-environment node */
import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { validate } from 'class-validator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import {
  CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG,
  CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG,
} from '../client-financial-disclosure-activation';
import { ClientFinancialDisclosureController } from '../client-financial-disclosure.controller';
import { ClientFinancialDisclosureWriterService } from '../client-financial-disclosure-writer.service';
import {
  CancelClientFinancialDisclosureDto,
  CloseClientFinancialDisclosureSendDto,
  RequestDisclosureContentApprovalDto,
} from '../dto/client-financial-disclosure.dto';
import { financeCaseWhere } from '../../work-scope-permission/client-finance-scope';
import { fakeFinanceGrants } from '../../../../test/finance-access';

const TENANT_ID = 'tenant-1';
const ACTOR_ID = 'user-1';
const VERSION_ID = 'version-1';

/** Owner kararı 27.12.2026, soru 17-B: her okuma ve yazım, dosya görünüm süzgecine EK olarak aktörün mali izinli müvekkillerini taşır. */
const financeFilter = (caseFilter: object = {}) => ({ AND: [caseFilter, { tenantId: TENANT_ID, AND: [financeCaseWhere(['client-1'])] }] });
const caseFilter = financeFilter();

function buildController(caseViewScope?: { caseRowFilter: jest.Mock }) {
  const writer = { createCorrectionVersion: jest.fn().mockResolvedValue({
    disclosureId: 'root-1', versionId: 'version-2', version: 2, status: 'DRAFT', replayed: false,
  }), createReissueVersion: jest.fn().mockResolvedValue({
    disclosureId: 'root-1', versionId: 'version-3', version: 3, status: 'DRAFT', replayed: false,
    snapshotHash: 'INTERNAL-HASH', sourceFingerprint: 'INTERNAL-FINGERPRINT',
  }) };
  const approval = {
    requestOfficeApproval: jest.fn().mockResolvedValue({ status: 'OFFICE_APPROVAL_PENDING' }),
    completeOfficeApproval: jest.fn().mockResolvedValue({ status: 'OFFICE_APPROVED' }),
    reconcileConsumedOfficeApproval: jest.fn().mockResolvedValue({ status: 'OFFICE_APPROVED' }),
    requestContentApproval: jest.fn().mockResolvedValue({ status: 'CONTENT_APPROVAL_PENDING' }),
    completeContentApproval: jest.fn().mockResolvedValue({ status: 'CONTENT_APPROVED' }),
  };
  const publication = {
    beginSend: jest.fn().mockResolvedValue({ status: 'SEND_PENDING' }),
    dispatchAndPublish: jest.fn().mockResolvedValue({ status: 'PUBLISHED' }),
    retrySend: jest.fn().mockResolvedValue({ status: 'SEND_PENDING' }),
    reversePublishedVersion: jest.fn().mockResolvedValue({ status: 'REVERSED' }),
    supersedePublishedVersion: jest.fn().mockResolvedValue({ status: 'SUPERSEDED' }),
    cancelUnsentVersion: jest.fn().mockResolvedValue({ status: 'CANCELLED' }),
    closeClaimedSend: jest.fn().mockResolvedValue({ status: 'CANCELLED', mayHaveReachedClient: true }),
  };
  const office = {
    getRecipientSelection: jest.fn().mockResolvedValue({ surface: 'OFFICE_RECIPIENT_SELECTION', options: [], selectedRecipient: null }),
    getList: jest.fn().mockResolvedValue({ surface: 'OFFICE_LIST', items: [] }),
    getPreparationSources: jest
      .fn()
      .mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] }),
    getDetail: jest.fn().mockResolvedValue({ versionId: VERSION_ID }),
    getPreview: jest.fn().mockResolvedValue({
      surface: 'OFFICE_PREVIEW',
      rendered: { contractVersion: 'ClientFinancialDisclosureRenderV1' },
    }),
    getHistory: jest.fn().mockResolvedValue({ surface: 'OFFICE_HISTORY', items: [] }),
    getTimeline: jest.fn().mockResolvedValue({ surface: 'OFFICE_TIMELINE', events: [] }),
  };
  return {
    controller: new ClientFinancialDisclosureController(
      approval as any,
      publication as any,
      office as any,
      caseViewScope as any,
      writer as any,
      { $queryRaw: jest.fn().mockResolvedValue([]), permissionGrant: fakeFinanceGrants({ tenantId: TENANT_ID, views: { [ACTOR_ID]: ['client-1'] } }) } as any,
    ),
    approval,
    publication,
    office,
    writer,
  };
}

const originalWrite = process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
const originalPublication = process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];

describe('CODEX-CLIENT-X2-B05 — Financial Disclosure HTTP adapter', () => {
  beforeEach(() => {
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'true';
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'true';
  });

  afterAll(() => {
    if (originalWrite === undefined) delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    else process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = originalWrite;
    if (originalPublication === undefined) {
      delete process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];
    } else {
      process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = originalPublication;
    }
  });

  it('dedicated route class-level JwtAuthGuard ile korunur', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ClientFinancialDisclosureController)).toBe(
      'client-financial-disclosures',
    );
    const guards = Reflect.getMetadata('__guards__', ClientFinancialDisclosureController) || [];
    expect(guards).toContain(JwtAuthGuard);
  });

  it('CL-Z04 forwards only JWT actor, canonical parent, reason and case scope to the writer', async () => {
    const { controller, writer } = buildController();
    const result = await controller.createCorrection(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID, { correctionReason: 'Düzeltme' });
    expect(writer.createCorrectionVersion).toHaveBeenCalledWith({ tenantId: TENANT_ID, actorUserId: ACTOR_ID,
      clientId: 'client-1', disclosureVersionId: VERSION_ID, correctionReason: 'Düzeltme', caseFilter });
    expect(result).toEqual({ disclosureId: 'root-1', disclosureVersionId: 'version-2', version: 2, status: 'DRAFT', replayed: false });
  });

  it('CL-Z04 write flag closes the new endpoint before any writer call', async () => {
    const { controller, writer } = buildController();
    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
    await expect(controller.createCorrection(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID, { correctionReason: 'Düzeltme' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(writer.createCorrectionVersion).not.toHaveBeenCalled();
  });

  it('CL-Z04 writer dependency has an explicit production DI token', () => {
    expect(Reflect.getMetadata('self:paramtypes', ClientFinancialDisclosureController))
      .toEqual(expect.arrayContaining([{ index: 4, param: ClientFinancialDisclosureWriterService }]));
  });

  it('office GET adapterleri JWT tenant/actor ve object selector bağlamını curated servise taşır', async () => {
    const { controller, office } = buildController();

    await controller.getOfficeList(TENANT_ID, ACTOR_ID, 'client-1', { caseId: 'case-1' });
    await controller.getOfficePreparationSources(TENANT_ID, ACTOR_ID, 'client-1', {
      caseId: 'case-1',
    });
    await controller.getOfficeDetail(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID);
    await controller.getOfficePreview(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID);
    await controller.getOfficeHistory(TENANT_ID, ACTOR_ID, 'client-1', 'disclosure-1', {
      caseId: 'case-1',
    });
    await controller.getOfficeTimeline(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID);

    const scope = {
      tenantId: TENANT_ID,
      actorUserId: ACTOR_ID,
      clientId: 'client-1',
      caseFilter,
    };
    expect(office.getList).toHaveBeenCalledWith({ ...scope, caseId: 'case-1' });
    expect(office.getPreparationSources).toHaveBeenCalledWith({ ...scope, caseId: 'case-1' });
    expect(office.getDetail).toHaveBeenCalledWith(scope, VERSION_ID);
    expect(office.getPreview).toHaveBeenCalledWith(scope, VERSION_ID);
    expect(office.getHistory).toHaveBeenCalledWith(
      { ...scope, caseId: 'case-1' },
      'disclosure-1',
    );
    expect(office.getTimeline).toHaveBeenCalledWith(scope, VERSION_ID);
  });

  it('5a alıcı seçimi JWT aktörünü ve gerçek parent/sürüm bağlamını purpose-bound servise taşır', async () => {
    const { controller, office } = buildController();
    await controller.getOfficeRecipientSelection(TENANT_ID, ACTOR_ID, 'client-scope', VERSION_ID);
    expect(office.getRecipientSelection).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, actorUserId: ACTOR_ID, clientId: 'client-scope', caseFilter }, VERSION_ID,
    );
    expect(Reflect.getMetadata(PATH_METADATA, controller.getOfficeRecipientSelection))
      .toBe('office/clients/:clientId/versions/:disclosureVersionId/recipients');
  });

  it('approval actionları JWT tenant/actor bağlamını mevcut servise aynen taşır', async () => {
    const { controller, approval } = buildController();

    await controller.requestOfficeApproval(TENANT_ID, ACTOR_ID, VERSION_ID);
    await controller.completeOfficeApproval(TENANT_ID, ACTOR_ID, VERSION_ID, {
      approvalRequestId: 'approval-1',
    });
    await controller.requestContentApproval(TENANT_ID, ACTOR_ID, VERSION_ID, {
      approvedRecipientEmail: 'client@example.test',
      approvedRecipientPortalUserId: 'portal-1',
    });
    await controller.completeContentApproval(TENANT_ID, ACTOR_ID, VERSION_ID);

    expect(approval.requestOfficeApproval).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      requesterUserId: ACTOR_ID,
      caseFilter,
    });
    expect(approval.completeOfficeApproval).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      approvalRequestId: 'approval-1',
      approverUserId: ACTOR_ID,
      caseFilter,
    });
    expect(approval.requestContentApproval).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      requesterUserId: ACTOR_ID,
      approvedRecipientEmail: 'client@example.test',
      approvedRecipientPortalUserId: 'portal-1',
      caseFilter,
    });
    expect(approval.completeContentApproval).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      contentApproverUserId: ACTOR_ID,
      caseFilter,
    });
  });

  it('publish kalıcı beginSend tamamlanmadan dispatchAndPublish çağırmaz', async () => {
    const { controller, publication } = buildController();
    publication.beginSend.mockRejectedValueOnce(new Error('stale snapshot'));

    await expect(
      controller.publish(TENANT_ID, ACTOR_ID, VERSION_ID),
    ).rejects.toThrow('stale snapshot');
    expect(publication.dispatchAndPublish).not.toHaveBeenCalled();
  });

  it('publish mevcut beginSend -> dispatchAndPublish sırasını ve aynı scope bağını korur', async () => {
    const { controller, publication } = buildController();
    const result = await controller.publish(TENANT_ID, ACTOR_ID, VERSION_ID);

    const scope = {
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      actorUserId: ACTOR_ID,
      caseFilter,
    };
    expect(publication.beginSend).toHaveBeenCalledWith(scope);
    expect(publication.dispatchAndPublish).toHaveBeenCalledWith(scope);
    expect(publication.beginSend.mock.invocationCallOrder[0]).toBeLessThan(
      publication.dispatchAndPublish.mock.invocationCallOrder[0],
    );
    expect(result).toEqual({ status: 'PUBLISHED' });
  });

  it('retry-publication yalnız retrySend sonrası aynı guarded dispatch yoluna gider', async () => {
    const { controller, publication } = buildController();
    await controller.retryPublication(TENANT_ID, ACTOR_ID, VERSION_ID);

    const scope = {
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      actorUserId: ACTOR_ID,
      caseFilter,
    };
    expect(publication.retrySend).toHaveBeenCalledWith(scope);
    expect(publication.dispatchAndPublish).toHaveBeenCalledWith(scope);
    expect(publication.retrySend.mock.invocationCallOrder[0]).toBeLessThan(
      publication.dispatchAndPublish.mock.invocationCallOrder[0],
    );
  });

  it('reverse ve supersede mevcut publication servislerine ince adapter olarak bağlanır', async () => {
    const { controller, publication } = buildController();
    await controller.reverse(TENANT_ID, ACTOR_ID, VERSION_ID, {
      correctionReason: 'Corrected statement',
    });
    await controller.supersede(TENANT_ID, ACTOR_ID, VERSION_ID, {
      supersedingVersionId: 'version-2',
      correctionReason: 'Replacement statement',
    });

    expect(publication.reversePublishedVersion).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      disclosureVersionId: VERSION_ID,
      actorUserId: ACTOR_ID,
      correctionReason: 'Corrected statement',
      caseFilter,
    });
    expect(publication.supersedePublishedVersion).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      supersededVersionId: VERSION_ID,
      supersedingVersionId: 'version-2',
      actorUserId: ACTOR_ID,
      correctionReason: 'Replacement statement',
      caseFilter,
    });
  });

  it('WRITE kapalıyken varlık/tenant lookup öncesi approval fail-closed olur', () => {
    const { controller, approval, publication } = buildController();
    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];

    let caught: unknown;
    try {
      controller.requestOfficeApproval('secret-tenant', ACTOR_ID, 'secret-version');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ForbiddenException);
    const response = (caught as ForbiddenException).getResponse();
    expect(response).toMatchObject({ code: 'DISCLOSURE_WRITE_NOT_ENABLED' });
    expect(JSON.stringify(response)).not.toContain('secret-tenant');
    expect(JSON.stringify(response)).not.toContain('secret-version');
    expect(approval.requestOfficeApproval).not.toHaveBeenCalled();
    expect(publication.beginSend).not.toHaveBeenCalled();
  });

  it('PUBLICATION kapalıyken begin/dispatch/retry/reverse/supersede servisleri erişilemez', async () => {
    const { controller, publication } = buildController();
    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG];

    const publicationDisabled = { response: { code: 'DISCLOSURE_PUBLICATION_NOT_ENABLED' } };
    await expect(controller.publish(TENANT_ID, ACTOR_ID, VERSION_ID)).rejects.toMatchObject(
      publicationDisabled,
    );
    await expect(
      controller.retryPublication(TENANT_ID, ACTOR_ID, VERSION_ID),
    ).rejects.toMatchObject(publicationDisabled);
    expect(() => controller.reverse(TENANT_ID, ACTOR_ID, VERSION_ID, {
      correctionReason: 'Correction',
    })).toThrow(ForbiddenException);
    expect(() => controller.supersede(TENANT_ID, ACTOR_ID, VERSION_ID, {
      supersedingVersionId: 'version-2',
      correctionReason: 'Replacement',
    })).toThrow(ForbiddenException);
    expect(publication.beginSend).not.toHaveBeenCalled();
    expect(publication.dispatchAndPublish).not.toHaveBeenCalled();
    expect(publication.retrySend).not.toHaveBeenCalled();
    expect(publication.reversePublishedVersion).not.toHaveBeenCalled();
    expect(publication.supersedePublishedVersion).not.toHaveBeenCalled();
  });

  it('PUBLICATION açık görünse bile WRITE kapalıysa doğrudan gönderim bypass edilemez', async () => {
    const { controller, publication } = buildController();
    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];

    await expect(
      controller.publish(TENANT_ID, ACTOR_ID, VERSION_ID),
    ).rejects.toMatchObject({ response: { code: 'DISCLOSURE_WRITE_NOT_ENABLED' } });
    expect(publication.beginSend).not.toHaveBeenCalled();
    expect(publication.dispatchAndPublish).not.toHaveBeenCalled();
  });

  it('F09 PR-3 iptal: JWT kiracı / kişi, sürüm, gerekçe ve beklenen durum yayın servisine aynen taşınır', async () => {
    const { controller, publication } = buildController();
    const result = await controller.cancel(TENANT_ID, ACTOR_ID, VERSION_ID, { reason: 'Vazgeçildi', expectedStatus: 'OFFICE_APPROVED' });
    expect(publication.cancelUnsentVersion).toHaveBeenCalledWith({
      tenantId: TENANT_ID, disclosureVersionId: VERSION_ID, actorUserId: ACTOR_ID, reason: 'Vazgeçildi', expectedStatus: 'OFFICE_APPROVED', caseFilter,
    });
    expect(result).toEqual({ status: 'CANCELLED' });
  });

  it('F09 PR-3 iptal: yayın bayrağı kapalıyken çalışır; yazım bayrağı kapalıyken servise ulaşmadan reddedilir', async () => {
    const { controller, publication } = buildController();
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'false';
    await controller.cancel(TENANT_ID, ACTOR_ID, VERSION_ID, { reason: 'Vazgeçildi', expectedStatus: 'DRAFT' });
    expect(publication.cancelUnsentVersion).toHaveBeenCalledTimes(1);

    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    expect(() => controller.cancel('secret-tenant', ACTOR_ID, 'secret-version', { reason: 'Vazgeçildi', expectedStatus: 'DRAFT' }))
      .toThrow(ForbiddenException);
    expect(publication.cancelUnsentVersion).toHaveBeenCalledTimes(1);
  });

  it('F09 PR-3 iptal DTO: gerekçe zorunlu (boş / yalnız boşluk / 501 karakter ret) ve beklenen durum yalnız iptal edilebilir durumlardan biri', async () => {
    const invalid = async (reason: unknown, expectedStatus: unknown) => {
      const dto = new CancelClientFinancialDisclosureDto();
      Object.assign(dto, { reason, expectedStatus });
      return (await validate(dto)).map((error) => error.property);
    };
    expect(await invalid('Vazgeçildi', 'DRAFT')).toEqual([]);
    expect(await invalid('g'.repeat(500), 'SEND_PENDING')).toEqual([]);
    for (const reason of ['', '   ', '\n\t', 'g'.repeat(501), undefined, 7]) {
      expect(await invalid(reason, 'DRAFT')).toEqual(['reason']);
    }
    for (const status of ['SEND_FAILED', 'PUBLISHED', 'SUPERSEDED', 'REVERSED', 'CANCELLED', '', undefined]) {
      expect(await invalid('Vazgeçildi', status)).toEqual(['expectedStatus']);
    }
  });

  it('F09 K1 gönderimi kapatma: girdi yayın servisine aynen taşınır, hiçbir gönderim komutu çağrılmaz; yayın bayrağından bağımsız, yazım bayrağına bağlı', async () => {
    const { controller, publication } = buildController();
    process.env[CLIENT_FINANCIAL_DISCLOSURE_PUBLICATION_FLAG] = 'false';
    const result = await controller.closeSend(TENANT_ID, ACTOR_ID, VERSION_ID, { reason: 'Yanıt alınamadı', expectedStatus: 'SEND_FAILED' });
    expect(publication.closeClaimedSend).toHaveBeenCalledWith({
      tenantId: TENANT_ID, disclosureVersionId: VERSION_ID, actorUserId: ACTOR_ID, reason: 'Yanıt alınamadı', expectedStatus: 'SEND_FAILED', caseFilter,
    });
    expect(result).toEqual({ status: 'CANCELLED', mayHaveReachedClient: true });
    for (const send of [publication.beginSend, publication.retrySend, publication.dispatchAndPublish]) expect(send).not.toHaveBeenCalled();

    delete process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG];
    expect(() => controller.closeSend('secret-tenant', ACTOR_ID, 'secret-version', { reason: 'Yanıt alınamadı', expectedStatus: 'SEND_FAILED' }))
      .toThrow(ForbiddenException);
    expect(publication.closeClaimedSend).toHaveBeenCalledTimes(1);
  });

  it('F09 K1 gönderimi kapatma DTO: gerekçe kuralları iptal ile aynı; beklenen durum yalnız gönderim durumlarından biri', async () => {
    const invalid = async (reason: unknown, expectedStatus: unknown) => {
      const dto = new CloseClientFinancialDisclosureSendDto();
      Object.assign(dto, { reason, expectedStatus });
      return (await validate(dto)).map((error) => error.property);
    };
    for (const status of ['SEND_PENDING', 'SEND_FAILED']) expect(await invalid('g'.repeat(500), status)).toEqual([]);
    for (const reason of ['', '   ', '\n\t', 'g'.repeat(501), undefined, 7]) expect(await invalid(reason, 'SEND_FAILED')).toEqual(['reason']);
    for (const status of ['DRAFT', 'CONTENT_APPROVED', 'PUBLISHED', 'SUPERSEDED', 'REVERSED', 'CANCELLED', '', undefined]) {
      expect(await invalid('Yanıt alınamadı', status)).toEqual(['expectedStatus']);
    }
  });

  it('F09 PR-3 yeni bildirim: JWT kiracı / kişi, müvekkil, sürüm ve dosya süzgeci yazara taşınır; yanıt iç alan taşımaz', async () => {
    const { controller, writer } = buildController();
    const result = await controller.createReissue(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID);
    expect(writer.createReissueVersion).toHaveBeenCalledWith({
      tenantId: TENANT_ID, actorUserId: ACTOR_ID, clientId: 'client-1', disclosureVersionId: VERSION_ID, caseFilter,
    });
    expect(result).toEqual({ disclosureId: 'root-1', disclosureVersionId: 'version-3', version: 3, status: 'DRAFT', replayed: false });

    process.env[CLIENT_FINANCIAL_DISCLOSURE_WRITE_FLAG] = 'false';
    await expect(controller.createReissue(TENANT_ID, ACTOR_ID, 'client-1', VERSION_ID)).rejects.toBeInstanceOf(ForbiddenException);
    expect(writer.createReissueVersion).toHaveBeenCalledTimes(1);
  });

  describe('F09 K10 — yazım uçları dosya görünüm kapsamını servise taşır', () => {
    type Built = ReturnType<typeof buildController>;
    const WRITES: ReadonlyArray<[string, (c: Built['controller']) => unknown, (b: Built) => jest.Mock[]]> = [
      ['request-office-approval', (c) => c.requestOfficeApproval(TENANT_ID, ACTOR_ID, VERSION_ID), (b) => [b.approval.requestOfficeApproval]],
      ['complete-office-approval', (c) => c.completeOfficeApproval(TENANT_ID, ACTOR_ID, VERSION_ID, {}), (b) => [b.approval.completeOfficeApproval]],
      ['reconcile-consumed-office-approval', (c) => c.reconcileConsumedOfficeApproval(TENANT_ID, ACTOR_ID, VERSION_ID),
        (b) => [b.approval.reconcileConsumedOfficeApproval]],
      ['request-content-approval', (c) => c.requestContentApproval(TENANT_ID, ACTOR_ID, VERSION_ID, { approvedRecipientEmail: 'a@example.test' }),
        (b) => [b.approval.requestContentApproval]],
      ['complete-content-approval', (c) => c.completeContentApproval(TENANT_ID, ACTOR_ID, VERSION_ID), (b) => [b.approval.completeContentApproval]],
      ['publish', (c) => c.publish(TENANT_ID, ACTOR_ID, VERSION_ID), (b) => [b.publication.beginSend, b.publication.dispatchAndPublish]],
      ['retry-publication', (c) => c.retryPublication(TENANT_ID, ACTOR_ID, VERSION_ID), (b) => [b.publication.retrySend, b.publication.dispatchAndPublish]],
      ['cancel', (c) => c.cancel(TENANT_ID, ACTOR_ID, VERSION_ID, { reason: 'Vazgeçildi', expectedStatus: 'DRAFT' }), (b) => [b.publication.cancelUnsentVersion]],
      ['close-send', (c) => c.closeSend(TENANT_ID, ACTOR_ID, VERSION_ID, { reason: 'Yanıt alınamadı', expectedStatus: 'SEND_FAILED' }), (b) => [b.publication.closeClaimedSend]],
      ['reverse', (c) => c.reverse(TENANT_ID, ACTOR_ID, VERSION_ID, { correctionReason: 'Gerekçe' }), (b) => [b.publication.reversePublishedVersion]],
      ['supersede', (c) => c.supersede(TENANT_ID, ACTOR_ID, VERSION_ID, { supersedingVersionId: 'version-2', correctionReason: 'Gerekçe' }),
        (b) => [b.publication.supersedePublishedVersion]],
    ];
    const FILTER = { tenantId: TENANT_ID, AND: [{ createdById: ACTOR_ID }] };
    const original = process.env[CASE_VIEW_SCOPE_FLAG];
    beforeEach(() => { process.env[CASE_VIEW_SCOPE_FLAG] = 'true'; });
    afterEach(() => {
      if (original === undefined) delete process.env[CASE_VIEW_SCOPE_FLAG];
      else process.env[CASE_VIEW_SCOPE_FLAG] = original;
    });

    it.each(WRITES)('%s: JWT aktörünün dosya süzgeci servis girdisindedir', async (_name, run, targets) => {
      const scope = { caseRowFilter: jest.fn().mockResolvedValue(FILTER) };
      const built = buildController(scope);
      await run(built.controller);
      expect(scope.caseRowFilter).toHaveBeenCalledWith(TENANT_ID, ACTOR_ID);
      for (const target of targets(built)) {
        expect(target).toHaveBeenCalledTimes(1);
        expect(target).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_ID, caseFilter: financeFilter(FILTER) }));
      }
    });

    it.each(WRITES)('%s: kapsam bayrağı açık ama kapsam servisi yoksa 403; servise ulaşılmaz', async (_name, run, targets) => {
      const built = buildController();
      await expect(run(built.controller)).rejects.toMatchObject({ status: 403, response: { code: 'CASE_VIEW_SCOPE_UNRESOLVED' } });
      for (const target of targets(built)) expect(target).not.toHaveBeenCalled();
    });

    it.each(WRITES)('%s: kapsam bayrağı kapalıyken yalnız müvekkil mali izin süzgeci taşınır (soru 17-B)', async (_name, run, targets) => {
      process.env[CASE_VIEW_SCOPE_FLAG] = 'false';
      const built = buildController();
      await run(built.controller);
      for (const target of targets(built)) expect(target.mock.calls[0][0].caseFilter).toEqual(caseFilter);
    });
  });

  it('DTO validation serbest içerik/konu yüzeyi olmadan geçersiz e-postayı reddeder', async () => {
    const content = new RequestDisclosureContentApprovalDto();
    content.approvedRecipientEmail = 'not-an-email';

    expect((await validate(content)).map((error) => error.property)).toEqual([
      'approvedRecipientEmail',
    ]);
  });
});
