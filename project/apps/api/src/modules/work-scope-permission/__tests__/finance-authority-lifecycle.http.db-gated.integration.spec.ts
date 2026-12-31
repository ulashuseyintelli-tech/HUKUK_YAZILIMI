/**
 * Owner kararı 31.12.2026, S1–S2 — ikinci mali yetkilinin atanması, değiştirilmesi ve görevden alınması: gerekçe zorunlu, geçmiş korunur ve
 * değiştirilemez; yetkisi kalkan kişinin verdiği, henüz yürütülmemiş onaylar geçersizleşip yeniden onaya döner; yeniden atama eski onayı
 * diriltmez; ikinci yetkili personel olabilir (mali ileti hariç) ve sistem yöneticisi olmaz. Kişi ve tutarların tümü sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import { OfficeApprovalExecutorCronService } from '../../office-approval/office-approval-executor-cron.service';
import { SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Mali yetki yaşam döngüsü testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

type Card = { personType: 'lawyer' | 'staff'; personId: string };

dbDescribe('S1–S2 — ikinci mali yetkilinin yaşam döngüsü (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const PATH = '/office/view-all-permissions';
  let other: Person;
  /** Avukat kartı olmayan muhasebe personeli; `lawyerId` personel kartının kimliğini taşır. */
  let clerk: Person;

  const staff = async (tckn: string): Promise<Person> => {
    const email = `muhasebe-${randomUUID().slice(0, 8)}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: 'Muhasebe', role: 'USER' } as never });
    const card = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: user.id, firstName: 'Sentetik', lastName: 'Muhasebe', staffType: 'MUHASEBE', tckn } as never });
    const token = w.app.get(JwtService, { strict: false }).sign({ sub: user.id, tenantId: w.tenantId, email, role: 'USER', tokenVersion: user.tokenVersion });
    return { userId: user.id, lawyerId: card.id, token };
  };

  beforeAll(async () => {
    await w.start();
    other = await w.person('digeryonetici', 'ADMIN', 'PARTNER', '40000000082');
    clerk = await staff('50000000050');
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    for (const person of [w.admin, w.partner, w.second, other, clerk]) for (const client of [w.a, w.b]) await w.allow(person, client);
    await db.officeApprovalRequest.updateMany({ where: { tenantId: w.tenantId }, data: { status: 'PENDING_APPROVAL', executionStatus: 'NOT_RUN', approverUserId: null, decidedAt: null, decisionNote: null } });
    await w.appoint(w.admin);
  });

  const L = (person: Person): Card => ({ personType: 'lawyer', personId: person.lawyerId });
  const S = (person: Person): Card => ({ personType: 'staff', personId: person.lawyerId });
  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  const assign = (who: Person, card: Card, extra: object = {}) => w.post(who, PATH, { ...card, key: SECOND_FINANCE_APPROVER_KEY, effect: 'ALLOW', reason: 'Sentetik atama gerekçesi', ...extra });
  const drop = (who: Person, card: Card, reason: string | undefined = 'Sentetik görevden alma gerekçesi') => w.post(who, `${PATH}/revoke`, { ...card, key: SECOND_FINANCE_APPROVER_KEY, reason });
  const holders = async () => (await db.permissionGrant.findMany({ where: { tenantId: w.tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY, validUntil: null } })).map((row) => row.subjectUserId);
  const history = async (who: Person) => (await w.get(who, `${PATH}/finance-authority-history`)).body;
  const approvalOf = (id: string) => db.officeApprovalRequest.findUniqueOrThrow({ where: { id } });
  const decide = async (who: Person, id: string, action = 'approve') => outcome(await w.post(who, `/office-approvals/${id}/${action}`, action === 'approve' ? {} : { note: 'Sentetik gerekçe' }));

  /** Avukatın açtığı ödeme talebi (A müvekkili, KA dosyası). */
  const payout = async () => {
    const body = { caseId: w.ka, caseClientId: w.ids.get('caseClient:KA')!, amount: '777.43', currency: 'TRY', idempotencyKey: `odeme-${randomUUID()}` };
    const savedIntent = { caseId: body.caseId, caseClientId: body.caseClientId, amount: '777.43', currency: 'TRY', note: null, idempotencyKey: body.idempotencyKey };
    const row = await db.officeApprovalRequest.create({
      data: {
        tenantId: w.tenantId, actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST', targetRef: body.caseClientId, requesterUserId: w.second.userId,
        savedIntent, payloadHash: stableJsonHash(savedIntent), reason: 'Sentetik ödeme',
      },
    });
    return { id: row.id, body };
  };
  const finalize = async (id: string, body: object) => outcome(await w.post(w.admin, `/client-payouts/${id}/finalize`, body));

  /** Onaya sunulmuş, henüz kesinleşmemiş dağıtım. */
  const disposition = async (amount = 777.43) => {
    const collection = await db.collection.create({
      data: { tenantId: w.tenantId, caseId: w.ka, idempotencyKey: `t-${randomUUID()}`, amount, type: 'TAHSILAT', channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: w.second.userId } as never,
    });
    const row = await db.collectionDisposition.create({
      data: {
        tenantId: w.tenantId, caseId: w.ka, collectionId: collection.id, caseClientId: w.ids.get('caseClient:KA')!, beneficiaryScope: 'SINGLE_CASE_CLIENT', status: 'DISTRIBUTION_RECOMMENDED', totalAmount: amount,
        createdById: w.second.userId, recommendedById: w.second.userId, recommendedAt: new Date(), lines: { create: [{ type: 'CLIENT_PAYABLE', amount, caseClientId: w.ids.get('caseClient:KA')! }] },
      } as never,
    });
    const savedIntent = { dispositionId: row.id, caseId: w.ka };
    const approval = await db.officeApprovalRequest.create({
      data: {
        tenantId: w.tenantId, actionCode: 'COLLECTION_DISPOSITION_POST', targetType: 'COLLECTION_DISPOSITION', targetRef: row.id, requesterUserId: w.second.userId,
        savedIntent, payloadHash: stableJsonHash(savedIntent), reason: 'Sentetik dağıtım',
      },
    });
    await db.collectionDisposition.update({ where: { id: row.id }, data: { approvalRequestId: approval.id } });
    return { id: row.id, approvalId: approval.id };
  };

  it('gerekçe zorunludur: boş gerekçeyle atama ve görevden alma yapılamaz', async () => {
    for (const reason of [undefined, null, '', '   ']) {
      const res = await assign(w.admin, L(w.partner), { reason });
      expect([res.status, res.body.code]).toEqual([400, 'FINANCE_AUTHORITY_REASON_REQUIRED']);
    }
    expect((await assign(w.admin, L(w.partner), { reason: 'x'.repeat(1001) })).status).toBe(400);
    expect(await holders()).toEqual([]);
    expect((await assign(w.admin, L(w.partner))).status).toBe(201);
    const res = await w.post(w.admin, `${PATH}/revoke`, { ...L(w.partner), key: SECOND_FINANCE_APPROVER_KEY });
    expect([res.status, res.body.code]).toEqual([400, 'FINANCE_AUTHORITY_REASON_REQUIRED']);
    expect((await drop(w.admin, L(w.partner), '  ')).status).toBe(400);
    expect(await holders()).toEqual([w.partner.userId]);
  });

  it('değiştirme tek işlemdir ve açıkça istenir; yalnız mali yetki sahibi yapar', async () => {
    expect((await assign(w.admin, L(w.partner))).status).toBe(201);
    expect(outcome(await assign(w.admin, L(other)))).toEqual([409, 'SECOND_FINANCE_APPROVER_EXISTS']);
    expect(outcome(await assign(w.admin, L(w.partner)))).toEqual([409, 'SECOND_FINANCE_APPROVER_UNCHANGED']);
    for (const who of [other, w.partner]) expect((await assign(who, L(other), { replaceExisting: true })).status).toBe(403);
    // Yeni kişi uygun değilse eski kişinin yetkisi sürer.
    expect(outcome(await assign(w.admin, L(w.admin), { replaceExisting: true }))).toEqual([409, 'SECOND_FINANCE_APPROVER_NOT_INDEPENDENT']);
    expect((await assign(w.admin, L(other), { replaceExisting: 'evet' })).status).toBe(400);
    expect((await w.post(w.admin, PATH, { ...L(other), key: 'office.cases.view_all', effect: 'ALLOW', replaceExisting: true })).status).toBe(400);
    expect(await holders()).toEqual([w.partner.userId]);
    expect((await assign(w.admin, L(other), { replaceExisting: true, reason: 'Sentetik değişiklik gerekçesi' })).status).toBe(201);
    expect(await holders()).toEqual([other.userId]);
  });

  it('geçmiş okunur: kim, ne zaman, kime, hangi gerekçeyle; satırlar değiştirilemez ve silinemez; yönetici olmayan okuyamaz', async () => {
    const start = (await history(w.admin)).items?.length ?? 0;
    await assign(w.admin, L(w.partner), { reason: 'Birinci gerekçe' });
    await assign(w.admin, L(other), { replaceExisting: true, reason: 'İkinci gerekçe' });
    await drop(w.admin, L(other), 'Üçüncü gerekçe');
    const { items, managers } = await history(w.admin);
    expect(items.slice(0, items.length - start).map((row: Record<string, unknown>) => [row.action, row.personName, row.reason, row.actorName])).toEqual([
      ['REMOVED', 'Sentetik digeryonetici', 'Üçüncü gerekçe', 'Sentetik yonetici'],
      ['ASSIGNED', 'Sentetik digeryonetici', 'İkinci gerekçe', 'Sentetik yonetici'],
      ['REMOVED', 'Sentetik ortak', 'İkinci gerekçe', 'Sentetik yonetici'],
      ['ASSIGNED', 'Sentetik ortak', 'Birinci gerekçe', 'Sentetik yonetici'],
    ]);
    expect(managers).toEqual([expect.objectContaining({ personName: 'Sentetik yonetici', until: null })]);
    expect((await w.get(w.partner, `${PATH}/finance-authority-history`)).status).toBe(403);
    for (const sql of [`UPDATE "FinanceAuthorityChange" SET "reason" = 'x' WHERE "tenantId" = '${w.tenantId}'`, `DELETE FROM "FinanceAuthorityChange" WHERE "tenantId" = '${w.tenantId}'`, 'TRUNCATE "FinanceAuthorityChange"']) {
      await expect(db.$executeRawUnsafe(sql)).rejects.toThrow(/append-only|cannot be truncated/);
    }
  });

  it('görevden alınan kişinin onayladığı, yürütülmemiş ödeme ve dağıtım yeniden onaya döner ve yeni yetkiliyle tamamlanabilir; mali yetki sahibinin onayı durur', async () => {
    await assign(w.admin, L(w.partner));
    const [mine, his, done] = [await payout(), await payout(), await payout()];
    const share = await disposition();
    expect(await decide(w.partner, his.id)).toEqual([201, undefined]);
    expect(await decide(w.partner, done.id)).toEqual([201, undefined]);
    expect(await decide(w.admin, mine.id)).toEqual([201, undefined]);
    expect(await decide(w.partner, share.approvalId)).toEqual([201, undefined]);
    // Ödemesi kaydedilmiş, yürütme işareti yazılamamış talep: yeniden onaya dönerse ikinci kez ödenebilirdi.
    await db.clientPayout.create({ data: { tenantId: w.tenantId, caseId: w.ka, caseClientId: done.body.caseClientId, amount: 777.43, idempotencyKey: done.body.idempotencyKey, paidById: w.admin.userId } });

    const removed = await drop(w.admin, L(w.partner), 'Görev değişikliği');
    expect([removed.status, removed.body.reopenedApprovals]).toEqual([201, 2]);
    expect(await approvalOf(his.id)).toMatchObject({ status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null, decisionNote: expect.stringMatching(/Önceki onay geçersiz.*mali yetki.*Yeniden onay/) });
    expect(await approvalOf(share.approvalId)).toMatchObject({ status: 'PENDING_APPROVAL', approverUserId: null });
    expect(await db.collectionDisposition.findUniqueOrThrow({ where: { id: share.id } })).toMatchObject({ status: 'DISTRIBUTION_RECOMMENDED', approvedAt: null, approvedById: null, approvalRequestId: share.approvalId });
    expect(await approvalOf(mine.id)).toMatchObject({ status: 'APPROVED', approverUserId: w.admin.userId });
    expect(await approvalOf(done.id)).toMatchObject({ status: 'APPROVED', approverUserId: w.partner.userId });
    const audit = await db.auditLog.findFirstOrThrow({ where: { tenantId: w.tenantId, action: 'OFFICE_APPROVAL_REOPENED', entityId: his.id } });
    expect(audit).toMatchObject({ userId: w.admin.userId, reasonCode: 'FINANCE_AUTHORITY_ENDED', oldValues: expect.objectContaining({ status: 'APPROVED', approverUserId: w.partner.userId }) });
    expect((await history(w.admin)).items[0]).toMatchObject({ action: 'REMOVED', reopenedApprovals: 2 });

    await assign(w.admin, L(other));
    expect(await decide(w.partner, share.approvalId)).toEqual([403, 'FINANCE_APPROVER_NOT_AUTHORIZED']);
    expect(await decide(other, share.approvalId)).toEqual([201, undefined]);
    expect((await db.collectionDisposition.findUniqueOrThrow({ where: { id: share.id } })).status).toBe('DISTRIBUTION_APPROVED');
    expect(outcome(await w.post(other, `/collection-dispositions/${share.id}/post`, {}))).toEqual([201, undefined]);
    expect(await decide(other, his.id)).toEqual([201, undefined]);
    // Ödenecek alacak: ortak kurulumun ve yukarıdaki kaydedilmiş ödemenin üstünde karşılık.
    const covered = await disposition(5000);
    await db.collectionDisposition.update({ where: { id: covered.id }, data: { status: 'POSTED' } });
    expect(await finalize(his.id, his.body)).toEqual([201, undefined]);
  });

  it('değiştirmede de geçersizleşir; yeniden atanan kişinin eski onayı dirilmez', async () => {
    await assign(w.admin, L(w.partner));
    const old = await payout();
    expect(await decide(w.partner, old.id)).toEqual([201, undefined]);
    const before = await approvalOf(old.id);
    expect((await assign(w.admin, L(other), { replaceExisting: true })).body.reopenedApprovals).toBe(1);
    expect((await approvalOf(old.id)).status).toBe('PENDING_APPROVAL');
    // Kayıt bir yolla onaylı kalmış olsa bile: onay, bugünkü yetkinin başlangıcından öncedir.
    await assign(w.admin, L(w.partner), { replaceExisting: true });
    await db.officeApprovalRequest.update({ where: { id: old.id }, data: { status: 'APPROVED', approverUserId: before.approverUserId, decidedAt: before.decidedAt } });
    expect(await finalize(old.id, old.body)).toEqual([409, 'FINANCE_APPROVAL_SUPERSEDED']);
  });

  it('hesabı kapatılan ikinci yetkilinin görevi de geçmişe yazılır ve onayları yeniden onaya döner', async () => {
    const leaving = await w.person(`ayrilan${randomUUID().slice(0, 4)}`, 'USER', 'PARTNER', '60000000028');
    await w.allow(leaving, w.a);
    await assign(w.admin, L(leaving));
    const his = await payout();
    expect(await decide(leaving, his.id)).toEqual([201, undefined]);
    const closed = await request(w.server).delete(`/api/lawyers/${leaving.lawyerId}`).set('Authorization', `Bearer ${w.admin.token}`).send({});
    expect(closed.status).toBe(200);
    expect(await approvalOf(his.id)).toMatchObject({ status: 'PENDING_APPROVAL', approverUserId: null });
    expect((await history(w.admin)).items[0]).toMatchObject({ action: 'REMOVED', reason: 'Kişinin hesabı kapatıldı.', reopenedApprovals: 1 });
  });

  it('süresi kendiliğinden dolan yetki: yürütme hemen kapanır; zamanlanmış iş onayı yeniden onaya döndürür ve bitişi bir kez geçmişe yazar', async () => {
    await assign(w.admin, L(w.partner), { validUntil: new Date(Date.now() + 3_600_000).toISOString() });
    const [mine, his] = [await payout(), await payout()];
    expect(await decide(w.partner, his.id)).toEqual([201, undefined]);
    expect(await decide(w.admin, mine.id)).toEqual([201, undefined]);
    const cron = w.app.get(OfficeApprovalExecutorCronService, { strict: false });
    await cron.handleCron();
    expect((await approvalOf(his.id)).status).toBe('APPROVED'); // süre sürüyor
    const ended = new Date();
    await db.permissionGrant.updateMany({ where: { tenantId: w.tenantId, permissionKey: SECOND_FINANCE_APPROVER_KEY, validUntil: { gt: ended } }, data: { validUntil: ended } });
    expect((await finalize(his.id, his.body))[0]).toBe(409);
    await cron.handleCron();
    expect(await approvalOf(his.id)).toMatchObject({ status: 'PENDING_APPROVAL', approverUserId: null, decidedAt: null });
    expect(await approvalOf(mine.id)).toMatchObject({ status: 'APPROVED', approverUserId: w.admin.userId });
    const { items } = await history(w.admin);
    expect(items[0]).toMatchObject({ action: 'REMOVED', personName: 'Sentetik ortak', reason: 'Yetkinin süresi doldu; bitiş tarihi atamada belirlenmişti.', reopenedApprovals: 1 });
    await cron.handleCron();
    expect((await history(w.admin)).items).toEqual(items);
    expect(await db.auditLog.findFirstOrThrow({ where: { tenantId: w.tenantId, action: 'OFFICE_APPROVAL_REOPENED', entityId: his.id } })).toMatchObject({ userId: null });
  });

  it('muhasebe personeli ikinci yetkili olabilir: ödeme, dağıtım ve masrafı onaylar; mali iletiyi onaylayamaz; rolü değişmez', async () => {
    const pay = await payout();
    const share = await disposition();
    const refused = [403, 'OFFICE_APPROVAL_NOT_ELIGIBLE'];
    expect(await decide(clerk, pay.id)).not.toEqual([201, undefined]);
    expect((await w.get(clerk, '/office-approvals/inbox')).status).toBe(403);
    expect((await assign(w.admin, S(clerk))).status).toBe(201);
    expect(await db.user.findUniqueOrThrow({ where: { id: clerk.userId } })).toMatchObject({ role: 'USER' });
    expect((await w.get(clerk, `${PATH}?personType=staff&personId=${clerk.lawyerId}`)).status).toBe(403); // yönetim paneli açılmaz

    const legal = (await db.officeApprovalRequest.create({ data: { tenantId: w.tenantId, actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: w.ka, requesterUserId: w.second.userId, savedIntent: { status: 'ACTIVE' }, payloadHash: `h-${randomUUID()}`, reason: 'Sentetik' } })).id;
    const mail = (await db.officeApprovalRequest.create({ data: { tenantId: w.tenantId, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest', targetRef: w.ids.get('expense:KA')!, requesterUserId: w.second.userId, savedIntent: { version: 'EXPENSE_SEND_V1' }, payloadHash: `h-${randomUUID()}`, reason: 'Sentetik' } })).id;
    const inbox = await w.get(clerk, '/office-approvals/inbox');
    expect(inbox.status).toBe(200);
    const rows = new Map(inbox.body.data.map((row: { id: string; canDecide: boolean }) => [row.id, row.canDecide]));
    expect([rows.get(pay.id), rows.get(share.approvalId), rows.has(legal), rows.has(mail)]).toEqual([true, true, false, false]);
    // "Karara bağlanamayan talepler" kutusu personel yetkiliye de onay kutusunun kapsamını gösterir.
    await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: clerk.userId, permissionKey: 'office.tasks.view_all', scope: 'GLOBAL', effect: 'ALLOW' } }); // raporu açma izni
    const { withoutApprover } = (await w.get(clerk, '/reports/work-management')).body.data;
    expect([withoutApprover.scope, withoutApprover.requests.some((entry: { id: string }) => [legal, mail].includes(entry.id))]).toEqual(['OWN_AND_INBOX', false]);
    const detail = await w.get(clerk, `/office-approvals/${pay.id}`);
    expect([detail.status, detail.body.data?.canDecide, detail.body.data?.blockedReason]).toEqual([200, true, undefined]);
    for (const id of [legal, mail]) {
      expect((await w.get(clerk, `/office-approvals/${id}`)).status).toBe(404);
      expect((await decide(clerk, id))[0]).toBe(403);
    }
    expect(await decide(clerk, legal)).toEqual(refused);
    await db.officeApprovalRequest.deleteMany({ where: { id: { in: [legal, mail] } } });

    expect(await decide(clerk, pay.id)).toEqual([201, undefined]);
    expect(outcome(await w.post(clerk, `/collection-dispositions/${share.id}/approve`, {}))).toEqual([201, undefined]);
    expect((await approvalOf(share.approvalId)).approverUserId).toBe(clerk.userId);
    // Talep eden onaylayamaz; başka personel yetkisizdir.
    const own = await payout();
    await db.officeApprovalRequest.update({ where: { id: own.id }, data: { requesterUserId: clerk.userId } });
    expect((await decide(clerk, own.id))[0]).toBe(400);

    const expense = w.ids.get('pendingExpense:KA')!;
    await db.expenseRequest.update({ where: { id: expense }, data: { expenseApprovalStatus: 'PENDING_APPROVAL', approvedAt: null, approvedById: null } });
    const pending = await w.get(w.admin, '/expense-requests/pending-distribution-decisions');
    const row = pending.body.items.find((item: { id: string }) => item.id === expense);
    expect(row.independentApproverCount).toBe(1); // talep eden mali yetki sahibi: onaylayabilecek tek kişi personel yetkili
    expect((await w.post(clerk, `/expense-requests/${expense}/approve`, {})).status).toBe(201);
    expect(await db.expenseRequest.findUniqueOrThrow({ where: { id: expense } })).toMatchObject({ expenseApprovalStatus: 'APPROVED', approvedById: clerk.userId });
  });

  it('personel yetkilinin kartı pasifse ya da yetkisi kalktıysa onaylayamaz', async () => {
    await assign(w.admin, S(clerk));
    const pay = await payout();
    await db.staffMember.update({ where: { id: clerk.lawyerId }, data: { isActive: false } });
    expect((await decide(clerk, pay.id))[0]).toBe(403);
    await db.staffMember.update({ where: { id: clerk.lawyerId }, data: { isActive: true } });
    await drop(w.admin, S(clerk));
    expect((await decide(clerk, pay.id))[0]).not.toBe(201);
    expect((await w.get(clerk, '/office-approvals/inbox')).status).toBe(403);
    expect((await approvalOf(pay.id)).status).toBe('PENDING_APPROVAL');
  });
});
