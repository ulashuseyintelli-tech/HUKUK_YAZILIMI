import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CollectionCancelWorld } from '../../collection/__tests__/collection-cancel-world.fixture';

jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('stub'); } }));

/**
 * Mali inceleme M-2, owner kararı 27.12.2026 ("Mali hareket bulunan dosyalarda kalıcı silme olmayacak"): tahsilatı olan, sonradan iptal
 * edilmiş olsa bile, haricî dosya kalıcı silinmez. Silme ile yeni tahsilat aynı satırda sıraya girer; silmenin izi kalır.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('External case delete requires disposable TEST_DATABASE_URL in CI.');

(url ? describe : describe.skip)('haricî dosyanın kalıcı silinmesi (HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new CollectionCancelWorld(db, url!);
  beforeAll(() => w.start());
  afterAll(async () => { await w.stop(); await db.$disconnect(); });

  const REFUSED = [400, 'EXTERNAL_CASE_HAS_FINANCIAL_MOVEMENT'];
  const remove = async (id: string) => { const res = await w.remove(w.admin, `/external-cases/${id}`); return [res.status, res.body.code]; };
  const exists = (id: string) => db.externalCase.count({ where: { id } });

  it('tahsilat kaydı varken, haricî dosyanın tutarı sıfır yazılmış olsa da silinmez', async () => {
    const id = await w.external(await w.file());
    await w.received(id, 777.43, '2026-11-10');
    expect(await remove(id)).toEqual(REFUSED);
    await db.externalCase.update({ where: { id }, data: { receivedAmount: 0 } });
    expect(await remove(id)).toEqual(REFUSED);
    expect(await exists(id)).toBe(1);
  });

  it('tek tahsilatı iptal edilmiş haricî dosya silinmez; ret iletisi iptal etmeye yönlendirmez', async () => {
    const id = await w.external(await w.file());
    await w.cancel(await w.received(id, 777.43, '2026-11-10'));
    await db.externalCase.update({ where: { id }, data: { receivedAmount: 0 } });
    const res = await w.remove(w.admin, `/external-cases/${id}`);
    expect([res.status, res.body.code]).toEqual(REFUSED);
    expect(res.body.message).toMatch(/kapat/);
    expect(res.body.message).not.toMatch(/iptal edin/);
    expect(await exists(id)).toBe(1);
  });

  it('eski biçimli kaynak kimliği (makbuz eki olmayan) ve tahsilat satırı bulunmayan tutar da hareket sayılır', async () => {
    const file = await w.file();
    const id = await w.external(file);
    const collectionId = await w.received(id, 777.43, '2026-11-10');
    await db.collection.update({ where: { id: collectionId }, data: { sourceId: id } });
    await db.externalCase.update({ where: { id }, data: { receivedAmount: 0 } });
    expect(await remove(id)).toEqual(REFUSED);
    const legacy = await w.external(file);
    await db.externalCase.update({ where: { id: legacy }, data: { receivedAmount: 12.34 } });
    expect(await remove(legacy)).toEqual(REFUSED);
  });

  it('hareketsiz haricî dosya silinir ve silmenin izi kalır; komşu kaydın tahsilatı engel olmaz', async () => {
    const file = await w.file();
    const [id, other] = [await w.external(file), await w.external(file)];
    await w.received(other, 777.43, '2026-11-10');
    expect((await w.remove(w.admin, `/external-cases/${id}`)).status).toBe(200);
    expect([await exists(id), await exists(other)]).toEqual([0, 1]);
    const logs = await db.auditLog.findMany({ where: { tenantId: w.tenantId, entityId: id, action: 'EXTERNAL_CASE_DELETED' } });
    expect(logs).toHaveLength(1);
    expect([logs[0].userId, logs[0].entityType]).toEqual([w.admin.userId, 'EXTERNAL_CASE']);
    expect(logs[0].metadata).toMatchObject({ caseDebtorId: file.caseDebtorId, attachmentStatus: 'HACIZ_KONDU' });
  });

  it('tahsilat ile silme aynı anda: sahipsiz tahsilat kalmaz', async () => {
    for (let i = 0; i < 16; i++) {
      const id = await w.external(await w.file());
      const receipt = w.receive(id, 777.43, '2026-11-10').then((res) => res.status);
      await new Promise((resolve) => setTimeout(resolve, i * 8));
      const [removed] = await remove(id);
      const [status, left, collections] = [await receipt, await exists(id), await db.collection.count({ where: { tenantId: w.tenantId, sourceId: { startsWith: `${id}:` } } })];
      // Ya silme kazanır (tahsilat yazılmaz) ya tahsilat kazanır (dosya durur).
      expect([i, removed, status, left, collections]).toEqual(removed === 200 ? [i, 200, 404, 0, 0] : [i, 400, 201, 1, 1]);
    }
  });

  it('genel tahsilat ucundan haricî dosya kaynağıyla yazılan tahsilat ile silme aynı anda: sahipsiz tahsilat kalmaz', async () => {
    for (let i = 0; i < 16; i++) {
      const file = await w.file();
      const id = await w.external(file);
      const receipt = w.receiveDirect(file.caseId, id, 777.43).then((res) => res.status);
      await new Promise((resolve) => setTimeout(resolve, i * 8));
      const [removed] = await remove(id);
      const [status, left, collections] = [await receipt, await exists(id), await db.collection.count({ where: { caseId: file.caseId } })];
      expect([i, removed, status, left, collections]).toEqual(removed === 200 ? [i, 200, 404, 0, 0] : [i, 400, 201, 1, 1]);
    }
  });
});
