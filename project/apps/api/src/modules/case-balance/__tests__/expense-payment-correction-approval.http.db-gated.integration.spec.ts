// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { AccountingJournalWriterService } from '../../accounting-journal';
import { AccountingJournalReversalService } from '../../accounting-journal/accounting-journal-reversal.service';
import { AuditService } from '../../audit/audit.service';
import { CaseBalanceService } from '../case-balance.service';
import { describeAdvanceDb, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b A1 + owner kararı 27.12.2026 (soru 80) — hatalı kaydedilmiş gerçek ödemenin düzeltmesi. Müvekkilin avansı yetse de yetmese de
 * belge, gerekçe, işlem izi ve farklı ikinci kişinin onayı aranır; onay anında bayatlık denetimi yapılır. Onaysız yazan giriş yoktur.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const REFUSED = 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE';
const APPROVAL_REQUIRED = 'EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED';

describeAdvanceDb('R06b A1 / soru 80 — ödeme düzeltmesi her durumda belge ve ikinci kişi ister', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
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

  describe('soru 80 — avans yetse de tek kişi düzeltemez', () => {
    beforeEach(() => t.opening(0, 5000));

    it('belgesiz istek (eşzamanlı ikisi de) 409 döner: hiçbir kayıt ve talep yazılmaz; ekran nedenini ve etkisini bildirir', async () => {
      const paymentId = await t.payA(777.43);
      const before = await t.snapshot();
      for (const res of await Promise.all([t.reversePayment(paymentId), t.reversePayment(paymentId)])) {
        expect([res.status, res.body.code]).toEqual([409, APPROVAL_REQUIRED]);
        expect(res.body.message).toMatch(/dayanak evrakı seçip düzeltmeyi ikinci kişinin onayına gönderin/);
      }
      expect([await t.snapshot(), await reversals(), await requests()]).toEqual([before, [], []]);
      expect((await options()).payments[0]).toMatchObject({
        eligible: false, blockedReason: APPROVAL_REQUIRED, correction: { advanceBefore: '777.43', advanceAfter: '0.00', openAmount: '0.00' },
      });
    });

    it('gerekçe zorunludur; belge olmadan talep de açılmaz', async () => {
      const paymentId = await t.payA(777.43);
      const documentId = await t.evidence();
      for (const body of [{ documentId }, { documentId, reason: 'kısa' }, { documentId: '', reason: 'Sentetik düzeltme gerekçesi' }]) {
        const res = await t.http.post(t.w.adminId, `/expense-requests/${t.w.expenseRequestId}/payments/${paymentId}/reverse`, body);
        expect(res.status).toBe(400);
      }
      expect([await reversals(), await requests()]).toEqual([[], []]);
    });

    it('belge + ikinci kişi: talep yazmaz, talep eden onaylayamaz; onay ters kaydı belge, gerekçe, onaycı ve etkiyle yazar', async () => {
      const paymentId = await t.payA(777.43);
      const documentId = await t.evidence();
      const before = await t.snapshot();
      const requested = await t.requestCorrection(paymentId, documentId);
      expect([requested.status, requested.body.status]).toEqual([201, 'PENDING_APPROVAL']);
      const id = requested.body.officeApprovalRequestId;
      expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400);
      expect([await t.snapshot(), await reversals()]).toEqual([before, []]);
      const approver = await t.secondPartner();
      expect((await t.approve(id)).status).toBe(201);
      expect(await t.fileBalance()).toBe(5000);
      const [reversal] = await reversals();
      expect(reversal).toMatchObject({ status: 'COMPLETED', requestedById: t.w.adminId, reason: 'Sentetik düzeltme gerekçesi' });
      expect(reversal.metadata).toMatchObject({ correction: { officeApprovalRequestId: id, approvedById: approver, documentId, openAmount: '0.00' } });
      const audit = await t.db.expenseAuditLog.findFirstOrThrow({ where: { expenseRequestId: t.w.expenseRequestId, action: 'PAYMENT_REVERSED' } });
      expect(audit.details).toMatchObject({ correction: { officeApprovalRequestId: id, approvedById: approver, documentId } });
      expect(await t.db.expensePayment.count({ where: { id: paymentId } })).toBe(1);
    });

    it('aynı ödeme için iki ayrı talep aynı anda onaylanırsa tek ters kayıt yazılır', async () => {
      const paymentId = await t.payA(777.43);
      const ids = [await t.pendingCorrection(paymentId), await t.pendingCorrection(paymentId)];
      expect(ids[0]).not.toBe(ids[1]);
      const approver = await t.secondPartner();
      const decisions = await Promise.all(ids.map((id) => t.approve(id, approver)));
      expect(decisions.map((res) => res.status).sort()).toEqual([201, 409]);
      expect(decisions.find((res) => res.status === 409)!.body.code).toBe('OFFICE_APPROVAL_REQUEST_STALE');
      expect([await t.fileBalance(), (await reversals()).length]).toEqual([5000, 1]);
    });

    it('onay sırasında defter yazımı başarısız olursa hiçbir kayıt kalmaz ve talep beklemeyi sürdürür', async () => {
      const paymentId = await t.payA(777.43);
      const id = await t.pendingCorrection(paymentId);
      const approver = await t.secondPartner();
      const before = await t.snapshot();
      const failing = jest.spyOn(t.app.get(CaseBalanceService, { strict: false }), 'reverseExpensePaymentCreditInTransaction')
        .mockRejectedValue(new Error('Sentetik yazım hatası'));
      try {
        expect((await t.approve(id, approver)).status).toBeGreaterThanOrEqual(400);
      } finally {
        failing.mockRestore();
      }
      expect([await t.snapshot(), await reversals()]).toEqual([before, []]);
      expect((await requests())[0]).toMatchObject({ status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN' });
      expect((await t.approve(id, approver)).status).toBe(201); // hata geçince aynı talep işler
      expect(await reversals()).toHaveLength(1);
    });

    it('genel yevmiye ters kaydı ucu masraf ödemesini onaysız düzeltmez; öteki kayıtlar bu denetimden etkilenmez', async () => {
      const paymentId = await t.payA(777.43);
      const entry = await t.db.accountingJournalEntry.findFirstOrThrow({ where: { tenantId: t.w.tenantId, sourceType: 'EXPENSE_PAYMENT', sourceId: paymentId } });
      const before = await t.snapshot();
      const service = new AccountingJournalReversalService(t.db as never, new AuditService(t.db as never), new AccountingJournalWriterService(t.db as never));
      await expect(service.reverseEntry(t.w.tenantId, t.w.adminId, entry.id, { reason: 'Sentetik düzeltme gerekçesi', caseId: t.w.caseId, evidenceRef: await t.evidence() }))
        .rejects.toMatchObject({ status: 409, response: { code: 'ACCOUNTING_JOURNAL_REVERSAL_EXPENSE_PAYMENT' } });
      expect(await t.snapshot()).toEqual(before);
    });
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

  it('S40-A: mali izni olmayan öteki müvekkilin mali başlıklı portal belgesi seçenekte görünmez ve seçilemez; sıradan belge ve izinli müvekkilin belgesi kalır', async () => {
    const paymentId = await spentPayment();
    const upload = async (title: string, clientId: string) => (await t.db.portalDocument.create({ data: {
      tenantId: t.w.tenantId, clientId, caseId: t.w.caseId, type: 'DIGER', title, fileName: 'x.pdf', filePath: 'x', fileSize: 1, mimeType: 'application/pdf', status: 'APPROVED',
    } })).id;
    const [own, hidden, plain] = [await upload('777,43 TL dekont', t.a), await upload('555,27 TL dekont', t.b), await upload('Kimlik', t.b)];
    const shown = async () => (await options()).documents.map((row: { id: string }) => row.id).sort();
    expect(await shown()).toEqual([own, hidden, plain].sort());
    await t.revokeFinance(t.w.adminId, t.b);
    expect(await shown()).toEqual([own, plain].sort());
    const refused = await t.requestCorrection(paymentId, hidden);
    expect([refused.status, refused.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);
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
      expect((await t.correctPayment(paymentId)).status).toBe(201); // ikinci talep, ayrı belge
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
    expect(alone.body.message).toContain('İkinci mali yetkili henüz belirlenmedi') /* owner kararı 27.12.2026, soru 51-B */;
    const id = alone.body.officeApprovalRequestId;
    const before = await t.snapshot();
    const cardless = await createWorldUser(t.db, t.w, 'kartsiz', 'ADMIN');
    await t.grantFinance(cardless);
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
