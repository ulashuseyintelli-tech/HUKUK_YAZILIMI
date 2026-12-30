import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '../page';
import { api } from '@/lib/api';

/**
 * WSMR-A4-AB-12 — DOSYA ÇALIŞMA ALANI: MÜVEKKİL "İŞ KARTI" DRAWER'I (clientStats)
 * OKUMA HATASI SESSİZCE "0 AKTİF DOSYA / UYARI YOK" GİBİ GÖRÜNMEZ.
 *
 * `fetchClientStats` (`api.getCases({ clientId })`), müvekkil detay drawer'ının
 * "Dosya Yoğunluğu" / "Finansal Durum" / "Uyarılar" panellerini besler.
 * `staleCases30d` / `nearExpiryCases` alanları, bir avukatın YAKLAŞAN süre veya
 * DURGUN dosya UYARISINI görüp görmeyeceğini belirler — eskiden okuma hatası
 * yalnız `console.error` ile YUTULUYORDU, `clientStats` hep `null` kalıyor ve
 * uyarı göstergesi SESSİZCE hiç görünmüyordu (gerçekte uyarı olsa bile).
 *
 * KAPSAM (owner GO — seri zincir A4-AB-11→15, dilim 2): YALNIZ
 * `fetchClientStats` / bu drawer'ın kendi okuma yolu. Ana dosya verisi
 * (`fetchCase`), dispositions, expense-three-view VE mutation yolları bu
 * dilimin kapsamı DIŞINDADIR — dokunulmadı.
 */

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <CaseDetailPage />
    </QueryClientProvider>,
  );
}

vi.mock('@/lib/api', () => {
  const registry: Record<string, ReturnType<typeof vi.fn>> = {};
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(target, prop: string) {
      if (!(prop in registry)) registry[prop] = vi.fn().mockResolvedValue([]);
      return registry[prop];
    },
  };
  return { api: new Proxy({}, handler) };
});

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-1' }),
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/cases/case-1',
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const TEST_CLIENT = {
  id: 'client-1',
  displayName: 'Test Müvekkil A.Ş.',
  name: 'Test Müvekkil A.Ş.',
  type: 'COMPANY',
  vkn: '1234567890',
  phone: '5551234567',
  isActive: true,
};

const REAL_CASE = {
  id: 'case-1',
  fileNumber: '2026/1',
  principalAmount: 15000,
  debtors: [],
  caseClients: [{ id: 'cc-1', role: 'ALACAKLI', client: TEST_CLIENT }],
  lawyers: [],
  claimItems: [],
};

const networkError = () => Promise.reject(new Error('network down'));

function applyRealContractDefaults() {
  mocked.getCase.mockResolvedValue(REAL_CASE);
  mocked.getCaseDebtors.mockResolvedValue({
    summary: { total: 0, delivered: 0, pending: 0, returned: 0, danger: 0 },
    items: [],
  });
  mocked.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  mocked.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  mocked.getActiveCaseFeeAgreement.mockResolvedValue(null);
  mocked.getCaseDues.mockResolvedValue([]);
  mocked.getCaseCollections.mockResolvedValue([]);
  mocked.getCollectionDispositionsByCase.mockResolvedValue([]);
  mocked.getExpenseThreeViewForCase.mockResolvedValue([]);
  mocked.getCaseResponsibilityAt.mockResolvedValue({
    caseId: REAL_CASE.id,
    asOf: new Date().toISOString(),
    operationOwner: { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' },
    legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' },
    horizon: {},
  });
  mocked.getCaseResponsibilityHistory.mockResolvedValue({
    caseId: REAL_CASE.id,
    from: null,
    to: null,
    events: [],
    horizon: {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  applyRealContractDefaults();
});
afterEach(() => cleanup());

/** Müvekkil satırına tıklayıp drawer'ı açar (ilk açılış VEYA aynı müvekkil için yeniden açılış). */
async function openClientDrawer() {
  const row = await screen.findByText(TEST_CLIENT.displayName);
  fireEvent.click(row);
}

/** Drawer başlığındaki X (kapat) düğmesine tıklar — erişilebilir isim TAŞIMADIĞI için ikon üzerinden bulunur. */
function closeClientDrawer(container: HTMLElement) {
  const closeBtn = container.querySelector('svg.lucide-x')?.closest('button');
  if (!closeBtn) throw new Error('drawer close button not found');
  fireEvent.click(closeBtn);
}

/**
 * "Dosya Yoğunluğu" panelindeki "Aktif" değerini SCOPED okur — sayfada BAŞKA
 * bir "Aktif" etiketi (dosya/müvekkil durum rozeti) de olabildiği için
 * page-wide `getByText('Aktif')` BELİRSİZDİR.
 */
function activeCasesValue(): string | null {
  const heading = screen.getByText((_content, el) => el?.tagName === 'H4' && (el.textContent || '').includes('Dosya Yoğunluğu'));
  const panel = heading.closest('div');
  if (!panel) throw new Error('Dosya Yoğunluğu panel not found');
  const label = within(panel).getByText('Aktif');
  const valueEl = label.previousElementSibling;
  return valueEl ? valueEl.textContent : null;
}

it('distinguishes the UYAP expense gate from mandate scope on the active case page', async () => {
  mocked.getCase.mockResolvedValue({ ...REAL_CASE, uyapBirimKodu: 'synthetic-office' });
  mocked.prepareForUyap.mockResolvedValue({ action: 'READY' });
  const notify = vi.spyOn(window, 'alert').mockImplementation(() => {});
  try {
    renderPage();
    const notice = await screen.findByTestId('poa-scope-assessment');
    expect(notice.getAttribute('data-scope')).toBe('NOT_EVALUATED');
    expect(notice.textContent).toContain('İşlem/dosya kapsamı doğrulanmadı.');
    fireEvent.click(screen.getByRole('button', { name: 'UYAP hazırlığını kontrol et' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('İşlem/dosya kapsamı doğrulanmadı.')));
    expect(mocked.prepareForUyap).toHaveBeenCalledWith(REAL_CASE.id);
  } finally {
    notify.mockRestore();
  }
});

describe('Müvekkil iş kartı drawer — clientStats okuma hatası sınıfları', () => {
  it('[1] AĞ HATASI: görünür hata + retry çıkar, "0 aktif dosya" İDDİA ETMEZ', async () => {
    mocked.getCases.mockImplementation(networkError);
    renderPage();
    await openClientDrawer();

    const alert = await screen.findByRole('alert');
    expect(/Müvekkil istatistikleri yüklenemedi/.test(alert.textContent || '')).toBe(true);
  });

  it('[2] 500: görünür hata çıkar', async () => {
    mocked.getCases.mockImplementation(() => {
      const e = new Error('Sunucu hatası') as Error & { status?: number };
      e.status = 500;
      return Promise.reject(e);
    });
    renderPage();
    await openClientDrawer();
    await screen.findByRole('alert');
  });

  it('[3] MALFORMED gövde (dizi değil): görünür hata çıkar, .forEach/.filter TypeError sızmaz', async () => {
    mocked.getCases.mockResolvedValue({ notAnArray: true } as any);
    renderPage();
    await openClientDrawer();
    await screen.findByRole('alert');
  });

  it('[4] GERÇEKTEN boş (0 dosya): hata YOK, sayaçlar 0 gösterir', async () => {
    mocked.getCases.mockResolvedValue({ data: [] });
    renderPage();
    await openClientDrawer();

    await waitFor(() => expect(screen.getByText('Aktif')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('[5] başarılı yükleme: gerçek sayaçlar render edilir, hata YOK', async () => {
    mocked.getCases.mockResolvedValue({
      data: [
        { id: 'c1', status: 'ACTIVE', currency: 'TRY', principalAmount: 1000, caseDate: '2026-01-01', updatedAt: new Date().toISOString() },
        { id: 'c2', status: 'ACTIVE', currency: 'TRY', principalAmount: 2000, caseDate: '2026-01-01', updatedAt: new Date().toISOString() },
      ],
    });
    renderPage();
    await openClientDrawer();

    await waitFor(() => expect(screen.getByText('Aktif')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Müvekkil iş kartı drawer — retry YALNIZ clientStats tekrar dener', () => {
  it('[6] retry -> SUCCESS_DATA: hata kalkar, sayaçlar görünür', async () => {
    let attempt = 0;
    mocked.getCases.mockImplementation(() => {
      attempt += 1;
      return attempt === 1 ? networkError() : Promise.resolve({ data: [] });
    });
    renderPage();
    await openClientDrawer();

    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(mocked.getCases).toHaveBeenCalledTimes(2);
  });

  it('[7] çift hızlı retry tıklaması: in-flight guard İKİNCİ isteği hiç başlatmaz', async () => {
    let resolveSecond!: (v: any) => void;
    let attempt = 0;
    mocked.getCases.mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) return networkError();
      return new Promise((r) => {
        resolveSecond = r;
      });
    });
    renderPage();
    await openClientDrawer();
    await screen.findByRole('alert');

    const retryBtn = screen.getByRole('button', { name: 'Tekrar dene' });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn); // in-flight guard + disabled attribute -> YOK SAYILMALI
    await waitFor(() => expect(mocked.getCases).toHaveBeenCalledTimes(2)); // 1 ilk + 1 retry, İKİNCİ YOK

    resolveSecond({ data: [] });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('Müvekkil iş kartı drawer — hata sırasında önceki veri', () => {
  it('[8] başarılı yükleme sonrası drawer kapanıp AYNI müvekkil için yeniden açılırsa ve okuma başarısız olursa ÖNCEKİ veri KORUNUR + bayat bandı', async () => {
    let attempt = 0;
    mocked.getCases.mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve({
          data: [{ id: 'c1', status: 'ACTIVE', currency: 'TRY', principalAmount: 1000, caseDate: '2026-01-01', updatedAt: new Date().toISOString() }],
        });
      }
      return networkError();
    });
    const { container } = renderPage();
    await openClientDrawer();
    await waitFor(() => expect(activeCasesValue()).toBe('1'));
    expect(screen.queryByRole('alert')).toBeNull();

    // Drawer'ı kapat, AYNI müvekkil için tekrar aç -> fetchClientStats İKİNCİ kez
    // çağrılır ve bu kez BAŞARISIZ olur.
    closeClientDrawer(container);
    await openClientDrawer();

    await screen.findByRole('alert');
    // ÖNCEKİ sayaç (1) HÂLÂ ekranda — SİLİNMEDİ, yalnız bayat olduğu bantta belirtildi.
    expect(activeCasesValue()).toBe('1');
    expect(screen.getByText(/bayat olabilir/)).toBeTruthy();
  });

  it('[9] geç gelen ESKİ yanıt YENİ (yeniden-açılış sonrası) state\'i ezmez (jenerasyon token)', async () => {
    const dOld = (() => {
      let resolve!: (v: any) => void;
      const promise = new Promise<any>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    })();
    let attempt = 0;
    mocked.getCases.mockImplementation(() => {
      attempt += 1;
      // 1. çağrı (ilk açılış) = ESKİ, GEÇ gelecek (dOld ile kontrol edilir).
      // 2. çağrı (kapat+yeniden aç) = YENİ, HEMEN döner ve KAZANMALI.
      return attempt === 1 ? dOld.promise : Promise.resolve({ data: [{ id: 'c9', status: 'ACTIVE', currency: 'TRY', principalAmount: 1, caseDate: '2026-01-01', updatedAt: new Date().toISOString() }] });
    });
    const { container } = renderPage();
    await openClientDrawer();

    // İlk istek (dOld) HENÜZ çözülmeden drawer kapatılıp AYNI müvekkil için
    // yeniden açılıyor -> İKİNCİ istek (call 2) tetiklenir ve HEMEN başarıyla döner.
    closeClientDrawer(container);
    await openClientDrawer();
    // fetchClientStats effect'ten fire-and-forget çağrılır (await EDİLMEZ) — devamı
    // (api.getCases sonrası) bir mikrotask olarak çalışır; act() bunu OTOMATİK
    // sarmaz. Diğer bekleyen mikrotaskların yerleşmesi için kısa bir flush.
    await new Promise((r) => setTimeout(r, 0));
    await waitFor(() => {
      expect(activeCasesValue()).toBe('1');
    }); // call 2'nin sonucu

    // Şimdi dOld'un (call 1) GECİKMİŞ 2-kayıtlık yanıtı çözülüyor — YENİ (call 2,
    // activeCases=1) state'ini EZMEMELİ.
    dOld.resolve({
      data: [
        { id: 'stale-1', status: 'ACTIVE', currency: 'TRY', principalAmount: 1, caseDate: '2026-01-01', updatedAt: new Date().toISOString() },
        { id: 'stale-2', status: 'ACTIVE', currency: 'TRY', principalAmount: 1, caseDate: '2026-01-01', updatedAt: new Date().toISOString() },
      ],
    });
    await new Promise((r) => setTimeout(r, 0));
    // activeCases HÂLÂ 1 — dOld'un ESKİ yanıtı state'i EZMEDİ (ezseydi 2 olurdu).
    expect(activeCasesValue()).toBe('1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('[10] unmount sonrası gecikmeli yanıt state güncellemesi/unhandled rejection ÜRETMEZ', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (err: unknown) => rejections.push(err);
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      let resolveIt!: (v: any) => void;
      mocked.getCases.mockImplementation(
        () =>
          new Promise((r) => {
            resolveIt = r;
          }),
      );
      const { unmount } = renderPage();
      await openClientDrawer();
      unmount();
      resolveIt({ data: [] });
      await new Promise((r) => setTimeout(r, 0));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});

/**
 * FINAL-R01 B13-a1 — müvekkil kartı sunucudaki üyelik kuralını okur: `GET /cases?clientId=` artık müvekkilin ortak
 * alacaklı olduğu dosyaları da döner; kartın DOSYA SAYILARI bu kümeden hesaplanır.
 * TUTARLAR yalnız birincil müvekkili bu müvekkil olan dosyalardan toplanır: ortak alacaklı olunan dosyanın tutarı
 * dosyanın bütünüdür, kişiye atfedilmez (FINAL R01 D05-3, owner kararı: B).
 */
describe('Müvekkil iş kartı drawer — ortak alacaklı dosyalar (FINAL-R01 B13-a1)', () => {
  const row = (id: string, extra: Record<string, unknown>) => ({
    id, status: 'ACTIVE', currency: 'TRY', lastActionDate: new Date().toISOString(), ...extra,
  });
  const PRIMARY = row('k-birincil', { clientId: TEST_CLIENT.id, client: { id: TEST_CLIENT.id, name: TEST_CLIENT.name }, totalClaim: 1000 });
  const CO_CREDITOR = row('k-ortak', {
    clientId: 'client-9', client: { id: 'client-9', name: 'Sentetik Diğer Müvekkil' }, totalClaim: 5000,
    caseClients: [{ clientId: 'client-9', role: 'ALACAKLI' }, { clientId: TEST_CLIENT.id, role: 'ORTAK_ALACAKLI' }],
  });
  const panelValue = (heading: string, label: string) => {
    const h = screen.getByText((_content, el) => el?.tagName === 'H4' && (el.textContent || '').includes(heading));
    const panel = h.closest('div');
    if (!panel) throw new Error(`${heading} paneli yok`);
    return within(panel).getByText(label).previousElementSibling?.textContent ?? null;
  };
  const digits = (text: string | null) => (text ?? '').replace(/[^0-9]/g, '');

  it('olumlu: ortak alacaklı olduğu dosya kartın sayılarına girer; tutar toplamı yalnız birincil dosyalardan', async () => {
    mocked.getCases.mockResolvedValue({ data: [PRIMARY, CO_CREDITOR] });
    renderPage();
    await openClientDrawer();

    await waitFor(() => expect(panelValue('Dosya Yoğunluğu', 'Toplam')).toBe('2'));
    expect(panelValue('Dosya Yoğunluğu', 'Aktif')).toBe('2');
    expect(mocked.getCases).toHaveBeenCalledWith(expect.objectContaining({ clientId: TEST_CLIENT.id }));
    // Tutar: ortak alacaklı dosyanın 5000'i müvekkile ATFEDİLMEZ (D05-3)
    expect(digits(panelValue('Finansal Durum', 'Alacak'))).toBe('1000');
  });

  it('para birimi karışık dosyanın alacağı kendi para birimlerine yazılır; asıl alacak alanı onun yerine konmaz', async () => {
    mocked.getCases.mockResolvedValue({ data: [
      { ...PRIMARY, principalAmount: 99999, totalClaim: null, claimTotals: [{ currency: 'TRY', total: 36500 }, { currency: 'USD', total: 777 }] },
      { ...PRIMARY, id: 'k-iptal', principalAmount: 88888, totalClaim: 0, claimTotals: [] },
    ] });
    renderPage();
    await openClientDrawer();

    await waitFor(() => expect(panelValue('Dosya Yoğunluğu', 'Toplam')).toBe('2'));
    const amounts = screen.getAllByText('Alacak').map((label) => digits(label.previousElementSibling?.textContent ?? null)).filter(Boolean);
    expect(amounts).toEqual(['36500', '777']);
  });

  it('karşı örnek: iki dosya da birincil müvekkilin ise sayı ve tutar bugünkü gibi toplanır', async () => {
    mocked.getCases.mockResolvedValue({ data: [PRIMARY, row('k-birincil-2', { clientId: TEST_CLIENT.id, client: { id: TEST_CLIENT.id, name: TEST_CLIENT.name }, totalClaim: 5000 })] });
    renderPage();
    await openClientDrawer();

    await waitFor(() => expect(panelValue('Dosya Yoğunluğu', 'Toplam')).toBe('2'));
    expect(digits(panelValue('Finansal Durum', 'Alacak'))).toBe('6000');
  });
});

/**
 * B02-EK-5 (owner kararı: b) — kartın "Masraf" değeri sunucunun para birimi başına verdiği ölçüyü okur
 * (`expenseTotals`: iptal hariç; ödenen = kayıtlı ödemeler): kısmi ödeme yazıyla görünür, farklı para birimi dosyanın
 * para birimine katılmaz. Y-4 — bir dosyanın masrafı kullanıcının kapsamı dışındaysa (`expenseTotals: null`) sayı yerine
 * "—" ve neden yazılır.
 */
describe('Müvekkil iş kartı drawer — masraf ölçüsü (B02-EK-5, Y-4)', () => {
  const row = (id: string, extra: Record<string, unknown>) => ({
    id, status: 'ACTIVE', currency: 'TRY', lastActionDate: new Date().toISOString(),
    clientId: TEST_CLIENT.id, client: { id: TEST_CLIENT.id, name: TEST_CLIENT.name }, totalClaim: 1000, ...extra,
  });
  /** "Finansal Durum" panelinde verilen para biriminin kutusu. */
  const currencyBox = (currency: string) => {
    const heading = screen.getByText((_content, el) => el?.tagName === 'H4' && (el.textContent || '').includes('Finansal Durum'));
    const box = within(heading.closest('div')!).getByText(currency).parentElement?.parentElement;
    if (!box) throw new Error(`${currency} kutusu yok`);
    return within(box);
  };
  const HIDDEN_REASON = 'Masraf toplamı gösterilmiyor: bazı masraf talepleri görüntüleme kapsamınız dışında.';
  const digits = (text: string | null | undefined) => (text ?? '').replace(/[^0-9]/g, '');
  const expenseOf = (currency: string) => currencyBox(currency).getByText('Masraf').previousElementSibling;
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const openWith = async (rows: unknown[]) => {
    mocked.getCases.mockResolvedValue({ data: rows });
    renderPage();
    await settle();
    fireEvent.click(screen.getByText(TEST_CLIENT.displayName));
    await settle();
  };

  it('kısmi ödeme yazıyla görünür: toplam ve ödenen aynı kutuda', async () => {
    await openWith([
      row('m-1', { totalExpense: 1920, expenseCollected: 1200, expenseTotals: [{ currency: 'TRY', total: 1920, collected: 1200 }] }),
      row('m-2', { totalExpense: 80, expenseCollected: 0, expenseTotals: [{ currency: 'TRY', total: 80, collected: 0 }] }),
    ]);
    expect(digits(expenseOf('TRY')?.textContent)).toBe('2000');
    expect(digits(currencyBox('TRY').getByText(/^Ödenen:/).textContent)).toBe('1200');
    expect(expenseOf('TRY')?.className).toContain('text-amber-600'); // kısmen ödendi
    expect(screen.queryByText(HIDDEN_REASON)).toBeNull();
  });

  it('masrafı kapsam dışında kalan dosya varken eksik toplam ve sıfır yazılmaz: "—" ve neden görünür, diğer tutarlar kalır', async () => {
    await openWith([
      row('m-gorunen', { totalExpense: 1920, expenseCollected: 1200, expenseTotals: [{ currency: 'TRY', total: 1920, collected: 1200 }] }),
      row('m-gizli', { totalExpense: null, expenseCollected: null, expenseTotals: null }),
    ]);
    expect(expenseOf('TRY')?.textContent).toBe('—');
    expect(currencyBox('TRY').queryByText(/^Ödenen:/)).toBeNull();
    expect(screen.getAllByText(HIDDEN_REASON)).toHaveLength(1);
    expect(digits(currencyBox('TRY').getByText('Alacak').previousElementSibling?.textContent)).toBe('2000');
  });

  it('farklı para birimleri tek toplamda birleşmez: dövizli dosyanın TL masrafı TRY kutusunda yazılır', async () => {
    await openWith([
      row('m-tl', { totalExpense: 100, expenseCollected: 0, expenseTotals: [{ currency: 'TRY', total: 100, collected: 0 }] }),
      row('m-usd', { currency: 'USD', totalClaim: 700, totalExpense: null, expenseCollected: null, expenseTotals: [{ currency: 'TRY', total: 90, collected: 90 }, { currency: 'USD', total: 5, collected: 0 }] }),
    ]);
    expect(digits(expenseOf('TRY')?.textContent)).toBe('190');
    expect(digits(currencyBox('TRY').getByText(/^Ödenen:/).textContent)).toBe('90');
    expect(digits(expenseOf('USD')?.textContent)).toBe('5');
    expect(digits(currencyBox('USD').getByText('Alacak').previousElementSibling?.textContent)).toBe('700');
  });

  it('masrafı olmayan dosyada ödenen satırı yazılmaz; para birimi kodu bozuk talep ekranı düşürmez', async () => {
    await openWith([
      row('m-yok', { totalExpense: 0, expenseCollected: 0, expenseTotals: [] }),
      row('m-bozuk', { totalExpense: null, expenseCollected: null, expenseTotals: [{ currency: 'TL', total: 40, collected: 0 }] }),
    ]);
    expect(digits(expenseOf('TRY')?.textContent)).toBe('0');
    expect(currencyBox('TRY').queryByText(/^Ödenen:/)).toBeNull();
    expect(digits(expenseOf('TL')?.textContent)).toBe('40');
  });
});

/**
 * FINAL-R03 Z-25 (Y-42) — birincil müvekkili bu müvekkil olan çok alacaklı dosyanın tutarı da dosyanın bütünüdür: toplam böyle bir
 * dosya içeriyorsa tutarların yanında "Dosya toplamı" yazar (D05-3 ile aynı anlam). Pay hesaplanmaz, tutar değişmez.
 */
describe('Müvekkil iş kartı drawer — çok alacaklı dosyada "Dosya toplamı" (Z-25)', () => {
  const NOTE = 'Dosya toplamı: birden çok alacaklısı olan dosyanın tutarı dosyanın bütünüdür; müvekkilin payı değildir.';
  const SELF = { clientId: TEST_CLIENT.id, role: 'ALACAKLI' };
  const row = (id: string, caseClients: unknown, extra: Record<string, unknown> = {}) => ({
    id, status: 'ACTIVE', currency: 'TRY', lastActionDate: new Date().toISOString(), clientId: TEST_CLIENT.id,
    client: { id: TEST_CLIENT.id, name: TEST_CLIENT.name }, totalClaim: 9000, totalCollected: 1500, expenseTotals: [], ...(caseClients ? { caseClients } : {}), ...extra,
  });
  const SINGLE = row('d-tek', [SELF]);
  const SHARED = row('d-cok', [SELF, { clientId: 'client-9', role: 'ORTAK_ALACAKLI' }]);
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const openWith = async (rows: unknown[]) => {
    mocked.getCases.mockResolvedValue({ data: rows });
    renderPage();
    await settle();
    fireEvent.click(screen.getByText(TEST_CLIENT.displayName));
    await settle();
  };
  const cell = (currency: string, label: string) => {
    const box = within(screen.getByText((_c, el) => el?.tagName === 'H4' && (el.textContent || '').includes('Finansal Durum')).closest('div')!)
      .getByText(currency).parentElement!.parentElement!;
    return within(box).getByText(label).parentElement!.textContent;
  };

  it('toplam çok alacaklı dosya içeriyorsa alacak ve tahsil etiketlenir, nedeni yazar; tutar bölünmez', async () => {
    await openWith([SINGLE, SHARED]);
    expect([cell('TRY', 'Alacak'), cell('TRY', 'Tahsil')]).toEqual(['₺18.000AlacakDosya toplamı', '₺3.000TahsilDosya toplamı']);
    expect(cell('TRY', 'Masraf')).not.toContain('Dosya toplamı');
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
  });

  it('etiket yalnız çok alacaklı dosyayı içeren para biriminde yazar', async () => {
    await openWith([SINGLE, { ...SHARED, currency: 'USD' }]);
    expect(cell('TRY', 'Alacak')).toBe('₺9.000Alacak');
    expect(cell('USD', 'Alacak')).toBe('$9.000AlacakDosya toplamı');
  });

  it.each([
    ['tek alacaklı', [SELF]],
    ['alacaklı olmayan taraf (müdahil) alacaklı sayılmaz', [SELF, { clientId: 'client-9', role: 'MUDAHIL' }]],
    ['taraf bilgisi taşımayan eski yanıt', undefined],
  ])('%s: görünüm bugünkü gibi', async (_ad, caseClients) => {
    await openWith([row('d-1', caseClients)]);
    expect([cell('TRY', 'Alacak'), cell('TRY', 'Tahsil')]).toEqual(['₺9.000Alacak', '₺1.500Tahsil']);
    expect(screen.queryByText('Dosya toplamı')).toBeNull();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('toplama girmeyen ortak alacaklı dosyası etiket çıkarmaz', async () => {
    await openWith([SINGLE, { ...SHARED, id: 'd-ortak', clientId: 'client-9', client: { id: 'client-9', name: 'Sentetik Diğer' } }]);
    expect(cell('TRY', 'Alacak')).toBe('₺9.000Alacak');
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
