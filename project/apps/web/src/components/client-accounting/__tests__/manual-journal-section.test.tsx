import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualJournalSection } from '../ManualJournalSection';

const read = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
const reverse = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ api: { getManualJournalEntries: read, requestManualJournalEntry: create, requestJournalReversal: reverse } }));

/** S16-A — elle muhasebe fişi belge ve ikinci kişi onayı ister. Değerler sentetiktir. */
const EMPTY = {
  canRequest: true, pendingEntries: 0, rows: [], documents: [{ id: 'evrak-1', title: 'Sentetik dekont', createdAt: '2026-02-20T10:00:00.000Z' }],
  parties: [{ caseClientId: 'bag-1', clientId: 'm-1', name: 'Sentetik Müvekkil' }],
};
const ROW = {
  id: 'fis-1', currency: 'TRY', postedAt: '2026-12-30T10:00:00.000Z', reason: 'Sentetik düzeltme', documentTitle: 'Sentetik dekont', secondPersonApproved: true, reversed: false, reversalPending: false,
  lines: [
    { accountCode: 'CASH_CLEARING', direction: 'DEBIT', amount: '777.43', label: 'Dosya 2026/1 · Sentetik Müvekkil' },
    { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '777.43', label: null },
  ],
};
const PENDING = { status: 'PENDING_APPROVAL', officeApprovalRequestId: 'o1', message: 'Onay talebi oluşturuldu.' };
const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));

describe('Elle muhasebe fişleri', () => {
  beforeEach(() => { read.mockReset(); create.mockReset(); reverse.mockReset(); });
  afterEach(cleanup);

  it('okuma reddedilirse ya da yetkisi olmayana gösterilecek fiş yoksa bölüm hiç çizilmez', async () => {
    for (const answer of [() => Promise.reject(Object.assign(new Error('x'), { status: 403 })), () => Promise.resolve([]), () => Promise.resolve({ canRequest: false, pendingEntries: 0, rows: [] })]) {
      read.mockImplementationOnce(answer);
      const { container } = render(<ManualJournalSection caseId="d1" />);
      await waitFor(() => expect(read).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it('fişi hesap adları, tutarı ve belgesiyle gösterir; onaysız eski kaydı ayırır; yetkisize düğme sunmaz', async () => {
    read.mockResolvedValue({ canRequest: false, pendingEntries: 0, rows: [ROW, { ...ROW, id: 'eski', documentTitle: null, secondPersonApproved: false, reversed: true }] });
    render(<ManualJournalSection caseId="d1" />);
    const section = await screen.findByRole('region', { name: 'Elle muhasebe fişleri' });
    expect(section).toHaveTextContent(/30\.12\.2026 · Sentetik düzeltme · Belge: Sentetik dekont/);
    expect(section).toHaveTextContent(/Borç · Kasa \/ banka · .*777,43.* · Dosya 2026\/1 · Sentetik Müvekkil/);
    expect(section).toHaveTextContent('Eski kayıt: belge ve ikinci kişi onayı aranmamış');
    expect(section).toHaveTextContent('Ters çevrildi');
    expect(section.textContent).not.toMatch(/CASH_CLEARING|CLIENT_PAYABLE/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('eksik bilgiyle talep gitmez; talep dengeli iki satırla gider ve mizana girmediğini söyler', async () => {
    read.mockResolvedValueOnce(EMPTY).mockResolvedValue({ ...EMPTY, pendingEntries: 1 });
    create.mockResolvedValue(PENDING);
    render(<ManualJournalSection caseId="d1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Yeni fiş' }));
    const refused = (text: string) => { submit(); expect(screen.getByRole('alert')).toHaveTextContent(text); };
    refused('Borç ve alacak hesabını seçin');
    set('Borçlanacak hesap', 'CASH_CLEARING');
    set('Alacaklanacak hesap', 'CASH_CLEARING');
    refused('farklı olmalıdır');
    set('Alacaklanacak hesap', 'CLIENT_PAYABLE');
    refused('Tutar girin');
    set('Fiş tutarı', '777,43');
    set('Gerekçe', 'kısa');
    refused('en az 10 karakter');
    set('Gerekçe', 'Sentetik düzeltme gerekçesi');
    refused('Dayanak evrak zorunludur');
    expect(create).not.toHaveBeenCalled();
    set('Müvekkil', 'bag-1');
    set('Dayanak evrak', 'evrak-1');
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('fiş yazılmaz ve mizana girmez');
    const line = { amount: '777.43', caseId: 'd1', clientId: 'm-1', caseClientId: 'bag-1' };
    expect(create.mock.calls).toEqual([[{
      idempotencyKey: expect.any(String), sourceName: 'dosya-ekrani', reason: 'Sentetik düzeltme gerekçesi', caseId: 'd1', evidenceRef: 'evrak-1', amount: '777.43', currency: 'TRY',
      lines: [{ accountCode: 'CASH_CLEARING', direction: 'DEBIT', ...line }, { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', ...line }],
    }]]);
    expect(await screen.findByText('Onay bekleyen fiş talebi: 1')).toBeInTheDocument();
  });

  it('çok satırlı fiş: iki satırın bilgisi korunur; borç ile alacak eşit değilse talep gitmez; satır çıkarılabilir', async () => {
    read.mockResolvedValue(EMPTY);
    create.mockResolvedValue(PENDING);
    render(<ManualJournalSection caseId="d1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Yeni fiş' }));
    set('Borçlanacak hesap', 'CASH_CLEARING');
    set('Alacaklanacak hesap', 'CLIENT_PAYABLE');
    set('Fiş tutarı', '777,43');
    set('Müvekkil', 'bag-1');
    set('Gerekçe', 'Sentetik düzeltme gerekçesi');
    set('Dayanak evrak', 'evrak-1');
    const add = () => fireEvent.click(screen.getByRole('button', { name: 'Satır ekle' }));
    const refused = (text: string) => { submit(); expect(screen.getByRole('alert')).toHaveTextContent(text); };
    add();
    refused('3. satırın hesabını seçin');
    set('3. satırın hesabı', 'CASH_CLEARING');
    refused('3. satır: Tutar girin');
    set('3. satırın tutarı', '222,17');
    refused('hem borç hem alacak satırında olamaz');
    const accounts = [...(screen.getByLabelText('3. satırın hesabı') as HTMLSelectElement).options].map((option) => option.value).filter((code) => code && code !== 'CASH_CLEARING' && code !== 'CLIENT_PAYABLE');
    set('3. satırın hesabı', accounts[0]);
    set('3. satırın müvekkili', '');
    refused('Borç toplamı alacak toplamına eşit olmalıdır');
    expect(screen.getByRole('group', { name: 'Fiş toplamları' })).toHaveTextContent(/777,43.*999,60/);
    set('2. satırın tutarı', '555,26');
    add();
    fireEvent.click(screen.getByRole('button', { name: '4. satırı çıkar' }));
    expect(create).not.toHaveBeenCalled();
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('Onay talebi oluşturuldu');
    const link = { caseId: 'd1', clientId: 'm-1', caseClientId: 'bag-1' };
    expect(create.mock.calls[0][0]).toMatchObject({ amount: '777.43', currency: 'TRY', evidenceRef: 'evrak-1' });
    expect(create.mock.calls[0][0].lines).toEqual([
      { accountCode: 'CASH_CLEARING', direction: 'DEBIT', amount: '777.43', ...link },
      { accountCode: 'CLIENT_PAYABLE', direction: 'CREDIT', amount: '555.26', ...link },
      { accountCode: accounts[0], direction: 'CREDIT', amount: '222.17', caseId: 'd1' },
    ]);
  });

  it('ters kayıt belge ve gerekçeyle istenir; bekleyen ya da terslenmiş fişte düğme yoktur; ret gösterilir', async () => {
    read.mockResolvedValue({ ...EMPTY, rows: [ROW, { ...ROW, id: 'bekleyen', reversalPending: true }, { ...ROW, id: 'ters', reversed: true }] });
    reverse.mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409, body: { code: 'ACCOUNTING_JOURNAL_REVERSAL_ALREADY_REVERSED', message: 'Bu fiş daha önce ters çevrildi.' } })).mockResolvedValue(PENDING);
    render(<ManualJournalSection caseId="d1" />);
    expect(await screen.findAllByRole('button', { name: 'Ters kayıt iste' })).toHaveLength(1);
    expect(screen.getByText('Ters kayıt talebi onay bekliyor')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ters kayıt iste' }));
    set('Gerekçe', 'Sentetik ters kayıt gerekçesi');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Dayanak evrak zorunludur');
    set('Dayanak evrak', 'evrak-1');
    submit();
    expect(await screen.findByText(/daha önce ters çevrildi/)).toBeInTheDocument();
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('Onay talebi oluşturuldu');
    expect(reverse).toHaveBeenLastCalledWith('fis-1', { reason: 'Sentetik ters kayıt gerekçesi', caseId: 'd1', evidenceRef: 'evrak-1' });
  });
});
