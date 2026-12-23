import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  EXPENSE_PAST_DUE_MARK_STATUSES,
  expenseCurrencyCode,
  expensePastDueMark,
  expenseReservationView,
  formatExpenseAmountText,
  isExpenseClosedByOffsetOrReimbursement,
  lastEmailAttemptView,
  paymentKeyDigest,
} from '../expense-status-view';

/**
 * F07 R03 PR-5 — dosya ekranı masraf satırının okuma anında türeyen bilgileri (saf katman; veritabanı ve saat yok).
 * Bütün değerler sentetiktir.
 */
describe('F07 R03 PR-5 — expense-status-view (saf)', () => {
  const D = (value: string | number) => new Prisma.Decimal(value);
  const due = new Date('2026-03-10T00:00:00.000Z');
  const dayAfter = new Date('2026-03-11T09:00:00.000Z');

  describe('expensePastDueMark', () => {
    it('vadesiz ya da geçersiz vadeli talep işaret almaz', () => {
      for (const dueDate of [null, undefined, new Date('invalid')]) {
        expect(expensePastDueMark({ status: 'SENT', dueDate, now: dayAfter, remaining: D(100) })).toBe(false);
      }
      // Vadesiz OVERDUE: kayıtlı durum rozette kalır, işaret üretilmez.
      expect(expensePastDueMark({ status: 'OVERDUE', dueDate: null, now: dayAfter, remaining: D(100) })).toBe(false);
    });

    it('vade günü İstanbul takviminde ödenebilir sayılır; işaret ertesi gün 00:00 TSİ ile başlar', () => {
      expect(expensePastDueMark({ status: 'SENT', dueDate: due, now: new Date('2026-03-10T20:59:59.000Z'), remaining: D(1) })).toBe(false);
      expect(expensePastDueMark({ status: 'SENT', dueDate: due, now: new Date('2026-03-10T21:00:00.000Z'), remaining: D(1) })).toBe(true);
    });

    it('kalan sıfır ya da negatifse işaret yok', () => {
      expect(expensePastDueMark({ status: 'PARTIAL', dueDate: due, now: dayAfter, remaining: D(0) })).toBe(false);
      expect(expensePastDueMark({ status: 'PARTIAL', dueDate: due, now: dayAfter, remaining: D('-0.01') })).toBe(false);
      expect(expensePastDueMark({ status: 'PARTIAL', dueDate: due, now: dayAfter, remaining: D('0.01') })).toBe(true);
    });

    it('PAID, CANCELLED, LAWYER_PAID, eski RECEIVED ve tanınmayan durum işaret almaz; açık durumlar alır', () => {
      for (const status of ['PAID', 'CANCELLED', 'LAWYER_PAID', 'RECEIVED', 'SOMETHING_ELSE', '']) {
        expect(expensePastDueMark({ status, dueDate: due, now: dayAfter, remaining: D(100) })).toBe(false);
      }
      expect([...EXPENSE_PAST_DUE_MARK_STATUSES].sort()).toEqual(['OVERDUE', 'PARTIAL', 'PENDING', 'REMINDED', 'SENT']);
      for (const status of EXPENSE_PAST_DUE_MARK_STATUSES) {
        expect(expensePastDueMark({ status, dueDate: due, now: dayAfter, remaining: D(100) })).toBe(true);
      }
    });
  });

  describe('isExpenseClosedByOffsetOrReimbursement — kalan yok ama talebin tamamı nakit ödenmedi (FINAL R03 B02-EK-3 / K-EK-05)', () => {
    const closed = { status: 'PARTIAL', totalAmount: D(1000), paidTotal: D(600), remaining: D(0) };

    it('ortak kalan sıfır ve doğrudan ödenen toplamdan küçükse doğrudur; hiç ödenmemiş ve fazla uygulanmış talep de kapanmıştır', () => {
      expect(isExpenseClosedByOffsetOrReimbursement(closed)).toBe(true);
      expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, status: 'SENT', paidTotal: D(0) })).toBe(true);
      expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, remaining: D('-0.01') })).toBe(true);
      expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, paidTotal: D('999.99') })).toBe(true);
    });

    it('bir kuruş bile kaldıysa ya da talebin tamamı nakit ödendiyse yanlıştır', () => {
      expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, remaining: D('0.01') })).toBe(false);
      expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, paidTotal: D(1000) })).toBe(false);
      expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, totalAmount: D(0), paidTotal: D(0) })).toBe(false);
    });

    it('yalnız ödeme beklenen (açık) durumlarda doğrudur: ödenmiş, iptal, avukatın karşıladığı ve eski alındı kaydı girmez', () => {
      for (const status of EXPENSE_PAST_DUE_MARK_STATUSES) expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, status })).toBe(true);
      for (const status of ['PAID', 'CANCELLED', 'LAWYER_PAID', 'RECEIVED', 'SOMETHING_ELSE', '']) {
        expect(isExpenseClosedByOffsetOrReimbursement({ ...closed, status })).toBe(false);
      }
    });
  });

  describe('expenseReservationView — kalanın yanında dağıtıma ayrılan tutar (FINAL R03 B02-EK-1)', () => {
    const view = (remaining: string, reserved: string, status = 'SENT') => {
      const { reservedForDistribution, distributionBlocked } = expenseReservationView({ status, remaining: D(remaining), reserved: D(reserved) });
      return [reservedForDistribution, distributionBlocked];
    };

    it('ayrılan kalanı aşmıyorsa dağıtım kesinleştirilebilir; eşitlik takılma değildir', () => {
      expect(view('1000', '300')).toEqual(['300.00', false]);
      expect(view('300', '300')).toEqual(['300.00', false]);
    });

    it('ayrılan kalanı bir kuruş bile aşarsa, kalan bitmişse ya da sıfırın altındaysa dağıtım takılır', () => {
      expect(view('299.99', '300')).toEqual(['300.00', true]);
      expect(view('0', '0.01')).toEqual(['0.01', true]);
      expect(view('-50', '10')).toEqual(['10.00', true]);
    });

    it('ayrılan yoksa kalan ne olursa olsun takılma yoktur', () => {
      for (const remaining of ['1000', '0', '-50']) expect(view(remaining, '0')).toEqual(['0.00', false]);
      expect(view('1000', '0', 'CANCELLED')).toEqual(['0.00', false]);
    });

    it('iptal edilmiş talebe dağıtım yazılamaz: ayrılan kalandan küçük olsa da takılmıştır', () => {
      expect(view('1000', '300', 'CANCELLED')).toEqual(['300.00', true]);
      expect(view('1000', '300', 'PAID')).toEqual(['300.00', false]);
    });
  });

  describe('lastEmailAttemptView', () => {
    const createdAt = new Date('2026-03-01T08:30:00.000Z');

    it('kayıt yoksa ya da e-posta denemesi değilse null', () => {
      expect(lastEmailAttemptView(null)).toBeNull();
      expect(lastEmailAttemptView(undefined)).toBeNull();
      expect(lastEmailAttemptView({ action: 'REMINDER_FAILED', details: {}, createdAt })).toBeNull();
      expect(lastEmailAttemptView({ action: 'REMINDER_SENT', details: {}, createdAt })).toBeNull();
    });

    it('EMAIL_SENT → SENT (neden alanı yok)', () => {
      expect(lastEmailAttemptView({ action: 'EMAIL_SENT', details: { anything: 1 }, createdAt })).toEqual({ result: 'SENT', at: createdAt.toISOString() });
    });

    it('kesin başarısızlık → NOT_SENT + neden kodu, metin ve tamamlanacak bilgi', () => {
      const view = lastEmailAttemptView({ action: 'EMAIL_FAILED', details: { outcome: 'iban-missing-fail-closed' }, createdAt });
      expect(view).toMatchObject({ result: 'NOT_SENT', at: createdAt.toISOString(), reasonCode: 'PAYMENT_IBAN_MISSING' });
      expect(view?.message).toContain('IBAN');
      expect(view?.requiredInfo?.length).toBeGreaterThan(0);
      expect(lastEmailAttemptView({ action: 'EMAIL_FAILED', details: { outcome: 'delivery-not-confirmed', reason: 'DELIVERY_REJECTED' }, createdAt }))
        .toMatchObject({ result: 'NOT_SENT', reasonCode: 'DELIVERY_REJECTED' });
    });

    it('belirsiz sonuç ve ayrıntısız eski kayıt → UNCERTAIN (gönderilmedi DENMEZ)', () => {
      expect(lastEmailAttemptView({ action: 'EMAIL_FAILED', details: { outcome: 'delivery-not-confirmed', reason: 'DELIVERY_UNCERTAIN' }, createdAt }))
        .toMatchObject({ result: 'UNCERTAIN', reasonCode: 'DELIVERY_UNCERTAIN' });
      expect(lastEmailAttemptView({ action: 'EMAIL_FAILED', details: null, createdAt }))
        .toMatchObject({ result: 'UNCERTAIN', reasonCode: 'DELIVERY_NOT_CONFIRMED' });
    });
  });

  describe('paymentKeyDigest', () => {
    it('anahtar özeti ham anahtarı taşımaz; aynı anahtar aynı özeti, farklı anahtar farklı özeti verir', () => {
      const key = 'synthetic-payment-key-0001';
      const digest = paymentKeyDigest(key);
      expect(digest).toBe(createHash('sha256').update(key, 'utf8').digest('hex'));
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(digest).not.toContain(key);
      expect(paymentKeyDigest(key)).toBe(digest);
      expect(paymentKeyDigest(`${key}x`)).not.toBe(digest);
    });

    it('anahtar yoksa ya da metin değilse null', () => {
      for (const value of [undefined, null, '', 42, {}, []]) expect(paymentKeyDigest(value)).toBeNull();
    });
  });

  describe('para birimi metni', () => {
    it('TRY eski metinle aynıdır; diğer para birimi ISO koduyla yazılır; boş alan şema varsayılanıdır', () => {
      expect(formatExpenseAmountText(1500, 'TRY')).toBe('1.500,00 TL');
      expect(formatExpenseAmountText(1500, undefined)).toBe('1.500,00 TL');
      expect(formatExpenseAmountText(1500, ' usd ')).toBe('1.500,00 USD');
      expect(formatExpenseAmountText(1500, 'USD')).not.toContain('TL');
      expect(expenseCurrencyCode(null)).toBe('TRY');
      expect(expenseCurrencyCode('eur')).toBe('EUR');
    });
  });
});
