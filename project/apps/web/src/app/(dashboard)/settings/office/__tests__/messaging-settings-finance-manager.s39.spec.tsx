import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import OfficeSettingsPage from '../page';
import { api } from '@/lib/api';

/** S39 (owner 31.12.2026) — gönderim ayarını yalnız mali yetki sahibi değiştirir; ekran kilitli formun nedenini yazar. */

let search = new URLSearchParams('');
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/settings/office', useSearchParams: () => search,
}));
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(), seedMessageTemplates: vi.fn() },
}));
const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const REASON = 'Gönderim ayarlarını yalnız büronun mali yetki sahibi değiştirebilir; yönetici olmak yetmez. Ayarlar yalnız görüntülenir.';

function serve(canManage: boolean | undefined) {
  const data: Record<string, unknown> = {
    '/office': { name: 'SENTETIK BURO', lawyers: [], bankAccounts: [] }, '/staff': { data: [] },
    '/office/smtp-settings': { smtpHost: 'smtp.sunucu.test' }, '/office/sms-settings': { smsProvider: 'NETGSM', smsSender: 'BURO' },
    '/office/view-all-permissions/finance-manager': { canManage, managerAssigned: true },
  };
  mocked.get.mockImplementation((url: string) => Promise.resolve({ data: data[url] ?? {} }));
}
async function open(section: string) {
  search = new URLSearchParams(`section=${section}`);
  render(<OfficeSettingsPage />);
  await waitFor(() => { if (!screen.queryByRole('heading', { name: 'Büro Ayarları' })) throw new Error('yükleniyor'); }, { timeout: 3000 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  return within(screen.getByRole('dialog'));
}
beforeEach(() => { for (const fn of Object.values(mocked)) fn.mockReset(); });
afterEach(cleanup);

describe.each([['smtp', 'smtp.sunucu.test'], ['sms', 'BURO']])('Büro Ayarları › %s gönderim ayarı', (section, value) => {
  it('mali yetki sahibi olmayan kişide değerler görünür, alanlar ve Kaydet kapalıdır, nedeni yazılıdır', async () => {
    serve(false);
    const drawer = await open(section);
    expect(drawer.getByTestId('messaging-locked').textContent).toBe(REASON);
    expect(drawer.getByDisplayValue(value).matches(':disabled')).toBe(true);
    const save = drawer.getByRole('button', { name: 'Kaydet' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it('izin bilgisi yetki reddi verirse (yönetici olmayan) form da kilitlidir', async () => {
    serve(undefined);
    const read = mocked.get.getMockImplementation() as (url: string) => Promise<unknown>;
    mocked.get.mockImplementation((url: string) => url.endsWith('/finance-manager') ? Promise.reject({ status: 403 }) : read(url));
    expect((await open(section)).getByTestId('messaging-locked').textContent).toBe(REASON);
  });

  it('mali yetki sahibinde form açıktır ve kaydedilir; yetki arada kalkarsa sunucunun nedeni sade Türkçe görünür', async () => {
    serve(true);
    mocked.put.mockRejectedValue({ status: 403, body: { code: 'FINANCE_MANAGER_REQUIRED_FOR_MESSAGING' } });
    const drawer = await open(section);
    expect(drawer.queryByTestId('messaging-locked')).toBeNull();
    expect(drawer.getByDisplayValue(value).matches(':disabled')).toBe(false);
    await act(async () => { fireEvent.click(drawer.getByRole('button', { name: 'Kaydet' })); });
    expect(mocked.put).toHaveBeenCalledTimes(1);
    expect(drawer.getByText('Hata: Yalnız büronun mali yetki sahibi değiştirebilir.')).toBeTruthy();
  });
});
