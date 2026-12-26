import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import IntakeFormPage from '@/app/intake/[token]/page';
import { ClientInfoRequestModal } from '@/components/address-discovery/modals/ClientInfoRequestModal';
import { getIntakeForm, submitIntake } from '@/lib/intake-api';

/** F09 Y-35 — etiket alana bağlıdır: ekran okuyucu alanın adını okur, etikete tıklayınca alan odaklanır. */
vi.mock('next/navigation', () => ({ useParams: () => ({ token: 't1' }) }));
vi.mock('@/lib/intake-api', () => ({ getIntakeForm: vi.fn(), submitIntake: vi.fn() }));
vi.mock('@/lib/api/address-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/address-discovery')>();
  return { ...actual, addressDiscoveryApi: { ...actual.addressDiscoveryApi,
    getClientInfoRequestDefaultRecipient: vi.fn(async () => ({ emailTo: 'muvekkil@test.invalid' })) } };
});
beforeEach(() => vi.clearAllMocks());

describe('F09 Y-35 — etiket ile alan bağı', () => {
  it('genel alım formu: üç alan adıyla bulunur; yazılan değer kendi alanıyla gider', async () => {
    vi.mocked(getIntakeForm).mockResolvedValue({ title: 'Bilgi Formu', scope: ['ADDRESS', 'ASSET', 'CONTACT'] } as never);
    vi.mocked(submitIntake).mockResolvedValue({ ok: true } as never);
    render(<IntakeFormPage />);
    const names = ['Adres', 'Varlık (araç, gayrimenkul vb.)', 'İletişim (telefon, e-posta)'];
    await screen.findByText(names[0]);
    const fields = names.map(name => screen.getByRole('textbox', { name }));
    expect(new Set(fields).size).toBe(3);
    fields.forEach((field, index) => fireEvent.change(field, { target: { value: `değer ${index}` } }));
    fireEvent.click(screen.getByRole('button', { name: 'Gönder' }));
    await screen.findByText('Teşekkürler');
    expect(vi.mocked(submitIntake).mock.calls[0][1]).toEqual([
      { category: 'ADDRESS', value: 'değer 0' }, { category: 'ASSET', value: 'değer 1' }, { category: 'CONTACT', value: 'değer 2' },
    ]);
  });

  it('bilgi talebi penceresi: alıcı, konu ve mesaj adıyla bulunur', async () => {
    render(<ClientInfoRequestModal open onClose={vi.fn()} caseId="case-1" clientId="client-1" onSuccess={vi.fn()} />);
    const recipient = screen.getByTestId('client-info-request-recipient');
    await waitFor(() => expect(recipient).toHaveValue('muvekkil@test.invalid'));
    expect(screen.getByRole('textbox', { name: /^Alıcı/ })).toBe(recipient);
    expect(screen.getByRole('textbox', { name: 'Mesaj' })).toBe(screen.getByTestId('client-info-request-body'));
    const subject = screen.getByRole('textbox', { name: 'Konu' });
    fireEvent.change(subject, { target: { value: 'Yeni konu' } });
    expect(subject).toHaveValue('Yeni konu');
  });
});
