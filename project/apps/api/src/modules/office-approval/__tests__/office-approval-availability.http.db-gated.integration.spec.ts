import { INestApplication } from '@nestjs/common';
import { LawyerRank, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ActionCode } from '../../policy-engine/types/action-code.enum';
import { OfficeApprovalModule } from '../office-approval.module';
import { OfficeApprovalShadowService } from '../office-approval-shadow.service';
import { OfficeApprovalService } from '../office-approval.service';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { ClientFinancialDisclosureWriterService } from '../../client-financial-disclosure/client-financial-disclosure-writer.service';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

const dbUrl = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !dbUrl) throw new Error('Office approval availability requires TEST_DATABASE_URL in CI.');
const describeDb = dbUrl ? describe : describe.skip;

// F02-A ile aynı üç sentetik kişi. İki hesap aynı kanıtı taşıyabilir.
const A = '10000000146';
const B = '20000000046';
const C = '30000000014';

describeDb('F05 — bağımsız onaycı ve okuma kapsamı (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let app: INestApplication;
  let approvals: OfficeApprovalService;
  const tenants: string[] = [];
  const http = scopeHttp(() => app);
  const inbox = (actor: string) => http.get(actor, '/office-approvals/inbox');
  const mine = (actor: string) => http.get(actor, '/office-approvals/mine');
  const detail = (actor: string, id: string) => http.get(actor, '/office-approvals/' + id);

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
    await db.clientFinancialDisclosureLine.deleteMany({ where });
    await db.clientFinancialDisclosure.updateMany({ where, data: { currentVersionId: null } });
    await db.clientFinancialDisclosureVersion.deleteMany({ where });
    await db.clientFinancialDisclosure.deleteMany({ where });
    await db.collectionDispositionLine.deleteMany({ where: { disposition: where } });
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

  async function fixture() {
    const tenantId = 'test-f05-approval-' + randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    const office = await db.office.create({ data: { tenantId, name: 'Sentetik' } });
    const target = await db.case.create({ data: { tenantId, fileNumber: tenantId, type: 'GENERAL_EXECUTION' } });
    const account = async (tckn: string | null, lawyerRank: LawyerRank = 'PARTNER', role: 'USER' | 'VIEWER' = 'USER') => {
      const { id } = await db.user.create({
        data: { tenantId, name: 'Test', surname: 'F05', email: randomUUID() + '@example.test', role },
      });
      await db.lawyer.create({
        data: { tenantId, officeId: office.id, userId: id, name: 'Test', surname: 'F05', lawyerRank, tckn },
      });
      return id;
    };
    const requester = await account(A, 'LAWYER');
    const request = {
      tenantId, requesterUserId: requester, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase',
      targetRef: target.id, savedIntent: { status: 'HITAM' }, idempotencyKey: randomUUID(),
    };
    /** Soru 51-B: onaycı sayılmayan ayrı bir kişi mali yetki sahibi, `second` ikinci mali yetkilidir. */
    const authorize = async (second: string) => {
      await appointFinanceManager(db, tenantId, await account(syntheticTckn(9), 'LAWYER'));
      await appointSecondFinanceApprover(db, tenantId, second);
    };
    return { tenantId, requester, account, request, authorize };
  }

  it('yetkisiz kutu 403, yetkili boş kutu 200; sıfır onaycı talebi kapatmaz, sahibi okuyup geri çeker', async () => {
    const { tenantId, requester, account, request } = await fixture();
    const other = await fixture();
    const outside = await other.account(B);
    const alias = await account(A);
    const unknown = await account(null);
    const viewer = await account(B, 'PARTNER', 'VIEWER');
    const inactive = await account(C);
    await db.user.update({ where: { id: inactive }, data: { isActive: false } });
    const inactiveCard = await account(C);
    await db.lawyer.updateMany({ where: { tenantId, userId: inactiveCard }, data: { isActive: false } });
    expect((await inbox(requester)).status).toBe(403);
    const initial = await inbox(alias);
    expect(initial.status).toBe(200);
    expect(initial.body.data).toEqual([]);

    const created = await approvals.createPendingRequest(request);
    expect(created).toMatchObject({ status: 'PENDING_APPROVAL', independentApproverCount: 0 });
    const expected = { id: created.id, independentApproverCount: 0, canDecide: false, canCancel: true };
    const own = await mine(requester);
    expect(own.status).toBe(200);
    expect(own.body.data).toEqual([expect.objectContaining(expected)]);
    expect(own.body.data[0]).not.toHaveProperty('savedIntent');
    expect((await detail(requester, created.id)).body.data).toMatchObject(expected);
    expect((await detail(outside, created.id)).status).toBe(404);
    for (const actor of [alias, unknown, viewer]) {
      const response = await detail(actor, created.id);
      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({ independentApproverCount: 0, canDecide: false, canCancel: false });
      expect(JSON.stringify(response.body)).not.toContain(A);
    }
    for (const actor of [unknown, inactiveCard]) {
      expect((await http.post(actor, '/office-approvals/' + created.id + '/approve')).status).toBe(403);
    }
    expect((await http.post(alias, `/office-approvals/${created.id}/approve`)).status).toBe(400);
    expect((await http.post(alias, `/office-approvals/${created.id}/cancel`)).status).toBe(403);
    expect((await http.post(requester, `/office-approvals/${created.id}/cancel`)).status).toBe(201);
    const terminal = await detail(requester, created.id);
    expect(terminal.status).toBe(200);
    expect(terminal.body.data.status).toBe('CANCELLED');
    expect(terminal.body.data).not.toHaveProperty('independentApproverCount');
    expect(terminal.body.data).not.toHaveProperty('canDecide');
    expect(terminal.body.data).not.toHaveProperty('canCancel');
  });

  it('aynı kişiyi bir kez sayar; sonraki okumalarda ve aynı anahtarın tekrarında yetki kaybını görür', async () => {
    const { tenantId, requester, request, account } = await fixture();
    const b = await account(B);
    const b2 = await account(B);
    const c = await account(C);
    const created = await approvals.createPendingRequest(request);
    expect(created).toMatchObject({ independentApproverCount: 2 });
    const expected = { id: created.id, independentApproverCount: 2, canDecide: true, canCancel: false };
    expect((await inbox(b)).body.data).toEqual([expect.objectContaining(expected)]);
    expect((await detail(b2, created.id)).body.data).toMatchObject(expected);
    await db.user.updateMany({ where: { tenantId, id: { in: [b, b2] } }, data: { isActive: false } });
    expect((await mine(requester)).body.data[0]).toMatchObject({ independentApproverCount: 1, canDecide: false });
    expect((await detail(c, created.id)).body.data).toMatchObject({ independentApproverCount: 1, canDecide: true });
    await db.lawyer.updateMany({ where: { tenantId, userId: c }, data: { lawyerRank: 'LAWYER' } });
    expect((await http.post(c, `/office-approvals/${created.id}/approve`)).status).toBe(403);
    expect((await detail(c, created.id)).status).toBe(404);
    expect(await approvals.createPendingRequest(request)).toMatchObject({ id: created.id, independentApproverCount: 0 });
    expect(await db.officeApprovalRequest.count({ where: { tenantId } })).toBe(1);
    expect((await detail(requester, created.id)).body.data).toMatchObject({ independentApproverCount: 0, canCancel: true });
  });

  // FINAL-R01 B03-a: bu test önceden sayıyı 0 olarak sabitliyordu. Talep edenin kişi anahtarı yokken "ondan bağımsız"
  // kişi SAYILAMAZ; 0 ekranda ve raporda yanlış "uygun bağımsız onaycı yok" sonucu üretiyordu. Sayı artık null'dur.
  // Karar yetkisi DEĞİŞMEZ: null hiçbir yüzeyde canDecide üretmez.
  it('talep edenin kimliği kanıtlanmadıysa bağımsızlık varsaymaz: sayı 0 değil null döner, karar yetkisi üretmez', async () => {
    const { account, request } = await fixture();
    const actor = await account(B);
    const requesterUserId = await account(null, 'LAWYER');
    const created = await approvals.createPendingRequest({ ...request, requesterUserId });
    expect(created).toMatchObject({ independentApproverCount: null });
    const shown = await detail(actor, created.id);
    expect(shown.body.data).toMatchObject({ independentApproverCount: null, canDecide: false, canCancel: false });
    expect(shown.body.data).not.toHaveProperty('viaDelegation');
    expect((await inbox(actor)).body.data).toEqual([
      expect.objectContaining({ id: created.id, independentApproverCount: null, canDecide: false }),
    ]);
    expect((await mine(requesterUserId)).body.data).toEqual([
      expect.objectContaining({ id: created.id, independentApproverCount: null, canDecide: false, canCancel: true }),
    ]);
    // Aynı anahtarın tekrarı da aynı sonucu verir (0'a düşmez).
    expect(await approvals.createPendingRequest({ ...request, requesterUserId })).toMatchObject({
      id: created.id, independentApproverCount: null,
    });
  });

  it('karşı örnek: talep eden kanıtlı ve büronun tek onaycısı kendisiyse sayı 0 kalır (null olmaz)', async () => {
    const { requester, account, request } = await fixture();
    const alias = await account(A);
    const created = await approvals.createPendingRequest(request);
    expect(created).toMatchObject({ independentApproverCount: 0 });
    expect((await detail(alias, created.id)).body.data).toMatchObject({ independentApproverCount: 0, canDecide: false });
    expect((await mine(requester)).body.data[0]).toMatchObject({ independentApproverCount: 0, canDecide: false, canCancel: true });
  });

  it('masraf üreticisinin kimliği çözülemezse sayı null döner; bağımsız onaycıya karar yetkisi üretmez', async () => {
    const { tenantId, request, account, authorize } = await fixture();
    const creator = await account(null, 'LAWYER');
    const independent = await account(C);
    const client = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik' } });
    for (const userId of [independent, request.requesterUserId]) await grantClientFinance(db, tenantId, userId, client.id); // soru 17-B: ölçülen kişiler müvekkilde izinlidir
    await authorize(independent);
    const expense = (createdById: string) => db.expenseRequest.create({
      data: { tenantId, createdById, caseId: request.targetRef, clientId: client.id, totalAmount: 1 },
    });
    const send = { ...request, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' };
    const unknown = await approvals.createPendingRequest({ ...send, targetRef: (await expense(creator)).id });
    expect(unknown).toMatchObject({ independentApproverCount: null });
    expect((await detail(independent, unknown.id)).body.data).toMatchObject({ independentApproverCount: null, canDecide: false });
    // Karşı örnek: sistem üretimi masrafta dışlanacak kişi yoktur; sayı bugünkü gibi hesaplanır.
    const system = await approvals.createPendingRequest({
      ...send, targetRef: (await expense('system')).id, idempotencyKey: randomUUID(),
    });
    expect(system).toMatchObject({ independentApproverCount: 1 });
    expect((await detail(independent, system.id)).body.data).toMatchObject({ independentApproverCount: 1, canDecide: true });
  });

  // FINAL-R01 inceleme bulgusu O-8: masraf gönderim talebinde hedef masraf kaydı okunamıyorsa (kayıt yok / silinmiş /
  // başka büronun / hedef türü masraf değil) dışlanacak üretici BİLİNMEZ; kişiler hiç sayılmadan 0 yazılıyordu. Büroda
  // uygun bağımsız onaycı VARKEN dönen bu 0 "onaycı yok" demek değildir: sayılamamıştır → null.
  it('masraf hedefi bulunamayan talepte sayı 0 değil null döner; hedef okunabildiğinde aynı büroda sayı 1\'dir', async () => {
    const { tenantId, requester, request, account, authorize } = await fixture();
    const independent = await account(C);
    await authorize(independent);
    const other = await fixture();
    const client = (tenant: string) => db.client.create({ data: { tenantId: tenant, type: 'INDIVIDUAL', displayName: 'Sentetik' } });
    const send = { ...request, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' };
    const open = (overrides: Record<string, unknown>) => approvals.createPendingRequest({ ...send, idempotencyKey: randomUUID(), ...overrides });

    // Karşı örnek (aynı büro, aynı kişiler): hedef okunabiliyorsa sayı hesaplanır.
    const own = (await client(tenantId)).id;
    for (const userId of [independent, requester]) await grantClientFinance(db, tenantId, userId, own); // soru 17-B: ölçülen kişiler müvekkilde izinlidir
    const expense = await db.expenseRequest.create({
      data: { tenantId, createdById: 'system', caseId: request.targetRef, clientId: own, totalAmount: 1 },
    });
    const present = await open({ targetRef: expense.id });
    expect(present).toMatchObject({ independentApproverCount: 1 });
    expect((await detail(independent, present.id)).body.data).toMatchObject({ independentApproverCount: 1, canDecide: true });

    // Hedef kayıt yok.
    const missing = await open({ targetRef: 'yok-' + randomUUID() });
    expect(missing).toMatchObject({ independentApproverCount: null });
    expect((await detail(independent, missing.id)).status).toBe(404); // soru 17-B: müvekkili bulunamayan mali talep yalnız sahibine görünür
    expect((await mine(requester)).body.data.find((row: { id: string }) => row.id === missing.id)).toMatchObject({
      independentApproverCount: null, canDecide: false, canCancel: true,
    });
    // Hedef başka büronun masrafı: bu büro için okunamaz.
    const foreign = await db.expenseRequest.create({
      data: { tenantId: other.tenantId, createdById: 'system', caseId: other.request.targetRef, clientId: (await client(other.tenantId)).id, totalAmount: 1 },
    });
    expect(await open({ targetRef: foreign.id })).toMatchObject({ independentApproverCount: null });
    // Hedef türü masraf değil (kimlik gerçek bir masrafı gösterse de üretici bu yoldan okunmaz).
    expect(await open({ targetType: 'LegalCase', targetRef: expense.id })).toMatchObject({ independentApproverCount: null });

    // Hedef sonradan silinirse aynı talebin sayısı 1'den null'a döner (0'a değil); karar yolu DEĞİŞMEDİ: 404.
    await db.expenseRequest.delete({ where: { id: expense.id } });
    expect((await detail(independent, present.id)).status).toBe(404); // soru 17-B
    expect((await http.post(independent, `/office-approvals/${present.id}/approve`)).status).toBe(404);
    expect((await detail(requester, present.id)).body.data).toMatchObject({ status: 'PENDING_APPROVAL', independentApproverCount: null, canCancel: true });
  });

  it('statü değişikliği kapısı yalnız TAM 0\'da "onaycı yok" der; sayılamayan talepte demez', async () => {
    const { tenantId, requester, account, request } = await fixture();
    const unproven = await account(null, 'LAWYER');
    await account(B);
    const gate = new OfficeApprovalShadowService(
      { get: (key: string) => (key === 'OFFICE_APPROVAL_CHANGE_STATUS_GATE' ? 'enforce' : undefined) } as never,
      db as never, { log: async () => undefined } as never, approvals,
    );
    const evaluate = (actorUserId: string, status: string) => gate.evaluate({
      tenantId, actorUserId, actionCode: ActionCode.CHANGE_STATUS, targetType: 'LegalCase',
      targetRef: request.targetRef, payload: { status },
    });
    const uncounted = await evaluate(unproven, 'HITAM');
    expect(uncounted).toMatchObject({ block: true, envelope: { outcome: 'APPROVAL_REQUIRED' } });
    // FINAL R03 / B03-b: kimliği kanıtsız talep edenin talebi karara kapalıdır → "onayı bekleniyor" yerine neden ve çözüm yazar.
    expect(uncounted.envelope?.message).toBe(
      'Onay talebi oluşturuldu. Talep karara kapalı. '
      + 'Talep edenin kimliği doğrulanamıyor: kişi kartı ya da kartında tek ve geçerli TCKN yok. '
      + 'ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar ya da Personel) talep edenin giriş hesabını kendi kartına bağlayın '
      + 've TCKN alanını doldurun. Talep bekler; bilgi tamamlanınca karara açılır.',
    );
    expect(uncounted.envelope?.message).not.toContain('onaycı yok');
    // Karşı örnek: talep eden kanıtlı ve bağımsız onaycı gerçekten yok. FINAL R03 / K-EK-03: ileti neden ve çözümü de yazar.
    await db.user.updateMany({ where: { tenantId, id: { notIn: [requester, unproven] } }, data: { isActive: false } });
    const none = await evaluate(requester, 'ACIZ');
    expect(none.envelope?.message).toBe(
      'Onay talebi oluşturuldu. Uygun bağımsız onaycı yok. '
      + 'Talep eden kendi talebini, masrafı oluşturan kendi masrafını onaylayamaz; karar için başka bir onaycı gerekir. '
      + 'İkinci onaycı ekleyin: ADMIN hesabıyla Büro Ayarları ekranında (Avukatlar) başka bir avukatın kartında "Ortak Avukat" tipini '
      + 'ya da "Büro yönetim ve onay yetkisi (delege)" ayarını seçin, TCKN alanını doldurun ve giriş hesabını karta bağlayın. '
      + 'Talep bekler; onaycı eklenince karara açılır.',
    );
  });

  it('MANAGER yalnız payout kutusunu görür; FD sayımı eyleme özgüdür, genel yüzey karara ve iptale kapalıdır', async () => {
    const { requester, account, request } = await fixture();
    const manager = await account(B, 'MANAGER');
    const partner = await account(C);
    const { tenantId, targetRef: caseId } = request;
    const client = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik', email: 'alici@example.test' } });
    const { id: caseClientId } = await db.caseClient.create({ data: { caseId, clientId: client.id } });
    for (const userId of [requester, manager, partner]) await grantClientFinance(db, tenantId, userId, client.id); // soru 17-B: ölçülen kişiler müvekkilde izinlidir
    // Soru 51-B: iki onaycı büronun iki mali yetkilisidir.
    await appointFinanceManager(db, tenantId, manager);
    await appointSecondFinanceApprover(db, tenantId, partner);
    // Mali bildirim gerçek sürümle açılır: hedefi bulunamayan mali talep herkese kapalıdır.
    const collection = await db.collection.create({ data: { tenantId, caseId, amount: 1000, currency: 'TRY', type: 'TAHSILAT', date: new Date('2026-03-01T09:30:00Z'), status: 'CONFIRMED', idempotencyKey: randomUUID() } });
    const disposition = await db.collectionDisposition.create({ data: {
      tenantId, caseId, collectionId: collection.id, beneficiaryScope: 'SINGLE_CASE_CLIENT', caseClientId, status: 'POSTED', totalAmount: 1000, currency: 'TRY', postedAt: new Date('2026-03-02T10:00:00Z'),
      lines: { create: [{ type: 'CLIENT_PAYABLE', amount: 700 }, { type: 'CONTRACTUAL_FEE_WITHHELD', amount: 300 }] },
    } });
    const { versionId } = await new ClientFinancialDisclosureWriterService(db).createDisclosureVersion({
      tenantId, caseId, caseClientId, collectionDispositionId: disposition.id, sendIdempotencyKey: randomUUID(),
    });
    const generic = await approvals.createPendingRequest(request);
    const payout = await approvals.createPendingRequest({
      ...request, actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST', savedIntent: { status: 'HITAM', caseId }, idempotencyKey: randomUUID(),
    });
    const fd = await approvals.createPendingRequest({
      ...request, actionCode: 'CLIENT_FINANCIAL_DISCLOSURE_APPROVE',
      targetType: 'ClientFinancialDisclosureVersion', targetRef: versionId, idempotencyKey: randomUUID(),
    });
    expect(generic).toMatchObject({ independentApproverCount: 1 });
    expect(payout).toMatchObject({ independentApproverCount: 2 });
    expect(fd).toMatchObject({ independentApproverCount: 2 });
    expect((await inbox(manager)).body.data).toEqual([expect.objectContaining({ id: payout.id, canDecide: true })]);
    expect((await detail(manager, generic.id)).status).toBe(404);
    expect((await detail(manager, fd.id)).status).toBe(404);
    expect((await detail(manager, payout.id)).body.data).toHaveProperty('payoutExecution');
    expect((await detail(partner, fd.id)).body.data).toMatchObject({ canDecide: false, independentApproverCount: 2 });
    expect((await detail(requester, fd.id)).body.data).toMatchObject({ canCancel: false });
    expect((await http.post(partner, `/office-approvals/${fd.id}/approve`)).status).toBe(409);
    expect((await http.post(requester, `/office-approvals/${fd.id}/cancel`)).status).toBe(409);
    expect((await detail(requester, fd.id)).body.data.status).toBe('PENDING_APPROVAL');
  });

  it('masraf üreticisinin ikinci hesabını dışlar, işlemde henüz kaydedilmemiş yetkiyi aynı işlemden okur', async () => {
    const { tenantId, request, account } = await fixture();
    const creator = await account(B, 'LAWYER');
    const alias = await account(B);
    const independent = await account(C, 'LAWYER');
    const client = await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', displayName: 'Sentetik' } });
    for (const userId of [alias, independent]) await grantClientFinance(db, tenantId, userId, client.id); // soru 17-B: ölçülen kişiler müvekkilde izinlidir
    await appointFinanceManager(db, tenantId, alias); // soru 51-B: ikisi de mali yetkili; ret kişi eşitliğinden gelir
    await appointSecondFinanceApprover(db, tenantId, independent);
    const expense = await db.expenseRequest.create({
      data: { tenantId, createdById: creator, caseId: request.targetRef, clientId: client.id, totalAmount: 1 },
    });
    const created = await db.$transaction(async tx => {
      await tx.lawyer.updateMany({ where: { tenantId, userId: independent }, data: { canApproveOfficeActions: true } });
      return approvals.createPendingRequestInTransaction({
        ...request, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest', targetRef: expense.id,
      }, tx);
    });
    expect(created).toMatchObject({ independentApproverCount: 1 });
    expect((await detail(alias, created.id)).body.data).toMatchObject({ independentApproverCount: 1, canDecide: false });
    expect((await detail(independent, created.id)).body.data).toMatchObject({ independentApproverCount: 1, canDecide: true });
    expect((await http.post(alias, `/office-approvals/${created.id}/approve`)).status).toBe(400);
    expect((await db.expenseRequest.findUniqueOrThrow({ where: { id: expense.id } })).sentAt).toBeNull();
  });
});
