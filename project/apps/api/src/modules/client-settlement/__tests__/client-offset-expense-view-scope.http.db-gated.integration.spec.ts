// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, expectHiddenResponse, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import {
  appointWorldFinanceAuthority, cleanupRemainingWorld, createRemainingWorld, createWorldUser, D, grantWorldFinance, offsetDto, RemainingWorld, remainingFootprint,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { ClientSettlementModule } from '../client-settlement.module';

/**
 * K-EK-22 "ödemeyle aynı kural" — mahsup yolunda MASRAF görünüm kapsamı (OFFICE_EXPENSE_VIEW_SCOPE_ENABLED).
 *
 * Gerçek HTTP (ExpenseRequest + ClientSettlement modülleri) + tek kullanımlık PostgreSQL. Bütün aktörler yönetici ortaktır ve
 * bütün dosyaları görür (`office.cases.view_all`); aralarındaki tek fark masraf kapsamıdır. Masraf bayrağı açıkken:
 *  - ödemede ve iptalde 404 alınan masraf mahsupta da yoktur: önizleme / uygulama var olmayan masrafla, ayrıntı / iptal var
 *    olmayan mahsupla AYNI yanıtı alır; onay ya da ödeme durumu öğrenilemez, hiçbir satır yazılmaz,
 *  - uygunluğun iki listesi, mahsup listesi ve dağıtım önerisinin masraf adayları görünmeyen masrafı taşımaz,
 *  - tahsilattan iade önerisi görünmeyen masrafı hedefleyemez (olmayan masrafla aynı yanıt; onay talebi açılmaz),
 *  - kapsam içi aktörde (büro geneli izin, dosya bağı, oluşturan, onaylayan) bugünkü davranış sürer.
 * Bayrak kapalıyken masraf kapsamı aranmaz. Bütün kayıtlar sentetiktir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Client offset expense view scope requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

describeDb('K-EK-22 — mahsup yolunda masraf görünüm kapsamı (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const caseFlag = scopeFlag();
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const actors = {} as Record<'none' | 'denied' | 'granted' | 'linked' | 'approver' | 'creator', string>;
  const http = scopeHttp(() => app);
  const MISSING = 'var-olmayan-kayit';
  const OFFSET_NOT_FOUND = { statusCode: 404, message: 'Mahsup kaydı bulunamadı', error: 'Not Found' };

  const grant = (subjectUserId: string, permissionKey: string, effect: 'ALLOW' | 'DENY') =>
    db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId, permissionKey, effect, scope: 'GLOBAL' } });
  /** Yönetici ortak; bütün dosyaları görür. Masraf izni yalnız verilen satırlardır. */
  const mkPartner = async (key: string, expense: Array<'ALLOW' | 'DENY'> = []) => {
    const userId = await createWorldUser(db, w, key);
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, userId, name: 'Synthetic', surname: key, lawyerRank: 'PARTNER' } });
    await grant(userId, CASE_VIEW_ALL_KEY, 'ALLOW');
    for (const effect of expense) await grant(userId, EXPENSE_VIEW_ALL_KEY, effect);
    return { userId, lawyerId: lawyer.id };
  };
  const flagsOn = () => {
    caseFlag.on();
    expenseFlag.on();
  };
  const flagsOff = () => {
    caseFlag.off();
    expenseFlag.off();
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ExpenseRequestModule, ClientSettlementModule]);
  });
  afterAll(async () => {
    caseFlag.restore();
    expenseFlag.restore();
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    flagsOff();
    w = await createRemainingWorld(db);
    actors.creator = w.adminId; // talebi oluşturan
    await grant(w.adminId, CASE_VIEW_ALL_KEY, 'ALLOW');
    actors.none = (await mkPartner('none')).userId;
    actors.denied = (await mkPartner('denied', ['ALLOW', 'DENY'])).userId; // DENY baskındır
    actors.granted = (await mkPartner('granted', ['ALLOW'])).userId;
    const linked = await mkPartner('linked');
    actors.linked = linked.userId;
    await db.caseLawyer.create({ data: { caseId: w.caseId, lawyerId: linked.lawyerId } });
    actors.approver = (await mkPartner('approver')).userId;
    await db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { approvedById: actors.approver } });
    // Soru 17-B: müvekkilin mali izni hepsinde vardır; ölçülen fark masraf görünüm kapsamıdır.
    await grantWorldFinance(db, w, ...Object.values(actors));
  });
  afterEach(async () => {
    flagsOff();
    await db.caseLawyer.deleteMany({ where: { case: { tenantId: w.tenantId } } });
    await cleanupRemainingWorld(db, w);
    expect(await db.tenant.count({ where: { id: { in: [w.tenantId, w.foreignTenantId] } } })).toBe(0); // sentetik büro geride kalmadı
  });

  const legs = (amount: number, over: Record<string, unknown> = {}) => {
    const { idempotencyKey: _anahtar, ...rest } = offsetDto(w, amount, 'onizleme');
    return { ...rest, ...over };
  };
  const preview = (actor: string, over: Record<string, unknown> = {}) => http.post(actor, '/client-offsets/preview', legs(100, over));
  const apply = (actor: string, key: string, over: Record<string, unknown> = {}) => http.post(actor, '/client-offsets', { ...offsetDto(w, 100, key), ...over });
  const detail = (actor: string, offsetId: string) => http.get(actor, `/client-offsets/${offsetId}/detail`);
  const reverse = (actor: string, offsetId: string, key: string) =>
    http.post(actor, `/client-offsets/${offsetId}/reverse`, { reason: 'Sentetik mahsup iptali', idempotencyKey: `${key}-${w.suffix}` });
  const eligibility = (actor: string) => http.get(actor, `/client-offsets/client/${w.clientId}/eligibility`);
  const list = (actor: string) => http.get(actor, `/client-offsets/client/${w.clientId}`);
  const ids = (rows: Array<{ expenseRequestId: string }> | undefined) => (rows ?? []).map((r) => r.expenseRequestId).sort();
  /** Büronun bütün mali izleri + denetim kaydı sayısı (ret "iz bırakmaz" ölçümü). */
  const trace = async () => ({ ...(await remainingFootprint(db, w)), auditLog: await db.auditLog.count({ where: { tenantId: w.tenantId } }) });
  const setRequest = (data: Record<string, unknown>) => db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: data as never });
  const addRequest = async (createdById: string, expenseApprovalStatus: 'APPROVED' | 'PENDING_APPROVAL' | 'REJECTED') =>
    (
      await db.expenseRequest.create({
        data: {
          tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById, totalAmount: D(250), paidTotal: D(0), currency: 'TRY',
          status: 'SENT', expenseApprovalStatus,
        } as never,
      })
    ).id;
  /** Dağıtım bekleyen tahsilat (öneri üretecinin girdisi). */
  const heldDisposition = async () => {
    const collectionId = (
      await db.collection.create({
        data: {
          tenantId: w.tenantId, caseId: w.caseId, idempotencyKey: `kapsam-${randomUUID()}`, amount: D(300), currency: 'TRY', type: 'TAHSILAT',
          channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: w.adminId,
        } as never,
      })
    ).id;
    return (
      await db.collectionDisposition.create({
        data: {
          tenantId: w.tenantId, caseId: w.caseId, collectionId, caseClientId: w.caseClientId, beneficiaryScope: 'SINGLE_CASE_CLIENT',
          status: 'HELD_PENDING_DISTRIBUTION', totalAmount: D(300), currency: 'TRY', createdById: w.adminId,
        } as never,
      })
    ).id;
  };

  /** Tahsilattan büro masraf iadesi önerisi ("Firma Masraf Mahsubu" satırı). */
  const recommend = (actor: string, dispositionId: string, expenseRequestId: string) =>
    http.post(actor, `/collection-dispositions/${dispositionId}/recommend`, { lines: [{ type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: '300', expenseRequestId }] });
  const dispositionState = async (dispositionId: string) => {
    const row = await db.collectionDisposition.findUniqueOrThrow({ where: { id: dispositionId }, include: { lines: true } });
    return { status: row.status, targets: row.lines.map((l) => l.expenseRequestId), approvals: await db.officeApprovalRequest.count({ where: { tenantId: w.tenantId } }) };
  };

  const HIDDEN: Array<[string, 'none' | 'denied']> = [
    ['masraf izni ve bağı yok', 'none'],
    ['büro geneli masraf izni DENY ile kapatılmış', 'denied'],
  ];
  const VISIBLE: Array<[string, 'granted' | 'linked' | 'creator' | 'approver']> = [
    ['büro geneli masraf izni', 'granted'],
    ['dosyaya bağlı avukat', 'linked'],
    ['talebi oluşturan', 'creator'],
    ['talebi onaylayan', 'approver'],
  ];

  describe('kapsam dışı', () => {
    it.each(HIDDEN)('%s: ödemede ve iptalde 404 alınan masraf mahsupta da yoktur; önizleme, uygulama, ayrıntı ve iptal var olmayan kaydın yanıtını verir, satır yazılmaz', async (_label, key) => {
      const actor = actors[key];
      const recorded = await apply(w.adminId, 'mevcut'); // bayrak kapalıyken kaydedilmiş mahsup (ayrıntı ve iptalin girdisi)
      expect(recorded.status).toBe(201);
      flagsOn();

      // Ölçüt: aynı masrafın ödeme tarafındaki yanıtları.
      const payment = { idempotencyKey: `odeme-${w.suffix}`, amount: 100, paymentDate: '2026-01-05T10:00:00.000Z', method: 'BANK_TRANSFER' };
      for (const res of [
        await http.get(actor, `/expense-requests/${w.expenseRequestId}`),
        await http.post(actor, `/expense-requests/${w.expenseRequestId}/payment`, payment),
        await http.post(actor, `/expense-requests/${w.expenseRequestId}/cancel`, { reason: 'Sentetik iptal gerekçesi' }),
      ]) expect([res.status, res.body.message]).toEqual([404, 'Masraf talebi bulunamadı']);

      const probe = async (expenseRequestId: string, offsetId: string, label: string) => {
        const answers = [await preview(actor, { expenseRequestId }), await apply(actor, label, { expenseRequestId }), await detail(actor, offsetId), await reverse(actor, offsetId, `${label}-iptal`)];
        return answers.map((r) => [r.status, r.body]);
      };
      // Onaylı, reddedilmiş ve avukatın karşıladığı talep de ayırt edilemez (durum kodu / iletisi sızmaz).
      for (const state of [{ expenseApprovalStatus: 'APPROVED' }, { expenseApprovalStatus: 'REJECTED' }, { status: 'LAWYER_PAID' }]) {
        await setRequest(state);
        const before = await trace();
        const missing = await probe(MISSING, MISSING, 'yok');
        expect(await probe(w.expenseRequestId, recorded.body.offsetId, 'gizli')).toEqual(missing);
        expect(missing.map(([status]) => status)).toEqual([400, 400, 404, 404]);
        expect(await trace()).toEqual(before);
      }
    });

    it.each(HIDDEN)('%s: uygunluğun iki listesi, mahsup listesi ve dağıtım önerisi adayları yalnız görünen masrafı taşır', async (_label, key) => {
      const actor = actors[key];
      const hiddenRejected = await addRequest(w.adminId, 'REJECTED');
      const own = await addRequest(actor, 'APPROVED');
      const ownPending = await addRequest(actor, 'PENDING_APPROVAL');
      expect((await apply(w.adminId, 'gizli-kayit')).status).toBe(201);
      const visibleOffset = await apply(w.adminId, 'gorunen-kayit', { expenseRequestId: own });
      expect(visibleOffset.status).toBe(201);
      const dispositionId = await heldDisposition();
      flagsOn();

      const answers = [
        await eligibility(actor),
        await list(actor),
        await http.post(actor, `/collection-dispositions/${dispositionId}/distribution-recommendation`, {}),
      ];
      expect(answers.map((r) => r.status)).toEqual([200, 200, 201]);
      const [elig, rows, recommendation] = answers.map((r) => r.body);
      expect({
        secilebilir: ids(elig.eligibleExpenseRequests),
        mahsubaKapali: ids(elig.offsetBlockedExpenseRequests),
        mahsupListesi: (rows as Array<{ id: string }>).map((r) => r.id),
        oneriAdaylari: ids(recommendation.data.expenseModule.candidates),
      }).toEqual({ secilebilir: [own], mahsubaKapali: [ownPending], mahsupListesi: [visibleOffset.body.offsetId], oneriAdaylari: [own, ownPending].sort() });
      for (const leak of [w.expenseRequestId, hiddenRejected]) expect(JSON.stringify(answers.map((r) => r.body))).not.toContain(leak);
    });

    it.each(HIDDEN)('%s: tahsilattan iade önerisi görünmeyen masrafı hedefleyemez; var olmayan masrafın yanıtı döner, onay talebi açılmaz', async (_label, key) => {
      const dispositionId = await heldDisposition();
      flagsOn();
      for (const expenseApprovalStatus of ['APPROVED', 'REJECTED']) { // dağıtım kararı da öğrenilemez
        await setRequest({ expenseApprovalStatus });
        const before = await trace();
        const missing = await recommend(actors[key], dispositionId, MISSING);
        const hidden = await recommend(actors[key], dispositionId, w.expenseRequestId);
        expect([hidden.status, hidden.body]).toEqual([missing.status, missing.body]);
        expect([missing.status, missing.body.code]).toEqual([400, 'EXPENSE_REIMBURSEMENT_NOT_FOUND']);
        expect(await dispositionState(dispositionId)).toEqual({ status: 'HELD_PENDING_DISTRIBUTION', targets: [], approvals: 0 });
        expect(await trace()).toEqual(before);
      }
    });

    it('Y-81: kesinleştirme kalanı aşan iadeyi reddederken masrafı göremeyene kalan tutarı yazmaz; görene yazar, ret ve kayıt aynıdır', async () => {
      // Onay kararı iki tarafın da kimliği kanıtlı kişi olmasını ister (B03-b); numaralar üretilmiştir.
      await db.lawyer.update({ where: { userId: w.adminId }, data: { tckn: '10000000146' } });
      await db.lawyer.update({ where: { userId: actors.approver }, data: { tckn: '20000000046' } });
      await appointWorldFinanceAuthority(db, w, actors.approver); // soru 51-B: onaylayan ikinci mali yetkilidir
      const dispositionId = await heldDisposition();
      expect((await recommend(w.adminId, dispositionId, w.expenseRequestId)).status).toBe(201);
      expect((await http.post(actors.approver, `/collection-dispositions/${dispositionId}/approve`, {})).status).toBe(201);
      const { totalAmount } = await db.expenseRequest.findUniqueOrThrow({ where: { id: w.expenseRequestId } });
      await setRequest({ paidTotal: totalAmount.minus('123.45') }); // öneriden sonra ödendi: kalan 123,45
      const post = (actor: string) => http.post(actor, `/collection-dispositions/${dispositionId}/post`, {});
      flagsOn();
      const before = await trace();
      for (const [key, seen] of [['none', false], ['denied', false], ['granted', true], ['linked', true]] as const) {
        const res = await post(actors[key]);
        expect([key, res.status, res.body.code]).toEqual([key, 400, 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING']);
        expect([key, JSON.stringify(res.body).includes('123.45')]).toEqual([key, seen]);
      }
      expenseFlag.off();
      expect((await post(actors.none)).body.message).toContain('(123.45)'); // bayrak kapalı: bugünkü ileti
      expect(await trace()).toEqual(before);
      expect((await dispositionState(dispositionId)).status).toBe('DISTRIBUTION_APPROVED');
    });

    it('kapsam tekrar yanıtından önce aranır (ödemedeki sıra): izni kaldırılan aktörün aynı anahtarlı isteği de var olmayan kaydın yanıtını alır', async () => {
      flagsOn();
      const first = await apply(actors.granted, 'tekrar');
      expect([first.status, first.body.created]).toEqual([201, true]);
      const undone = await reverse(actors.granted, first.body.offsetId, 'tekrar-iptal');
      expect([undone.status, undone.body.created]).toEqual([201, true]);
      expect((await apply(actors.granted, 'tekrar')).body).toEqual({ created: false, offsetId: first.body.offsetId, idempotentReplay: true });

      await db.permissionGrant.deleteMany({ where: { tenantId: w.tenantId, subjectUserId: actors.granted, permissionKey: EXPENSE_VIEW_ALL_KEY } });
      const before = await trace();
      const missing = await apply(actors.granted, 'tekrar', { expenseRequestId: MISSING });
      const replay = await apply(actors.granted, 'tekrar');
      expect([replay.status, replay.body]).toEqual([missing.status, missing.body]);
      expect(missing.status).toBe(400);
      expectHiddenResponse(await reverse(actors.granted, first.body.offsetId, 'tekrar-iptal'), OFFSET_NOT_FOUND, [undone.body.offsetId]);
      expect(await trace()).toEqual(before);
    });

    it('masraf bayrağı dosya bayrağından bağımsızdır: yalnız masraf bayrağı açıkken de kapsam aranır', async () => {
      expenseFlag.on();
      const missing = await preview(actors.none, { expenseRequestId: MISSING });
      const hidden = await preview(actors.none);
      expect([hidden.status, hidden.body]).toEqual([missing.status, missing.body]);
      expect(ids((await eligibility(actors.none)).body.eligibleExpenseRequests)).toEqual([]);
    });
  });

  it.each(VISIBLE)('kapsam içi (%s): uygunluk, önizleme, uygulama, ayrıntı, liste ve iptal bugünkü gibi tamamlanır', async (_label, key) => {
    const actor = actors[key];
    flagsOn();
    expect((await http.get(actor, `/expense-requests/${w.expenseRequestId}`)).status).toBe(200); // ölçüt: masraf tarafında da görünür
    expect(ids((await eligibility(actor)).body.eligibleExpenseRequests)).toEqual([w.expenseRequestId]);
    expect((await preview(actor)).status).toBe(201);
    const applied = await apply(actor, 'gorunen');
    expect([applied.status, applied.body.created]).toEqual([201, true]);
    const shown = await detail(actor, applied.body.offsetId);
    expect([shown.status, shown.body.sourceSummary?.expense?.expenseRequestId]).toEqual([200, w.expenseRequestId]);
    expect(((await list(actor)).body as Array<{ id: string }>).map((r) => r.id)).toEqual([applied.body.offsetId]);
    const undone = await reverse(actor, applied.body.offsetId, 'gorunen-iptal');
    expect([undone.status, undone.body.created]).toEqual([201, true]);
    expect((await trace()).offsets.sort()).toEqual(['APPLY:100.00', 'REVERSAL:100.00']);
  });

  it.each(VISIBLE)('kapsam içi (%s): tahsilattan iade önerisi bugünkü gibi kaydedilir', async (_label, key) => {
    const dispositionId = await heldDisposition();
    flagsOn();
    expect((await recommend(actors[key], dispositionId, w.expenseRequestId)).status).toBe(201);
    expect(await dispositionState(dispositionId)).toEqual({ status: 'DISTRIBUTION_RECOMMENDED', targets: [w.expenseRequestId], approvals: 1 });
  });

  it('masraf bayrağı kapalı: masraf kapsamı aranmaz; izni ve bağı olmayan yönetici ortağın işlemi bugünkü gibi tamamlanır', async () => {
    caseFlag.on();
    const actor = actors.none;
    expect(ids((await eligibility(actor)).body.eligibleExpenseRequests)).toEqual([w.expenseRequestId]);
    expect((await preview(actor)).status).toBe(201);
    const applied = await apply(actor, 'kapali');
    expect([applied.status, applied.body.created]).toEqual([201, true]);
    expect((await detail(actor, applied.body.offsetId)).status).toBe(200);
    expect(((await list(actor)).body as unknown[]).length).toBe(1);
    expect((await reverse(actor, applied.body.offsetId, 'kapali-iptal')).status).toBe(201);
    expect((await recommend(actor, await heldDisposition(), w.expenseRequestId)).status).toBe(201);
  });
});
