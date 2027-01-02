/**
 * Onay kimliğini hesaba bağlama ve değişen kimliğin gelen kutusundaki görünümü (kaynak: karar 19 ve S39). Kartsız yönetici, başka TCKN
 * yazılı bir kartı kendi hesabına bağlayarak ayrı kişi gibi görünememelidir. Kişilerin tümü sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Kart bağlama kimliği testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SECOND_TCKN = '30000000014';
const OTHER_TCKN = '50000000050';

dbDescribe('onay kimliğini karta bağlama ve gelen kutusu (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let evidence: string;
  let officeId: string;
  let sequence = 0;
  /** Kartlı yönetici; mali yetkisi yoktur. */
  let actor: Person;

  const put = (who: Person, path: string, body: object) => request(w.server).put(`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  /** Hesabı mali işleme hazırlar: dosyada görevli, iki müvekkilin mali bilgisini görür. */
  const ready = async (person: Person) => {
    await db.caseLawyer.upsert({
      where: { caseId_lawyerId: { caseId: w.ka, lawyerId: person.lawyerId } }, create: { caseId: w.ka, lawyerId: person.lawyerId }, update: {},
    });
    for (const client of [w.a, w.b]) await w.allow(person, client);
    return person;
  };
  const ask = async (who: Person) => {
    const key = `kimlik-${++sequence}`;
    const res = await w.post(who, '/accounting-journal/entries/manual-adjustments', {
      idempotencyKey: key, sourceName: 'deneme', reason: 'Sentetik deneme gerekçesi', caseId: w.ka, evidenceRef: evidence, amount: '777.43', currency: 'TRY',
      lines: ['DEBIT', 'CREDIT'].map((direction, i) => ({
        accountCode: i ? 'CASH_CLEARING' : 'CLIENT_PAYABLE', direction, amount: '777.43', caseId: w.ka, clientId: w.a, caseClientId: w.ids.get('caseClient:KA'),
      })),
    });
    expect([res.status, typeof res.body.officeApprovalRequestId]).toEqual([expect.any(Number), 'string']);
    return { key, id: res.body.officeApprovalRequestId as string };
  };
  const approve = (who: Person, id: string) => w.post(who, `/office-approvals/${id}/approve`, {});

  beforeAll(async () => {
    await w.start();
    officeId = (await db.office.create({ data: { tenantId: w.tenantId, name: 'Sentetik büro' } as never })).id;
    await db.lawyer.updateMany({ where: { tenantId: w.tenantId }, data: { officeId } });
    evidence = (await db.caseDocument.create({ data: { caseId: w.ka, documentType: 'OTHER', title: 'Sentetik evrak', mimeType: 'application/pdf' } as never })).id;
    actor = await w.person('baglayan', 'ADMIN', 'PARTNER', '70000000096');
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin, w.second);
    for (const person of [w.admin, w.second, actor]) await ready(person);
  });

  /** Kartı ve oturumu olmayan etkin yönetici hesabı. */
  const bare = () => db.user.create({
    data: { tenantId: w.tenantId, email: `kartsiz${++sequence}-${w.suffix}@example.test`, name: 'Sentetik', surname: 'Kartsız', role: 'ADMIN' } as never,
  });
  const link = (who: Person, body: object) => w.post(who, '/auth/account-card-links', body);
  const linkTrail = (userId: string) => db.auditLog.count({ where: { tenantId: w.tenantId, action: 'USER_CARD_LINKED', entityId: userId } });

  it('kartsız yönetici kendi hesabına kimlikli kart bağlayıp ayrı kişi olamaz; bağlamayı mali yetki sahibi yapar', async () => {
    // Denetimdeki kurulum: müvekkil mali görme izni verilmiş, sonradan kartsız kalmış yönetici hesabı.
    const self = await ready(await w.person('sonradankartsiz', 'ADMIN', 'PARTNER', null as never));
    await db.lawyer.update({ where: { id: self.lawyerId }, data: { userId: null, isActive: false } });
    const created = await w.post(self, '/lawyers', { name: 'Sentetik', surname: 'İkinci kart', lawyerRank: 'PARTNER', tckn: OTHER_TCKN });
    expect(created.status).toBe(201);
    const lawyerId = (await db.lawyer.findFirstOrThrow({ where: { tenantId: w.tenantId, tckn: OTHER_TCKN } })).id;
    expect(outcome(await link(self, { userId: self.userId, lawyerId }))).toEqual([403, 'APPROVAL_IDENTITY_LINK_PROTECTED']);
    // Başka hesap adına bağlayan yönetici de aynı yanıtı alır; yönetici olmayan ikinci mali yetkiliye uç kapalıdır.
    expect((await link(w.second, { userId: self.userId, lawyerId })).status).toBe(403);
    expect(outcome(await link(actor, { userId: self.userId, lawyerId }))).toEqual([403, 'APPROVAL_IDENTITY_LINK_PROTECTED']);
    expect((await db.lawyer.findUniqueOrThrow({ where: { id: lawyerId } })).userId).toBeNull();
    expect(await linkTrail(self.userId)).toBe(0);
    expect(await db.officeApprovalRequest.count({ where: { tenantId: w.tenantId, requesterUserId: self.userId } })).toBe(0);
    expect((await link(w.admin, { userId: self.userId, lawyerId })).status).toBe(201);
    expect(await linkTrail(self.userId)).toBe(1);
  });

  it('kimlikli personel kartı da yalnız mali yetki sahibince bağlanır; TCKN yazılmamış kartı yönetici bağlar ama dolduramaz', async () => {
    const [first, second] = [await bare(), await bare()];
    const staff = (lastName: string, tckn: string | null) => db.staffMember.create({
      data: { tenantId: w.tenantId, officeId, firstName: 'Sentetik', lastName, staffType: 'OFIS_KATIBI', tckn } as never,
    });
    const proven = await staff('Kimlikli', '80000000064');
    expect(outcome(await link(actor, { userId: first.id, staffMemberId: proven.id }))).toEqual([403, 'APPROVAL_IDENTITY_LINK_PROTECTED']);
    expect((await link(w.admin, { userId: first.id, staffMemberId: proven.id })).status).toBe(201);
    const blank = await staff('Kimliksiz', null);
    expect((await link(actor, { userId: second.id, staffMemberId: blank.id })).status).toBe(201);
    expect(outcome(await put(actor, `/staff/${blank.id}`, { tckn: OTHER_TCKN }))).toEqual([403, 'APPROVAL_IDENTITY_PROTECTED']);
  });

  it('mali yetki sahibi kurulmamış büroda yönetici kimlikli kartı bağlar', async () => {
    const account = await bare();
    const card = await db.lawyer.create({ data: { tenantId: w.tenantId, officeId, name: 'Sentetik', surname: 'Kimlikli', lawyerRank: 'LAWYER', tckn: '60000000028' } as never });
    await w.revokeAll();
    expect((await link(actor, { userId: account.id, lawyerId: card.id })).status).toBe(201);
  });

  it('kimliği değişen tarafın talebi gelen kutusunda onaylanabilir görünmez ve nedeni yazılır', async () => {
    const requester = actor;
    const inbox = async (who: Person, id: string) => {
      const res = await request(w.server).get('/api/office-approvals/inbox').set('Authorization', `Bearer ${who.token}`);
      return ((res.body.data ?? res.body) as { id: string }[]).find((row) => row.id === id);
    };
    const [stale, other] = [await ask(requester), await ask(w.admin)];
    expect(await inbox(w.second, stale.id)).toMatchObject({ canDecide: true });
    expect((await put(w.admin, `/lawyers/${requester.lawyerId}`, { tckn: '90000000032' })).status).toBe(200);
    for (const who of [w.second, w.admin]) {
      expect(await inbox(who, stale.id)).toMatchObject({ canDecide: false, independentApproverCount: null, blockedReason: 'APPROVAL_IDENTITY_CHANGED' });
    }
    // Değişiklikten sonra açılan talep ve başkasının talebi etkilenmez.
    const fresh = await ask(requester);
    for (const id of [fresh.id, other.id]) {
      const row = await inbox(w.second, id);
      expect(row).toMatchObject({ canDecide: true });
      expect(row).not.toHaveProperty('blockedReason');
    }
    // Tek uygun onaycının kimliği değişirse de onay 409 verir; ekran aynı nedeni gösterir.
    expect((await put(w.admin, `/lawyers/${w.second.lawyerId}`, { tckn: '40000000082' })).status).toBe(200);
    try {
      expect(await inbox(w.second, other.id)).toMatchObject({ canDecide: false, independentApproverCount: 0, blockedReason: 'APPROVAL_IDENTITY_CHANGED' });
      expect(outcome(await approve(w.second, other.id))).toEqual([409, 'OFFICE_APPROVAL_IDENTITY_CHANGED']);
    } finally {
      await db.lawyer.update({ where: { id: w.second.lawyerId }, data: { tckn: SECOND_TCKN } });
    }
  });
});
