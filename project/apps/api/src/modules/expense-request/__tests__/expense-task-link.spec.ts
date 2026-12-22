import {
  closableExpenseEmailNotSentTaskWhere,
  closableExpenseFollowupTasksWhere,
  closableExpenseTaskStateWhere,
  expenseEmailNotSentTaskKey,
  expenseOverdueTaskKey,
  expenseOverdueTaskKeyPrefix,
  expenseSentFollowupTaskKey,
  expenseTaskAutoCloseData,
} from '../expense-task-link';

/**
 * F07 R03 PR-4 (§3.8, madde 4.7) — masraf talebi ↔ görev bağı: saf anahtar ve süzgeç sözleşmesi.
 *
 * Ölçülen katman yalnız saf yardımcıdır (veritabanı yok). Süzgecin gerçek satırlar üzerindeki etkisi — boş (NULL)
 * `reviewStatus` satırı dahil — gerçek PostgreSQL üzerinde `expense-task-closure.http.db-gated.integration.spec.ts`
 * içinde ölçülür. Bütün kimlikler sentetiktir.
 */
describe('F07 R03 PR-4 — masraf görev anahtarları ve otomatik kapanış süzgeci (saf)', () => {
  const tenantId = 'tenant-synthetic';
  const request = { id: 'req-1', caseId: 'case-1' };

  it('anahtarlar talep kimliğini taşır ve üç üretici birbirinden ayrıdır', () => {
    expect(expenseSentFollowupTaskKey('req-1')).toBe('EXPENSE_SENT_FOLLOWUP:req-1');
    expect(expenseEmailNotSentTaskKey('req-1')).toBe('EXPENSE_EMAIL_NOT_SENT:req-1');
    expect(expenseOverdueTaskKey('req-1', 2)).toBe('EXPENSE_OVERDUE:req-1:2');
    const keys = [expenseSentFollowupTaskKey('req-1'), expenseEmailNotSentTaskKey('req-1'), expenseOverdueTaskKey('req-1', 1)];
    expect(new Set(keys).size).toBe(3);
  });

  it('gecikme öneki, kimliği bu talebin kimliğiyle başlayan BAŞKA talebin görevini yakalamaz', () => {
    const prefix = expenseOverdueTaskKeyPrefix('req-1');
    expect(expenseOverdueTaskKey('req-1', 7).startsWith(prefix)).toBe(true);
    expect(expenseOverdueTaskKey('req-10', 1).startsWith(prefix)).toBe(false);
    expect(expenseSentFollowupTaskKey('req-1').startsWith(prefix)).toBe(false);
    expect(expenseSentFollowupTaskKey('req-10')).not.toBe(expenseSentFollowupTaskKey('req-1'));
  });

  it('otomatik kapanabilir durum: bekleyen ya da Kontrolde olmayan devam eden görev; boş inceleme durumu dalı açıkça yazılır', () => {
    expect(closableExpenseTaskStateWhere()).toEqual({
      OR: [
        { status: 'PENDING' },
        { status: 'IN_PROGRESS', OR: [{ reviewStatus: null }, { reviewStatus: { not: 'AWAITING' } }] },
      ],
    });
    // Tamamlanmış ve iptal edilmiş durum hiçbir dalda yer almaz.
    expect(JSON.stringify(closableExpenseTaskStateWhere())).not.toMatch(/COMPLETED|CANCELLED/);
  });

  it('takip / gecikme süzgeci: büro ve dosya her zaman uygulanır; yalnız bu talebin anahtarları eşleşir', () => {
    expect(closableExpenseFollowupTasksWhere(tenantId, request)).toEqual({
      tenantId,
      caseId: 'case-1',
      AND: [
        closableExpenseTaskStateWhere(),
        { OR: [{ dedupeKey: 'EXPENSE_SENT_FOLLOWUP:req-1' }, { dedupeKey: { startsWith: 'EXPENSE_OVERDUE:req-1:' } }] },
      ],
    });
  });

  it.each([null, undefined, ''])('`taskId` bağı yokken (%p) kimlik dalı eklenmez', (taskId) => {
    const where = closableExpenseFollowupTasksWhere(tenantId, { ...request, taskId }) as { AND: Array<{ OR?: unknown[] }> };
    expect(where.AND[1].OR).toHaveLength(2);
  });

  it('anahtar öncesi düzenden kalan `taskId` bağı ayrı dal olarak eklenir; gönderim hatası anahtarı bu süzgece girmez', () => {
    const where = closableExpenseFollowupTasksWhere(tenantId, { ...request, taskId: 'task-9' }) as { AND: Array<{ OR?: unknown[] }> };
    expect(where.AND[1].OR).toEqual([
      { dedupeKey: 'EXPENSE_SENT_FOLLOWUP:req-1' },
      { dedupeKey: { startsWith: 'EXPENSE_OVERDUE:req-1:' } },
      { id: 'task-9' },
    ]);
    expect(JSON.stringify(where)).not.toContain('EXPENSE_EMAIL_NOT_SENT');
  });

  it('gönderim hatası süzgeci: yalnız bu talebin anahtarı, aynı büro ve dosya, otomatik kapanabilir durum', () => {
    expect(closableExpenseEmailNotSentTaskWhere(tenantId, request)).toEqual({
      tenantId,
      caseId: 'case-1',
      dedupeKey: 'EXPENSE_EMAIL_NOT_SENT:req-1',
      AND: [closableExpenseTaskStateWhere()],
    });
  });

  it('sistem kapanışı yalnız dört alanı yazar; inceleme (review) ve atama alanlarına dokunmaz', () => {
    const now = new Date('2026-01-05T10:00:00.000Z');
    expect(expenseTaskAutoCloseData(now)).toEqual({ status: 'COMPLETED', completedAt: now, resolutionType: 'AUTO_SYSTEM', completedByUserId: null });
  });
});
