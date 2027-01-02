import { INestApplication } from '@nestjs/common';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalService } from '../office-approval.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R03 / B03-b (owner kararı B: "Karar okumaya hizalanır") — kimliği kanıtsız talep edenin talebi karara KAPALIDIR.
 *
 * Kabul ölçütü: "Kimliği kanıtsız talep eden + farklı hesaptaki onaycı için ekran bilgisi ile onay çağrısının sonucu aynı;
 * aynı hesapta iki yüzeyde de ret." Ekran bilgisi = GET /office-approvals/:id `canDecide`; çağrı = POST …/approve.
 * Kanıt = aynı büronun kartında TAM BİR geçerli TCKN (okumanın öteden beri kullandığı kural).
 *
 * Gerçek HTTP + PostgreSQL. Kimlik numaraları sentetiktir (gerçek kişi değildir).
 */
const dbUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !dbUrl) throw new Error('B03-b eşlik testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = dbUrl ? describe : describe.skip;

const A = '10000000146';
const B = '20000000046';
const C = '30000000014';

type CardOptions = { rank?: LawyerRank; role?: 'USER' | 'VIEWER'; cardActive?: boolean; cardTenantId?: string; staffTckn?: string | null; delegate?: boolean };

describeDb('B03-b — ekran bilgisi ile karar çağrısı aynı sonucu verir (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const tenants: string[] = [];
  const http = scopeHttp(() => app);
  const detail = (actor: string, id: string) => http.get(actor, '/office-approvals/' + id);
  const DECISIONS: Array<[string, Record<string, unknown>]> = [
    ['approve', {}],
    ['reject', { note: 'Eksik belge' }],
    ['request-revision', { note: 'Düzeltin' }],
    ['approve-with-changes', { replacementSavedIntent: { status: 'BATAK' } }],
  ];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [OfficeApprovalModule]);
    approvals = app.get(OfficeApprovalService);
  });

  afterAll(async () => {
    await app?.close();
    const where = { tenantId: { in: tenants } };
    await db.permissionGrant.deleteMany({ where });
    await db.officeApprovalRequest.deleteMany({ where });
    await db.auditLog.deleteMany({ where });
    await db.expenseRequest.deleteMany({ where });
    await db.collectionDisposition.deleteMany({ where });
    await db.collection.deleteMany({ where });
    await db.caseClient.deleteMany({ where: { case: where } });
    await db.case.deleteMany({ where });
    await db.client.deleteMany({ where });
    await db.lawyer.deleteMany({ where });
    await db.staffMember.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.office.deleteMany({ where });
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.$disconnect();
  });

  async function office() {
    const tenantId = 'test-b03b-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const { id: officeId } = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const { id: caseId } = await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION' } });
    const user = async (role: 'USER' | 'VIEWER' = 'USER') => (await db.user.create({
      data: { tenantId, name: 'Test', surname: 'B03b', email: randomUUID() + '@example.test', role },
    })).id;
    const staffCard = (userId: string, tckn: string | null) => db.staffMember.create({
      data: { tenantId, userId, firstName: 'Test', lastName: 'B03b', staffType: 'SEKRETER', tckn },
    });
    /** Avukat kartlı hesap; `staffTckn` verilirse aynı hesaba personel kartı da bağlanır. */
    const lawyer = async (tckn: string | null, options: CardOptions = {}) => {
      const id = await user(options.role);
      const ownOffice = !options.cardTenantId;
      await db.lawyer.create({
        data: {
          tenantId: options.cardTenantId ?? tenantId, ...(ownOffice ? { officeId } : {}), userId: id, name: 'Test', surname: 'B03b',
          lawyerRank: options.rank ?? 'PARTNER', tckn, isActive: options.cardActive !== false, canApproveOfficeActions: options.delegate === true,
        },
      });
      if (options.staffTckn !== undefined) await staffCard(id, options.staffTckn);
      return id;
    };
    const staff = async (tckn: string | null) => { const id = await user(); await staffCard(id, tckn); return id; };
    const { id: clientId } = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik' } });
    const { id: caseClientId } = await db.caseClient.create({ data: { caseId, clientId } });
    /** Soru 17-B: ekranı ya da kararı ölçülen kişi bu müvekkilde mali izinlidir; ret kimlikten / yetkiden gelir. */
    const see = async (...userIds: string[]) => { for (const userId of userIds) await grantClientFinance(db, tenantId, userId, clientId); };
    /** Soru 51-B: onaylayan ikinci mali yetkilidir; mali yetki sahibi onaycı sayılmayan ayrı bir kanıtlı kişidir. */
    const authorize = async (approver: string) => {
      const manager = await lawyer(C, { rank: 'LAWYER' });
      await appointFinanceManager(db, tenantId, manager);
      await appointSecondFinanceApprover(db, tenantId, approver);
    };
    /** Mali hedef türlerinin gerçek satırları: hedefi bulunamayan mali talep herkese kapalıdır. */
    const target = async (targetType: string) => {
      if (!targetType.startsWith('COLLECTION')) return caseId;
      const collection = await db.collection.create({ data: { tenantId, caseId, amount: 1000, currency: 'TRY', type: 'TAHSILAT', date: new Date('2026-03-01T09:30:00Z'), status: 'CONFIRMED', idempotencyKey: randomUUID() } });
      if (targetType === 'COLLECTION') return collection.id;
      return (await db.collectionDisposition.create({ data: {
        tenantId, caseId, collectionId: collection.id, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId, status: 'DISTRIBUTION_RECOMMENDED', totalAmount: 1000, currency: 'TRY',
      } })).id;
    };
    const expense = async (createdById: string) => (await db.expenseRequest.create({
      data: { tenantId, createdById, caseId, clientId, totalAmount: 1 },
    })).id;
    const open = (requesterUserId: string, over: Record<string, unknown> = {}) => approvals.createPendingRequest({
      tenantId, requesterUserId, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: caseId,
      savedIntent: { status: 'HITAM', caseId }, idempotencyKey: randomUUID(), ...over,
    });
    return { tenantId, user, lawyer, staff, expense, open, see, authorize, target };
  }

  /** Talep satırı + büronun bütün denetim satırları: ret hiçbirini değiştirmez. */
  const state = async (tenantId: string, id: string) => ({
    row: await db.officeApprovalRequest.findUniqueOrThrow({ where: { id } }),
    audits: await db.auditLog.count({ where: { tenantId } }),
  });

  /** Ekran bilgisi: talep görünmüyorsa (404) karar da sunulmaz. */
  const screen = async (actor: string, id: string) => {
    const response = await detail(actor, id);
    return response.status === 200 && response.body.data.canDecide === true;
  };

  const GENERIC_KINDS: Array<[string, Record<string, unknown>]> = [
    ['dosya durumu', {}],
    ['mali dosya kapanışı', { actionCode: 'FINANCIAL_CASE_CLOSE', targetType: 'LegalCase' }],
    ['tahsilat iptali', { actionCode: 'COLLECTION_VOID', targetType: 'COLLECTION' }],
    ['yüksek etkili alacak değişikliği', { actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE', targetType: 'CLAIM_ITEM_CASE' }],
    ['tahsilat dağıtımı', { actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION' }],
    ['müvekkile ödeme', { actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST' }],
  ];

  it.each(GENERIC_KINDS)('%s: kimliği kanıtsız talep eden + farklı hesaptaki onaycı → ekran karar sunmaz, dört karar çağrısı da 403; hiçbir satır yazılmaz', async (_label, kind) => {
    const { tenantId, user, lawyer, open, see, authorize, target } = await office();
    const approver = await lawyer(B);
    const requester = await user();
    await see(approver, requester);
    await authorize(approver);
    const request = await open(requester, { ...kind, targetRef: await target(String(kind.targetType ?? '')) });
    const before = await state(tenantId, request.id);

    const shown = await detail(approver, request.id);
    expect(shown.status).toBe(200);
    expect(shown.body.data).toMatchObject({ canDecide: false, independentApproverCount: null, blockedReason: 'REQUESTER_IDENTITY_UNPROVEN' });
    for (const [path, body] of DECISIONS) {
      const response = await http.post(approver, `/office-approvals/${request.id}/${path}`, body);
      expect([path, response.status, response.body.code, response.body.unproven]).toEqual([path, 403, 'APPROVAL_IDENTITY_UNPROVEN', ['REQUESTER']]);
      expect(response.body.message).toContain('talep edenin');
      expect(response.body.message).toContain('kart bağlayın');
    }
    expect(await state(tenantId, request.id)).toEqual(before);
  });

  it.each([
    ['kart yok', (o: Awaited<ReturnType<typeof office>>) => o.user()],
    ['avukat kartında TCKN yok', (o: Awaited<ReturnType<typeof office>>) => o.lawyer(null, { rank: 'LAWYER' })],
    ['avukat kartında geçersiz TCKN', (o: Awaited<ReturnType<typeof office>>) => o.lawyer('12345678901', { rank: 'LAWYER' })],
    ['personel kartında TCKN yok', (o: Awaited<ReturnType<typeof office>>) => o.staff(null)],
    ['iki kartında farklı TCKN', (o: Awaited<ReturnType<typeof office>>) => o.lawyer(A, { rank: 'LAWYER', staffTckn: C })],
  ])('talep edenin kimliği kanıtsız (%s) → ekran ve karar aynı: ikisi de kapalı', async (_label, make) => {
    const world = await office();
    const approver = await world.lawyer(B);
    const request = await world.open(await make(world));
    expect(await screen(approver, request.id)).toBe(false);
    const response = await http.post(approver, `/office-approvals/${request.id}/approve`);
    expect([response.status, response.body.code]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN']);
    expect((await state(world.tenantId, request.id)).row.status).toBe('PENDING_APPROVAL');
  });

  it('karşı örnek — aynı hesap: kanıtsız ortak kendi talebini ne ekranda ne çağrıda karara bağlar (genel talep ve müvekkile ödeme)', async () => {
    const { tenantId, lawyer, open, see } = await office();
    const partner = await lawyer(null);
    await see(partner);
    const generic = await open(partner);
    const payout = await open(partner, { actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST' });
    for (const [request, status, code] of [[generic, 400, 'SELF_APPROVAL_FORBIDDEN'], [payout, 400, 'SELF_APPROVAL_FORBIDDEN']] as const) {
      const before = await state(tenantId, request.id);
      expect(await screen(partner, request.id)).toBe(false);
      const response = await http.post(partner, `/office-approvals/${request.id}/approve`);
      expect([response.status, response.body.code]).toEqual([status, code]);
      expect(await state(tenantId, request.id)).toEqual(before);
    }
  });

  it('kart bağlanınca AYNI talep kendiliğinden karara açılır: ekran karar sunar, onay 201 döner', async () => {
    const { user, lawyer, open, tenantId } = await office();
    const approver = await lawyer(B);
    const requester = await user();
    const request = await open(requester);
    expect(await screen(approver, request.id)).toBe(false);
    expect((await http.post(approver, `/office-approvals/${request.id}/approve`)).status).toBe(403);

    await db.staffMember.create({ data: { tenantId, userId: requester, firstName: 'Test', lastName: 'B03b', staffType: 'SEKRETER', tckn: A } });
    expect(await screen(approver, request.id)).toBe(true);
    expect((await detail(approver, request.id)).body.data).not.toHaveProperty('blockedReason');
    const approved = await http.post(approver, `/office-approvals/${request.id}/approve`);
    expect(approved.status).toBe(201);
    expect(approved.body.data).toMatchObject({ id: request.id, status: 'APPROVED', approverUserId: approver });
  });

  it('askıda kalan talebin nedeni kutuda, "Taleplerim"de, ayrıntıda ve talebi açan yüzeye dönen sonuçta aynı kodla görünür', async () => {
    const { user, lawyer, open, expense, see, authorize } = await office();
    const approver = await lawyer(B);
    const requester = await user();
    const proven = await lawyer(A, { rank: 'LAWYER' });
    await see(approver, requester, proven);
    await authorize(approver);
    const send = { actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' };
    const cases: Array<[string, string, Awaited<ReturnType<typeof open>>]> = [
      ['REQUESTER_IDENTITY_UNPROVEN', requester, await open(requester)],
      ['EXPENSE_CREATOR_IDENTITY_UNPROVEN', proven, await open(proven, { ...send, targetRef: await expense(await user()) })],
      ['EXPENSE_NOT_FOUND', proven, await open(proven, { ...send, targetRef: 'yok-' + randomUUID() })],
    ];
    const inbox = (await http.get(approver, '/office-approvals/inbox')).body.data as Array<{ id: string }>;
    for (const [reason, owner, request] of cases) {
      expect(request).toMatchObject({ blockedReason: reason, independentApproverCount: null });
      const mine = (await http.get(owner, '/office-approvals/mine')).body.data as Array<{ id: string }>;
      const shown = await detail(approver, request.id);
      expect(mine.find((r) => r.id === request.id)).toMatchObject({ blockedReason: reason, independentApproverCount: null, canDecide: false });
      if (reason === 'EXPENSE_NOT_FOUND') {
        // Soru 17-B: müvekkili bulunamayan mali talep onaycıya kapalıdır; nedeni yalnız sahibi görür.
        expect([inbox.find((r) => r.id === request.id), shown.status]).toEqual([undefined, 404]);
        continue;
      }
      for (const row of [inbox.find((r) => r.id === request.id), shown.body.data]) {
        expect(row).toMatchObject({ blockedReason: reason, independentApproverCount: null, canDecide: false });
      }
    }
    // Karşı örnekler: karara açık talepte alan yoktur; kendi karar yolu olan türde (mali bildirim) bu kod yazılmaz.
    const ready = await open(proven);
    expect(ready).toMatchObject({ independentApproverCount: 1 });
    expect(ready).not.toHaveProperty('blockedReason');
    const disclosure = await open(requester, { actionCode: 'CLIENT_FINANCIAL_DISCLOSURE_APPROVE', targetType: 'CLIENT_FINANCIAL_DISCLOSURE_VERSION' });
    expect(disclosure).toMatchObject({ independentApproverCount: null });
    expect(disclosure).not.toHaveProperty('blockedReason');
  });

  it('karara kapalı talebi sahibi görmeye ve geri çekmeye devam eder; başka büro ile var olmayan talep aynı 404 yanıtını alır', async () => {
    const { user, lawyer, open, tenantId } = await office();
    await lawyer(B);
    const outside = await (await office()).lawyer(C);
    const requester = await user();
    const request = await open(requester);
    expect((await detail(requester, request.id)).body.data).toMatchObject({ canDecide: false, canCancel: true });

    const before = await state(tenantId, request.id);
    for (const [path, body] of DECISIONS) {
      const foreign = await http.post(outside, `/office-approvals/${request.id}/${path}`, body);
      const missing = await http.post(outside, `/office-approvals/yok-${randomUUID()}/${path}`, body);
      expect([path, foreign.status]).toEqual([path, 404]);
      const comparable = ({ statusCode, error, code, message }: Record<string, unknown>) => ({ statusCode, error, code, message });
      expect(comparable(foreign.body)).toEqual(comparable(missing.body));
    }
    expect(await state(tenantId, request.id)).toEqual(before);
    expect((await http.post(requester, `/office-approvals/${request.id}/cancel`)).status).toBe(201);
  });

  it('karar verenin kimliği kanıtsızsa ekran karar sunmaz, çağrı 403 [APPROVER]; kanıtlı ikinci onaycı aynı talebi onaylar', async () => {
    const { lawyer, open } = await office();
    const requester = await lawyer(A, { rank: 'LAWYER' });
    const unproven = await lawyer(null);
    const ambiguous = await lawyer(null, { delegate: true });
    await db.lawyer.update({ where: { userId: ambiguous }, data: { tckn: '12345678901' } });
    const proven = await lawyer(B);
    const request = await open(requester);
    for (const actor of [unproven, ambiguous]) {
      expect(await screen(actor, request.id)).toBe(false);
      const response = await http.post(actor, `/office-approvals/${request.id}/approve`);
      expect([response.status, response.body.code, response.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['APPROVER']]);
    }
    expect(await screen(proven, request.id)).toBe(true);
    expect((await http.post(proven, `/office-approvals/${request.id}/approve`)).status).toBe(201);
  });

  it('masrafı oluşturanın kimliği kanıtsızsa gönderim talebi iki yüzeyde de kapalıdır; sistem üretimi masrafta açıktır', async () => {
    const { tenantId, user, lawyer, expense, open, see, authorize } = await office();
    const requester = await lawyer(A, { rank: 'LAWYER' });
    const approver = await lawyer(B);
    await see(requester, approver);
    await authorize(approver);
    const send = { actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' };
    const blocked = await open(requester, { ...send, targetRef: await expense(await user()) });
    const before = await state(tenantId, blocked.id);
    expect(await screen(approver, blocked.id)).toBe(false);
    const response = await http.post(approver, `/office-approvals/${blocked.id}/approve`);
    expect([response.status, response.body.code, response.body.unproven]).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN', ['EXPENSE_CREATOR']]);
    expect(response.body.message).toContain('masrafı oluşturanın');
    expect(await state(tenantId, blocked.id)).toEqual(before);

    const system = await open(requester, { ...send, targetRef: await expense('system') });
    expect(await screen(approver, system.id)).toBe(true);
    expect((await http.post(approver, `/office-approvals/${system.id}/approve`)).status).toBe(201);
    // Hedef türü masraf değilse üretici bu yoldan okunmaz: iki yüzey de kapalı.
    const mistyped = await open(requester, { ...send, targetType: 'LegalCase', targetRef: await expense('system') });
    expect(await screen(approver, mistyped.id)).toBe(false);
    expect((await http.post(approver, `/office-approvals/${mistyped.id}/approve`)).status).toBe(404);
  });

  it('eşlik matrisi: her talep eden × karar veren çiftinde ekran bilgisi = onay çağrısının sonucu', async () => {
    const { tenantId, user, lawyer, staff, open, see, authorize } = await office();
    const foreignTenant = (await office()).tenantId;
    const requesters: Array<[string, string]> = [
      ['kanıtlı avukat', await lawyer(A, { rank: 'LAWYER' })],
      ['kanıtlı ortak', await lawyer(A)],
      ['kanıtlı personel', await staff(A)],
      ['kartsız', await user()],
      ['TCKN\'siz avukat', await lawyer(null, { rank: 'LAWYER' })],
      ['kartı başka büroda', await lawyer(A, { rank: 'LAWYER', cardTenantId: foreignTenant })],
      ['iki kartta farklı TCKN', await lawyer(A, { rank: 'LAWYER', staffTckn: C })],
    ];
    const actors: Array<[string, string]> = [
      ['kanıtlı ortak', await lawyer(B)],
      ['kanıtlı yönetici', await lawyer(B, { rank: 'MANAGER' })],
      ['kanıtlı yetkili avukat', await lawyer(B, { rank: 'LAWYER', delegate: true })],
      ['aynı kişinin ikinci hesabı', await lawyer(A)],
      ['TCKN\'siz ortak', await lawyer(null)],
      ['kartı pasif ortak', await lawyer(B, { cardActive: false })],
      ['kartı başka büroda ortak', await lawyer(B, { cardTenantId: foreignTenant })],
      ['personel kartı da olan ortak', await lawyer(B, { staffTckn: B })],
      ['izleyici ortak', await lawyer(B, { role: 'VIEWER' })],
      ['yetkisiz avukat', await lawyer(B, { rank: 'LAWYER' })],
    ];
    await see(...requesters.map(([, id]) => id), ...actors.map(([, id]) => id));
    await authorize(actors[0][1]);
    const kinds: Array<[string, Record<string, unknown>]> = [
      ['durum', {}],
      ['ödeme', { actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST' }],
    ];
    const rows: Array<[string, boolean, boolean]> = [];
    for (const [kind, over] of kinds) {
      for (const [requesterLabel, requester] of requesters) {
        for (const [actorLabel, actor] of actors) {
          // Soru 51-B: her aktör sırayla ikinci mali yetkili yapılır; sonuç yine kimlik, kart ve rütbeyle belirlenir.
          await appointSecondFinanceApprover(db, tenantId, actor);
          const request = await open(requester, over);
          const offered = await screen(actor, request.id);
          const decided = (await http.post(actor, `/office-approvals/${request.id}/approve`)).status === 201;
          rows.push([`${kind}: ${requesterLabel} → ${actorLabel}`, offered, decided]);
        }
      }
    }
    const mismatched = rows.filter(([, offered, decided]) => offered !== decided).map(([label, offered, decided]) => `${label} (ekran ${offered}, çağrı ${decided})`);
    // R06 / S34: müvekkile ödemenin öz-onay istisnası kalktı; ekran ile çağrı arasında bilinen fark kalmadı.
    expect(mismatched).toEqual([]);
    // Karar yalnız kanıtlı talep eden × uygun karar veren çiftlerinde açılır.
    expect(rows.filter(([, offered]) => offered).map(([label]) => label)).toEqual([
      ...['kanıtlı avukat', 'kanıtlı ortak', 'kanıtlı personel'].flatMap((r) => [`durum: ${r} → kanıtlı ortak`, `durum: ${r} → kanıtlı yetkili avukat`]),
      ...['kanıtlı avukat', 'kanıtlı ortak', 'kanıtlı personel'].flatMap((r) => [`ödeme: ${r} → kanıtlı ortak`, `ödeme: ${r} → kanıtlı yönetici`, `ödeme: ${r} → kanıtlı yetkili avukat`]),
    ]);
    // Soru 51-B: mali hakkı olmayan kanıtlı yönetici ödemeyi ne ekranda ne çağrıda karara bağlar.
    await appointSecondFinanceApprover(db, tenantId, actors[0][1]);
    const payout = await open(requesters[0][1], kinds[1][1]);
    expect(await screen(actors[1][1], payout.id)).toBe(false);
    const refused = await http.post(actors[1][1], `/office-approvals/${payout.id}/approve`);
    expect([refused.status, refused.body.code]).toEqual([403, 'FINANCE_APPROVER_NOT_AUTHORIZED']);
  });
});
