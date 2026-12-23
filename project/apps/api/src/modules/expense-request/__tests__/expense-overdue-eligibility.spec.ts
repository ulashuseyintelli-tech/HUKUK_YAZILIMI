/**
 * F07 R03 PR-2 (§3.5) — gecikme görevi uygunluğu, gönderim kanıtı süzgeci ve görev anahtarı: saf birim testi (DB yok).
 *
 * Ölçülen katman: üç saf yardımcı dosya (`expense-overdue-eligibility`, `expense-send-evidence`, `expense-task-link`).
 * Gerçek HTTP + PostgreSQL kanıtı: expense-overdue-task.http.db-gated.integration.spec.ts.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { decideOverdueEligibility, isExpensePastDue } from '../expense-overdue-eligibility';
import { expensePastDueMark } from '../expense-status-view';
import { expenseSendDedupeKeyPrefix, hasRecordedExpenseSend } from '../expense-send-evidence';
import {
  EXPENSE_OVERDUE_OPEN_TASK_STATUSES,
  expenseOverdueTaskKey,
  expenseOverdueTaskKeyPrefix,
  nextExpenseOverdueTaskSequence,
  openExpenseOverdueTaskWhere,
} from '../expense-task-link';

const D = (n: number | string) => new Prisma.Decimal(n);
// Şimdi: 10 Ocak 15:00 TSİ. Vadeler ekranın gönderdiği biçimde yalnız tarihtir (UTC gece yarısı olarak saklanır).
const NOW = new Date('2030-01-10T12:00:00.000Z');
const PAST = new Date('2030-01-09T00:00:00.000Z');
const TODAY = new Date('2030-01-10T00:00:00.000Z');
const FUTURE = new Date('2030-01-11T00:00:00.000Z');

const eligible = { status: 'SENT', dueDate: PAST, now: NOW, remaining: D('0.01'), hasSendEvidence: true };
const decide = (over: Partial<typeof eligible> & { dueDate?: Date | null }) => decideOverdueEligibility({ ...eligible, ...over });
const codeOf = (over: Parameters<typeof decide>[0]) => {
  const decision = decide(over);
  return decision.ok ? 'OK' : decision.code;
};

describe('F07 R03 PR-2 — gecikme görevi uygunluğu (saf karar)', () => {
  it('vade yüklemi Türkiye takvim günüyledir: vadesiz, geçersiz, vade günü ve ileri vade gecikmiş DEĞİL; önceki gün gecikmiş', () => {
    expect(isExpensePastDue(null, NOW)).toBe(false);
    expect(isExpensePastDue(undefined, NOW)).toBe(false);
    expect(isExpensePastDue(new Date('synthetic-invalid'), NOW)).toBe(false);
    expect(isExpensePastDue(TODAY, NOW)).toBe(false);
    expect(isExpensePastDue(NOW, NOW)).toBe(false);
    expect(isExpensePastDue(FUTURE, NOW)).toBe(false);
    expect(isExpensePastDue(PAST, NOW)).toBe(true);
  });

  it('gün sınırı: vade günü tümüyle ödenebilir sayılır; gecikme ertesi gün 00:00 TSİ’de başlar (UTC günü değil)', () => {
    // Vade 10 Ocak (yalnız tarih). 10 Ocak 03:00 TSİ, 09:00 TSİ ve 23:59:59.999 TSİ: henüz gecikmedi.
    expect(isExpensePastDue(TODAY, new Date('2030-01-10T00:00:00.000Z'))).toBe(false);
    expect(isExpensePastDue(TODAY, new Date('2030-01-10T06:00:00.000Z'))).toBe(false);
    expect(isExpensePastDue(TODAY, new Date('2030-01-10T20:59:59.999Z'))).toBe(false);
    // 11 Ocak 00:00 TSİ (UTC'de hâlâ 10 Ocak): gecikti.
    expect(isExpensePastDue(TODAY, new Date('2030-01-10T21:00:00.000Z'))).toBe(true);
    // 10 Ocak 00:00–02:59 TSİ, UTC'de 9 Ocak'tır: 9 Ocak vadeli talep TSİ gününe göre gecikmiştir.
    expect(isExpensePastDue(PAST, new Date('2030-01-09T21:00:00.000Z'))).toBe(true);
    expect(isExpensePastDue(PAST, new Date('2030-01-09T20:59:59.999Z'))).toBe(false);
  });

  it('saatli vade (sistemin ürettiği an) da TSİ gününe indirgenir', () => {
    const instant = new Date('2030-01-10T21:30:00.000Z'); // 11 Ocak 00:30 TSİ
    expect(isExpensePastDue(instant, new Date('2030-01-11T20:59:59.999Z'))).toBe(false);
    expect(isExpensePastDue(instant, new Date('2030-01-11T21:00:00.000Z'))).toBe(true);
  });

  it.each(['SENT', 'REMINDED', 'PARTIAL', 'OVERDUE'])('uygun: %s + gönderim kanıtı + vadesi geçmiş + kalan pozitif', (status) => {
    expect(decide({ status })).toEqual({ ok: true });
  });

  it.each([
    ['iptal edilmiş', { status: 'CANCELLED' }, 'EXPENSE_OVERDUE_CANCELLED'],
    ['avukatın karşıladığı (K5 kararına kadar)', { status: 'LAWYER_PAID' }, 'EXPENSE_OVERDUE_LAWYER_PAID'],
    ['tamamı ödenmiş', { status: 'PAID' }, 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE'],
    ['eski alındı kaydı (K18)', { status: 'RECEIVED' }, 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE'],
    ['tanınmayan durum', { status: 'SOMETHING_ELSE' }, 'EXPENSE_OVERDUE_STATUS_NOT_ELIGIBLE'],
    ['hiç gönderilmemiş (PENDING)', { status: 'PENDING' }, 'EXPENSE_OVERDUE_NOT_SENT'],
    ['durumu SENT ama gönderim kanıtı yok', { hasSendEvidence: false }, 'EXPENSE_OVERDUE_NOT_SENT'],
    ['vadesiz', { dueDate: null }, 'EXPENSE_OVERDUE_NO_DUE_DATE'],
    ['vadesi bugün (vade günü ödenebilir)', { dueDate: TODAY }, 'EXPENSE_OVERDUE_NOT_DUE'],
    ['vadesi gelmemiş', { dueDate: FUTURE }, 'EXPENSE_OVERDUE_NOT_DUE'],
    ['kalanı sıfır (mahsup / iadeyle kapanmış)', { remaining: D(0) }, 'EXPENSE_OVERDUE_NO_REMAINING'],
    ['kalanı negatif', { remaining: D('-0.01') }, 'EXPENSE_OVERDUE_NO_REMAINING'],
  ] as const)('ret: %s → %s', (_name, over, code) => {
    expect(codeOf(over as never)).toBe(code);
  });

  it('ret kararı kodla birlikte kullanıcıya gösterilecek metni taşır', () => {
    const decision = decide({ dueDate: null });
    expect(decision).toEqual({ ok: false, code: 'EXPENSE_OVERDUE_NO_DUE_DATE', message: 'Vadesi belirlenmemiş masraf talebi gecikmiş olarak işaretlenemez' });
  });

  it('durum retleri diğer koşullardan ÖNCE gelir (iptal edilmiş talep eksik kanıtla da iptal koduyla reddedilir)', () => {
    expect(codeOf({ status: 'CANCELLED', hasSendEvidence: false, dueDate: null, remaining: D(0) })).toBe('EXPENSE_OVERDUE_CANCELLED');
    expect(codeOf({ status: 'LAWYER_PAID', hasSendEvidence: false, dueDate: null })).toBe('EXPENSE_OVERDUE_LAWYER_PAID');
  });
});

describe('F07 R03 PR-2 — gerçek gönderim kanıtı okuyucusu', () => {
  const reader = (row: unknown) => ({ clientNotification: { findFirst: jest.fn().mockResolvedValue(row) } });

  it('kanıt kalıcı izden okunur: aynı büro + SENT + talebin gönderim anahtarı öneki (talepteki bildirim kimliği alanına bağlı DEĞİL)', async () => {
    const db = reader({ id: 'n-1' });

    expect(await hasRecordedExpenseSend(db, 'tenant-1', { id: 'er-1' })).toBe(true);
    expect(expenseSendDedupeKeyPrefix('er-1')).toBe('EXPENSE_REQUEST:ExpenseRequest:er-1:');
    expect(db.clientNotification.findFirst.mock.calls).toEqual([[{
      where: { tenantId: 'tenant-1', status: 'SENT', dedupeKey: { startsWith: 'EXPENSE_REQUEST:ExpenseRequest:er-1:' } },
      select: { id: true },
    }]]);
  });

  it('eşleşen SENT satırı yoksa (PENDING / FAILED / başka büro / başka talep / hatırlatma) kanıt YOK', async () => {
    expect(await hasRecordedExpenseSend(reader(null), 'tenant-1', { id: 'er-1' })).toBe(false);
  });
});

describe('F07 R03 PR-2 — gecikme görevi anahtarı (Task.dedupeKey)', () => {
  it('anahtar talebe ve sıra numarasına bağlıdır', () => {
    expect(expenseOverdueTaskKeyPrefix('er-1')).toBe('EXPENSE_OVERDUE:er-1:');
    expect(expenseOverdueTaskKey('er-1', 3)).toBe('EXPENSE_OVERDUE:er-1:3');
  });

  it('sıradaki numara: bu önekli en büyük numara + 1 (silinmiş ara kayıt çakışma üretmez); önek dışı ve bozuk anahtar sayılmaz', () => {
    expect(nextExpenseOverdueTaskSequence('er-1', [])).toBe(1);
    expect(nextExpenseOverdueTaskSequence('er-1', ['EXPENSE_OVERDUE:er-1:1'])).toBe(2);
    expect(nextExpenseOverdueTaskSequence('er-1', ['EXPENSE_OVERDUE:er-1:2', null, 'EXPENSE_OVERDUE:er-1:x', 'EXPENSE_OVERDUE:er-10:9'])).toBe(3);
  });

  it('açık görev süzgeci: aynı büro ve dosya, yalnız açık durumlar; önekli görev ya da talebe bağlı eski (anahtarsız) görev', () => {
    expect([...EXPENSE_OVERDUE_OPEN_TASK_STATUSES]).toEqual(['PENDING', 'IN_PROGRESS']);
    expect(openExpenseOverdueTaskWhere('tenant-1', { id: 'er-1', caseId: 'case-1', taskId: 'task-old' })).toEqual({
      tenantId: 'tenant-1', caseId: 'case-1', status: { in: ['PENDING', 'IN_PROGRESS'] },
      OR: [{ dedupeKey: { startsWith: 'EXPENSE_OVERDUE:er-1:' } }, { id: 'task-old' }],
    });
    expect(openExpenseOverdueTaskWhere('tenant-1', { id: 'er-1', caseId: 'case-1', taskId: null }).OR).toEqual([
      { dedupeKey: { startsWith: 'EXPENSE_OVERDUE:er-1:' } },
    ]);
  });
});

describe('FINAL R03 F07 K6 — gecikme işaretlemesi elle yapılır', () => {
  it('ekrandaki düğme koşulu (vade göstergesi + gönderim kanıtı + SENT / REMINDED / PARTIAL) sunucu kararıyla aynıdır', () => {
    // Ekran: web components/expense/ExpenseOverdueAction.tsx. Zaten OVERDUE olan satırda düğme sunulmaz.
    const statuses = ['PENDING', 'SENT', 'REMINDED', 'PARTIAL', 'OVERDUE', 'PAID', 'LAWYER_PAID', 'CANCELLED', 'RECEIVED'];
    for (const status of statuses) for (const dueDate of [PAST, TODAY, FUTURE, null]) for (const remaining of [D(1), D(0), D(-1)]) for (const hasSendEvidence of [true, false]) {
      const pastDue = expensePastDueMark({ status, dueDate, remaining, now: NOW });
      const offered = pastDue && hasSendEvidence && ['SENT', 'REMINDED', 'PARTIAL'].includes(status);
      const server = decideOverdueEligibility({ status, dueDate, remaining, hasSendEvidence, now: NOW }).ok && status !== 'OVERDUE';
      expect({ status, dueDate, remaining: remaining.toString(), hasSendEvidence, offered }).toEqual({ status, dueDate, remaining: remaining.toString(), hasSendEvidence, offered: server });
    }
  });

  it('zamanlayıcı kaydı yoktur: işaretlemeyi yalnız uç çağırır, masraf modülünde zamanlanmış iş bulunmaz', () => {
    const src = join(__dirname, '..', '..', '..');
    const files = (readdirSync(src, { recursive: true }) as string[])
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__') && !file.endsWith('.spec.ts'));
    const read = (file: string) => readFileSync(join(src, file), 'utf8');
    expect(files.filter((file) => /^(?!\s*(\*|\/\/)).*\.createOverdueTask\(/m.test(read(file)))).toEqual(['modules/expense-request/expense-request.controller.ts']);
    const expense = files.filter((file) => file.startsWith('modules/expense-request/'));
    expect(expense.length).toBeGreaterThan(10);
    expect(expense.filter((file) => /@Cron\(|@Interval\(|SchedulerRegistry|setInterval\(/.test(read(file)))).toEqual([]);
  });
});
