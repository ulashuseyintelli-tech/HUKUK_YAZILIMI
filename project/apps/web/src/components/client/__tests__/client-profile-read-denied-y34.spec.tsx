import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { buildApiHttpError } from '@/lib/api-error';
import { api } from '@/lib/api';
import { ClientProfile } from '../client-profile';

/** F09 Y-34 — salt okuyucu müvekkil kartında 403 alır (sunucu iletisiz CLIENT_READ_DENIED döner); ekran nedeni yazar. */
vi.mock('@/lib/api', () => ({
  api: { getClient: vi.fn(), getClientCases: vi.fn(), getClientOperatingSnapshot: vi.fn(), getClientActionCatalog: vi.fn() },
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/clients/c1', useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(''),
}));
const getClient = vi.mocked(api.getClient);
const open = async (error: unknown) => {
  getClient.mockRejectedValue(error);
  render(<ClientProfile clientId="c1" />);
  return screen.findByRole('alert');
};
beforeEach(() => vi.clearAllMocks());

describe('F09 Y-34 — müvekkil kartı okuma reddi', () => {
  it('salt okuyucu reddinde neden ve yapılacak iş yazılır; "Bir hata oluştu" ve ham kod yazılmaz', async () => {
    const alert = await open(buildApiHttpError({ code: 'CLIENT_READ_DENIED' }, 403));
    expect(alert).toHaveTextContent('Müvekkil kartı Görüntüleyici (VIEWER) hesaplara kapalı.');
    expect(alert).toHaveTextContent('büro yöneticisinden hesabınızın rolünü değiştirmesini isteyin');
    expect(document.body).not.toHaveTextContent('Bir hata oluştu');
    expect(document.body).not.toHaveTextContent('CLIENT_READ_DENIED');
    expect(api.getClientCases).not.toHaveBeenCalled();
  });

  it('nedeni bilinmeyen iletisiz 403: rol uydurulmaz, yetki yokluğu söylenir', async () => {
    const alert = await open(buildApiHttpError({}, 403));
    expect(alert).toHaveTextContent('Bu müvekkil kartını görme yetkiniz yok.');
    expect(alert).not.toHaveTextContent('VIEWER');
  });

  it.each([
    ['sunucunun kendi iletisi olan 403', buildApiHttpError({ message: 'Sunucunun nedeni' }, 403), 'Sunucunun nedeni'],
    ['kapsam dışı / olmayan müvekkil (404)', buildApiHttpError({ message: 'Müvekkil bulunamadı' }, 404), 'Müvekkil bulunamadı'],
  ])('%s: ileti değişmez', async (_name, error, text) => {
    expect((await open(error)).textContent?.trim()).toBe(text);
  });
});
