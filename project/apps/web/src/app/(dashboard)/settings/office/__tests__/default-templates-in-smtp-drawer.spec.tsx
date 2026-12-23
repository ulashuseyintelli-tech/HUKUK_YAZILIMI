import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import OfficeSettingsPage from '../page';
import { api } from '@/lib/api';

/** F07 K17 — Büro Ayarları › SMTP: eksik ileti şablonlarını yükleme kartı buradan kullanılır ve SMTP formuna dokunmaz. */

let search = new URLSearchParams('');
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings/office',
  useSearchParams: () => search,
}));
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(), seedMessageTemplates: vi.fn() },
}));
const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
async function open(section: string) {
  search = new URLSearchParams(`section=${section}`);
  render(<OfficeSettingsPage />);
  await waitFor(() => { if (!screen.queryByRole('heading', { name: 'Büro Ayarları' })) throw new Error('yükleniyor'); }, { timeout: 3000 });
  await settle();
  return within(screen.getByRole('dialog'));
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  const data: Record<string, unknown> = {
    '/office': { name: 'SENTETIK BURO', lawyers: [], bankAccounts: [] },
    '/office/smtp-settings': { smtpHost: 'smtp.sunucu.test' },
    '/staff': { data: [] },
  };
  mocked.get.mockImplementation((url: string) => Promise.resolve({ data: data[url] ?? {} }));
});
afterEach(cleanup);

describe('Büro Ayarları › SMTP — ileti şablonları', () => {
  it('kart SMTP çekmecesindedir; yükleme sonucu görünür, SMTP formu değişmez ve kaydedilmez', async () => {
    mocked.seedMessageTemplates.mockResolvedValue({
      success: true, keptCount: 11, message: '1 eksik şablon eklendi. Mevcut şablonlar değiştirilmedi.',
      added: [{ code: 'EXPENSE_REMINDER', name: 'Masraf Hatırlatma' }],
    });
    const drawer = await open('smtp');
    fireEvent.change(drawer.getByDisplayValue('smtp.sunucu.test'), { target: { value: 'yeni.sunucu.test' } });
    await act(async () => { fireEvent.click(drawer.getByRole('button', { name: 'Eksik şablonları yükle' })); });

    expect(mocked.seedMessageTemplates).toHaveBeenCalledTimes(1);
    expect(drawer.getByText('Masraf Hatırlatma')).toBeTruthy();
    expect(drawer.getByDisplayValue('yeni.sunucu.test')).toBeTruthy();
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it('kart öteki çekmecelerde yoktur', async () => {
    const drawer = await open('sms');
    expect(drawer.queryByRole('button', { name: 'Eksik şablonları yükle' })).toBeNull();
  });
});
