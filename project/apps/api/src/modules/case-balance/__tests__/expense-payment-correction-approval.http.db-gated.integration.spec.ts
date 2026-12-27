// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b A1 — hatalı kaydedilmiş gerçek ödemenin belgeli düzeltmesi. Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
 * Müvekkilin avansı yetiyorsa bugünkü yol; yetmiyorsa belge + farklı ikinci kişi + açık tutar uyarısı; onay anında bayatlık denetimi.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const REFUSED = 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE';

describeAdvanceDb('R06b A1 — avansı yetmeyen ödeme düzeltmesi belge ve ikinci kişi ister', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const reversals = () => t.db.expensePaymentReversal.findMany({ where: { tenantId: t.w.tenantId } });
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'EXPENSE_PAYMENT_CORRECTION' }, orderBy: { createdAt: 'asc' } });
  const options = async () => (await t.http.get(t.w.adminId, `/expense-requests/${t.w.expenseRequestId}/payments/reversal-options`)).body;

  /** A 1.000 öder ve 600 harcar; B'nin 5.000'i dosya bakiyesini yeterli gösterir. */
  async function spentPayment(b = 5000): Promise<string> {
    await t.opening(0, b);
    const paymentId = await t.payA(1000);
    await t.expectSpent('expense-actual', t.a, 600);
    return paymentId;
  }

  it('avans yetiyorsa bugünkü yol: tek kişi, belgesiz, onay talebi açılmaz', async () => {
    await t.opening(0, 5000);
    const paymentId = await t.payA(1000);
    const res = await t.reversePayment(paymentId);
    expect([res.status, res.body.status]).toEqual([201, 'CREATED']);
    expect([await t.fileBalance(), (await requests()).length]).toEqual([5000, 0]);
  });

  it('dosya yetse de müvekkilin avansı yetmiyorsa belgesiz ret: açık tutarı yazar, öteki müvekkilin tutarını yazmaz, hiçbir kayıt değişmez', async () => {
    const paymentId = await spentPayment();
    const before = await t.snapshot();
    const res = await t.reversePayment(paymentId);
    expect([res.status, res.body.code]).toEqual([409, REFUSED]);
    expect(res.body.message).toMatch(/Müvekkilin avansı 400,00 TL; düzeltmeden sonra -600,00 TL olur\. Açık tutar: 600,00 TL\./);
    expect(JSON.stringify(res.body)).not.toMatch(/5[.,]?000|5[.,]?400|4[.,]?400|Ortakalacakli/);
    expect(await t.snapshot()).toEqual(before);
    expect([(await reversals()).length, (await requests()).length]).toEqual([0, 0]);
  });

  it('seçenek ekranı etkiyi ve seçilebilecek evrakı işlemden önce gösterir', async () => {
    const paymentId = await spentPayment();
    const documentId = await t.evidence();
    await t.db.caseDocument.create({ data: { caseId: t.w.caseId, documentType: 'OTHER', title: 'Sistem çıktısı', isGenerated: true } });
    const body = await options();
    expect(body.payments).toEqual([expect.objectContaining({
      expensePaymentId: paymentId, eligible: false, blockedReason: REFUSED,
      correction: { advanceBefore: '400.00', advanceAfter: '-600.00', openAmount: '600.00', fileNegative: false, note: expect.stringContaining('Açık tutar: 600,00 TL') },
    })]);
    expect(body.documents).toEqual([expect.objectContaining({ id: documentId, title: 'Sentetik dekont' })]);
  });

  it('talep kayıt yazmaz; ikinci kişi onaylayınca ters kayıt, açık tutar ve belge izi yazılır; A gider yazamaz, B dağıtım görmez', async () => {
    const paymentId = await spentPayment();
    const documentId = await t.evidence();
    const before = await t.snapshot();
    const requested = await t.requestCorrection(paymentId, documentId);
    expect([requested.status, requested.body.status]).toEqual([201, 'PENDING_APPROVAL']);
    expect(await t.snapshot()).toEqual(before);
    const id = requested.body.officeApprovalRequestId;
    // Talep eden kendi talebini onaylayamaz.
    expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400);
    expect(await t.snapshot()).toEqual(before);

    const approver = await t.secondPartner();
    expect((await t.approve(id)).status).toBe(201);
    expect(await t.fileBalance()).toBe(4400);
    // Soru 11-B: A'nın açığı B'nin tutarını değiştirmez; B'nin kendi 5.000'inden A'nın açığı hesaplanamaz (S41).
    expect(await t.shownAdvances()).toEqual({ [t.a]: '-600.00', [t.b]: '5000.00' });
    expect(await t.statementAdvance(t.b)).toBe(5000); // B'nin kaydına dokunulmaz
    const [reversal] = await reversals();
    expect(reversal).toMatchObject({ status: 'COMPLETED', requestedById: t.w.adminId, expensePaymentId: paymentId });
    const correction = { officeApprovalRequestId: id, approvedById: approver, documentId, openAmount: '600.00', advanceBefore: '400.00', advanceAfter: '-600.00', fileNegative: false };
    expect(reversal.metadata).toMatchObject({ correction });
    const audit = await t.db.expenseAuditLog.findFirstOrThrow({ where: { expenseRequestId: t.w.expenseRequestId, action: 'PAYMENT_REVERSED' } });
    expect(audit.details).toMatchObject({ correction });
    expect((await requests())[0]).toMatchObject({ status: 'APPROVED', executionStatus: 'SUCCEEDED', approverUserId: approver });
    expect(await t.db.expensePayment.count({ where: { id: paymentId } })).toBe(1); // ödeme kaydı silinmez
    for (const path of SPEND_PATHS) await t.expectClientRefused(path, t.a, 0.01);
    await t.credit(t.a, 700);
    await t.expectSpent('debit', t.a, 100); // açık kapanınca sınır kalkar
  });

  it('dosya bakiyesi de yetmiyorsa aynı yol: onaysız düşmez, onayla dosya bakiyesi eksiye iner', async () => {
    await t.addB();
    const paymentId = await t.payA(1000);
    await t.expectSpent('debit', t.a, 600);
    const refused = await t.reversePayment(paymentId);
    expect([refused.status, refused.body.code]).toEqual([409, REFUSED]);
    expect(refused.body.message).toContain('Dosyanın avans bakiyesi de eksiye düşer.');
    expect(await t.fileBalance()).toBe(400);
    await t.correctPayment(paymentId);
    expect([await t.fileBalance(), (await t.shownAdvances())[t.a]]).toEqual([-600, '-600.00']);
  });

  it('belge bu dosyanın incelenmiş evrakı olmalıdır; değilse aynı nötr ret ve talep açılmaz', async () => {
    const paymentId = await spentPayment();
    const otherCase = await t.db.case.create({ data: { tenantId: t.w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `BASKA-${t.w.suffix}`, clientId: t.a } });
    const upload = (status: string, clientId = t.a) => t.db.portalDocument.create({ data: {
      tenantId: t.w.tenantId, clientId, caseId: t.w.caseId, type: 'DIGER', title: 'Sentetik yükleme', fileName: 'x.pdf', filePath: 'x', fileSize: 1, mimeType: 'application/pdf', status,
    } });
    const bodies = [];
    for (const id of ['yok', await t.evidence('Başka dosya', otherCase.id), (await upload('PENDING')).id, (await upload('REJECTED')).id]) {
      const res = await t.requestCorrection(paymentId, id);
      expect([res.status, res.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);
      bodies.push(res.body);
    }
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(await requests()).toEqual([]);
    expect((await t.requestCorrection(paymentId, (await upload('APPROVED')).id)).body.status).toBe('PENDING_APPROVAL');
    await t.db.portalDocument.deleteMany({ where: { tenantId: t.w.tenantId } });
  });

  it('aynı talep ikinci kez gönderilince yeni talep açılmaz; onaydan sonra düzeltme ikinci kez işlenmez', async () => {
    const paymentId = await spentPayment();
    const documentId = await t.evidence();
    const [one, two] = await Promise.all([t.requestCorrection(paymentId, documentId), t.requestCorrection(paymentId, documentId)]);
    expect(one.body.officeApprovalRequestId).toBe(two.body.officeApprovalRequestId);
    expect(await requests()).toHaveLength(1);
    const approver = await t.secondPartner();
    const decisions = await Promise.all([t.approve(one.body.officeApprovalRequestId, approver), t.approve(one.body.officeApprovalRequestId, approver)]);
    expect(decisions.map((res) => res.status).sort()[0]).toBe(201);
    expect(decisions.filter((res) => res.status === 201)).toHaveLength(1);
    expect([await t.fileBalance(), (await reversals()).length]).toEqual([4400, 1]);
    const replay = await t.requestCorrection(paymentId, documentId);
    expect([replay.status, replay.body.status]).toEqual([201, 'REPLAYED']);
    expect([await t.fileBalance(), (await reversals()).length]).toEqual([4400, 1]);
  });

  it('masraf görünümü kısıtlı onaycı tutarları göremez ve onaylayamaz; izinli onaycı aynı talebi görür ve onaylar', async () => {
    const paymentId = await spentPayment();
    const id = (await t.requestCorrection(paymentId, await t.evidence())).body.officeApprovalRequestId;
    const restricted = await t.restrictedApprover();
    const partner = await t.secondPartner();
    await t.grantView(partner, EXPENSE_VIEW_ALL_KEY);
    process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';
    try {
      const seen = await t.http.get(restricted, `/office-approvals/${id}`);
      expect(seen.body.data).toMatchObject({ canDecide: false, independentApproverCount: 1, savedIntent: { amountsHidden: true } });
      expect(JSON.stringify(seen.body)).not.toMatch(/1000\.00|600\.00|400\.00|advanceBefore|openAmount/);
      const before = await t.snapshot();
      const refused = await t.approve(id, restricted);
      expect([refused.status, refused.body.code]).toEqual([403, 'OFFICE_APPROVAL_EFFECT_HIDDEN']);
      expect([await t.snapshot(), await reversals()]).toEqual([before, []]);
      expect((await t.http.get(partner, `/office-approvals/${id}`)).body.data.savedIntent).toMatchObject({ openAmount: '600.00', advanceAfter: '-600.00' });
      expect((await t.approve(id, partner)).status).toBe(201);
      expect(await reversals()).toHaveLength(1);
    } finally {
      delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
    }
  });

  it.each(['avans değişti', 'evrak silindi', 'talep edenin yetkisi kalktı', 'talep edenin dosya bağı kalktı', 'ödeme başka yoldan düzeltildi'] as const)('talepten sonra %s: onay hiçbir kayıt yazmaz, talep bekler', async (change) => {
    const paymentId = await spentPayment();
    const documentId = await t.evidence();
    const requested = await t.requestCorrection(paymentId, documentId);
    const id = requested.body.officeApprovalRequestId;
    if (change === 'avans değişti') await t.credit(t.a, 100);
    if (change === 'evrak silindi') await t.db.caseDocument.delete({ where: { id: documentId } });
    if (change === 'talep edenin yetkisi kalktı') await t.db.lawyer.updateMany({ where: { userId: t.w.adminId }, data: { lawyerRank: 'LAWYER' } });
    if (change === 'talep edenin dosya bağı kalktı') await t.db.caseLawyer.deleteMany({ where: { caseId: t.w.caseId } });
    if (change === 'ödeme başka yoldan düzeltildi') {
      await t.credit(t.a, 600);
      expect((await t.reversePayment(paymentId)).body.status).toBe('CREATED');
    }
    const before = await t.snapshot();
    const res = await t.approve(id);
    expect(res.status).toBeGreaterThanOrEqual(400);
    if (change === 'avans değişti' || change === 'ödeme başka yoldan düzeltildi') expect(res.body.code).toBe('OFFICE_APPROVAL_REQUEST_STALE');
    if (change.startsWith('talep edenin')) {
      expect([res.status, res.body.code]).toEqual([409, 'OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED']);
      expect(res.body.message).toMatch(/^Talep edenin .*talebi reddedin/i);
    }
    expect(await t.snapshot()).toEqual(before);
    expect((await requests())[0]).toMatchObject({ status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN', approverUserId: null });
  });

  it('reddedilen ve değiştirilerek onaylanan talep kayıt yazmaz; kartsız kişi onaylayamaz; tek yetkilili büroda talep bekler', async () => {
    const paymentId = await spentPayment();
    const documentId = await t.evidence();
    const alone = await t.requestCorrection(paymentId, documentId);
    expect(alone.body.message).toContain('Uygun bağımsız onaycı yok');
    const id = alone.body.officeApprovalRequestId;
    const before = await t.snapshot();
    const cardless = await createWorldUser(t.db, t.w, 'kartsiz', 'ADMIN');
    expect((await t.approve(id, cardless)).status).toBeGreaterThanOrEqual(400);
    const partner = await t.secondPartner();
    const changed = await t.http.post(partner, `/office-approvals/${id}/approve-with-changes`, { replacementSavedIntent: { openAmount: '0.00' } });
    expect([changed.status, changed.body.code]).toEqual([400, 'OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED']);
    expect((await t.http.post(partner, `/office-approvals/${id}/reject`, { note: 'Belge yetersiz' })).status).toBe(201);
    expect(await t.snapshot()).toEqual(before);
    expect([(await reversals()).length, (await requests())[0].status]).toEqual([0, 'REJECTED']);
    // Reddedilenden sonra yeni talep açılabilir.
    const again = await t.requestCorrection(paymentId, documentId);
    expect(again.body.officeApprovalRequestId).not.toBe(id);
  });
});
