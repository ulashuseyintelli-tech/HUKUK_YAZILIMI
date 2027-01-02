import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Header } from '../header';
import { api } from '@/lib/api';

/** FINAL-R03 Z-9 (K-EK-20) — üst arama, türü şirkete dönmüş müvekkilde eski TCKN'yi değil VKN'yi gösterir. Numaralar sentetiktir. */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn() } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', name: 'Deneme' }, logout: vi.fn() }) }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn() }) }));

const TCKN = '10000000146';
const VKN = '1234567890';

async function search(client: Record<string, unknown>) {
  vi.mocked(api.get).mockImplementation((async (url: string) => ({ data: { data: url.startsWith('/clients') ? [client] : [] } })) as any);
  render(<Header />);
  fireEvent.change(screen.getAllByPlaceholderText(/ara/i)[0], { target: { value: 'Sentetik' } });
  await screen.findByText(String(client.displayName), {}, { timeout: 3000 });
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('Üst arama — takip türü', () => {
  it('icra dosya numarası yoksa takip türü Türkçe adıyla görünür, ham kod yazılmaz', async () => {
    vi.mocked(api.get).mockImplementation((async (url: string) => ({ data: { data: url.startsWith('/cases') ? [{ id: 'k1', fileNumber: '2026/1', type: 'GENERAL_EXECUTION' }] : [] } })) as any);
    render(<Header />);
    fireEvent.change(screen.getAllByPlaceholderText(/ara/i)[0], { target: { value: '2026' } });
    const satir = (await screen.findByText('2026/1', {}, { timeout: 3000 })).closest('button')!;
    expect(satir.textContent).toContain('Takip • Genel Haciz');
    expect(satir.textContent).not.toContain('GENERAL_EXECUTION');
  });
});

describe('Üst arama — müvekkil kimliği etkin türe göre', () => {
  it('şirket: VKN görünür, eski TCKN görünmez', async () => {
    await search({ id: 'c1', type: 'COMPANY', displayName: 'Sentetik A.Ş.', tckn: TCKN, vkn: VKN });
    const satir = screen.getByText('Sentetik A.Ş.').closest('button')!;
    expect(satir.textContent).toContain(`• ${VKN}`);
    expect(satir.textContent).not.toContain(TCKN);
  });

  it('KONTROL: şahıs TCKN ile görünür', async () => {
    await search({ id: 'c2', type: 'PERSON', displayName: 'Sentetik Kişi', tckn: TCKN, vkn: null });
    expect(screen.getByText('Sentetik Kişi').closest('button')!.textContent).toContain(`• ${TCKN}`);
  });
});
