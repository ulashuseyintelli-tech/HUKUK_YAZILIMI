import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import {
  EXPENSE_PAYMENT_REJECTION_TEXT, describeExpensePaymentEmail, describeExpensePaymentFailure, formatExpensePaymentAmount,
  postExpensePayment, readExpensePaymentHistory, readExpensePaymentSource, verifyExpensePaymentResult,
} from '../api/expense-payment';

/**
 * F07 R03 PR-6 — ödeme ekranının ince istemcisi: yanıt doğrulaması, ret kodu → metin tablosu, e-posta sonucu.
 * Katman: saf birim; `api` ikamedir (gerçek ağ yok). Hata gövdeleri sunucunun `{ code, message }` sözleşmesini taklit eder.
 */
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
afterEach(() => { vi.clearAllMocks(); });

const rejected = (status: number, body: Record<string, unknown>) => Object.assign(new Error(String(body.message ?? 'ret')), { status, body });
const finance = (over: Record<string, unknown> = {}) => ({ task: {}, clientRequest: {}, finance: {
  id: 'expense', totalAmount: 1000, paidAmount: 250.5, remainingAmount: 749.5,
  payments: [{ id: 'pay-1', amount: 250.5, date: '2031-02-01T12:00:00.000Z', method: 'CASH', reference: 'SENTETIK-ONCEKI' }], ...over,
} });

describe('ret kodu → metin tablosu', () => {
  // Kodlar sunucu kaynağında bulunanlardır (recordPayment, ortak kalan kilidi, ödeme hesabı çözümü).
  const CODES = [
    'EXPENSE_PAYMENT_ADVANCE_MISSING', 'EXPENSE_PAYMENT_CURRENCY_MISMATCH', 'EXPENSE_PAYMENT_CURRENCY_MISSING', 'EXPENSE_PAYMENT_LAWYER_PAID_BLOCKED',
    'EXPENSE_PAYMENT_PARENT_CANCELLED', 'EXPENSE_PAYMENT_LEGACY_RECEIPT_REQUIRES_RECONCILIATION', 'EXPENSE_PAYMENT_STATE_INCONSISTENT',
    'EXPENSE_PAYMENT_TASK_SCOPE_MISMATCH', 'EXPENSE_REMAINING_LOCK_TARGET_CHANGED', 'IDEMPOTENCY_KEY_CONFLICT',
  ];
  it('tablo tam olarak bilinen kodları taşır; metinler dolu, birbirinden farklı ve "kaydedilmedi" der', () => {
    expect(Object.keys(EXPENSE_PAYMENT_REJECTION_TEXT).sort()).toEqual([...CODES].sort());
    const texts = CODES.map((code) => EXPENSE_PAYMENT_REJECTION_TEXT[code]);
    expect(new Set(texts).size).toBe(CODES.length);
    for (const text of texts) { expect(text.length).toBeGreaterThan(20); expect(text).toMatch(/kaydedilmedi/); }
  });
  it.each(CODES)('%s → tablo metni, kesin ret', (code) => {
    expect(describeExpensePaymentFailure(rejected(409, { code, message: 'sunucu ham metni' })))
      .toEqual({ kind: 'REJECTED', code, message: EXPENSE_PAYMENT_REJECTION_TEXT[code] });
  });
  it('hesap bulunamaması ile para birimi uyumsuzluğu ayrı metinlerdir', () => {
    expect(EXPENSE_PAYMENT_REJECTION_TEXT.EXPENSE_PAYMENT_ADVANCE_MISSING).toMatch(/hesabı yok.*tek alacaklısı olmadığı için.*kendiliğinden açılamadı/);
    expect(EXPENSE_PAYMENT_REJECTION_TEXT.EXPENSE_PAYMENT_CURRENCY_MISMATCH).toMatch(/para birimi farklı/);
  });
  it('tanınmayan kodda ve kodsuz rette sunucunun metni korunur; iç ayrıntı sızdıran metin gösterilmez', () => {
    expect(describeExpensePaymentFailure(rejected(409, { code: 'SENTETIK_KOD', message: 'Sunucunun açıklaması' })))
      .toEqual({ kind: 'REJECTED', code: 'SENTETIK_KOD', message: 'Sunucunun açıklaması' });
    expect(describeExpensePaymentFailure(rejected(400, { message: 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 400.00 TRY' })))
      .toEqual({ kind: 'REJECTED', message: 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 400.00 TRY' });
    expect(describeExpensePaymentFailure(rejected(400, { message: 'PrismaClient hatası P2002' }))).toEqual({ kind: 'REJECTED', message: 'Ödeme kaydedilmedi.' });
  });
  it('yanıtsız hata ve 5xx bilinmeyen sonuçtur: "kaydedilmedi" DENMEZ', () => {
    for (const error of [new TypeError('Failed to fetch'), new Error('sentetik'), rejected(502, { code: 'EXPENSE_PAYMENT_ADVANCE_MISSING', message: 'x' })]) {
      const failure = describeExpensePaymentFailure(error);
      expect(failure.kind).toBe('UNKNOWN');
      expect(failure.message).toMatch(/sonucu alınamadı; ödeme kaydedilmiş olabilir/);
      expect(failure.message).toMatch(/Otomatik tekrar yapılmadı/);
    }
  });
});

describe('e-posta sonucu', () => {
  it('TRY dışı para biriminde atlama görünür; TRY\'de sonuç bildirilmez; tekrar yeni e-posta göndermez', () => {
    const usd = describeExpensePaymentEmail({ currency: 'USD', idempotentReplay: false });
    expect(usd.kind).toBe('SKIPPED_CURRENCY');
    expect(usd.message).toMatch(/gönderilmedi/); expect(usd.message).toContain('USD'); expect(usd.message).toMatch(/atlanır/);
    expect(describeExpensePaymentEmail({ currency: 'EUR', idempotentReplay: false }).message).toContain('EUR');
    const lira = describeExpensePaymentEmail({ currency: 'TRY', idempotentReplay: false });
    expect(lira.kind).toBe('NOT_REPORTED'); expect(lira.message).toMatch(/bildirilmez/);
    for (const currency of ['TRY', 'USD']) expect(describeExpensePaymentEmail({ currency, idempotentReplay: true }).kind).toBe('NOT_RESENT_REPLAY');
  });
});

describe('okuma ve doğrulama', () => {
  it('kaynak: talep, dosya ve para birimi uymuyorsa reddedilir', async () => {
    vi.mocked(api.getExpenseRequest).mockResolvedValue({ id: 'expense', caseId: 'case-a', currency: 'TRY' });
    await expect(readExpensePaymentSource('expense', 'case-a')).resolves.toEqual({ expenseId: 'expense', caseId: 'case-a', currency: 'TRY' });
    for (const bad of [{ id: 'other', caseId: 'case-a', currency: 'TRY' }, { id: 'expense', caseId: 'case-b', currency: 'TRY' },
      { id: 'expense', caseId: 'case-a', currency: 'tl' }, { id: 'expense', caseId: 'case-a' }, null]) {
      vi.mocked(api.getExpenseRequest).mockResolvedValue(bad);
      await expect(readExpensePaymentSource('expense', 'case-a')).rejects.toThrow('Ödeme kaynağı doğrulanamadı');
    }
  });
  it('geçmiş: sunucunun kalan değeri ve ödeme satırları aynen okunur', async () => {
    vi.mocked(api.getExpenseThreeView).mockResolvedValue(finance());
    await expect(readExpensePaymentHistory('expense')).resolves.toEqual({
      totalAmount: 1000, paidAmount: 250.5, remainingAmount: 749.5, listExceedsPaid: false,
      payments: [{ id: 'pay-1', amount: 250.5, date: '2031-02-01T12:00:00.000Z', method: 'CASH', reference: 'SENTETIK-ONCEKI' }],
    });
    expect(api.getExpenseThreeView).toHaveBeenCalledWith('expense');
  });
  it('geçmiş: listelenen satırlar ödenen toplamı aşıyorsa ters kayıt işareti verilir', async () => {
    vi.mocked(api.getExpenseThreeView).mockResolvedValue(finance({ paidAmount: 0, remainingAmount: 1000 }));
    expect((await readExpensePaymentHistory('expense')).listExceedsPaid).toBe(true);
  });
  it('geçmiş: başka talebin ya da bozuk yanıtın değeri gösterilmez', async () => {
    for (const bad of [finance({ id: 'other' }), finance({ remainingAmount: '749.50' }), finance({ payments: null }),
      finance({ payments: [{ id: 'pay-1', amount: '250.50', date: '2031-02-01', method: 'CASH' }] }), { finance: null }, null]) {
      vi.mocked(api.getExpenseThreeView).mockResolvedValue(bad as never);
      await expect(readExpensePaymentHistory('expense')).rejects.toThrow('Ödeme geçmişi doğrulanamadı');
    }
  });
  it('ödeme: mevcut istemci çağrısına komutu aynen (anahtar gövdede) iletir, bir kez', async () => {
    vi.mocked(api.recordExpensePayment).mockResolvedValue({ ok: true });
    const command = { amount: 150, paymentDate: '2031-03-09T12:00:00.000Z', method: 'CASH', reference: '', idempotencyKey: 'synthetic-key-1' };
    await expect(postExpensePayment('expense', command)).resolves.toEqual({ ok: true });
    expect(vi.mocked(api.recordExpensePayment).mock.calls).toEqual([['expense', command]]);
  });
  it('ödeme yanıtı kaynağa uymuyorsa ya da durum PARTIAL / PAID değilse sonuç yoktur', () => {
    const source = { expenseId: 'expense', caseId: 'case-a', currency: 'TRY' };
    expect(verifyExpensePaymentResult({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PARTIAL' }, source)).toEqual({ status: 'PARTIAL', idempotentReplay: false });
    expect(verifyExpensePaymentResult({ id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'PAID', idempotentReplay: true }, source)).toEqual({ status: 'PAID', idempotentReplay: true });
    for (const bad of [{ id: 'other', caseId: 'case-a', currency: 'TRY', status: 'PAID' }, { id: 'expense', caseId: 'case-b', currency: 'TRY', status: 'PAID' },
      { id: 'expense', caseId: 'case-a', currency: 'USD', status: 'PAID' }, { id: 'expense', caseId: 'case-a', currency: 'TRY', status: 'SENT' }, null, 'metin']) {
      expect(verifyExpensePaymentResult(bad, source)).toBeNull();
    }
  });
  it('tutar gösterimi', () => {
    expect(formatExpensePaymentAmount(1234567.5, 'TRY')).toBe('1.234.567,50 TRY');
    expect(formatExpensePaymentAmount(0, 'USD')).toBe('0,00 USD');
    expect(formatExpensePaymentAmount(999.99, 'EUR')).toBe('999,99 EUR');
  });
});
