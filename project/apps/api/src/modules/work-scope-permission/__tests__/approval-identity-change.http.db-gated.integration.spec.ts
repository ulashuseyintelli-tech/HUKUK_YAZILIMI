/**
 * Mali onayda iki ayrı kişi şartı (kaynak: karar 19 ve S39) — kişinin kimliği karttaki TCKN'dir. İkinci hesabı olan yönetici, talep
 * açtıktan sonra ya da önce kendi kartındaki TCKN'yi değiştirerek ayrı kişi gibi görünememelidir. Kişilerin tümü sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Onay kimliği testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const SECOND_TCKN = '30000000014';
const OTHER_TCKN = '50000000050';

dbDescribe('kart kimliği değişikliği ve mali onay (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let evidence: string;
  let officeId: string;
  let sequence = 0;

  const put = (who: Person, path: string, body: object) => request(w.server).put(`/api${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const outcome = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
  const card = (person: Person) => db.lawyer.findUniqueOrThrow({ where: { id: person.lawyerId } });
  /** Hesabı mali işleme hazırlar: dosyada görevli, iki müvekkilin mali bilgisini görür. */
  const ready = async (person: Person) => {
    await db.caseLawyer.upsert({
      where: { caseId_lawyerId: { caseId: w.ka, lawyerId: person.lawyerId } }, create: { caseId: w.ka, lawyerId: person.lawyerId }, update: {},
    });
    for (const client of [w.a, w.b]) await w.allow(person, client);
    return person;
  };
  const twin = async (tckn: string | null) => {
    const person = await ready(await w.person(`ikiz${++sequence}`, 'ADMIN', 'PARTNER', tckn as string));
    await db.lawyer.update({ where: { id: person.lawyerId }, data: { officeId } });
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
  const decide = (who: Person, id: string, verb = 'approve') => w.post(who, `/office-approvals/${id}/${verb}`, verb === 'approve' ? {} : { note: 'Sentetik ret gerekçesi' });
  const written = (key: string) => db.accountingJournalEntry.count({ where: { tenantId: w.tenantId, sourceId: key } });

  beforeAll(async () => {
    await w.start();
    officeId = (await db.office.create({ data: { tenantId: w.tenantId, name: 'Sentetik büro' } as never })).id;
    await db.lawyer.updateMany({ where: { tenantId: w.tenantId }, data: { officeId } });
    evidence = (await db.caseDocument.create({ data: { caseId: w.ka, documentType: 'OTHER', title: 'Sentetik evrak', mimeType: 'application/pdf' } as never })).id;
  });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  // Sentetik kimlikler sonraki teste taşınmaz (aynı TCKN iki etkin karta yazılamaz).
  afterEach(() => db.lawyer.updateMany({ where: { tenantId: w.tenantId, surname: { contains: 'ikiz' } }, data: { tckn: null } }));
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin, w.second);
    for (const person of [w.admin, w.second]) await ready(person);
  });

  it('ikinci hesap kendi kartındaki TCKN değerini değiştiremez; talep aynı kişiye ait sayılmayı sürdürür ve fiş yazılmaz', async () => {
    const same = await twin(SECOND_TCKN);
    const asked = await ask(same);
    expect(outcome(await decide(w.second, asked.id))).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    for (const tckn of [OTHER_TCKN, '']) {
      expect(outcome(await put(same, `/lawyers/${same.lawyerId}`, { tckn }))).toEqual([403, 'APPROVAL_IDENTITY_PROTECTED']);
    }
    expect((await card(same)).tckn).toBe(SECOND_TCKN);
    expect(outcome(await decide(w.second, asked.id))).toEqual([400, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await written(asked.key)).toBe(0);
  });

  it('kimliği boş kart da başka yöneticiye kapalıdır; aynı değeri geri göndermek ve öteki alanlar açıktır', async () => {
    const empty = await twin(null);
    expect(outcome(await put(empty, `/lawyers/${empty.lawyerId}`, { tckn: OTHER_TCKN }))).toEqual([403, 'APPROVAL_IDENTITY_PROTECTED']);
    expect((await card(empty)).tckn).toBeNull();
    const plain = await twin('70000000096');
    expect((await put(plain, `/lawyers/${plain.lawyerId}`, { tckn: '70000000096', phone: '02120000003' })).status).toBe(200);
    // Mali yetki sahibi düzeltebilir; giriş hesabı olmayan kart onay tarafı değildir, her yönetici düzeltir.
    expect((await put(w.admin, `/lawyers/${empty.lawyerId}`, { tckn: OTHER_TCKN })).status).toBe(200);
    const loose = await db.lawyer.create({ data: { tenantId: w.tenantId, officeId, name: 'Sentetik', surname: 'ikizhesapsiz', lawyerRank: 'LAWYER' } as never });
    expect((await put(plain, `/lawyers/${loose.id}`, { tckn: '40000000082' })).status).toBe(200);
  });

  it('mali yetki sahibi kurulmamış büroda yönetici kart kimliğini yazabilir', async () => {
    const person = await twin(null);
    await w.revokeAll();
    expect((await put(person, `/lawyers/${person.lawyerId}`, { tckn: OTHER_TCKN })).status).toBe(200);
  });

  it('personel kartındaki kimlik de aynı kurala bağlıdır', async () => {
    const email = `personel-${w.suffix}@example.test`;
    const user = await db.user.create({ data: { tenantId: w.tenantId, email, name: 'Sentetik', surname: 'Personel', role: 'USER' } as never });
    const staff = await db.staffMember.create({ data: { tenantId: w.tenantId, userId: user.id, officeId, firstName: 'Sentetik', lastName: 'Personel', staffType: 'OFIS_KATIBI', tckn: '60000000028' } as never });
    const other = await twin('70000000096');
    expect(outcome(await put(other, `/staff/${staff.id}`, { tckn: OTHER_TCKN }))).toEqual([403, 'APPROVAL_IDENTITY_PROTECTED']);
    expect((await put(other, `/staff/${staff.id}`, { tckn: '600****28', phone: '02120000004' })).status).toBe(200);
    expect((await db.staffMember.findUniqueOrThrow({ where: { id: staff.id } })).tckn).toBe('60000000028');
    expect((await put(w.admin, `/staff/${staff.id}`, { tckn: OTHER_TCKN })).status).toBe(200);
    const replaced = await db.auditLog.findMany({ where: { tenantId: w.tenantId, action: 'APPROVAL_IDENTITY_REPLACED', entityType: 'USER', entityId: user.id } });
    expect(replaced).toHaveLength(1);
  });

  it('talepten sonra tarafın kimliği değiştiyse talep onaylanamaz, reddedilebilir; ilk kez doldurulan kimlik talebi kapatmaz', async () => {
    const requester = await twin('70000000096');
    const [stale, second] = [await ask(requester), await ask(requester)];
    expect((await put(w.admin, `/lawyers/${requester.lawyerId}`, { tckn: OTHER_TCKN })).status).toBe(200);
    expect(outcome(await decide(w.second, stale.id))).toEqual([409, 'OFFICE_APPROVAL_IDENTITY_CHANGED']);
    expect(await written(stale.key)).toBe(0);
    expect((await decide(w.second, second.id, 'reject')).status).toBeLessThan(300);
    const fresh = await ask(requester);
    expect((await decide(w.second, fresh.id)).status).toBeLessThan(300);
    expect(await written(fresh.key)).toBe(1);

    const blank = await twin(null);
    const waiting = await ask(blank);
    expect(outcome(await decide(w.second, waiting.id))).toEqual([403, 'APPROVAL_IDENTITY_UNPROVEN']);
    expect((await put(w.admin, `/lawyers/${blank.lawyerId}`, { tckn: '40000000082' })).status).toBe(200);
    expect((await decide(w.second, waiting.id)).status).toBeLessThan(300);
    expect(await written(waiting.key)).toBe(1);
  });

  it('avukat kartındaki TCKN değişikliği kim, ne zaman ve hangi kart bilgisiyle iz bırakır; kimlik değeri ize yazılmaz', async () => {
    const loose = await db.lawyer.create({ data: { tenantId: w.tenantId, officeId, name: 'Sentetik', surname: 'ikizhesapsiz', lawyerRank: 'LAWYER' } as never });
    const trail = () => db.auditLog.findMany({ where: { tenantId: w.tenantId, entityType: 'LAWYER', entityId: loose.id } });
    expect((await put(w.admin, `/lawyers/${loose.id}`, { phone: '02120000005' })).status).toBe(200);
    expect(await trail()).toEqual([]);
    expect((await put(w.admin, `/lawyers/${loose.id}`, { tckn: OTHER_TCKN })).status).toBe(200);
    expect((await put(w.admin, `/lawyers/${loose.id}`, { tckn: OTHER_TCKN, phone: '02120000006' })).status).toBe(200);
    const rows = await trail();
    expect(rows.map((row) => [row.action, row.userId, row.metadata])).toEqual([['LAWYER_IDENTITY_CHANGED', w.admin.userId, { changedFields: ['tckn'] }]]);
    expect(JSON.stringify(rows)).not.toContain(OTHER_TCKN);
  });
});
