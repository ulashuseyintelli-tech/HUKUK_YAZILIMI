import { EXPENSE_REMINDER_MAX_COUNT, EXPENSE_REMINDER_MIN_INTERVAL_HOURS, expenseReminderTurn } from '../expense-reminder-limit';

/** F07 K10 — hatırlatma sınırı: aynı talep için 24 saatte bir ve en çok 3 (saf karar). */
describe('F07 K10 — masraf hatırlatma sınırı', () => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

  it('varsayılan sınır: 24 saatte bir, en çok 3', () => {
    expect([EXPENSE_REMINDER_MIN_INTERVAL_HOURS, EXPENSE_REMINDER_MAX_COUNT]).toEqual([24, 3]);
  });

  it.each([
    ['ilk hatırlatma', 0, null, 1],
    ['24 saat tam dolduğunda ikinci', 1, hoursAgo(24), 2],
    ['bekleme dolduktan sonra üçüncü', 2, hoursAgo(30), 3],
    ['anı bilinmeyen eski hatırlatmadan sonra', 1, null, 2],
  ])('%s gönderilebilir ve sıradaki hatırlatmadır', (_title, count, lastAt, sequence) => {
    expect(expenseReminderTurn({ count, lastAt, unresolved: false }, now)).toEqual({ sequence, refusal: null });
  });

  it('24 saat dolmadan: sıra değişmez, ret yeniden denenebilecek anı İstanbul saatiyle söyler', () => {
    const turn = expenseReminderTurn({ count: 1, lastAt: new Date('2026-12-22T21:30:00.000Z'), unresolved: false }, now);
    expect(turn.sequence).toBe(1);
    expect(turn.refusal).toEqual({
      code: 'EXPENSE_REMINDER_TOO_SOON', nextAllowedAt: '2026-12-23T21:30:00.000Z',
      message: expect.stringMatching(/^Hatırlatma gönderilmedi\. .*24 saatte en çok bir.*24\.12\.2026 00:30 sonrasında/),
    });
  });

  it.each([[3, hoursAgo(1), 3], [3, hoursAgo(48), 4], [5, null, 6]])('%d hatırlatma sonrası (son: %s) sınır doludur', (count, lastAt, sequence) => {
    const turn = expenseReminderTurn({ count, lastAt, unresolved: false }, now);
    expect(turn.sequence).toBe(sequence);
    expect(turn.refusal).toEqual({ code: 'EXPENSE_REMINDER_LIMIT_REACHED', message: expect.stringMatching(/^Hatırlatma gönderilmedi\. .*en çok 3 hatırlatma/) });
  });

  it.each([[1, hoursAgo(1)], [2, hoursAgo(72)], [3, hoursAgo(72)]])('sonucu belirsiz hatırlatma varken (%d. sırada, %s) süre geçse de yenisi gönderilemez; sıra değişmez', (count, lastAt) => {
    const turn = expenseReminderTurn({ count, lastAt, unresolved: true }, now);
    expect(turn.sequence).toBe(count);
    expect(turn.refusal).toEqual({ code: 'EXPENSE_REMINDER_PREVIOUS_UNCERTAIN', message: expect.stringMatching(/^Hatırlatma gönderilmedi\. .*ulaşmış olabilir/) });
  });
});
