import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import PortalManagementPage from '../page';
import { api } from '@/lib/api';

/**
 * Okunmamış ileti açılınca okundu kaydından sonra açık kalır (müvekkil listesi arka planda yenilenir) ve dar ekranda belge tablosu yana
 * kaydırılabilir. Veri sentetiktir.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const mocked = api as unknown as { get: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>; post: ReturnType<typeof vi.fn> };
const at = '2026-08-01T10:00:00.000Z';
let clientReads: Array<(value: unknown) => void>;
const clientsWith = (unreadCount: number) => ({ data: [{ id: 'c1', displayName: 'Sentetik Müvekkil', type: 'INDIVIDUAL', unreadCount, clientHasCase: true }] });

beforeEach(() => {
  vi.clearAllMocks();
  clientReads = [];
  mocked.get.mockImplementation((url: string) => {
    if (url.includes('/documents/pending')) return Promise.resolve({ data: [{ id: 'd1', type: 'DIGER', title: 'Sentetik', fileName: 'belge.pdf', fileSize: 10, createdAt: at, client: null, case: null, clientHasCase: true }] });
    if (url.includes('/messages/clients')) return new Promise((resolve) => { clientReads.push(resolve); });
    return Promise.resolve({ data: { messages: [{ id: 'm1', senderType: 'CLIENT', senderName: 'Sentetik', isRead: false, createdAt: at, content: 'Duruşma günü belli mi?' }] } });
  });
  mocked.post.mockResolvedValue({ data: { success: true } });
});
afterEach(() => cleanup());

const openUnread = async () => {
  render(<PortalManagementPage />);
  fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
  await waitFor(() => expect(clientReads).toHaveLength(1));
  clientReads[0](clientsWith(3));
  fireEvent.click(await screen.findByText('Sentetik Müvekkil'));
  const details = (await screen.findByText('Mesajı aç')).closest('details') as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  await waitFor(() => expect(clientReads).toHaveLength(2)); // okundu kaydından sonra liste yeniden istenir
  return details;
};

describe('portal yönetimi — ileti açma ve dar ekran', () => {
  it('okundu kaydından sonra ileti açık kalır; okunmamış sayısı arka planda yenilenir', async () => {
    const details = await openUnread();
    expect([details.isConnected, details.open]).toEqual([true, true]);
    clientReads[1](clientsWith(0));
    await waitFor(() => expect(screen.queryAllByText('3')).toEqual([]));
    expect([details.isConnected, details.open]).toEqual([true, true]);
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it('belge tablosunun kapsayıcısı yana kaydırılır ve klavyeyle odaklanır; düğmeler kırpılmaz', async () => {
    render(<PortalManagementPage />);
    const region = await screen.findByRole('region', { name: 'Bekleyen belgeler tablosu' });
    expect(region.contains(screen.getByRole('button', { name: 'Reddet' }))).toBe(true);
    expect(region.className).toContain('overflow-x-auto');
    expect(region.className).not.toContain('overflow-hidden');
    expect(region.tabIndex).toBe(0);
  });
});
