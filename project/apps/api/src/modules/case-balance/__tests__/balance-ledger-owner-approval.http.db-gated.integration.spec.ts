// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CASE_VIEW_ALL_KEY, CASE_VIEW_SCOPE_FLAG } from '../../case/case-view-scope';
import { createWorldUser } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b S13 / A2 / S9 (23) — avans hareketinin müvekkili belge ve farklı ikinci kişiyle belirlenir. Talimat tercihi (26.12.2026), kesin
 * onay ayrıca alınacak. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
describeAdvanceDb('R06b — sahip ataması belge ve ikinci kişi ister', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
  const requests = () => t.db.officeApprovalRequest.findMany({ where: { tenantId: t.w.tenantId, actionCode: 'BALANCE_LEDGER_OWNER_ASSIGNMENT' }, orderBy: { createdAt: 'asc' } });
  const ownersOf = (balanceLedgerId: string) => t.db.balanceLedgerOwner.findMany({ where: { balanceLedgerId }, orderBy: { version: 'asc' } });
  const listed = async (ledgerId: string): Promise<Row> =>
    (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.rows.find((row: Row) => row.id === ledgerId);
  const open = async (ledgerId: string, clientId: string, extra: Row = {}): Promise<string> => {
    const res = await t.requestOwner(ledgerId, clientId, extra);
    expect([res.status, res.body.status]).toEqual([201, 'PENDING_APPROVAL']);
    return res.body.officeApprovalRequestId;
  };

  describe('A2 — düzeltme eski sahibin avansını eksiye indirebilir', () => {
    const preview = (ledgerId: string, clientId: string, actor = t.w.adminId) =>
      t.http.get(actor, `/cases/${t.w.caseId}/balance/ledger/${ledgerId}/owner/preview?clientId=${clientId}`);
    /** A'ya yazılmış 1.000 aslında B'nindir; A bu arada 700 harcamıştır. Üçüncü müvekkilin 250 TL'si vardır. */
    const wrongOwner = async () => {
      await t.addB();
      const third = (await t.addClient('Ucuncualacakli')).id;
      await t.credit(third, 250);
      const ledgerId = await t.credit(t.a, 1000);
      await t.expectSpent('debit', t.a, 700);
      return { ledgerId, third, supersedesId: (await ownersOf(ledgerId))[0].id };
    };

    it('önizleme iki müvekkilin önce / sonra tutarını ve açığı verir, hiçbir kayıt yazmaz; üçüncü müvekkili yazmaz; yetkisiz göremez', async () => {
      const { ledgerId } = await wrongOwner();
      const before = await t.snapshot();
      const res = await preview(ledgerId, t.b);
      expect([res.status, res.body.clients]).toEqual([200, [
        { clientId: t.a, name: expect.any(String), advanceBefore: '300.00', advanceAfter: '-700.00', openAmount: '700.00' },
        { clientId: t.b, name: 'Synthetic Ortakalacakli', advanceBefore: '0.00', advanceAfter: '1000.00', openAmount: '0.00' },
      ]]);
      expect(res.body.note).toContain('Açık tutar: 700,00 TL');
      expect(JSON.stringify(res.body)).not.toMatch(/Ucuncu|250/);
      expect([await t.snapshot(), await requests()]).toEqual([before, []]);
      const reader = await createWorldUser(t.db, t.w, 'okur');
      await t.grantFinance(reader); // ret yetkiden gelir, mali izinden değil
      expect((await preview(ledgerId, t.b, reader)).status).toBe(403);
      expect((await preview('yok', t.b)).status).toBe(404);
      expect((await preview(ledgerId, 'yok')).body.code).toBe('ADVANCE_CLIENT_INVALID');
    });

    it('onaycı aynı etkiyi görür; onayla A eksiye düşer, önceki kayıt kalır, B ve üçüncü müvekkile fark dağıtılmaz, A gider yazamaz', async () => {
      const { ledgerId, third, supersedesId } = await wrongOwner();
      const file = await t.fileBalance();
      const res = await t.requestOwner(ledgerId, t.b, { supersedesId });
      expect(res.body.message).toContain('Açık tutar: 700,00 TL');
      expect(await t.shownAdvances()).toEqual({ [t.a]: '300.00', [t.b]: '0.00', [third]: '250.00' });
      const impact = [{ clientId: t.a, advanceBefore: '300.00', advanceAfter: '-700.00', openAmount: '700.00' }, { clientId: t.b, advanceBefore: '0.00', advanceAfter: '1000.00', openAmount: '0.00' }];
      expect((await requests())[0].savedIntent).toMatchObject({ impact });
      expect((await t.approve(res.body.officeApprovalRequestId)).status).toBe(201);
      expect((await ownersOf(ledgerId)).map((o) => [o.version, o.clientId, o.supersedesId])).toEqual([[1, t.a, null], [2, t.b, supersedesId]]);
      expect(await t.fileBalance()).toBe(file);
      expect((await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, action: 'BALANCE_LEDGER_OWNER_CORRECTED' } })).metadata).toMatchObject({ impact, previousClientId: t.a });
      expect((await t.shownAdvances())[t.a]).toBe('-700.00');
      await t.expectClientRefused('debit', t.a, 0.01);
      await t.expectSpent('debit', third, 250);
    });

    it('talepten sonra iki müvekkilden birinin avansı değiştiyse onay yazılmaz; ilgisiz müvekkilin hareketi talebi düşürmez', async () => {
      const { ledgerId, third, supersedesId } = await wrongOwner();
      const first = await open(ledgerId, t.b, { supersedesId });
      await t.expectSpent('debit', t.a, 50);
      expect((await t.approve(first)).body.code).toBe('OFFICE_APPROVAL_REQUEST_STALE');
      expect(await ownersOf(ledgerId)).toHaveLength(1);
      const second = await open(ledgerId, t.b, { supersedesId });
      expect(second).not.toBe(first);
      await t.credit(third, 10);
      expect((await t.approve(second)).status).toBe(201);
    });

    it('sahibi belirsiz borcun belirlenmesi de aynı önizlemeyi verir', async () => {
      await t.opening(300, 1000);
      const debt = await t.legacy(-400);
      expect((await preview(debt, t.b)).body.clients).toEqual([{ clientId: t.b, name: expect.any(String), advanceBefore: '600.00', advanceAfter: '600.00', openAmount: '0.00' }]);
      expect((await preview(debt, t.a)).body.clients).toEqual([{ clientId: t.a, name: expect.any(String), advanceBefore: '-100.00', advanceAfter: '-100.00', openAmount: '100.00' }]);
      // Belirsiz borç her müvekkilden ayrılıyordu: belirlenince öteki müvekkilin avansı açılır; tutarı ve adı yazılmaz (K-8).
      const others = await preview(debt, t.b);
      expect(others.body).toMatchObject({ othersNote: expect.stringContaining('öteki müvekkillerin kullanılabilir avansını da değiştirir'), note: expect.stringContaining('öteki müvekkillerin') });
      expect(others.body.othersNote).not.toMatch(/\d|Synthetic/);
      expect((await t.requestOwner(debt, t.b)).body.message).toContain('öteki müvekkillerin');
      const credit = await t.legacy(500); // bu artı, belirsiz borcu örtüyor: ayrılınca borç öteki müvekkilden yine düşülür
      expect((await preview(credit, t.b)).body.othersNote).toContain('öteki müvekkillerin');
    });

    it('tek müvekkilli dosyada avans dosya bakiyesidir: belirleme tutarı değiştirmez, olmayan açık ne önizlemede ne talepte ne denetim kaydında yazar', async () => {
      await t.legacy(1000);
      const debt = await t.legacy(-300);
      const impact = [{ clientId: t.a, advanceBefore: '700.00', advanceAfter: '700.00', openAmount: '0.00' }];
      const shown = await preview(debt, t.a);
      expect([shown.status, shown.body.clients]).toEqual([200, [{ ...impact[0], name: expect.any(String) }]]);
      const requested = await t.requestOwner(debt, t.a);
      for (const text of [shown.body.note, requested.body.message]) expect(text).not.toMatch(/Açık tutar|yazılamaz/);
      expect((await requests())[0].savedIntent).toMatchObject({ impact });
      expect((await t.approve(requested.body.officeApprovalRequestId)).status).toBe(201);
      expect((await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, action: 'BALANCE_LEDGER_OWNER_ASSIGNED' } })).metadata).toMatchObject({ impact });
      await t.expectSpent('debit', t.a, 700);
    });

    it('tek müvekkilli dosyanın gerçek açığı yazılır', async () => {
      await t.legacy(100);
      const debt = await t.legacy(-300);
      const { body } = await preview(debt, t.a);
      expect(body.clients).toEqual([expect.objectContaining({ advanceBefore: '-200.00', advanceAfter: '-200.00', openAmount: '200.00' })]);
      expect(body.note).toContain('Açık tutar: 200,00 TL');
    });

    it('öteki müvekkilin avansı değişmiyorsa not yazılmaz', async () => {
      await t.opening(300, 1000);
      const credit = await t.legacy(500);
      const { body } = await preview(credit, t.b);
      expect(body.clients).toEqual([expect.objectContaining({ clientId: t.b, advanceBefore: '1000.00', advanceAfter: '1500.00' })]);
      expect([body.othersNote, body.note]).toEqual([undefined, expect.not.stringContaining('öteki')]);
    });
  });

  describe('masraf görünümü kısıtlı onaycı (Y-76)', () => {
    afterEach(() => { delete process.env[EXPENSE_VIEW_SCOPE_FLAG]; });

    it('ayrıntıda hiçbir tutar ve müvekkil adı görmez, nedeni okur; onay, ret ve revizyon kayıt yazmaz; izinli onaycı görür ve onaylar', async () => {
      await t.addB();
      const ledgerId = await t.credit(t.a, 1000);
      await t.expectSpent('debit', t.a, 700);
      const id = await open(ledgerId, t.b, { supersedesId: (await ownersOf(ledgerId))[0].id });
      const restricted = await t.restrictedApprover();
      process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';

      const seen = await t.http.get(restricted, `/office-approvals/${id}`);
      expect(seen.status).toBe(200);
      expect(seen.body.data).toMatchObject({ canDecide: false, savedIntent: { caseId: t.w.caseId, amountsHidden: true, notice: expect.stringContaining('tüm masrafları görme yetkiniz olmadığı için') } });
      expect(JSON.stringify(seen.body)).not.toMatch(/1000\.00|700\.00|300\.00|advanceBefore|openAmount|Ortakalacakli|Sentetik dekont/);

      const before = await t.snapshot();
      for (const [path, body] of [['approve', {}], ['reject', { note: 'x' }], ['request-revision', { note: 'x' }]] as const) {
        const res = await t.http.post(restricted, `/office-approvals/${id}/${path}`, body);
        expect([path, res.status, res.body.code]).toEqual([path, 403, 'OFFICE_APPROVAL_EFFECT_HIDDEN']);
        expect(JSON.stringify(res.body)).not.toMatch(/1000|700|300/);
      }
      expect(await t.snapshot()).toEqual(before);
      expect((await requests())[0]).toMatchObject({ status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN', approverUserId: null });
      // Tek uygun onaycı etkiyi göremiyorsa talep eden bunu ve çözümünü okur.
      expect((await t.http.get(t.w.adminId, `/office-approvals/${id}`)).body.data).toMatchObject({ independentApproverCount: 0, blockedReason: 'NO_APPROVER_WITH_EXPENSE_ACCESS' });

      const partner = await t.secondPartner();
      await t.grantView(partner, EXPENSE_VIEW_ALL_KEY);
      const full = await t.http.get(partner, `/office-approvals/${id}`);
      expect(full.body.data).toMatchObject({ canDecide: true, independentApproverCount: 1, savedIntent: { amount: '1000.00', impact: [{ advanceAfter: '-700.00' }, { advanceAfter: '1000.00' }] } });
      const approved = await t.approve(id, partner);
      expect([approved.status, approved.body.data.savedIntent.amount]).toEqual([201, '1000.00']);
      // Karardan sonra da kısıtlı kişiye tutar dönmez.
      expect(JSON.stringify((await t.http.get(restricted, `/office-approvals/${id}`)).body)).not.toMatch(/1000\.00|700\.00|300\.00/);
    });
  });

  describe('S9 (23) — ayrılmış müvekkilin kendi dönemindeki hareketi', () => {
    const DATED = 'Dekont 15.03.2026 tarihli; müvekkil o tarihte dosyadaydı';
    /** B'nin 200 TL avansı var ve dosyadan ayrılmış; A'ya yazılmış 1.000 aslında onundur. */
    const detachedB = async () => {
      await t.addB();
      await t.credit(t.b, 200);
      const ledgerId = await t.credit(t.a, 1000);
      await t.db.caseClient.delete({ where: { id: t.linkB } });
      return { ledgerId, supersedesId: (await ownersOf(ledgerId))[0].id };
    };
    const clientRow = async (id: string): Promise<Row | undefined> =>
      (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.clients.find((client: Row) => client.id === id);

    it('belge, tarihli gerekçe ve ikinci kişiyle düzeltilir; dosya bağı, erişim, bildirim ve yeni yazım açılmaz', async () => {
      const { ledgerId, supersedesId } = await detachedB();
      expect(await clientRow(t.b)).toMatchObject({ linked: false, detached: true });
      const undated = await t.requestOwner(ledgerId, t.b, { supersedesId });
      expect([undated.status, undated.body.code]).toEqual([400, 'ADVANCE_DETACHED_PERIOD_REQUIRED']);
      const id = await open(ledgerId, t.b, { supersedesId, reason: DATED, clientNamedInDocument: true });
      expect((await requests())[0].savedIntent).toMatchObject({ detached: true, reason: DATED });
      const before = await t.snapshot();
      expect((await t.approve(id)).status).toBe(201);
      expect((await ownersOf(ledgerId)).map((o) => o.clientId)).toEqual([t.a, t.b]);
      const { owners: _owners, ...rest } = before;
      expect(await t.snapshot()).toMatchObject(rest);
      expect(await t.db.caseClient.count({ where: { caseId: t.w.caseId, clientId: t.b } })).toBe(0);
      expect(await clientRow(t.b)).toMatchObject({ linked: false, detached: true });
      for (const path of ['credit', 'debit', 'expense-actual'] as const) expect((await t.write(path, t.b, 1)).body.code).toBe('ADVANCE_CLIENT_INVALID');
    });

    it('soru 12 (A): belgede müvekkilin adı yoksa tek belge yetmez; ikinci evrakla onaylanır ve beyan denetim kaydında kalır', async () => {
      const { ledgerId, supersedesId } = await detachedB();
      const documentRef = await t.evidence('Adsız dekont');
      const code = async (extra: Row) => (await t.requestOwner(ledgerId, t.b, { supersedesId, reason: DATED, documentRef, ...extra })).body.code;
      expect(await code({})).toBe('ADVANCE_DOCUMENT_NAME_REVIEW_REQUIRED');
      expect(await code({ clientNamedInDocument: false })).toBe('ADVANCE_SUPPORTING_EVIDENCE_REQUIRED');
      expect(await code({ clientNamedInDocument: false, supportingDocumentRef: documentRef })).toBe('ADVANCE_SUPPORTING_EVIDENCE_REQUIRED');
      expect(await requests()).toEqual([]);
      const supportingDocumentRef = await t.evidence('Müvekkil yazışması');
      const id = await open(ledgerId, t.b, { supersedesId, reason: DATED, documentRef, clientNamedInDocument: false, supportingDocumentRef });
      expect((await t.approve(id)).status).toBe(201);
      expect((await t.db.auditLog.findFirstOrThrow({ where: { tenantId: t.w.tenantId, action: 'BALANCE_LEDGER_OWNER_CORRECTED' } })).metadata).toMatchObject({ clientNamedInDocument: false, supportingDocumentRef });
    });

    it('bu dosyada izi olmayan müvekkil, başka büronunki ve olmayan kimlik aynı ret; kaynağı silinmiş satır ayrılmış müvekkile de atanamaz (22)', async () => {
      const { ledgerId, supersedesId } = await detachedB();
      const stranger = (await t.db.client.create({ data: { tenantId: t.w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Izsiz' } })).id;
      const foreign = (await t.db.client.create({ data: { tenantId: t.w.foreignTenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Yabanci' } })).id;
      const bodies = [];
      for (const clientId of [stranger, foreign, 'yok']) {
        const res = await t.requestOwner(ledgerId, clientId, { supersedesId, reason: DATED });
        expect([res.status, res.body.code]).toEqual([400, 'ADVANCE_CLIENT_INVALID']);
        bodies.push(JSON.stringify(res.body));
      }
      expect(new Set(bodies).size).toBe(1);
      await t.db.client.delete({ where: { id: foreign } });
      const broken = await t.legacy(50, null, { source: 'expense_payment:yok', sourceId: 'yok' });
      expect((await t.requestOwner(broken, t.b, { reason: DATED })).body.code).toBe('BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE');
      expect(await requests()).toEqual([]);
    });

    it('talepten sonra müvekkil yeniden bağlanırsa durum değişmiştir: onay yazılmaz', async () => {
      const { ledgerId, supersedesId } = await detachedB();
      const id = await open(ledgerId, t.b, { supersedesId, reason: DATED, clientNamedInDocument: true });
      await t.db.caseClient.create({ data: { caseId: t.w.caseId, clientId: t.b, role: 'ORTAK_ALACAKLI' } });
      expect((await t.approve(id)).body.code).toBe('OFFICE_APPROVAL_REQUEST_STALE');
      expect(await ownersOf(ledgerId)).toHaveLength(1);
    });
  });

  describe('S9 (22) — kaynağı doğrulanamayan satır elle sahiplendirilmez', () => {
    const statementCode = async (clientId: string) => (await t.http.post(t.w.adminId, `/client-statements/case/${t.w.caseId}`, {
      periodStart: new Date(Date.now() - 30 * 86_400_000).toISOString(), periodEnd: new Date(Date.now() + 86_400_000).toISOString(), clientId,
    })).body.code;

    it('kayıt numarası dolu ama kaydı bulunamayan satır atanamaz; liste, önizleme ve talep aynı nedeni verir, avans açılmaz', async () => {
      await t.addB();
      const ledgerId = await t.legacy(300, null, { sourceId: 'silinmis-odeme' });
      const before = await t.snapshot();
      expect(await listed(ledgerId)).toMatchObject({ state: 'UNDETERMINED', assignable: false, assignRefusal: expect.stringContaining('doğrulanamayan hareket') });
      for (const res of [
        await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ledger/${ledgerId}/owner/preview?clientId=${t.b}`), await t.requestOwner(ledgerId, t.b),
      ]) expect([res.status, res.body.code]).toEqual([409, 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE']);
      expect([await requests(), await t.snapshot(), (await t.shownAdvances())[t.b]]).toEqual([[], before, '0.00']);
      // Çözümü "Müvekkili belirle" olmayan satır için o yol önerilmez.
      const note = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body.clients.find((client: Row) => client.id === t.b).availableAdvanceNote;
      expect(note).toContain('kaynağı doğrulanamayan');
      expect(note).not.toContain('Müvekkili belirle');
    });

    it("A'nın ödemesini gösteren satır B'ye atanamaz; ödemeyi ikinci kez sayan satır A'ya da atanamaz", async () => {
      await t.addB();
      const paymentId = await t.payA(1000);
      const twice = await t.legacy(1000, null, { sourceId: paymentId });
      expect(await listed(twice)).toMatchObject({ assignable: false });
      for (const clientId of [t.a, t.b]) expect((await t.requestOwner(twice, clientId)).body.code).toBe('BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE');
      expect((await t.shownAdvances())[t.b]).toBe('0.00');
    });

    it('gösterdiği kayıt sağlam ama sahibi yanlış yazılmış satır yalnız kaydın müvekkiline düzeltilir ve ekstre açılır', async () => {
      await t.addB();
      const paymentId = await t.payA(1000);
      const { id: ledgerId } = await t.db.balanceLedger.findFirstOrThrow({ where: { tenantId: t.w.tenantId, sourceId: paymentId } });
      await t.db.balanceLedger.update({ where: { id: ledgerId }, data: { source: 'manual' } });
      await t.db.balanceLedgerOwner.create({ data: { tenantId: t.w.tenantId, balanceLedgerId: ledgerId, clientId: t.b, basis: 'SELECTED', createdById: t.w.adminId } });
      const supersedesId = (await ownersOf(ledgerId))[0].id;
      expect(await statementCode(t.a)).toBe('CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED');
      const third = (await t.addClient('Ucuncualacakli')).id;
      expect((await t.requestOwner(ledgerId, third, { supersedesId })).body).toMatchObject({ code: 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE', message: expect.stringContaining('başka bir müvekkile ait') });
      expect(await listed(ledgerId)).toMatchObject({ state: 'RECORDED', assignable: true });
      expect((await t.assign(ledgerId, t.a, supersedesId)).status).toBe(201);
      expect([await statementCode(t.a), await statementCode(t.b)]).toEqual([undefined, undefined]);
    });

    it('talepten sonra kaynağı doğrulanamaz hâle gelen satır onayda yazılmaz', async () => {
      await t.addB();
      const ledgerId = await t.legacy(300);
      const id = await open(ledgerId, t.b);
      await t.db.balanceLedger.update({ where: { id: ledgerId }, data: { sourceId: 'silinmis-odeme' } });
      expect((await t.approve(id)).body.code).toBe('BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE');
      expect(await ownersOf(ledgerId)).toEqual([]);
    });
  });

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
      expect(alone.body.message).toContain('İkinci mali yetkili henüz belirlenmedi') /* owner kararı 27.12.2026, soru 51-B */;
      const id = alone.body.officeApprovalRequestId;
      expect(await open(ledgerId, t.b, { documentRef })).toBe(id);
      const partner = await t.secondPartner();
      expect((await t.http.post(partner, `/office-approvals/${id}/approve-with-changes`, { replacementSavedIntent: { clientId: t.a } })).body.code).toBe('OFFICE_APPROVAL_CHANGES_NOT_SUPPORTED');
      expect((await t.http.post(partner, `/office-approvals/${id}/reject`, { note: 'Belge yetersiz' })).status).toBe(201);
      expect([(await ownersOf(ledgerId)).length, (await requests()).map((r) => r.status)]).toEqual([0, ['REJECTED']]);
    });

    it.each(['başka atama yazıldı', 'evrak silindi', 'talep edenin yetkisi kalktı', 'talep edenin dosya erişimi kalktı', 'talep edenin masraf erişimi kalktı', 'müvekkil dosyadan çıkarıldı'] as const)('talepten sonra %s: onay sahip yazmaz, talep bekler', async (change) => {
      const ledgerId = await t.legacy(500);
      await t.addB();
      const documentRef = await t.evidence();
      const id = await open(ledgerId, t.b, { documentRef });
      if (change === 'başka atama yazıldı') expect((await t.assign(ledgerId, t.a)).status).toBe(201);
      if (change === 'evrak silindi') await t.db.caseDocument.delete({ where: { id: documentRef } });
      if (change === 'talep edenin yetkisi kalktı') await t.db.lawyer.updateMany({ where: { userId: t.w.adminId }, data: { lawyerRank: 'LAWYER' } });
      if (change === 'talep edenin dosya erişimi kalktı') {
        await t.db.caseLawyer.deleteMany({ where: { caseId: t.w.caseId } });
        await t.grantView(await t.secondPartner(), CASE_VIEW_ALL_KEY);
        process.env[CASE_VIEW_SCOPE_FLAG] = 'true';
      }
      if (change === 'talep edenin masraf erişimi kalktı') {
        const partner = await t.secondPartner();
        await t.grantView(partner, EXPENSE_VIEW_ALL_KEY);
        await t.db.caseLawyer.deleteMany({ where: { caseId: t.w.caseId } });
        await t.db.expenseRequest.updateMany({ where: { tenantId: t.w.tenantId }, data: { createdById: partner, approvedById: null } });
        process.env[EXPENSE_VIEW_SCOPE_FLAG] = 'true';
        expect((await t.requestOwner(ledgerId, t.a)).body.code).toBe('EXPENSE_VIEW_SCOPE_CASE_BALANCE'); // yeni talep de açamaz
      }
      if (change === 'müvekkil dosyadan çıkarıldı') await t.db.caseClient.delete({ where: { id: t.linkB } });
      const before = await t.snapshot();
      const res = await t.approve(id);
      delete process.env[CASE_VIEW_SCOPE_FLAG];
      delete process.env[EXPENSE_VIEW_SCOPE_FLAG];
      expect(res.status).toBeGreaterThanOrEqual(400);
      if (change.startsWith('talep edenin')) {
        expect([res.status, res.body.code]).toEqual([409, 'OFFICE_APPROVAL_REQUESTER_NOT_AUTHORIZED']);
        expect(res.body.message).toMatch(/^Talep edenin .*talebi reddedin/i);
      }
      expect(await t.snapshot()).toEqual(before);
      expect((await requests())[0]).toMatchObject({ status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN' });
      // Önerilen çözüm gerçekten açıktır: onaycı talebi reddedebilir.
      if (change === 'talep edenin yetkisi kalktı') expect((await t.http.post(await t.secondPartner(), `/office-approvals/${id}/reject`, { note: 'Yetki kalktı' })).status).toBe(201);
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
