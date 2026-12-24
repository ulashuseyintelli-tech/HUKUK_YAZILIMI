import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DebtorsPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R04: listede "1" görünen borçlunun kartında "Bağlı Dosya Sayısı 0" yazıyordu; kart yanıtı sayı değil dosya
 * satırlarını taşır. Kart kaydedildikten sonra da liste satırındaki sayı sıfıra düşüyordu (kayıt yanıtı ikisini de taşımaz).
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), delete: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/components/debtor/NewDebtorModal', () => ({ NewDebtorModal: () => null }));

const mocked = api as unknown as Record<'get' | 'put', ReturnType<typeof vi.fn>>;
const ROW = { id: 'd1', type: 'COMPANY', name: 'Sentetik Ltd.', companyName: 'Sentetik Ltd.', createdAt: '2026-01-01T00:00:00.000Z' };
const kart = (caseDebtors: unknown[]) => ({ ...ROW, debtorAddresses: [], caseDebtors });

function yonlendir(detail: object) {
  mocked.get.mockImplementation((url: string) => Promise.resolve(
    /\/debtors\/[^/?]+$/.test(String(url)) ? { data: { data: detail } }
      : /\/debtors\?/.test(String(url)) ? { data: { data: [{ ...ROW, _count: { caseDebtors: 2, assets: 0 } }], meta: { total: 1, page: 1, limit: 25, totalPages: 1 } } }
        : { data: { data: [] } }));
}
const kartSayisi = async () => (await screen.findByText('Bağlı Dosya Sayısı')).parentElement!.textContent;
const satirSayisi = () => screen.getAllByText('Sentetik Ltd.')[0].closest('tr')!.textContent;

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('bağlı dosya sayısı', () => {
  it('kart, yanıttaki görünen dosya satırlarını sayar', async () => {
    yonlendir(kart([{ id: 'cd1' }, { id: 'cd2' }]));
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    expect(await kartSayisi()).toContain('2 dosya');
  });

  it('dosyası olmayan borçluda 0 yazar', async () => {
    yonlendir(kart([]));
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    expect(await kartSayisi()).toContain('0 dosya');
  });

  it('kart kaydedilince kartta ve listede sayı korunur', async () => {
    yonlendir(kart([{ id: 'cd1' }, { id: 'cd2' }]));
    mocked.put.mockResolvedValue({ data: { ...ROW, phone: '0312 000 00 00', debtorAddresses: [] } });
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    fireEvent.click(await screen.findByText('Düzenle'));
    fireEvent.click(screen.getByRole('button', { name: /^Kaydet$/ }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalled());
    expect(await kartSayisi()).toContain('2 dosya');
    expect(satirSayisi()).toContain('2');
  });
});
