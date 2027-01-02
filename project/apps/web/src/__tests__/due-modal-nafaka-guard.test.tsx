import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DueModal } from '@/components/finance/DueModal';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => ({
  api: {
    createDue: vi.fn(),
    updateDue: vi.fn(),
    deleteDue: vi.fn(),
  },
}));

function renderModal(due?: Record<string, unknown>) {
  render(
    <DueModal
      isOpen
      onClose={vi.fn()}
      caseId="case-1"
      due={due}
      onSuccess={vi.fn()}
    />,
  );
  return screen.getAllByRole('combobox')[0];
}

describe('VER-05 PR-1B DueModal NAFAKA boundary guard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('create mode keeps NAFAKA selectable', () => {
    const typeSelect = renderModal();

    expect(within(typeSelect).getByRole('option', { name: 'Nafaka' })).toBeInTheDocument();
  });

  it('editing NAFAKA exposes only NAFAKA', () => {
    const typeSelect = renderModal({
      id: 'due-nafaka',
      type: 'NAFAKA',
      amount: 500,
      dueDate: '2026-01-01',
      currency: 'TRY',
    });

    expect(within(typeSelect).getAllByRole('option')).toHaveLength(1);
    expect(within(typeSelect).getByRole('option', { name: 'Nafaka' })).toBeInTheDocument();
  });

  it('editing non-NAFAKA does not expose NAFAKA', () => {
    const typeSelect = renderModal({
      id: 'due-principal',
      type: 'PRINCIPAL',
      amount: 1000,
      dueDate: '2026-01-01',
      currency: 'TRY',
    });

    expect(within(typeSelect).queryByRole('option', { name: 'Nafaka' })).not.toBeInTheDocument();
    expect(within(typeSelect).getByRole('option', { name: 'Ana Para (Asıl Alacak)' })).toBeInTheDocument();
  });
});

describe('nafaka satırında faiz durumu', () => {
  beforeEach(() => vi.clearAllMocks());
  const NAFAKA = { id: 'due-nafaka', type: 'NAFAKA', amount: 777.43, dueDate: '2026-01-01', currency: 'TRY', accruesInterest: true };
  const durum = () => screen.getByLabelText('Faiz durumu');
  const sec = (value: string) => fireEvent.change(durum(), { target: { value } });

  it('yalnız nafakada görünür; seçilmezse faiz istendiğinin kabul edildiğini söyler', () => {
    renderModal(NAFAKA);
    expect(durum()).toHaveValue('UNKNOWN');
    expect(screen.getByText('Takip talebinde bu satır için faiz istendiği kabul edilir.')).toBeInTheDocument();
  });

  it('asıl alacakta görünmez', () => {
    renderModal();
    expect(screen.queryByLabelText('Faiz durumu')).not.toBeInTheDocument();
  });

  it('"faiz istenmiyor" gerekçesiz gönderilmez; gerekçeyle yalnız faiz beyanı gider', async () => {
    vi.mocked(api.updateDue).mockResolvedValueOnce({ approvalRequired: true, message: 'onaya gönderildi' } as never);
    renderModal(NAFAKA);
    sec('NO_INTEREST');
    expect(screen.getByRole('button', { name: 'Güncelle' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Faiz istenmeme gerekçesi *'), { target: { value: ' Sentetik gerekçe ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(api.updateDue).toHaveBeenCalledWith('case-1', 'due-nafaka', { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', interestTypeCode: null }));
  });

  it('faizsiz kayıtlı satır öyle açılır ve geri alınabilir', async () => {
    vi.mocked(api.updateDue).mockResolvedValueOnce({ approvalRequired: true, message: 'onaya gönderildi' } as never);
    renderModal({ ...NAFAKA, accruesInterest: false });
    expect(durum()).toHaveValue('NO_INTEREST');
    expect(screen.queryByLabelText('Faiz istenmeme gerekçesi *')).not.toBeInTheDocument();
    sec('UNKNOWN');
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(api.updateDue).toHaveBeenCalledWith('case-1', 'due-nafaka', { interestAccrualStatus: 'UNKNOWN' }));
  });

  it('yeni nafaka satırı faizsiz beyanla eklenir', async () => {
    vi.mocked(api.createDue).mockResolvedValueOnce({ approvalRequired: true, message: 'onaya gönderildi' } as never);
    const tur = renderModal();
    fireEvent.change(tur, { target: { value: 'NAFAKA' } });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '777.43' } });
    sec('NO_INTEREST');
    fireEvent.change(screen.getByLabelText('Faiz istenmeme gerekçesi *'), { target: { value: 'Sentetik gerekçe' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ekle' }));
    await waitFor(() => expect(api.createDue).toHaveBeenCalledWith('case-1', expect.objectContaining({ type: 'NAFAKA', interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe' })));
    expect(vi.mocked(api.createDue).mock.calls[0][1]).not.toHaveProperty('interestType');
  });
});
