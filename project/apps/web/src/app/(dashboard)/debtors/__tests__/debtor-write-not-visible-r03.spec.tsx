import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DebtorsPage from '../page';
import { api } from '@/lib/api';
import { buildApiHttpError } from '@/lib/api-error';

/**
 * FINAL-R03 Z — borçluyu görmek ile yazmak ayrı kapsamdadır: açık kartta yazma 404 alırsa "Borçlu bulunamadı" kullanıcıyı
 * yanıltır (kart ekranda durur). Metin iki olası nedeni nötr söyler; dosyanın varlığını ya da sahibini açıklamaz.
 * Adresin kendisi yoksa ("Adres bulunamadı") neden kapsam değildir; sunucunun iletisi olduğu gibi kalır.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), delete: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/components/debtor/NewDebtorModal', () => ({ NewDebtorModal: () => null }));

const mocked = vi.mocked(api);
const TEXT = 'Bu borçlu değiştirilemedi: kayıt silinmiş olabilir ya da görebildiğiniz bir dosyaya bağlı değil. Listeyi yenileyip yeniden deneyin.';
const DEBTOR = {
  id: 'dbt-1', type: 'INDIVIDUAL', name: 'Sentetik Borçlu', firstName: 'Sentetik', lastName: 'Borçlu', activeCasesCount: 0, createdAt: '2026-01-01T00:00:00.000Z',
  debtorAddresses: [{ id: 'adr-1', type: 'DECLARED', street: 'Örnek Sokak 1', city: 'Ankara', isPrimary: false }],
};
const notFound = (message = 'Borçlu bulunamadı') => buildApiHttpError({ message, statusCode: 404 }, 404);
const alertBox = vi.fn();
let detail: () => Promise<unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', alertBox);
  detail = async () => ({ data: { data: DEBTOR } });
  mocked.get.mockImplementation(((url: string) => /\/debtors\/[^/?]+$/.test(url)
    ? detail() : Promise.resolve({ data: { data: [DEBTOR], meta: { total: 1, page: 1, limit: 25, totalPages: 1 } } })) as never);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openCard() {
  render(<DebtorsPage />);
  fireEvent.click(await screen.findByText('Sentetik Borçlu'));
  await screen.findByRole('heading', { name: 'Sentetik Borçlu' });
}
const addressRow = () => screen.getByText(/Örnek Sokak 1/).closest('.bg-gray-50') as HTMLElement;
const inRow = (title: string) => addressRow().querySelector(`[title="${title}"]`)!;

const WRITES: Array<[string, 'put' | 'post' | 'delete', () => void]> = [
  ['kart kaydetme', 'put', () => { fireEvent.click(screen.getByText('Düzenle', { selector: 'button' })); fireEvent.click(screen.getByRole('button', { name: 'Kaydet' })); }],
  ['karttan silme', 'delete', () => fireEvent.click(screen.getByRole('button', { name: 'Borçluyu Sil' }))],
  ['adres güncelleme', 'put', () => { fireEvent.click(inRow('Düzenle')); fireEvent.click(screen.getByRole('button', { name: 'Kaydet' })); }],
  ['adres silme', 'delete', () => fireEvent.click(inRow('Sil'))],
  ['birincil adres', 'post', () => fireEvent.click(inRow('Birincil yap'))],
];

describe('Borçlu kartı — görünmeyen dosyanın borçlusuna yazma', () => {
  it.each(WRITES)('%s 404: neden söylenir, "bulunamadı" denmez; kart açık kalır', async (_ad, method, act) => {
    mocked[method].mockRejectedValue(notFound());
    await openCard();
    act();
    expect(await screen.findByText(TEXT)).toBeTruthy();
    expect(screen.queryByText(/bulunamadı/)).toBeNull();
    expect(mocked[method]).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'Sentetik Borçlu' })).toBeTruthy();
  });

  it.each(WRITES.slice(2))('%s 404 "Adres bulunamadı": sunucunun iletisi kalır, kapsam nedeni yazılmaz', async (_ad, method, act) => {
    mocked[method].mockRejectedValue(notFound('Adres bulunamadı'));
    await openCard();
    act();
    expect(await screen.findByText('Adres bulunamadı')).toBeTruthy();
    expect(screen.queryByText(/görebildiğiniz bir dosyaya/)).toBeNull();
  });

  it('listeden silme 404: aynı metin', async () => {
    mocked.delete.mockRejectedValue(notFound());
    render(<DebtorsPage />);
    const row = (await screen.findByText('Sentetik Borçlu')).closest('tr')!;
    fireEvent.click(row.querySelector('[title="Sil"]')!);
    await waitFor(() => expect(alertBox).toHaveBeenCalledExactlyOnceWith(TEXT));
  });

  it.each([[400, 'TCKN geçersiz'], [403, 'Bu işlem için yetkiniz yok'], [409, 'Aktif dosyası olan borçlu silinemez']])(
    'başka ret (%s) sunucunun metniyle kalır', async (status, message) => {
      mocked.delete.mockRejectedValue(buildApiHttpError({ message }, status));
      await openCard();
      fireEvent.click(screen.getByRole('button', { name: 'Borçluyu Sil' }));
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.queryByText(TEXT)).toBeNull();
    });

  it('yazma tamamlanıp yalnız yenileme 404 alırsa yazma reddedilmiş gibi gösterilmez', async () => {
    mocked.delete.mockResolvedValue({ data: {} } as never);
    await openCard();
    detail = () => Promise.reject(notFound());
    fireEvent.click(inRow('Sil'));
    expect(await screen.findByText('Borçlu bulunamadı')).toBeTruthy();
    expect(screen.queryByText(TEXT)).toBeNull();
  });
});
