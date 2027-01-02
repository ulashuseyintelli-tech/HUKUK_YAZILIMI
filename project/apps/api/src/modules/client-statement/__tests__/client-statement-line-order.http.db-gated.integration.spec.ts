// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { randomUUID } from 'node:crypto';
import { statementDetail } from '../../../common/f03-read-fields';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from '../../case-balance/__tests__/client-advance-limit.fixture';

/**
 * Ekstre satırlarının sırası: aynı mahsubun iki bacağı aynı tarihi ve aynı yazım anını taşır. Sıra yazıldığı gibi kalmazsa ara bakiye
 * sütunu ters görünür. Satırların diskteki yeri testte değiştirilir (sıradan bir güncelleme de bunu yapar). Kayıtlar sentetiktir.
 */
describeAdvanceDb('Ekstre satırları aynı andaki kayıtlarda da yazıldığı sırada okunur', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('admin');

  const essence = (body: Row) => body.lines.map((line: Row) => [line.refId, line.lineType, line.debit, line.credit, line.runningBalance]);
  /** Satırları tersten günceller: diskteki sıra tersine döner, içerik değişmez. */
  const reverseOnDisk = async (table: 'ClientStatementLine' | 'ClientOffset', ids: string[]) => {
    for (const id of [...ids].reverse()) await t.db.$executeRawUnsafe(`UPDATE "${table}" SET "id" = "id" WHERE "id" = $1`, id);
  };
  let tenantId: string;
  const offsets = async (count: number) => {
    ({ tenantId } = t.w);
    const link = await t.db.caseClient.findFirstOrThrow({ where: { caseId: t.w.caseId, clientId: t.a } });
    const createdAt = new Date('2026-03-01T09:00:00.000Z');
    const ids: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      ids.push((await t.db.clientOffset.create({ data: {
        tenantId: t.w.tenantId, clientId: t.a, amount: i * 10, currency: 'TRY', kind: 'APPLY', payableCaseId: t.w.caseId, payableCaseClientId: link.id,
        expenseCaseId: t.w.caseId, expenseRequestId: t.w.expenseRequestId, idempotencyKey: `sira-${randomUUID()}`, createdById: t.w.adminId, createdAt,
      } })).id);
    }
    return ids;
  };
  let sequence = 0;
  const create = async (kind: 'client' | 'case') => {
    const range = { periodStart: '2026-02-20T00:00:00.000Z', periodEnd: new Date(Date.parse('2026-03-20T00:00:00.000Z') + (sequence += 1)).toISOString() };
    const res = await t.http.post(t.w.adminId, `/client-statements/${kind}/${kind === 'client' ? t.a : t.w.caseId}`, kind === 'client' ? range : { ...range, clientId: t.a });
    expect([res.status, res.body.code]).toEqual([201, undefined]);
    return res.body as Row;
  };
  afterEach(() => t.db.clientOffset.deleteMany({ where: { tenantId } }));

  it.each(['client', 'case'] as const)('%s ekstresi: kayıtlı belge her okumada aynı sırada gelir, ara bakiye satırları izler', async (kind) => {
    await t.addB();
    await offsets(20);
    const created = await create(kind);
    const lines = essence(created).filter(([refId]: string[]) => refId);
    expect(lines.length).toBeGreaterThanOrEqual(40);
    const stored = await t.db.clientStatementLine.findMany({ where: { statementId: created.id }, orderBy: { id: 'asc' } });
    await reverseOnDisk('ClientStatementLine', stored.map((line) => line.id));
    expect(essence((await t.http.get(t.w.adminId, `/client-statements/${created.id}`)).body)).toEqual(essence(created));
    // Kısıtlı kurulumun okuması aynı sırayı kullanır.
    const limited = await t.db.clientStatement.findUniqueOrThrow({ where: { id: created.id }, select: { lines: { ...statementDetail.lines, select: { id: true } } } });
    expect(limited.lines.map((line: Row) => line.id)).toEqual(created.lines.map((line: Row) => line.id));
  });

  it.each(['client', 'case'] as const)('%s ekstresi: aynı andaki mahsuplar yeniden üretilen belgede de aynı sıradadır', async (kind) => {
    await t.addB();
    const ids = await offsets(5);
    const first = await create(kind);
    await reverseOnDisk('ClientOffset', ids);
    expect(essence(await create(kind))).toEqual(essence(first));
  });

  it('toplu yazılan satırların kimliği yazım sırasını izler (sıralama anahtarı)', async () => {
    await t.addB();
    const { id: statementId } = await create('client');
    await t.db.clientStatementLine.deleteMany({ where: { statementId } });
    const lineDate = new Date('2026-03-01T09:00:00.000Z');
    const refs = Array.from({ length: 3000 }, (_, i) => String(i));
    await t.db.clientStatementLine.createMany({ data: refs.map((refId) => ({ statementId, lineDate, lineType: 'CLIENT_PAYMENT', refId, runningBalance: 0 })) as never });
    const { body } = await t.http.get(t.w.adminId, `/client-statements/${statementId}`);
    expect(body.lines.map((line: Row) => line.refId)).toEqual(refs);
  });
});
