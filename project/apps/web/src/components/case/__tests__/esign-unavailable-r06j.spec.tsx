import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { api } from '@/lib/api';
import { ESignPanel } from '../ESignPanel';

vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const mocked = api as unknown as { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> };
const stats = { total: 0, pending: 0, success: 0, failed: 0 };
const row = { id: 'k', documentId: 'd', documentName: 'Belge', signerName: 'Sentetik İmzacı', signerTcNo: '', signatureType: 'SIMPLE', createdAt: '2026-01-05T09:00:00Z' };
const open = (provider: string, configured: boolean, history: object[] = []) => {
  mocked.get.mockImplementation(async (path: string) => ({ data: path === '/esign/status' ? { provider, configured, stats } : history }));
  render(<ESignPanel caseId="c" documentId="d" />);
};
const fill = async () => {
  fireEvent.change(await screen.findByPlaceholderText('12345678901'), { target: { value: '10000000146' } });
  fireEvent.change(screen.getByPlaceholderText(/^Av\./), { target: { value: 'Sentetik İmzacı' } });
  return screen.getByRole('button', { name: 'İmzala' }) as HTMLButtonElement;
};

describe('E-imza paneli yapılmamış imzayı yapılmış göstermez', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.spyOn(window, 'alert').mockImplementation(() => undefined); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('sağlayıcı yoksa bağlı olmadığını söyler, imza düğmesi kapalıdır', async () => {
    open('none', false);
    expect((await fill()).disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('E-imza bağlantısı kurulu değil');
    expect(screen.getByText('Bağlı değil')).toBeTruthy();
  });

  it('eski taklit kayıt "İmzalandı" görünmez; gerçek kayıt görünür', async () => {
    open('eguven', true, [{ ...row, provider: 'mock', status: 'SUCCESS' }, { ...row, id: 'g', provider: 'eguven', status: 'SUCCESS' }]);
    expect(await screen.findByText('Test kaydı, imza değil')).toBeTruthy();
    expect(screen.getAllByText('İmzalandı')).toHaveLength(1);
  });

  it.each([['PENDING', 'henüz imzalanmadı'], ['SIGNED', 'Belge imzalandı']])('sağlayıcı yanıtı %s → "%s"', async (status, text) => {
    open('eguven', true);
    mocked.post.mockResolvedValue({ data: { success: true, status } });
    fireEvent.click(await fill());
    await vi.waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining(text)));
  });
});
