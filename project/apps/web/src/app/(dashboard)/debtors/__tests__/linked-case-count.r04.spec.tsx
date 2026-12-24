import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DebtorsPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R04: listede "1" görünen borçlunun kartında "Bağlı Dosya Sayısı 0" yazıyordu; kart yanıtı sayı değil dosya
 * satırlarını taşır. Kart kaydedildikten sonra da liste satırındaki sayı sıfıra düşüyordu (kayıt yanıtı ikisini de taşımaz).
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), delete: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/components/debtor/NewDebtorModal', () => ({ NewDebtorModal: () => null }));

const mocked = api as unknown as Record<'get' | 'put', ReturnType<typeof vi.fn>>;
const ROW = { id: 'd1', type: 'COMPANY', name: 'Sentetik Ltd.', companyName: 'Sentetik Ltd.', createdAt: '2026-01-01T00:00:00.000Z' };
const kart = (caseDebtors: unknown[]) => ({ ...ROW, debtorAddresses: [], caseDebtors });

function yonlendir(detail: object) {
  mocked.get.mockImplementation((url: string) => Promise.resolve(
    /\/debtors\/[^/?]+$/.test(String(url)) ? { data: { data: detail } }
      : /\/debtors\?/.test(String(url)) ? { data: { data: [{ ...ROW, _count: { caseDebtors: 2, assets: 0 } }], meta: { total: 1, page: 1, limit: 25, totalPages: 1 } } }
        : { data: { data: [] } }));
}
const kartSayisi = async () => (await screen.findByText('Bağlı Dosya Sayısı')).parentElement!.textContent;
const satirSayisi = () => screen.getAllByText('Sentetik Ltd.')[0].closest('tr')!.textContent;

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('bağlı dosya sayısı', () => {
  it('kart, yanıttaki görünen dosya satırlarını sayar', async () => {
    yonlendir(kart([{ id: 'cd1' }, { id: 'cd2' }]));
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    expect(await kartSayisi()).toContain('2 dosya');
  });

  it('dosyası olmayan borçluda 0 yazar', async () => {
    yonlendir(kart([]));
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    expect(await kartSayisi()).toContain('0 dosya');
  });

  it('kart kaydedilince kartta ve listede sayı korunur', async () => {
    yonlendir(kart([{ id: 'cd1' }, { id: 'cd2' }]));
    mocked.put.mockResolvedValue({ data: { ...ROW, phone: '0312 000 00 00', debtorAddresses: [] } });
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    fireEvent.click(await screen.findByText('Düzenle'));
    fireEvent.click(screen.getByRole('button', { name: /^Kaydet$/ }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalled());
    expect(await kartSayisi()).toContain('2 dosya');
    expect(satirSayisi()).toContain('2');
  });
});

/**
 * Kayıt yanıtı tamlık bilgisini (missingFields / isComplete) taşımaz; onu yalnız liste ucu hesaplar. Kart kaydından ya da
 * adres değişikliğinden sonra satırdaki rozet eski kalmamalı, tekrar okunan listeden gelmelidir.
 */
describe('satırdaki tamlık rozeti', () => {
  const EKSIK = { missingFields: ['vkn'], missingFieldsCount: 1, isComplete: false };
  const TAM = { missingFields: [], missingFieldsCount: 0, isComplete: true };
  const ADRES = { id: 'a1', type: 'BUSINESS', street: 'Sentetik Cad. 1', city: 'Ankara', isPrimary: true };
  const satir = () => screen.getAllByText('Sentetik Ltd.')[0].closest('tr')!.textContent;
  let kayit: object;
  let listeYaniti: () => Promise<unknown>;

  function sunucu(ilk: object) {
    kayit = ilk;
    listeYaniti = () => Promise.resolve({ data: { data: [{ ...ROW, ...kayit, _count: { caseDebtors: 2, assets: 0 } }], meta: { total: 1, page: 1, limit: 25, totalPages: 1 } } });
    mocked.get.mockImplementation((url: string) =>
      /\/debtors\/[^/?]+$/.test(String(url)) ? Promise.resolve({ data: { data: { ...kart([{ id: 'cd1' }, { id: 'cd2' }]), debtorAddresses: [ADRES] } } })
        : /\/debtors\?/.test(String(url)) ? listeYaniti()
          : Promise.resolve({ data: { data: [] } }));
  }
  async function kaydet() {
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    fireEvent.click(await screen.findByText('Düzenle'));
    fireEvent.click(screen.getByRole('button', { name: /^Kaydet$/ }));
  }

  it('eksik bilgi kaydedilince "Eksik" rozeti gider, "Tam" gelir; dosya sayısı korunur', async () => {
    sunucu(EKSIK);
    mocked.put.mockImplementation(async () => {
      kayit = { ...TAM, identityNo: '1234567890' };
      return { data: { ...ROW, identityNo: '1234567890', debtorAddresses: [] } };
    });
    render(<DebtorsPage />);
    await screen.findByText('Sentetik Ltd.');
    expect(satir()).toContain('Eksik: 1');
    await kaydet();
    await waitFor(() => expect(satir()).toContain('Tam'));
    expect(satir()).not.toContain('Eksik');
    expect(satir()).toContain('1234567890');
    expect(satir()).toMatch(/2$/);
    expect(await kartSayisi()).toContain('2 dosya');
  });

  it('bilgi silinince "Tam" rozeti kalmaz', async () => {
    sunucu(TAM);
    mocked.put.mockImplementation(async () => {
      kayit = EKSIK;
      return { data: { ...ROW, debtorAddresses: [] } };
    });
    render(<DebtorsPage />);
    await screen.findByText('Sentetik Ltd.');
    expect(satir()).toContain('Tam');
    await kaydet();
    await waitFor(() => expect(satir()).toContain('Eksik: 1'));
  });

  it('kartta adres silinince de rozet yenilenir', async () => {
    sunucu(TAM);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.delete).mockImplementation((async () => {
      kayit = EKSIK;
      return { data: {} };
    }) as never);
    render(<DebtorsPage />);
    fireEvent.click(await screen.findByText('Sentetik Ltd.'));
    const adres = (await screen.findByText(/Sentetik Cad\. 1/)).closest('div.bg-gray-50') as HTMLElement;
    fireEvent.click(within(adres).getByTitle(/Sil/));
    await waitFor(() => expect(api.delete).toHaveBeenCalled());
    await waitFor(() => expect(satir()).toContain('Eksik: 1'));
  });

  it('liste yeniden okunurken tablo kaybolmaz; okunamazsa eski rozet gösterilmez ve hata yazar', async () => {
    sunucu(EKSIK);
    let reddet: (e: Error) => void = () => undefined;
    mocked.put.mockImplementation(async () => {
      listeYaniti = () => new Promise((_, r) => { reddet = r; });
      return { data: { ...ROW, identityNo: '1234567890', debtorAddresses: [] } };
    });
    render(<DebtorsPage />);
    await kaydet();
    await waitFor(() => expect(satir()).toContain('1234567890'));
    expect(satir()).not.toMatch(/Eksik|Tam/);
    expect(satir()).toMatch(/2$/);
    await waitFor(() => expect(mocked.get.mock.calls.filter(([u]) => /\/debtors\?/.test(String(u))).length).toBeGreaterThan(1));
    expect(screen.queryByText('Yükleniyor...')).toBeNull();
    reddet(new Error('Liste okunamadı'));
    expect((await screen.findByRole('alert')).textContent).toContain('Tekrar dene');
    expect(satir()).not.toMatch(/Eksik|Tam/);
  });
});
