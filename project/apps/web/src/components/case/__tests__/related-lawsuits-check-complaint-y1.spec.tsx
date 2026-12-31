import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '@/lib/api';
import { RelatedLawsuitsPanel } from '../RelatedLawsuitsPanel';

/**
 * Y-1: karşılıksız çek dilekçesi hazırlanamayınca sunucunun söylediği neden (çek kaydı yok / ilk evrak çek değil)
 * hem dilekçe hem Word yolunda kullanıcıya ulaşır; hazırlanmamış belge gösterilmez.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const get = api.get as unknown as ReturnType<typeof vi.fn>;
const post = api.post as unknown as ReturnType<typeof vi.fn>;

const NO_CHECK = 'Bu dosyada çek bilgisi bulunamadı';
const lawsuit = { code: 'KARSILIKSIZ_CEK', name: 'Karşılıksız Çek Şikayeti', category: 'CEZA', uyap_dava_turu: '', description: 'Sentetik', court_type: 'İcra Ceza Mahkemesi', template_code: 'X' };

const open = async () => {
  render(<RelatedLawsuitsPanel caseId="c1" caseType="KAMBIYO" stage="INITIAL" />);
  fireEvent.click(await screen.findByText(lawsuit.name));
  fireEvent.click(screen.getByRole('button', { name: /Dilekçe.*(Oluştur|Hazırla)/i }));
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  post.mockResolvedValue({ data: { recommendations: [{ lawsuit, priority: 1, urgency: 'HIGH', message: 'Sentetik öneri', actionButton: 'Hazırla' }] } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RelatedLawsuitsPanel — karşılıksız çek dilekçesi (Y-1)', () => {
  it('çek kaydı yoksa sunucunun nedeni gösterilir, belge gösterilmez', async () => {
    get.mockRejectedValue(new Error(NO_CHECK));
    await open();
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining(NO_CHECK)));
    expect(screen.queryByText(/Word İndir/)).toBeNull();
  });

  it('Word indirme reddinde de neden gösterilir', async () => {
    get.mockResolvedValueOnce({ data: { document: { title: 'Dilekçe', content: 'Sentetik içerik' } } }).mockRejectedValueOnce(new Error(NO_CHECK));
    await open();
    fireEvent.click(await screen.findByText(/Word İndir/));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining(NO_CHECK)));
  });

  it('birden çok karşılıksız çekte hangisi olduğu sorulur; Word seçilen çekle iner ve uyarılar görünür (D04-Y05, Y06, Y07)', async () => {
    get.mockRejectedValueOnce(Object.assign(new Error('sec'), { body: { code: 'CEK_SECILMEDI', cekler: [{ id: 'cek-1', serialNo: 'A-1' }, { id: 'cek-2', serialNo: 'B-2', bankName: 'Sentetik Bank', amount: '5.000,00', currency: 'TRY' }] } }))
      .mockResolvedValue({ data: { document: { title: 'Dilekçe', content: 'Sentetik içerik', warnings: ['İbraz süresini kontrol edin'] }, addressWarnings: ['Adres uyarısı'] } });
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Çek B-2 - Sentetik Bank - 5.000,00 TRY' }));
    expect(await screen.findByText('Sentetik içerik')).toBeTruthy();
    expect(window.alert).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe('İbraz süresini kontrol edinAdres uyarısı');
    fireEvent.click(screen.getByText(/Word İndir/));
    await waitFor(() => expect(get.mock.calls.map(([url]) => url)).toEqual(['', '?instrumentId=cek-2', '/word?instrumentId=cek-2'].map((son) => `/related-lawsuits/generate/karsiliksiz-cek/c1${son}`)));
  });
});
