import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import PortalManagementPage from '../page';
import { api } from '@/lib/api';

/**
 * S40-A — sunucu mali metni gizlediğinde (`contentHidden`) ekran genel açıklamayı doğrudan gösterir: açma düğmesi ve okundu kaydı yoktur,
 * adı gizli belgenin "Aç" düğmesi kapalıdır ve nedeni yazılıdır (sunucu içeriği de 403 ile reddeder). Gizlemenin kendisi sunucudadır (`portal-office-finance-text.http.db-gated…`). Veri sentetiktir.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const mocked = api as unknown as { get: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>; post: ReturnType<typeof vi.fn> };

const NOTICE = 'Mali bilgilerin tamamını görme izniniz olmadığı için gösterilmiyor.';
const at = '2026-08-01T10:00:00.000Z';
const row = (id: string, over: Record<string, unknown>) => ({ id, senderType: 'CLIENT', senderName: 'Sentetik', isRead: false, createdAt: at, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mocked.get.mockImplementation((url: string) => {
    if (url.includes('/documents/pending')) return Promise.resolve({ data: [{ id: 'd1', type: 'DIGER', title: NOTICE, fileName: 'belge.pdf', contentHidden: true, fileSize: 10, createdAt: at, client: null, case: null, clientHasCase: true }] });
    if (url.includes('/messages/clients')) return Promise.resolve({ data: [{ id: 'c1', displayName: 'Sentetik Müvekkil', type: 'INDIVIDUAL', unreadCount: 1, clientHasCase: true, lastMessage: { content: NOTICE, contentHidden: true, senderType: 'CLIENT', createdAt: at } }] });
    return Promise.resolve({ data: { messages: [row('m1', { content: 'Duruşma günü belli mi?' }), row('m2', { content: NOTICE, contentHidden: true }), row('m3', { content: NOTICE, contentHidden: true, senderType: 'OFFICE' })] } });
  });
  mocked.post.mockResolvedValue({ data: { success: true } });
});
afterEach(() => cleanup());

describe('S40-A — portal yönetiminde gizlenen mali metin', () => {
  it('yazışma: gizli ileti açma düğmesi olmadan genel açıklamayla görünür, okundu yazılmaz; öteki ileti eskisi gibi açılır', async () => {
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    expect(await screen.findAllByText(NOTICE)).toHaveLength(1); // liste önizlemesi
    fireEvent.click(screen.getByText('Sentetik Müvekkil'));
    await waitFor(() => expect(screen.getAllByText(NOTICE)).toHaveLength(3));
    expect(screen.getAllByText('Mesajı aç')).toHaveLength(1);
    for (const shown of screen.getAllByText(NOTICE)) expect(shown.closest('details')).toBeNull();
    expect(mocked.post).not.toHaveBeenCalled();
    const details = screen.getByText('Mesajı aç').closest('details') as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    await waitFor(() => expect(mocked.post.mock.calls.map(([url]) => url)).toEqual(['/portal/admin/messages/c1/m1/read']));
  });

  it('bekleyen belge: ad yerine genel açıklama görünür; ret başlığı açıklama metnini değil genel dosya adını taşır', async () => {
    render(<PortalManagementPage />);
    expect(await screen.findByText(NOTICE)).toBeTruthy();
    expect(screen.getByText('belge.pdf')).toBeTruthy();
    const open = screen.getByRole('button', { name: /Aç/ });
    expect(open.hasAttribute('disabled')).toBe(true);
    expect(document.getElementById(open.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Müvekkilin mali bilgilerini görme izniniz olmadığı için belge açılamaz.');
    fireEvent.click(open);
    expect(mocked.get.mock.calls.filter(([url]) => String(url).endsWith('/content'))).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /Reddet/ }));
    expect(screen.getByRole('heading', { name: 'Belgeyi reddet: belge.pdf' })).toBeTruthy();
  });

  it('izin liste okunduktan sonra geri alınırsa açma reddinin nedeni ekranda yazar', async () => {
    const shown = { id: 'd1', type: 'DIGER', title: 'Sentetik', fileName: 'belge.docx', fileSize: 10, createdAt: at, client: null, case: null, clientHasCase: true };
    const message = 'Bu kayıttaki müvekkil mali bilgilerinin tamamını görme izniniz yok.';
    mocked.get.mockImplementation((url: string) => (url.endsWith('/content')
      ? Promise.reject(Object.assign(new Error(message), { status: 403, body: { code: 'CLIENT_FINANCE_SCOPE_DENIED', message } }))
      : Promise.resolve({ data: [shown] })));
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Aç' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
  });
});
