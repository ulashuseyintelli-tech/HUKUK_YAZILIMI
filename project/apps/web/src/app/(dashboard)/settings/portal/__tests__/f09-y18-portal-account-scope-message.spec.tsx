import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ClientPortalTab } from '@/components/client/client-portal-tab';

/**
 * Y-18 — portal hesabı açma / kapatma kapsam dışında 404 alır. Sunucu, bulunmayan müvekkil ile görevli olunmayan müvekkil
 * için AYNI anlaşılır metni verir; hesap ekranı onu olduğu gibi gösterir. Gerçek istemci (`lib/api`) kullanılır.
 */
const MESSAGE = 'Müvekkil bulunamadı ya da bu müvekkilin dosyasında görevli değilsiniz';

const respond404 = () => {
  const fetchMock = vi.fn(async (..._args: unknown[]) => new Response(
    JSON.stringify({ statusCode: 404, message: MESSAGE, error: 'Not Found' }),
    { status: 404, headers: { 'Content-Type': 'application/json' } },
  ));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Y-18 — kapsam dışı portal hesabı işleminde ekran nedeni yazar', () => {
  it('kapatma 404 alırsa neden ekranda yazar, başarı bildirilmez', async () => {
    const fetchMock = respond404(), onChanged = vi.fn();
    vi.stubGlobal('confirm', () => true);
    render(<ClientPortalTab clientId="c1" hasPortalAccess portalUser={null} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Kaldır' }));
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[0][0])).toContain('/portal/admin/disable-user');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('açma 404 alırsa neden ekranda yazar, başarı bildirilmez', async () => {
    const fetchMock = respond404(), onChanged = vi.fn();
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('E-posta'), { target: { value: 'sentetik@example.test' } });
    fireEvent.change(screen.getByLabelText('Şifre'), { target: { value: 'Sentetik-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Aç' }));
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[0][0])).toContain('/portal/admin/create-user');
    expect(onChanged).not.toHaveBeenCalled();
  });
});
