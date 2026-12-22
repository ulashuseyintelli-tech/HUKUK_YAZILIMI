/**
 * F07 R03 PR-2 (§3.4) — masraf kapısı aday süzgeçlerinde OVERDUE, DB'siz birim testi.
 *
 * Ölçülen katman: `ExpenseGateService` (taklit Prisma + taklit kalan hesabı). Kapının iki aday süzgeci vardır:
 * `evaluateGate` (liste) ve eski yol (`count`; kalan-bazlı karar kapalıyken). Vadesi geçmiş diye işaretlenen (OVERDUE)
 * ödenmemiş zorunlu talep iki süzgeçte de aday kalmalıdır; bayrağın iki değerindeki karar kuralı DEĞİŞMEZ
 * (kapalı: her aday kilitler; açık: yalnız ortak kalanı pozitif aday kilitler). Gerçek HTTP + PostgreSQL kanıtı:
 * expense-overdue-gate.http.db-gated.integration.spec.ts.
 */
import { Prisma } from '@prisma/client';
import { EXPENSE_GATE_OPEN_STATUSES, ExpenseGateService } from '../expense-gate.service';

const D = (n: number) => new Prisma.Decimal(n);
const FLAG = 'EXPENSE_REMAINING_GATE_ENABLED';

function makeService(remaining: number) {
  const overdueRow = { id: 'er-overdue', tenantId: 'tenant-1', stageCode: 'OPENING', totalAmount: D(100), paidTotal: D(0), status: 'OVERDUE' };
  const prisma = {
    case: { findFirst: jest.fn().mockResolvedValue({ id: 'case-1' }) },
    expenseRequest: {
      // Taklit, süzgeci gerçekten uygular: OVERDUE süzgeçte yoksa satır DÖNMEZ (bugünkü kusur böyle görünür olur)
      findMany: jest.fn().mockImplementation(async (query: { where: { status: { in: string[] } } }) =>
        query.where.status.in.includes('OVERDUE') ? [overdueRow] : []),
      count: jest.fn().mockImplementation(async (query: { where: { status: { in: string[] } } }) =>
        query.where.status.in.includes('OVERDUE') ? 1 : 0),
    },
  };
  const readService = { computeExpenseRemaining: jest.fn().mockResolvedValue(D(remaining)) };
  return { svc: new ExpenseGateService(prisma as never, readService as never), prisma, readService };
}

describe('F07 R03 PR-2 — masraf kapısı: OVERDUE aday süzgeçlerinde', () => {
  const originalFlag = process.env[FLAG];
  beforeEach(() => {
    delete process.env[FLAG];
  });
  afterAll(() => {
    if (originalFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = originalFlag;
  });

  it('aday kümesi: PENDING, SENT, REMINDED, PARTIAL ve OVERDUE; LAWYER_PAID (K5) ve RECEIVED (K18) eklenmez', () => {
    expect([...EXPENSE_GATE_OPEN_STATUSES]).toEqual(['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE']);
  });

  describe('kalan-bazlı karar KAPALI (eski kural: her aday kilitler)', () => {
    it('checkGate: ödenmemiş zorunlu OVERDUE talep kapıyı kilitler; gösterilen kalan toplam − ödenen', async () => {
      const { svc, prisma } = makeService(100);

      const gate = await svc.checkGate('case-1', 'tenant-1');

      expect(gate.isBlocked).toBe(true);
      expect(gate.blockingExpenses).toEqual([
        { id: 'er-overdue', stageCode: 'OPENING', totalAmount: 100, paidTotal: 0, remaining: 100, status: 'OVERDUE' },
      ]);
      expect(prisma.expenseRequest.findMany.mock.calls[0][0].where).toEqual({
        caseId: 'case-1', tenantId: 'tenant-1', gateType: 'BLOCKING', status: { in: ['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'] },
      });
    });

    it('eski yol (count): OVERDUE talep varken kilide tabi işlem yapılamaz; muaf işlem etkilenmez', async () => {
      const { svc, prisma } = makeService(100);

      expect(await svc.canPerformUyapAction('case-1', 'SEND', 'tenant-1')).toBe(false);
      expect(await svc.isUyapBlocked('case-1', 'tenant-1')).toBe(true);
      expect(await svc.canPerformUyapAction('case-1', 'VIEW', 'tenant-1')).toBe(true);

      expect(prisma.expenseRequest.findMany).not.toHaveBeenCalled(); // bayrak kapalıyken eski yol yalnız sayar
      for (const [query] of prisma.expenseRequest.count.mock.calls) {
        expect(query.where.status).toEqual({ in: ['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'] });
      }
    });

    it('mahsup / iadeyle kapanmış (kalan 0) OVERDUE talep bayrak kapalıyken yine kilitler (eski kural korunur)', async () => {
      const { svc } = makeService(0);

      expect((await svc.checkGate('case-1', 'tenant-1')).isBlocked).toBe(true);
      expect(await svc.canPerformUyapAction('case-1', 'SEND', 'tenant-1')).toBe(false);
    });
  });

  describe('kalan-bazlı karar AÇIK (yalnız ortak kalanı pozitif aday kilitler)', () => {
    beforeEach(() => {
      process.env[FLAG] = 'true';
    });

    it('ortak kalanı pozitif OVERDUE talep kilitler; gösterilen kalan ortak kalandır; eski yol aynı kararı verir', async () => {
      const { svc, prisma } = makeService(40);

      const gate = await svc.checkGate('case-1', 'tenant-1');

      expect(gate.isBlocked).toBe(true);
      expect(gate.blockingExpenses).toEqual([
        { id: 'er-overdue', stageCode: 'OPENING', totalAmount: 100, paidTotal: 0, remaining: 40, status: 'OVERDUE' },
      ]);
      expect(await svc.canPerformUyapAction('case-1', 'SEND', 'tenant-1')).toBe(false);
      expect(prisma.expenseRequest.count).not.toHaveBeenCalled(); // bayrak açıkken eski yol aynı değerlendirmeye devreder
    });

    it('ortak kalanı sıfır OVERDUE talep kilitlemez (mahsup / iadeyle kapanmış masraf kapıyı açar)', async () => {
      const { svc, readService } = makeService(0);

      const gate = await svc.checkGate('case-1', 'tenant-1');

      expect(gate).toEqual({ isBlocked: false, blockingExpenses: [], totalPending: 0 });
      expect(readService.computeExpenseRemaining).toHaveBeenCalledTimes(1); // aday sayıldı, kalanı hesaplandı
      expect(await svc.canPerformUyapAction('case-1', 'SEND', 'tenant-1')).toBe(true);
    });
  });
});
