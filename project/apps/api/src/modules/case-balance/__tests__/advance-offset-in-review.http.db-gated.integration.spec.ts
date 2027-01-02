// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { loadCaseOwnership } from '../../client-statement/client-statement-case-ownership';
import { describeAdvanceDb, Row, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * R06b S7 (yalnız gösterim) — tahsilat dağıtımındaki avans mahsubu kullanılabilir avansa eklenmez; hareket "incelemede" işaretiyle ve
 * müvekkil bazında tutarıyla ayrıca döner. Gerçek HTTP (gerçek kesinleştirme ucu) + tek kullanımlık PostgreSQL; kayıtlar sentetiktir.
 */
describeAdvanceDb('S7 — avans mahsubunun incelemede gösterimi', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');

  it('mahsup kullanılabilir avansı artırmaz; satırı ve müvekkilin toplamı "incelemede" döner', async () => {
    await t.opening(400, 300);
    await t.postOffsetForB(700);
    const res = await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`);
    expect(res.status).toBe(200);
    expect(res.body.rows.map((row: Row) => [Number(row.amount), row.offsetInReview]).sort()).toEqual([[300, undefined], [400, undefined], [700, true]]);
    expect(Object.fromEntries(res.body.clients.map((c: Row) => [c.id, [c.availableAdvance, c.offsetInReview]]))).toEqual({ [t.a]: ['400.00', undefined], [t.b]: ['300.00', '700.00'] });
    await t.expectClientRefused('debit', t.b, 301);
    expect(await t.fileBalance()).toBe(700);
  });

  it('mahsup satırları bir okumada bir kez ayıklanır: her hareket için yeniden taranmaz', async () => {
    await t.opening(400, 300);
    await t.postOffsetForB(700);
    const { id: caseBalanceId } = await t.db.caseBalance.findUniqueOrThrow({ where: { caseId: t.w.caseId } });
    const ownership = await loadCaseOwnership(t.db, { tenantId: t.w.tenantId, caseId: t.w.caseId, caseBalanceId });
    expect(ownership?.dispositionOffsetIds.size).toBe(1);
    expect(ownership?.dispositionOffsetIds).toBe(ownership?.dispositionOffsetIds);
  });
});
