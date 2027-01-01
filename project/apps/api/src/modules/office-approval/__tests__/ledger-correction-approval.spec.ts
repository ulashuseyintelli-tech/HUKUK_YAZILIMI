import { OfficeApprovalExecutionStatus, OfficeApprovalStatus } from '@prisma/client';
import { requireAdvanceEvidence } from '../../case-balance/advance-evidence';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import {
  assertLedgerCorrectionCurrent, BALANCE_LEDGER_OWNER_ACTION_CODE, EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, ledgerCorrectionKey,
} from '../ledger-correction-approval';
import { hiddenLedgerIntent, ledgerEffectHiddenFrom } from '../ledger-correction-visibility';
import { toDetailDtoForViewer } from '../office-approval-detail.presenter';
import { OfficeApprovalDomainSyncService } from '../office-approval-domain-sync.service';
import { fakeFinanceGrants } from '../../../../test/finance-access';

/** R06b — A1, A2, S9-23 ve S13'ün ortak onay altyapısı. Değerler SENTETİK. */
const intent = { version: 'V1', caseId: 'case-1', amount: '600.00', openAmount: '150.00', documentId: 'evrak-1', display: { documentTitle: 'Sentetik dekont' } };
const request = (over: Record<string, unknown> = {}) => ({
  id: 'approval-1', tenantId: 'tenant-1', actionCode: EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, targetType: 'EXPENSE_PAYMENT', targetRef: 'odeme-1',
  requesterUserId: 'talep-eden', approverUserId: 'onaylayan', status: OfficeApprovalStatus.APPROVED,
  executionStatus: OfficeApprovalExecutionStatus.NOT_RUN, savedIntent: intent, payloadHash: stableJsonHash(intent), ...over,
}) as any;
/** Tek dosya, tek müvekkil (`client-1`): mali süzgeç yalnız bu müvekkilin izni varsa eşleşir. */
const caseCount = async ({ where }: any) => (JSON.stringify(where).includes('caseClients') && !JSON.stringify(where).includes('client-1') ? 0 : 1);
const makeTx = (...counts: number[]) => {
  const updateMany = jest.fn();
  counts.forEach((count) => updateMany.mockResolvedValueOnce({ count }));
  return { officeApprovalRequest: { updateMany } } as any;
};
const setup = () => {
  const service = new OfficeApprovalDomainSyncService();
  const handler = jest.fn(async () => undefined);
  service.registerLedgerCorrectionHandler(EXPENSE_PAYMENT_CORRECTION_ACTION_CODE, handler);
  return { service, handler };
};

describe('avans düzeltmesi onayı — karar işlemi', () => {
  it('onay: önce yürütme sahiplenilir, sonra işleyici, sonra tamamlandı işareti', async () => {
    const { service, handler } = setup();
    const tx = makeTx(1, 1);
    await service.syncAfterDecision(tx, request());
    expect(handler).toHaveBeenCalledTimes(1);
    expect(tx.officeApprovalRequest.updateMany.mock.calls.map(([call]: any[]) => call.data.executionStatus)).toEqual(['RUNNING', 'SUCCEEDED']);
    const [claim, done] = tx.officeApprovalRequest.updateMany.mock.invocationCallOrder;
    expect(claim).toBeLessThan(handler.mock.invocationCallOrder[0]);
    expect(handler.mock.invocationCallOrder[0]).toBeLessThan(done);
  });

  it('aynı onay iki kez işlenemez; işleyici hatası tamamlandı işareti bırakmaz', async () => {
    const { service, handler } = setup();
    await expect(service.syncAfterDecision(makeTx(0), request())).rejects.toMatchObject({ response: { code: 'OFFICE_APPROVAL_CONCURRENT_CHANGE' } });
    expect(handler).not.toHaveBeenCalled();
    handler.mockRejectedValueOnce(new Error('sentetik ret'));
    const tx = makeTx(1);
    await expect(service.syncAfterDecision(tx, request())).rejects.toThrow('sentetik ret');
    expect(tx.officeApprovalRequest.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['işleyicisi kayıtlı olmayan düzeltme', { actionCode: BALANCE_LEDGER_OWNER_ACTION_CODE, targetType: 'BALANCE_LEDGER' }],
    ['hedef türü uyuşmayan talep', { targetType: 'LegalCase' }],
    ['onaylayanı yazılmamış talep', { approverUserId: null }],
  ])('%s kapalı hata verir', async (_name, over) => {
    const { service, handler } = setup();
    const tx = makeTx();
    await expect(service.syncAfterDecision(tx, request(over))).rejects.toMatchObject({ response: { code: 'LEDGER_CORRECTION_APPROVAL_UNAVAILABLE' } });
    expect([handler.mock.calls.length, tx.officeApprovalRequest.updateMany.mock.calls.length]).toEqual([0, 0]);
  });

  it('ret, revizyon ve geri çekme kayıt yazmaz; değiştirerek onay reddedilir', async () => {
    const { service, handler } = setup();
    const tx = makeTx();
    for (const status of ['REJECTED', 'REVISION_REQUESTED', 'CANCELLED']) await service.syncAfterDecision(tx, request({ status }));
    await expect(service.syncAfterDecision(tx, request({ status: 'APPROVED_WITH_CHANGES' }))).rejects.toMatchObject({ response: { code: 'OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED' } });
    expect([handler.mock.calls.length, tx.officeApprovalRequest.updateMany.mock.calls.length]).toEqual([0, 0]);
  });
});

describe('avans düzeltmesi onayı — bayatlık ve tek talep', () => {
  it('tutar, belge ya da dosya değişirse bayattır; yalnız gösterilen ad değişirse değildir', () => {
    expect(() => assertLedgerCorrectionCurrent(request(), { ...intent, display: { documentTitle: 'Yeni başlık' } })).not.toThrow();
    for (const change of [{ openAmount: '150.01' }, { documentId: 'evrak-2' }, { caseId: 'case-2' }, { version: 'V2' }]) {
      expect(() => assertLedgerCorrectionCurrent(request(), { ...intent, ...change })).toThrow(/kayıt, belge ya da avans tutarı değişti/);
    }
    expect(() => assertLedgerCorrectionCurrent(request({ payloadHash: 'bozuk' }), intent)).toThrow(/değişti/);
  });

  it('aynı içerik aynı anahtarı, farklı içerik farklı anahtarı verir', () => {
    const key = (over = {}) => ledgerCorrectionKey('K', 'odeme-1', { ...intent, ...over });
    expect(key({ display: {} })).toBe(key());
    expect(key({ openAmount: '1.00' })).not.toBe(key());
  });
});

describe('avans etkisinin görünürlüğü (Y-76)', () => {
  const FLAG = 'OFFICE_EXPENSE_VIEW_SCOPE_ENABLED';
  afterEach(() => { delete process.env[FLAG]; });

  it('gizli etki: talep eden dahil kimseye tutar, ad ya da yeni eklenen alan dönmez; açık etki aynen döner', () => {
    const viewer = { actorUserId: 'u', tenantId: 'tenant-1', isRequester: true, isEligibleApprover: false };
    const hidden = toDetailDtoForViewer(request({ replacementSavedIntent: { amount: '1.00' } }), { ...viewer, ledgerEffectHidden: true });
    expect(hidden.savedIntent).toEqual({ version: 'V1', caseId: 'case-1', amountsHidden: true, notice: expect.stringMatching(/masrafları görme yetkiniz olmadığı/) });
    expect(hidden.replacementSavedIntent).toBeNull();
    expect(hidden.financeVisibility).toMatchObject({ applied: true, level: 'MASKED' });
    expect(toDetailDtoForViewer(request(), { ...viewer, ledgerEffectHidden: false }).savedIntent).toEqual(intent);
    expect(hiddenLedgerIntent(null)).toMatchObject({ caseId: null, amountsHidden: true });
  });

  it('mali izni olan kişide bayrak kapalıyken ve başka işlemde masraf sorgusu yok; bayrak açık, kapsam ya da dosya çözülemiyorsa gizlidir', async () => {
    const db = {
      expenseRequest: { count: jest.fn() }, case: { count: jest.fn(caseCount) },
      permissionGrant: fakeFinanceGrants({ tenantId: 'tenant-1', views: { u: ['client-1'] } }),
      $queryRaw: jest.fn().mockResolvedValue([]), // bağı silinmiş pay yok
    } as any;
    // Owner kararı 27.12.2026, soru 17-B: müvekkil mali izni olmayan kişiye masraf bayrağı kapalıyken de gizlidir.
    expect(await ledgerEffectHiddenFrom(db, undefined, request(), 'izinsiz')).toBe(true);
    expect(await ledgerEffectHiddenFrom(db, undefined, request(), 'u')).toBe(false);
    process.env[FLAG] = 'true';
    expect(await ledgerEffectHiddenFrom(db, undefined, request({ actionCode: 'CHANGE_STATUS' }), 'u')).toBe(false);
    expect(await ledgerEffectHiddenFrom(db, undefined, request(), 'u')).toBe(true);
    expect(await ledgerEffectHiddenFrom(db, undefined, request({ savedIntent: {} }), 'u')).toBe(true);
    expect(db.expenseRequest.count).not.toHaveBeenCalled();
  });
});

describe('dayanak evrak', () => {
  it('yalnız bu büronun bu dosyasındaki evrak kabul edilir; seçim yoksa sorgu da yoktur', async () => {
    const caseDocument = { findMany: jest.fn().mockResolvedValue([]) }, portalDocument = { findMany: jest.fn().mockResolvedValue([]) };
    const client = { findMany: jest.fn().mockResolvedValue([]) }, user = { findFirst: jest.fn().mockResolvedValue({ id: 'u' }) };
    const permissionGrant = { findMany: jest.fn().mockResolvedValue([]) };
    const db = { $executeRaw: jest.fn(), caseDocument, portalDocument, client, user, permissionGrant } as any, scope = { tenantId: 't', caseId: 'c', userId: 'u' };
    for (const id of [undefined, '', 5]) await expect(requireAdvanceEvidence(db, scope, id)).rejects.toMatchObject({ response: { code: 'ADVANCE_EVIDENCE_INVALID' } });
    expect(caseDocument.findMany).not.toHaveBeenCalled();
    await expect(requireAdvanceEvidence(db, scope, 'x')).rejects.toMatchObject({ response: { code: 'ADVANCE_EVIDENCE_INVALID' } });
    expect(caseDocument.findMany.mock.calls[0][0].where).toEqual({ id: 'x', caseId: 'c', isGenerated: false, case: { tenantId: 't' } });
    expect(portalDocument.findMany.mock.calls[0][0].where).toEqual({ id: 'x', caseId: 'c', tenantId: 't', status: 'APPROVED' });
    portalDocument.findMany.mockResolvedValue([{ id: 'x', title: 'Dekont', createdAt: new Date(0), clientId: 'm' }]);
    // Müvekkili kişinin kapsamında olmayan yükleme, hiç yokmuş gibi reddedilir.
    await expect(requireAdvanceEvidence(db, scope, 'x')).rejects.toMatchObject({ response: { code: 'ADVANCE_EVIDENCE_INVALID' } });
    client.findMany.mockResolvedValue([{ id: 'm' }]);
    // S40-A: başlığı mali olan belge, müvekkile mali izni olmayan kişiye yok sayılır.
    await expect(requireAdvanceEvidence(db, scope, 'x')).rejects.toMatchObject({ response: { code: 'ADVANCE_EVIDENCE_INVALID' } });
    permissionGrant.findMany.mockResolvedValue([{ permissionKey: 'office.client_finance.view:m', effect: 'ALLOW' }]);
    await expect(requireAdvanceEvidence(db, scope, 'x')).resolves.toEqual({ id: 'x', title: 'Dekont', createdAt: new Date(0) });
  });
});
