import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CollectionCancelWorld } from '../../collection/__tests__/collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Mali inceleme M-3: haricî dosyadan gelen tahsilat iptal edilince haricî dosyanın tutarı, son tahsilat günü ve SİSTEMİN yazdığı durumu
 * aynı işlemde düzelir. Avukatın elle kapattığı dosya açılmaz; önceki durum yalnız denetim izinden geri konur, uydurulmaz.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('External case receipt cancel requires disposable TEST_DATABASE_URL in CI.');

const CANCELLED_RECEIPT = [409, 'EXTERNAL_RECEIPT_CANCELLED', 'Bu tahsilat bu dosyaya daha önce girilmiş ve iptal edilmiş; yeniden kaydedilmedi.'];

(url ? describe : describe.skip)('haricî dosya tahsilatının iptali (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const view = async (id: string) => {
    const row = await db.externalCase.findUniqueOrThrow({ where: { id } });
    return [Number(row.receivedAmount), row.attachmentStatus, row.closureReason, row.lastReceivedAt?.toISOString().slice(0, 10) ?? null];
  };
  const transitions = async (id: string) => (await db.auditLog.findMany({ where: { tenantId: w.tenantId, entityId: id, action: 'EXTERNAL_CASE_STATUS_TRANSITIONED' }, orderBy: { createdAt: 'asc' } }))
    .map((row) => { const m = row.metadata as Record<string, unknown>; return [m.fromStatus, m.toStatus, m.statusSource]; });

  it('tek tahsilatın iptali: tutar sıfırlanır, tam tahsilatla kapanan dosya tahsilattan önceki durumuna döner', async () => {
    const id = await w.external(await w.file());
    const collectionId = await w.received(id, 777.43, '2026-11-10');
    expect(await view(id)).toEqual([777.43, 'KAPANDI', 'FULLY_COLLECTED', '2026-11-10']);
    await w.cancel(collectionId);
    expect(await view(id)).toEqual([0, 'HACIZ_KONDU', null, null]);
    expect(await transitions(id)).toEqual([['HACIZ_KONDU', 'KAPANDI', 'SYSTEM_DERIVED'], ['KAPANDI', 'HACIZ_KONDU', 'SYSTEM_DERIVED']]);
    const { notes } = await db.externalCase.findUniqueOrThrow({ where: { id } });
    expect(notes).toMatch(/iptal/i);
    expect((await w.remove(w.admin, `/external-cases/${id}`)).body.code).toBe('EXTERNAL_CASE_HAS_FINANCIAL_MOVEMENT');
  });

  it('iki tahsilattan sonuncusunun iptali: kalan tutar ve kalan son gün; dosya yeniden tahsilat aşamasındadır', async () => {
    const id = await w.external(await w.file());
    const first = await w.received(id, 300, '2026-11-10');
    const second = await w.received(id, 477.43, '2026-11-12');
    expect(await view(id)).toEqual([777.43, 'KAPANDI', 'FULLY_COLLECTED', '2026-11-12']);
    await w.cancel(second);
    expect(await view(id)).toEqual([300, 'TAHSIL_BASLADI', null, '2026-11-10']);
    await w.cancel(first);
    expect(await view(id)).toEqual([0, 'HACIZ_KONDU', null, null]);
  });

  it('iptalden sonra gelen yeni tahsilat dosyayı yeniden ilerletir', async () => {
    const id = await w.external(await w.file());
    await w.cancel(await w.received(id, 777.43, '2026-11-10'));
    await w.received(id, 777.43, '2026-11-15');
    expect(await view(id)).toEqual([777.43, 'KAPANDI', 'FULLY_COLLECTED', '2026-11-15']);
  });

  it('avukatın elle kapattığı dosyanın durumu ve kapanış nedeni değişmez; yalnız tutar düzelir', async () => {
    const id = await w.external(await w.file());
    const collectionId = await w.received(id, 300, '2026-11-10');
    const closed = await w.post(w.admin, `/external-cases/${id}/close`, { expectedStatus: 'TAHSIL_BASLADI', closureReason: 'NEGATIVE_RESPONSE' });
    expect([closed.status, closed.body.status]).toEqual([201, 'TRANSITIONED']);
    await w.cancel(collectionId);
    expect(await view(id)).toEqual([0, 'KAPANDI', 'NEGATIVE_RESPONSE', null]);
  });

  it('önceki durumun izi yoksa durum uydurulmaz: dosya tahsilat aşamasında kalır, tutar düzelir', async () => {
    const id = await w.external(await w.file());
    const collectionId = await w.received(id, 300, '2026-11-10');
    await db.auditLog.deleteMany({ where: { tenantId: w.tenantId, entityId: id } });
    await w.cancel(collectionId);
    expect(await view(id)).toEqual([0, 'TAHSIL_BASLADI', null, null]);
  });

  it('pasif borçlunun haricî dosyasında da iptal işler ve tutar düzelir', async () => {
    const file = await w.file();
    const id = await w.external(file);
    const collectionId = await w.received(id, 777.43, '2026-11-10');
    await db.caseDebtor.update({ where: { id: file.caseDebtorId }, data: { lifecycleStatus: 'PASSIVE' } });
    await w.cancel(collectionId);
    expect((await view(id)).slice(0, 2)).toEqual([0, 'HACIZ_KONDU']);
  });

  it('iptal edilmiş makbuzun tekrar gönderilmesi açıkça reddedilir; haricî dosya ve tahsilat sayısı değişmez', async () => {
    const id = await w.external(await w.file());
    const key = randomUUID();
    await w.cancel(await w.received(id, 777.43, '2026-11-10', key));
    const before = await db.externalCase.findUniqueOrThrow({ where: { id } });
    const again = await w.receive(id, 777.43, '2026-11-10', key);
    expect([again.status, again.body.code, again.body.message]).toEqual(CANCELLED_RECEIPT);
    expect(await db.externalCase.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(await db.collection.count({ where: { sourceId: { startsWith: `${id}:` } } })).toBe(1);
  });

  it('ekrandaki gibi anahtarsız giriş: aynı bilgi, giren kim olursa olsun açık ret alır; farklı bilgi yeni tahsilattır', async () => {
    const id = await w.external(await w.file());
    const enter = (who: typeof w.admin, body: object) => w.post(who, `/external-cases/${id}/collection`, { amount: 300, date: '2026-11-10', notes: 'Sentetik dekont 1', ...body });
    expect((await enter(w.admin, {})).status).toBe(201);
    // İptal edilmemiş makbuzun tekrarı bugünkü gibi aynı kaydı döner; ikinci tahsilat doğmaz.
    expect((await enter(w.admin, {})).status).toBe(201);
    const receipts = () => db.collection.findMany({ where: { sourceId: { startsWith: `${id}:` } }, select: { id: true, status: true }, orderBy: { createdAt: 'asc' } });
    expect(await receipts()).toHaveLength(1);
    await w.cancel((await receipts())[0].id);
    const before = await db.externalCase.findUniqueOrThrow({ where: { id } });
    for (const who of [w.admin, w.second]) {
      const again = await enter(who, {});
      expect([again.status, again.body.code, again.body.message]).toEqual(CANCELLED_RECEIPT);
    }
    expect([await receipts(), await db.externalCase.findUniqueOrThrow({ where: { id } })]).toEqual([[{ id: expect.any(String), status: 'CANCELLED' }], before]);
    expect((await enter(w.admin, { notes: 'Sentetik dekont 2' })).status).toBe(201);
    expect((await receipts()).map(({ status }) => status)).toEqual(['CANCELLED', 'CONFIRMED']);
  });

  it('soru 25-A: notunda teminat geçen haricî dosya parası onaylanmadan tahsilat olmaz; alınan tutar değişmez', async () => {
    const id = await w.external(await w.file());
    const before = await db.externalCase.findUniqueOrThrow({ where: { id } });
    const enter = (body: object) => w.post(w.admin, `/external-cases/${id}/collection`, { amount: 300, date: '2026-11-10', notes: 'İcra teminatı', ...body });
    const refused = await enter({});
    expect([refused.status, refused.body.code]).toEqual([409, 'COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT']);
    expect(await db.externalCase.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(await db.collection.count({ where: { sourceId: { startsWith: `${id}:` } } })).toBe(0);
    expect((await enter({ confirmedNotSecurityDeposit: true })).status).toBe(201);
    expect((await view(id))[0]).toBe(300);
  });

  it('iptal ile yeni tahsilat aynı anda: tutar yalnız geçerli tahsilatların toplamıdır', async () => {
    for (let i = 0; i < 8; i++) {
      const id = await w.external(await w.file());
      const approval = await w.requestCancel(await w.received(id, 300, '2026-11-10'));
      const [cancelled, added] = await Promise.all([
        new Promise((resolve) => setTimeout(resolve, i * 10)).then(() => w.approve(approval)), w.receive(id, 477.43, '2026-11-12'),
      ]);
      expect([i, cancelled.status, added.status]).toEqual([i, 201, 201]);
      expect(await view(id)).toEqual([477.43, 'TAHSIL_BASLADI', null, '2026-11-12']);
    }
  });

  it('başka dosyanın tahsilatı bu haricî dosyayı kaynak gösteremez; olmayan kaynakla aynı yanıtı alır', async () => {
    const [id, foreign] = [await w.external(await w.file()), await w.file()];
    const answers = [await w.receiveDirect(foreign.caseId, `${id}:x`, 111.11), await w.receiveDirect(foreign.caseId, 'olmayan:x', 111.11)];
    expect(answers.map((res) => res.status)).toEqual([404, 404]);
    expect(answers[0].body.message).toBe(answers[1].body.message);
    expect(await db.collection.count({ where: { caseId: foreign.caseId } })).toBe(0);
  });

  it('başka dosyada duran eski bir kayıt bu haricî dosyayı kaynak gösterse de toplamına girmez; iptali ona dokunmaz', async () => {
    const [id, foreign] = [await w.external(await w.file()), await w.file()];
    const own = await w.received(id, 300, '2026-11-10');
    const res = await w.post(w.admin, `/cases/${foreign.caseId}/collections`, { idempotencyKey: randomUUID(), amount: 111.11, type: 'TAHSILAT', channel: 'BANKA', date: '2026-12-01' });
    expect(res.status).toBe(201);
    const { id: strayId } = await db.collection.findFirstOrThrow({ where: { caseId: foreign.caseId } });
    await db.collection.update({ where: { id: strayId }, data: { sourceType: 'EXTERNAL_CASE', sourceId: `${id}:x` } });
    await w.cancel(own);
    expect(await view(id)).toEqual([0, 'HACIZ_KONDU', null, null]);
    const before = await db.externalCase.findUniqueOrThrow({ where: { id } });
    await w.cancel(strayId);
    expect(await db.externalCase.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });

  it('dosyanın kendi tahsilatının iptali haricî dosyaya dokunmaz', async () => {
    const file = await w.file();
    const id = await w.external(file);
    await w.received(id, 300, '2026-11-10');
    const own = await w.post(w.admin, `/cases/${file.caseId}/collections`, { idempotencyKey: randomUUID(), amount: 100, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-11' });
    expect(own.status).toBe(201);
    const before = await db.externalCase.findUniqueOrThrow({ where: { id } });
    await w.cancel((await db.collection.findFirstOrThrow({ where: { caseId: file.caseId, amount: 100 } })).id);
    expect(await db.externalCase.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });
});
