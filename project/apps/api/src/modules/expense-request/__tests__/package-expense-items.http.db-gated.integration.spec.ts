/**
 * FINAL R03 F06R03-S9-169 — paketten oluşturulan masraf talebi paket kodunu, önerilen toplamı ve kalem satırlarını talep
 * yazımıyla aynı işlemde yazar. Owner kararı 27.12.2026, soru 4: bu talep müvekkile e-postayla gönderilemez. Eski talepler doldurulmaz.
 * Gerçek HTTP hattı + PostgreSQL + yerel sahte SMTP. Bütün kayıtlar sentetiktir.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { startExpenseEmailWorld, type ExpenseEmailOffice, type ExpenseEmailWorld } from './expense-email-office.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('PACKAGE_EXPENSE_ITEMS_TEST_DATABASE_REQUIRED');
const dbDescribe = url ? describe : describe.skip;

const ACCOUNT = { bankName: 'Sentetik Banka', iban: 'TR000000000000000000000001', accountName: 'Sentetik Büro', isDefault: true };
const ITEMS = [
  { itemCode: 'BASVURMA_HARCI', label: 'Başvurma Harcı', suggestedAmount: 615.4, finalAmount: 615.4 },
  { itemCode: 'TEBLIGAT', label: 'Tebligat Gideri', suggestedAmount: 0.1, finalAmount: 0.2, wasOverridden: true }, // eski kod adı
  { itemCode: 'DIGER', label: 'Sentetik noter gideri', suggestedAmount: 40, finalAmount: 40 },
  { itemCode: 'BURO_OZEL', label: 'Büro özel kalemi', suggestedAmount: 5, finalAmount: 5 }, // katalog dışı paket kalemi
];
const TOTAL = '660.6';

dbDescribe('FINAL R03 F06R03-S9-169 — paket talebinin kalem satırları ve e-postası (PostgreSQL + yerel sahte SMTP)', () => {
  jest.setTimeout(90_000);
  let db: PrismaClient;
  let world: ExpenseEmailWorld;
  let office: ExpenseEmailOffice;

  const fromPackage = (body: object = {}) => world.post(office.requesterId, '/expense-requests/from-package', {
    caseId: office.caseId, clientId: office.clientId, packageCode: 'S9-169-SENTETIK', items: ITEMS, idempotencyKey: randomUUID(), ...body,
  }) as unknown as Promise<request.Response>;
  const read = (id: string) => db.expenseRequest.findUniqueOrThrow({ where: { id }, include: { requestItems: { orderBy: { sortOrder: 'asc' } } } });

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    world = await startExpenseEmailWorld(db);
  });
  beforeEach(async () => {
    world.smtp.received.length = 0;
    world.smtp.accepted.length = 0;
    office = await world.allowFinance(await world.createOffice({ bankAccounts: [ACCOUNT] }));
    // Büronun paketi: öneri denetimi katalog dışı kalemi pakette arar
    const codes = ['DIGER', 'BURO_OZEL', 'KESIR_1', 'KESIR_2', 'KESIR_3'];
    for (const code of ['S9-169-SENTETIK', 'OPENING', 'SEIZURE']) await db.costPackage.create({ data: { tenantId: office.tenantId, code, name: 'Sentetik paket', items: { create: codes.map((itemCode, sortOrder) => ({ itemCode, label: itemCode, defaultAmount: 1, sortOrder })) } } });
  });
  afterEach(async () => { await db.costPackage.deleteMany({ where: { tenantId: office.tenantId } }); }); // paket büroyla birlikte silinmez
  afterAll(async () => {
    await world?.close();
    await db?.$disconnect();
    jest.restoreAllMocks();
  });

  it('paket kodu, önerilen toplam ve kalem satırları yazılır; kalem toplamı talep toplamına kuruşu kuruşuna eşittir', async () => {
    const created = await fromPackage({ sendEmail: true });
    expect(created.status).toBe(201);
    const row = await read(created.body.id);

    expect({ packageCode: row.packageCode, suggested: row.totalSuggested?.toString(), total: row.totalAmount.toString(), status: row.status }).toEqual({
      packageCode: 'S9-169-SENTETIK', suggested: '660.5', total: TOTAL, status: 'PENDING',
    });
    expect(row.requestItems.map((i) => [i.itemCode, i.label, i.description, i.suggestedAmount.toString(), i.finalAmount.toString(), i.wasOverridden, i.sortOrder])).toEqual([
      ['BASVURMA_HARCI', 'Başvurma Harcı', 'Takip açılışı başvurma harcı', '615.4', '615.4', false, 0],
      ['TEBLIGAT_GIDERI', 'Tebligat Gideri', 'Tebligat gönderim gideri', '0.1', '0.2', true, 1],
      ['DIGER', 'Diğer', 'Sentetik noter gideri', '40', '40', false, 2],
      ['BURO_OZEL', 'Büro özel kalemi', null, '5', '5', false, 3],
    ]);
    expect(row.requestItems.reduce((sum, i) => sum.plus(i.finalAmount), row.totalAmount.minus(row.totalAmount)).toString()).toBe(TOTAL);
    // Gönderim bu uçta yapılmaz: talep "gönderildi" olmaz, e-posta çıkmaz.
    expect(world.smtp.accepted).toHaveLength(0);
  });

  it('kuruştan küçük basamaklar kalemde yuvarlanır; toplam yuvarlanmış kalemlerin toplamıdır (yevmiye ve bakiye dahil)', async () => {
    const items = [1, 2, 3].map((n) => ({ itemCode: `KESIR_${n}`, label: `Kesirli ${n}`, suggestedAmount: 10.004, finalAmount: 10.004 }));
    const row = await read((await fromPackage({ items })).body.id);
    expect(row.requestItems.map((i) => i.finalAmount.toString())).toEqual(['10', '10', '10']);
    expect({ total: row.totalAmount.toString(), suggested: row.totalSuggested?.toString() }).toEqual({ total: '30', suggested: '30' });
    const lines = await db.accountingJournalLine.findMany({ where: { expenseRequestId: row.id } });
    expect(lines.map((line) => line.amount.toString())).toEqual(lines.map(() => '30'));
    expect(lines.length).toBeGreaterThan(0);
  });

  it('owner kararı 27.12.2026, soru 4 (satır 31): paket talebi müvekkile e-postayla gönderilemez; onay açılmaz, neden yazılır', async () => {
    const { id } = (await fromPackage()).body;
    const res = await world.send(office, id);
    expect(res.body).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode: 'PACKAGE_REQUEST_SEND_DISABLED', retryable: false });
    expect(res.body.message).toContain('Hazır paketle açılan masraf talebi');
    expect(await world.approvals(id)).toEqual([]);
    expect(world.smtp.accepted).toHaveLength(0);
    expect((await read(id)).status).toBe('PENDING');
    expect(await db.clientNotification.count({ where: { dedupeKey: { contains: `:ExpenseRequest:${id}:` } } })).toBe(0);
  });

  it('ilk gönderimi kayıtlı paket talebine hatırlatma da gönderilmez', async () => {
    // Gerçek gönderim kanıtı: talep aşama talebi gibi gönderilir, sonra aşama kodu kaldırılır.
    const { id } = (await fromPackage()).body;
    await db.expenseRequest.update({ where: { id }, data: { stageCode: 'SEIZURE' } });
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    await db.expenseRequest.update({ where: { id }, data: { stageCode: null } });
    const approvals = await world.approvals(id);
    const res = await world.post(office.requesterId, `/expense-requests/${id}/send-reminder`, {});
    expect(res.body).toMatchObject({ success: false, reasonCode: 'PACKAGE_REQUEST_SEND_DISABLED' });
    expect(await world.approvals(id)).toEqual(approvals);
    expect(world.smtp.accepted).toHaveLength(1);
  });

  it.each([['OPENING'], ['SEIZURE']])('sistemin açtığı %s aşama talebi paket kodu taşısa da gönderilebilir (karar yalnız pencereden açılan pakete aittir)', async (stageCode) => {
    const { id } = (await fromPackage({ packageCode: stageCode })).body;
    await db.expenseRequest.update({ where: { id }, data: { stageCode } });
    await world.requestAndApprove(office, id);
    expect((await world.send(office, id)).body).toMatchObject({ success: true, newlySent: true });
    expect(world.smtp.accepted).toHaveLength(1);
    const [notification] = await db.clientNotification.findMany({ where: { dedupeKey: { contains: `:ExpenseRequest:${id}:` } } });
    expect(notification.body).toContain('masraf avansı gerekmektedir. Tutar ve ayrıntılar için büromuzla iletişime geçebilirsiniz.');
    expect(notification.body).not.toMatch(/Başvurma|615,40|40,00|noter|660,60/);
  });

  it('e-posta kapısı gevşemez: 0 tutarlı kalemi olan paket talebi ve kalem satırı bulunmayan eski talep gönderilmez; eski talep doldurulmaz', async () => {
    const zero = (await fromPackage({ items: [ITEMS[0], { ...ITEMS[2], finalAmount: 0 }] })).body.id;
    const legacy = await world.createExpense(office, { requestItems: undefined, items: [{ type: 'DIGER', description: 'Eski', amount: 1000 }] });
    const before = await read(legacy);

    for (const id of [zero, legacy]) {
      expect((await world.send(office, id)).body).toMatchObject({ success: false, reasonCode: 'REQUEST_ITEMS_INVALID' });
      expect(await world.approvals(id)).toEqual([]);
    }
    await fromPackage();
    expect(await read(legacy)).toMatchObject({ requestItems: [], packageCode: null, totalSuggested: null, updatedAt: before.updatedAt });
    expect(world.smtp.accepted).toHaveLength(0);
  });

  it('aynı istek anahtarının tekrarı ve eşzamanlı tekrarı ikinci talep ya da kalem satırı yazmaz', async () => {
    const idempotencyKey = randomUUID();
    const replies = [...(await Promise.all([fromPackage({ idempotencyKey }), fromPackage({ idempotencyKey })])), await fromPackage({ idempotencyKey })];
    expect(replies.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(replies.map((r) => r.body.id)).size).toBe(1);
    expect(await db.expenseRequest.count({ where: { tenantId: office.tenantId } })).toBe(1);
    expect(await db.expenseRequestItem.count({ where: { expenseRequest: { tenantId: office.tenantId } } })).toBe(ITEMS.length);
  });

  it.each([
    ['önerilen tutar yok', { itemCode: 'DIGER', label: 'x', finalAmount: 5 }, /Önerilen tutar belirtilmemiş/],
    ['önerilen tutar metin', { itemCode: 'DIGER', label: 'x', suggestedAmount: '5', finalAmount: 5 }, /Önerilen tutar belirtilmemiş/],
    ['kalem kodu boş', { itemCode: ' ', label: 'x', suggestedAmount: 5, finalAmount: 5 }, /kodu ve adı zorunludur/],
    ['kalem adı yok', { itemCode: 'DIGER', suggestedAmount: 5, finalAmount: 5 }, /kodu ve adı zorunludur/],
  ])('%s: 400, hiçbir kayıt yazılmaz', async (_label, item, message) => {
    const res = await fromPackage({ items: [ITEMS[0], item] });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(await db.expenseRequest.count({ where: { tenantId: office.tenantId } })).toBe(0);
    expect(await db.accountingJournalEntry.count({ where: { tenantId: office.tenantId } })).toBe(0);
  });
});
