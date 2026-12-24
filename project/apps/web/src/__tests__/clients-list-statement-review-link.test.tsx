import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';
import ClientsListPage from '@/app/(dashboard)/clients/page';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

/** FINAL R04 K3-A — "Yenilenecek ekstreler" yalnız sunucunun listeyi açtığı kullanıcıya görünür; karar tarayıcıda hesaplanmaz. */
const LINK = { name: 'Yenilenecek ekstreler' };
const show = async (answer: () => Promise<unknown>) => {
  vi.spyOn(api, 'getClients').mockResolvedValue({ data: [] } as never);
  const request = vi.spyOn(apiClient, 'request').mockImplementation(answer as never);
  render(<ClientsListPage />);
  expect(screen.queryByRole('link', LINK)).toBeNull(); // cevap gelmeden görünmez
  await waitFor(() => expect(request.mock.calls.map(([url]) => url)).toContain('/client-statements/review/access'));
  await screen.findByText('0 müvekkil');
};
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('müvekkiller sayfası — yenilenecek ekstreler bağlantısı', () => {
  it('yetkili kullanıcıda listeye götürür', async () => {
    await show(async () => ({ allowed: true }));
    expect(await screen.findByRole('link', LINK)).toHaveAttribute('href', '/clients/statement-review');
  });

  it.each([
    ['yetkisiz', async () => ({ allowed: false })],
    ['yanıtı okunamayan', async () => { throw Object.assign(new Error('x'), { status: 500 }); }],
  ])('%s kullanıcıda bağlantı yoktur; sayfanın geri kalanı çalışır', async (_name, answer) => {
    await show(answer);
    await new Promise((done) => setTimeout(done, 20));
    expect(screen.queryByRole('link', LINK)).toBeNull();
    expect(screen.getByRole('link', { name: 'Yeni Müvekkil' })).toBeInTheDocument();
  });
});
