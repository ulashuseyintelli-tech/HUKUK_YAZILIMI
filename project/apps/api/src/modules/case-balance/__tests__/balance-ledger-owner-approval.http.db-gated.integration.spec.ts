// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b S13 / A2 / S9 (23) — avans hareketinin müvekkili belge ve farklı ikinci kişiyle belirlenir. Talimat tercihi (26.12.2026), kesin
 * onay ayrıca alınacak. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
describeAdvanceDb('R06b — sahip ataması belge ve ikinci kişi ister', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld();
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'BALANCE_LEDGER_OWNER_ASSIGNMENT' }, orderBy: { createdAt: 'asc' } });
  const ownersOf = (balanceLedgerId: string) => t.db.balanceLedgerOwner.findMany({ where: { balanceLedgerId }, orderBy: { version: 'asc' } });
  const listed = async (ledgerId: string): Promise<Row> =>
    (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.rows.find((row: Row) => row.id === ledgerId);
  const open = async (ledgerId: string, clientId: string, extra: Row = {}): Promise<string> => {
    const res = await t.requestOwner(ledgerId, clientId, extra);
    expect([res.status, res.body.status]).toEqual([201, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };

  describe('S13 — evrak ve farklı ikinci kişi', () => {
    it('talep hiçbir kayıt yazmaz ve ekranda onay bekler; talep eden onaylayamaz; ikinci kişi onaylayınca sahip, belge ve iki kişi yazılır', async () => {
      const ledgerId = await t.legacy(500);
      await t.addB();
      const documentRef = await t.evidence('Sentetik dekont');
      const before = await t.snapshot();
      const id = await open(ledgerId, t.b, { documentRef });
      expect((await t.approve(id, t.w.adminId)).status).toBeGreaterThanOrEqual(400);
      expect(await t.snapshot()).toEqual(before);
      expect(await listed(ledgerId)).toMatchObject({ state: 'UNDETERMINED', pendingApproval: true });

      const approver = await t.secondPartner();
      expect((await t.approve(id)).status).toBe(201);
      expect((await ownersOf(ledgerId)).map((o) => [o.clientId, o.basis, o.version, o.documentRef, o.createdById])).toEqual([[t.b, 'DOCUMENTED', 1, documentRef, t.w.adminId]]);
      const { owners: _owners, ...rest } = before;
      expect(await t.snapshot()).toMatchObject(rest); // hesap, defter, yevmiye ve bildirim değişmez
      const audit = await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, entityType: 'BalanceLedgerOwner' } });
      expect(audit).toMatchObject({ userId: t.w.adminId, action: 'BALANCE_LEDGER_OWNER_ASSIGNED', metadata: { officeApprovalRequestId: id, approvedById: approver, documentRef } });
      expect(await listed(ledgerId)).toMatchObject({ state: 'RECORDED', clientId: t.b, pendingApproval: false, history: [{ documentRef: 'Sentetik dekont' }] });
      expect((await requests())[0]).toMatchObject({ status: 'APPROVED', executionStatus: 'SUCCEEDED' });
    });

    it('dayanak bu dosyanın kayıtlı ve incelenmiş evrakı olmalıdır: serbest metin, başka dosyanın ve incelenmemiş belge aynı ret', async () => {
      const ledgerId = await t.legacy(500);
      await t.addB();
      const other = await t.db.case.create({ data: { tenantId: t.w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `BASKA-${t.w.suffix}`, clientId: t.a } });
      const pending = await t.db.portalDocument.create({ data: {
        tenantId: t.w.tenantId, clientId: t.a, caseId: t.w.caseId, type: 'DIGER', title: 'Sentetik', fileName: 'x.pdf', filePath: 'x', fileSize: 1, mimeType: 'application/pdf', status: 'PENDING',
      } });
      const bodies: unknown[] = [];
      for (const documentRef of ['SENT-EVRAK-1', await t.evidence('Başka', other.id), pending.id]) {
        const res = await t.requestOwner(ledgerId, t.b, { documentRef });
        expect([res.status, res.body.code]).toEqual([400, 'ADVANCE_EVIDENCE_INVALID']);
        bodies.push(JSON.stringify(res.body));
      }
      expect(new Set(bodies).size).toBe(1);
      expect([(await requests()).length, (await ownersOf(ledgerId)).length]).toEqual([0, 0]);
      await t.db.portalDocument.deleteMany({ where: { tenantId: t.w.tenantId } });
    });

    it('tek yetkilili büroda talep bekler; ret kayıt yazmaz; içerik değiştirilerek onaylanamaz; aynı talep iki kez açılmaz', async () => {
      const ledgerId = await t.legacy(500);
      await t.addB();
      const documentRef = await t.evidence();
      const alone = await t.requestOwner(ledgerId, t.b, { documentRef });
      expect(alone.body.message).toContain('Uygun bağımsız onaycı yok');
      const id = alone.body.officeApprovalRequestId;
      expect(await open(ledgerId, t.b, { documentRef })).toBe(id);
      const partner = await t.secondPartner();
      expect((await t.http.post(partner, `/office-approvals/${id}/approve-with-changes`, { replacementSavedIntent: { clientId: t.a } })).body.code).toBe('OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED');
      expect((await t.http.post(partner, `/office-approvals/${id}/reject`, { note: 'Belge yetersiz' })).status).toBe(201);
      expect([(await ownersOf(ledgerId)).length, (await requests()).map((r) => r.status)]).toEqual([0, ['REJECTED']]);
    });

    it.each(['başka atama yazıldı', 'evrak silindi', 'talep edenin yetkisi kalktı', 'müvekkil dosyadan çıkarıldı'] as const)('talepten sonra %s: onay sahip yazmaz, talep bekler', async (change) => {
      const ledgerId = await t.legacy(500);
      await t.addB();
      const documentRef = await t.evidence();
      const id = await open(ledgerId, t.b, { documentRef });
      if (change === 'başka atama yazıldı') expect((await t.assign(ledgerId, t.a)).status).toBe(201);
      if (change === 'evrak silindi') await t.db.caseDocument.delete({ where: { id: documentRef } });
      if (change === 'talep edenin yetkisi kalktı') await t.db.lawyer.updateMany({ where: { userId: t.w.adminId }, data: { lawyerRank: 'LAWYER' } });
      if (change === 'müvekkil dosyadan çıkarıldı') await t.db.caseClient.delete({ where: { id: t.linkB } });
      const before = await t.snapshot();
      expect((await t.approve(id)).status).toBeGreaterThanOrEqual(400);
      expect(await t.snapshot()).toEqual(before);
      expect((await requests())[0]).toMatchObject({ status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN' });
    });

    it('iki farklı talep aynı hareket için birlikte onaylanırsa yalnız biri yazılır', async () => {
      const ledgerId = await t.legacy(500);
      await t.addB();
      const ids = [await open(ledgerId, t.a), await open(ledgerId, t.b)];
      const partner = await t.secondPartner();
      const statuses = (await Promise.all(ids.map((id) => t.approve(id, partner)))).map((res) => res.status).sort();
      expect([statuses, (await ownersOf(ledgerId)).length]).toEqual([[201, 409], 1]);
    });

    it('alacaklısı yazılmamış eski mahsup öteki hareketlerle atanamaz; ayrıca incelendiği belirtilir, onaycı bunu görür, tutar harcanabilir olmaz', async () => {
      await t.opening(1000, 0);
      await t.postOffsetForB(300);
      await t.db.collectionDispositionLine.updateMany({ where: { disposition: { tenantId: t.w.tenantId }, type: 'OFFSET_CLIENT_ADVANCE' }, data: { caseClientId: null } });
      const offset = (await t.db.balanceLedger.findFirstOrThrow({ where: { tenantId: t.w.tenantId, source: { startsWith: 'disposition_line' } } })).id;
      const plain = await t.legacy(50);
      expect([(await listed(offset)).unattributedOffset, (await listed(plain)).unattributedOffset]).toEqual([true, false]);
      const refused = await t.requestOwner(offset, t.b);
      expect([refused.status, refused.body.code]).toEqual([409, 'BALANCE_LEDGER_OWNER_OFFSET_REVIEW_REQUIRED']);
      expect(refused.body.message).not.toMatch(/300|1\.000/);
      const id = await open(offset, t.b, { offsetReviewed: true });
      expect((await requests())[0].savedIntent).toMatchObject({ unattributedOffset: true, amount: '300.00' });
      expect((await t.approve(id)).status).toBe(201);
      await t.expectClientRefused('debit', t.b, 0.01);
      expect(await t.fileBalance()).toBe(1050);
    });
  });
});
