import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ClientProfile } from '../client-profile';
import { api } from '@/lib/api';

/**
 * WSMR-A4m — DOSYALAR SEKMESİ: OKUMA HATASI "BAĞLI DOSYA BULUNAMADI" DEĞİLDİR.
 *
 * `api.getClientCases(clientId)` başarısız olunca eski hâlde `setCases([])`
 * çağrılıyor, bu da "Bağlı dosya bulunamadı" render'ını tetikliyordu ve genel
 * bakış kartında "Dosya: 0" gösteriliyordu — müvekkilin dosyaları OLDUĞU
 * hâlde okunamadığında hiç yokmuş gibi görünüyordu.
 *
 * Erişilebilirlik: `app/(dashboard)/clients/[clientId]/page.tsx:59` →
 * `<ClientProfile clientId={clientId} />` (route sayfasından doğrudan render).
 */

vi.mock('@/lib/api', () => ({
  api: {
    getClient: vi.fn(),
    getClientCases: vi.fn(),
    getClientOperatingSnapshot: vi.fn(),
    getClientActionCatalog: vi.fn(),
  },
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/clients/c1',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

const mocked = api as unknown as {
  getClient: ReturnType<typeof vi.fn>;
  getClientCases: ReturnType<typeof vi.fn>;
  getClientOperatingSnapshot: ReturnType<typeof vi.fn>;
  getClientActionCatalog: ReturnType<typeof vi.fn>;
};

const CLIENT = {
  data: {
    id: 'c1',
    type: 'PERSON',
    displayName: 'Ayşe Yılmaz',
    powerOfAttorneys: [],
    addresses: [],
    contacts: [],
  },
};

const CASES = { cases: [{ id: 'case-1', fileNumber: '2026/1', caseStatus: 'ACTIVE' }], total: 1 };

const SNAPSHOT = {
  data: {
    clientId: 'c1',
    health: 'healthy',
    riskLevel: 'low',
    contact: { status: 'complete', missingFields: [], followUpStatus: null, openTaskCount: 0, overdueTaskCount: 0, nextFollowUpAt: null, escalationLevel: null },
    poa: { status: 'active', activeCount: 1, nearestValidUntil: null },
    intake: { status: 'none', latestSubmission: null, latestLink: null },
    notification: { status: 'none', latest: null },
    signals: [],
  },
};
const ACTION_CATALOG = { data: [] as unknown[] };

beforeEach(() => {
  vi.clearAllMocks();
  mocked.getClientOperatingSnapshot.mockResolvedValue(SNAPSHOT);
  mocked.getClientActionCatalog.mockResolvedValue(ACTION_CATALOG);
});
afterEach(() => cleanup());

const clickCasesTab = async () => fireEvent.click(await screen.findByRole('tab', { name: /Dosyalar/ }));

describe('ClientProfile — dosyalar sekmesi okuma hatası', () => {
  it('HATASI: "bağlı dosya bulunamadı" YAZILMAZ, gorunur hata cikar', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockRejectedValue(new Error('network down'));
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Bağlı dosya bulunamadı')).toBeNull();
  });

  it('genel bakis karti sahte "0" GOSTERMEZ', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockRejectedValue(new Error('network down'));
    render(<ClientProfile clientId="c1" />);

    // "Dosya" etiketli kart hata durumunda "0" DEGIL "—" gosterir.
    const label = await screen.findByText('Dosya');
    const card = label.closest('div')!.parentElement as HTMLElement;
    await vi.waitFor(() => expect(card.textContent).toContain('—'));
    expect(card.textContent).not.toMatch(/\b0\b/);
  });

  it('bozuk govde (dizi degil) BASARI sayilmaz', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({ cases: { unexpected: true }, total: 1 });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('GERCEKTEN bos: hata YOK, "bağlı dosya bulunamadı" DOGRU', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({ cases: [], total: 0 });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    expect(await screen.findByText('Bağlı dosya bulunamadı')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('retry: yalniz dosya okumasi tekrarlanir, muvekkil yeniden cekilmez', async () => {
    let attempt = 0;
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockImplementation(() => {
      attempt += 1;
      return attempt === 1 ? Promise.reject(new Error('geçici')) : Promise.resolve(CASES);
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Tekrar dene' }));

    await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(attempt).toBe(2);
    expect(mocked.getClient).toHaveBeenCalledTimes(1);
  });

  it('basarili okuma: dosya gorunur, hata YOK', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue(CASES);
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    expect(await screen.findByText('2026/1')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/**
 * F06 R03 PR-6 (owner kararı CL-R06) — ortak alacaklı gösterimi.
 * Dosyalar `GET /clients/:clientId/cases` ucundan okunur (ortak alacaklı olunan dosyalar dahil); sayaçlar
 * sunucunun `total` değerini gösterir, sayfa sınırıyla (100) KESİLMEZ.
 */
describe('ClientProfile — CL-R06 ortak alacaklı gösterimi', () => {
  const tabCount = async () => (await screen.findByRole('tab', { name: /Dosyalar/ })).textContent;

  it('yeni uç müvekkil kimliği ve sayfa sınırıyla çağrılır', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue(CASES);
    render(<ClientProfile clientId="c1" />);
    await screen.findByRole('tab', { name: /Dosyalar/ });

    expect(mocked.getClientCases).toHaveBeenCalledWith('c1', { limit: 100 });
  });

  it('sekme sayacı ve "Dosya" kartı total gösterir: 100 üstü KESİLMEZ', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: `case-${i}`, fileNumber: `2026/${i + 1}`, caseStatus: 'DERDEST', clientRole: 'ALACAKLI' }));
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({ cases: page, total: 137, page: 1, limit: 100 });
    render(<ClientProfile clientId="c1" />);

    const label = await screen.findByText('Dosya');
    const card = label.closest('div')!.parentElement as HTMLElement;
    await vi.waitFor(() => expect(card.textContent).toContain('137'));
    expect(await tabCount()).toBe('Dosyalar137');

    await clickCasesTab();
    expect(await screen.findByText('Toplam 137 dosyadan ilk 100 tanesi gösteriliyor.')).toBeTruthy();
  });

  it('liste tam geldiyse kesilme notu YOK; sayaç total ile aynı', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue(CASES);
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    expect(await screen.findByText('2026/1')).toBeTruthy();
    expect(await tabCount()).toBe('Dosyalar1');
    expect(screen.queryByText(/dosyadan ilk/)).toBeNull();
  });

  it('ilk yükleme HATASINDA sekme sayacı "0" göstermez (sayaç hiç yok); gerçekten boşta "0" gösterir', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockRejectedValue(new Error('network down'));
    const first = render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(await tabCount()).toBe('Dosyalar');
    first.unmount();

    mocked.getClientCases.mockResolvedValue({ cases: [], total: 0 });
    render(<ClientProfile clientId="c1" />);
    await vi.waitFor(async () => expect(await tabCount()).toBe('Dosyalar0'));
  });

  it('başarılı okumadan sonraki yenileme hatasında önceki doğrulanmış sayı korunur', async () => {
    let attempt = 0;
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockImplementation(() => {
      attempt += 1;
      return attempt === 1 ? Promise.reject(new Error('geçici')) : attempt === 2 ? Promise.resolve(CASES) : Promise.reject(new Error('geçici'));
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    expect(await tabCount()).toBe('Dosyalar');
    fireEvent.click(await screen.findByRole('button', { name: 'Tekrar dene' }));
    await vi.waitFor(async () => expect(await tabCount()).toBe('Dosyalar1'));
  });

  it('"Ortak alacaklı" etiketi YALNIZ müvekkilin ortak alacaklı olduğu dosyada görünür', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({
      cases: [
        { id: 'case-1', fileNumber: '2026/1', caseStatus: 'DERDEST', clientRole: 'ALACAKLI' },
        { id: 'case-2', fileNumber: '2026/2', caseStatus: 'DERDEST', clientRole: 'ORTAK_ALACAKLI' },
      ],
      total: 2,
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();

    const badges = await screen.findAllByText('Ortak alacaklı');
    expect(badges).toHaveLength(1);
    const coCreditorCard = screen.getByText('2026/2').closest('.border') as HTMLElement;
    expect(coCreditorCard.textContent).toContain('Ortak alacaklı');
    const primaryCard = screen.getByText('2026/1').closest('.border') as HTMLElement;
    expect(primaryCard.textContent).not.toContain('Ortak alacaklı');
  });

  it('hata hâli: kart "—" gösterir, etiket / kesilme notu YOK; total eksik gövde BAŞARI sayılmaz', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({ cases: [{ id: 'case-1', fileNumber: '2026/1' }] }); // total yok → bozuk gövde
    render(<ClientProfile clientId="c1" />);

    const label = await screen.findByText('Dosya');
    const card = label.closest('div')!.parentElement as HTMLElement;
    await vi.waitFor(() => expect(card.textContent).toContain('—'));
    await clickCasesTab();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Ortak alacaklı')).toBeNull();
    expect(screen.queryByText('Bağlı dosya bulunamadı')).toBeNull();
  });
});

/**
 * FINAL-R01 B13-b-fx — dosya satırındaki tutar dosyanın KENDİ para birimiyle biçimlenir.
 * Kusur (ölçüldü): tutarlar para birimine bakılmadan TL biçimiyle basılıyordu; dövizli dosyanın tutarı "₺" ile görünüyordu.
 * Çeviri YOK, toplam mantığı değişmez; yalnız biçim. Veriler sentetiktir.
 */
describe('ClientProfile — dosya satırı tutarı dosyanın para birimiyle (FINAL-R01 B13-b-fx)', () => {
  const norm = (text: string | null | undefined) => (text ?? '').replace(/\u00a0/g, ' ');
  const card = (fileNumber: string) => norm((screen.getByText(fileNumber).closest('.border') as HTMLElement).textContent);
  const fmt = (currency: string, amount: number) => norm(new Intl.NumberFormat('tr-TR', { style: 'currency', currency }).format(amount));

  it('olumlu: dövizli dosya satırı kendi para birimiyle; TL simgesi basılmaz', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({
      cases: [
        { id: 'case-usd', fileNumber: '2026/10', caseStatus: 'DERDEST', currency: 'USD', totalClaim: 1234.5, totalCollected: 200 },
        { id: 'case-eur', fileNumber: '2026/11', caseStatus: 'DERDEST', currency: 'EUR', totalClaim: 800, totalCollected: 0 },
      ],
      total: 2,
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    await screen.findByText('2026/10');

    expect(card('2026/10')).toContain(`Toplam Alacak${fmt('USD', 1234.5)}`);
    expect(card('2026/10')).toContain(`Tahsil Edilen${fmt('USD', 200)}`);
    expect(card('2026/10')).not.toContain('₺');
    expect(card('2026/11')).toContain(`Toplam Alacak${fmt('EUR', 800)}`);
    expect(card('2026/11')).not.toContain('₺');
    // Biçim gerçekten ayrışıyor (ikame aynı metni üretmiyor)
    expect(fmt('USD', 1234.5)).not.toBe(fmt('TRY', 1234.5));
  });

  it('para birimi karışık dosyada alacak sıfır gösterilmez; her para birimi ayrı yazılır', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({
      cases: [{ id: 'case-karma', fileNumber: '2026/12', caseStatus: 'DERDEST', currency: 'TRY', totalClaim: null, claimTotals: [{ currency: 'TRY', total: 36500 }, { currency: 'USD', total: 777.43 }], totalCollected: 0 }],
      total: 1,
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    await screen.findByText('2026/12');

    expect(card('2026/12')).toContain(`Toplam Alacak${fmt('TRY', 36500)} + ${fmt('USD', 777.43)}Tahsil`);
  });

  it('karşı örnek: TL dosya ve para birimi alanı gelmeyen satır bugünkü gibi TL biçimiyle', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({
      cases: [
        { id: 'case-try', fileNumber: '2026/20', caseStatus: 'DERDEST', currency: 'TRY', totalClaim: 1234.5, totalCollected: 200 },
        { id: 'case-eski', fileNumber: '2026/21', caseStatus: 'DERDEST', totalClaim: 50, totalCollected: 0 },
      ],
      total: 2,
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    await screen.findByText('2026/20');

    expect(card('2026/20')).toContain('Toplam Alacak₺1.234,50');
    expect(card('2026/20')).toContain('Tahsil Edilen₺200,00');
    expect(card('2026/21')).toContain('Toplam Alacak₺50,00');
  });

  it('olumsuz: tanınmayan para birimi kodu TL simgesiyle BASILMAZ; tutar koduyla birlikte yazılır', async () => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({
      cases: [{ id: 'case-bozuk', fileNumber: '2026/30', caseStatus: 'DERDEST', currency: 'bilinmeyen-kod', totalClaim: 75, totalCollected: 0 }],
      total: 1,
    });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    await screen.findByText('2026/30');

    expect(card('2026/30')).not.toContain('₺');
    expect(card('2026/30')).toContain('75,00 bilinmeyen-kod');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/**
 * FINAL R01 D05-3 (owner kararı: B) — çok alacaklı dosyanın satırındaki tutar dosyanın bütünüdür: tutarın yanında
 * "Dosya toplamı" yazar, kişiye pay atfedilmez. Tek alacaklı dosyada görünüm değişmez.
 * Kusur (ölçüldü): ortak alacaklının satırında dosyanın bütün tutarı etiketsiz yazılıyordu.
 */
describe('ClientProfile — çok alacaklı dosya satırında "Dosya toplamı" (FINAL R01 D05-3)', () => {
  const AMOUNTS = { caseStatus: 'DERDEST', currency: 'TRY', totalClaim: 9000, totalCollected: 1500 };
  const card = (fileNumber: string) => screen.getByText(fileNumber).closest('.border') as HTMLElement;
  const openCases = async (rows: Array<Record<string, unknown>>) => {
    mocked.getClient.mockResolvedValue(CLIENT);
    mocked.getClientCases.mockResolvedValue({ cases: rows, total: rows.length });
    render(<ClientProfile clientId="c1" />);
    await clickCasesTab();
    await screen.findByText(String(rows[0].fileNumber));
  };

  it('ortak alacaklının da birincil alacaklının da satırında iki tutarın yanında etiket; tutar bölünmez', async () => {
    await openCases([
      { id: 'case-ortak', fileNumber: '2026/40', clientRole: 'ORTAK_ALACAKLI', hasMultipleCreditors: true, ...AMOUNTS },
      { id: 'case-birincil', fileNumber: '2026/41', clientRole: 'ALACAKLI', hasMultipleCreditors: true, ...AMOUNTS },
    ]);
    const amounts = 'Toplam Alacak₺9.000,00 Dosya toplamıTahsil Edilen₺1.500,00 Dosya toplamı';
    expect(card('2026/40').textContent).toBe(`2026/40Ortak alacaklıDERDEST${amounts}`);
    expect(card('2026/41').textContent).toBe(`2026/41DERDEST${amounts}`);
  });

  it('tek alacaklı dosyada etiket yok; satır bugünküyle aynı', async () => {
    await openCases([{ id: 'case-tek', fileNumber: '2026/42', clientRole: 'ALACAKLI', hasMultipleCreditors: false, ...AMOUNTS }]);
    expect(card('2026/42').textContent).toBe('2026/42DERDESTToplam Alacak₺9.000,00Tahsil Edilen₺1.500,00');
    expect(screen.getByText('₺9.000,00').outerHTML).toBe('<p class="font-medium">₺9.000,00</p>');
    expect(screen.getByText('₺1.500,00').outerHTML).toBe('<p class="font-medium text-green-600">₺1.500,00</p>');
    expect(screen.queryByText('Dosya toplamı')).toBeNull();
  });
});
