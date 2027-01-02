import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnownedExpenseSection } from '../UnownedExpenseSection';

const read = vi.hoisted(() => vi.fn());
const write = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ api: { getUnownedExpenses: read, requestUnownedExpense: write } }));

/** Soru 14 (A) — müvekkili kalmamış dosyanın sahibi bekleyen giderleri. Değerler sentetiktir. */
const EMPTY = { clientless: true, canRecord: true, pending: 0, documents: [{ id: 'evrak-1', title: 'Sentetik makbuz', createdAt: '2026-02-20T10:00:00.000Z' }], rows: [] };
const ROW = { id: 'g1', amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentRef: 'Sentetik makbuz', createdAt: '2026-12-27T10:00:00.000Z' };
const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('Sahibi bekleyen giderler', () => {
  beforeEach(() => { read.mockReset(); write.mockReset(); });
  afterEach(cleanup);

  it('sunucu vermezse, okuma başarısızsa ya da müvekkilli dosyada kayıt yoksa bölüm hiç çizilmez', async () => {
    for (const answer of [Promise.reject(Object.assign(new Error('x'), { status: 403 })), Promise.resolve([]), Promise.resolve({ ...EMPTY, clientless: false, canRecord: false })]) {
      read.mockReturnValueOnce(answer);
      const { container } = render(<UnownedExpenseSection caseId="d1" />);
      await waitFor(() => expect(read).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it('kaydı tutar, tarih, belge ve nedeniyle gösterir; kaydedemeyen kişiye giriş sunmaz', async () => {
    read.mockResolvedValue({ ...EMPTY, clientless: false, canRecord: false, rows: [ROW] });
    render(<UnownedExpenseSection caseId="d1" />);
    expect(await screen.findByText(/20\.02\.2026/)).toHaveTextContent(/777,43.*Posta makbuzu.*Sentetik makbuz.*Sonradan bulundu/);
    expect(screen.getByText(/Kimseye borç yazılmaz/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gider kaydet' })).toBeNull();
  });

  it('eksik bilgiyle talep gitmez; gönderilen talep onay bekler', async () => {
    read.mockResolvedValueOnce(EMPTY).mockResolvedValue({ ...EMPTY, pending: 1 });
    write.mockResolvedValue({ status: 'PENDING_APPROVAL', officeApprovalRequestId: 'o1', message: 'Onay talebi oluşturuldu.' });
    render(<UnownedExpenseSection caseId="d1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Gider kaydet' }));
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Tutar girin');
    set('Gider tutarı', '777,43');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Tarih, açıklama, gerekçe ve dayanak evrak zorunludur');
    set('Belgedeki tarih', '2026-02-20');
    set('Giderin ne olduğu', 'Posta makbuzu');
    set('Neden sahibi bekliyor', 'Sonradan bulundu');
    set('Dayanak evrak', 'evrak-1');
    expect(write).not.toHaveBeenCalled();
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('Onaylanana kadar kayıt yazılmaz');
    expect(write.mock.calls).toEqual([['d1', { amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentRef: 'evrak-1' }]]);
    expect(await screen.findByText('Onay bekleyen gider talebi: 1')).toBeInTheDocument();
  });

  it('sunucunun reddi gösterilir, form açık kalır', async () => {
    read.mockResolvedValue(EMPTY);
    write.mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409, body: { code: 'UNOWNED_EXPENSE_DUPLICATE', message: 'Bu evrakın aynı tarihli ve aynı tutarlı gideri bu dosyada zaten kayıtlı.' } }));
    render(<UnownedExpenseSection caseId="d1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Gider kaydet' }));
    set('Gider tutarı', '5');
    set('Belgedeki tarih', '2026-02-20');
    set('Giderin ne olduğu', 'x');
    set('Neden sahibi bekliyor', 'y');
    set('Dayanak evrak', 'evrak-1');
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('zaten kayıtlı');
    expect(screen.getByRole('button', { name: 'Onaya gönder' })).toBeEnabled();
  });
});
