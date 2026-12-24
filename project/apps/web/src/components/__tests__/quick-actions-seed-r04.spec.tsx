import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickActions } from '../quick-actions';

/** FINAL-R04: "Örnek Veri" düğmesi doğrudan localhost:8080'e yazıyordu ve üretim derlemesinde de görünüyordu. */
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ success: false, message: 'x' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const ac = () => { render(<QuickActions />); fireEvent.click(screen.getByTitle('Hızlı İşlemler')); };

describe('Hızlı İşlemler — Örnek Veri', () => {
  it('üretim derlemesinde görünmez; öteki işlemler durur', () => {
    vi.stubEnv('NODE_ENV', 'production');
    ac();
    expect(screen.queryByText('Örnek Veri')).toBeNull();
    expect(screen.getByText('Yeni Takip')).toBeTruthy();
    expect(screen.getByText('Ayarlar')).toBeTruthy();
  });

  it('geliştirme ortamında istekler yapılandırılmış API adresine gider', async () => {
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://ornek-api.test:9191');
    ac();
    fireEvent.click(screen.getByText('Örnek Veri'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['all', 'fix-clients', 'fix-lawyers'].map((p) => `http://ornek-api.test:9191/api/seed/${p}`));
  });
});
