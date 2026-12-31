import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnownedExpenseSection } from '../UnownedExpenseSection';

const read = vi.hoisted(() => vi.fn());
const write = vi.hoisted(() => vi.fn());
const transfer = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ api: { getUnownedExpenses: read, requestUnownedExpense: write, requestUnownedExpenseTransfer: transfer } }));

/** Soru 14 (A) — müvekkili kalmamış dosyanın sahibi bekleyen giderleri. Değerler sentetiktir. */
const EMPTY = { clientless: true, canRecord: true, pending: 0, documents: [{ id: 'evrak-1', title: 'Sentetik makbuz', createdAt: '2026-02-20T10:00:00.000Z' }], rows: [] };
const ROW = { id: 'g1', amount: '777.43', currency: 'TRY', expenseDate: '2026-02-20', description: 'Posta makbuzu', reason: 'Sonradan bulundu', documentRef: 'Sentetik makbuz', createdAt: '2026-12-27T10:00:00.000Z' };
const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('Sahibi bekleyen giderler', () => {
  beforeEach(() => { read.mockReset(); write.mockReset(); transfer.mockReset(); });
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

  it('S33 (A): gider belgeyle bağlı müvekkile ya da büroya aktarma talebine gider; eksik bilgiyle gitmez', async () => {
    read.mockResolvedValue({ ...EMPTY, clientless: false, canRecord: false, canTransfer: true, clients: [{ id: 'm1', name: 'Sentetik Müvekkil' }], rows: [ROW] });
    transfer.mockResolvedValue({ status: 'PENDING_APPROVAL', officeApprovalRequestId: 'o1', message: 'Onay talebi oluşturuldu.' });
    render(<UnownedExpenseSection caseId="d1" />);
    for (const target of ['CLIENT:m1', 'OFFICE']) {
      fireEvent.click(await screen.findByRole('button', { name: 'Aktar: Posta makbuzu' }));
      const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
      submit();
      expect(screen.getByRole('alert')).toHaveTextContent('Giderin kime aktarılacağı, gerekçe ve dayanak evrak zorunludur');
      set('Kime aktarılacak', target);
      set('Aktarma gerekçesi', ' Sahibi belli oldu ');
      set('Dayanak evrak', 'evrak-1');
      submit();
      expect(await screen.findByRole('status')).toHaveTextContent('Onaylanana kadar gider aktarılmaz');
    }
    expect(transfer.mock.calls).toEqual([
      ['d1', 'g1', { target: 'CLIENT', clientId: 'm1', reason: 'Sahibi belli oldu', documentRef: 'evrak-1' }],
      ['d1', 'g1', { target: 'OFFICE', reason: 'Sahibi belli oldu', documentRef: 'evrak-1' }],
    ]);
  });

  it('S33 (A): aktarılmış ya da talebi bekleyen giderde ve yetkisiz kişide aktarma düğmesi yoktur; sonuç yazılır', async () => {
    const done = (target: string, clientName: string | null) => ({ ...ROW, id: target, transfer: { target, clientName, reason: 'Tutanak', documentRef: 'Sentetik yazı', createdAt: '2026-12-31T10:00:00.000Z' } });
    read.mockResolvedValue({ ...EMPTY, canRecord: false, canTransfer: true, clients: [], rows: [done('CLIENT', 'Sentetik Müvekkil'), done('OFFICE', null), { ...ROW, transferPending: true }] });
    render(<UnownedExpenseSection caseId="d1" />);
    expect(await screen.findByText(/Müvekkile aktarıldı: Sentetik Müvekkil/)).toBeInTheDocument();
    expect(screen.getByText(/Büro gideri olarak kapatıldı/)).toBeInTheDocument();
    expect(screen.getByText('Aktarım talebi onay bekliyor.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Aktar/ })).toBeNull();
    cleanup();
    read.mockResolvedValue({ ...EMPTY, canRecord: false, canTransfer: false, rows: [ROW] });
    render(<UnownedExpenseSection caseId="d1" />);
    await screen.findByText(/777,43/);
    expect(screen.queryByRole('button', { name: /^Aktar/ })).toBeNull();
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
