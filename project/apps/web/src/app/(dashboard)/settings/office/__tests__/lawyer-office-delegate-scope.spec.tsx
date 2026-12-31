import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within, act } from '@testing-library/react';
import OfficeSettingsPage from '../page';
import { api } from '@/lib/api';

/**
 * Owner 18.11.2026 — "Büro yönetim ve onay yetkisi (delege)" ayarı gerçek kapsamını açıkça anlatır (yetki modeli DEĞİŞMEZ):
 *  - ad "Ofis onay yetkisi" değil; kapsam (onay, dosya ekibi / dosya yetkileri, Büro Ayarları, kayıt yaşam döngüsü) GÖRÜNÜR metin,
 *    yalnız fare ipucu değil; kutu açıklamaya `aria-describedby` ile bağlı;
 *  - ortak avukatta (PARTNER) ayar ve açıklama yok (rütbe zaten kapsar);
 *  - kutu işaretlenip kaydedilince mevcut güncelleme yolu aynı alanı gönderir.
 * Gerçek sayfa render edilir; yalnız ağ ve Next yönlendirme katmanı mock'tur (kp9 deseni).
 */

let search = new URLSearchParams('');
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings/office',
  useSearchParams: () => search,
}));

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(),
    listUnlinkedAccounts: vi.fn(), getWorkScopePermissions: vi.fn(),
  },
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const OFFICE = {
  name: 'ORNEK HUKUK',
  lawyers: [
    { id: 'l1', name: 'AYSE', surname: 'ORTAK', lawyerRank: 'PARTNER', isDefaultForNewCases: false, sortOrder: 0 },
    { id: 'l2', name: 'MERT', surname: 'YETKILI', lawyerRank: 'AUTHORIZED', canApproveOfficeActions: false, isDefaultForNewCases: false, sortOrder: 1 },
  ],
  bankAccounts: [],
};

function primeReads(staff: unknown[] = [], flags?: () => Promise<unknown>) {
  mocked.get.mockImplementation((url: string) => {
    if (url === '/office-lifecycle/people/on-leave') return flags?.() ?? Promise.resolve({ data: { asOf: '2026-12-22', people: [] } });
    if (url.endsWith('/absences')) return Promise.resolve({ data: { asOf: '2026-12-22', periods: [], candidates: [], canManage: false } });
    const map: Record<string, unknown> = {
      '/office': { data: OFFICE },
      '/lawyers/default-permissions/status': { data: [] },
      '/office/smtp-settings': { data: {} },
      '/office/sms-settings': { data: {} },
      '/office/greeting-settings': { data: {} },
      '/office/escalation-settings': { data: {} },
      '/staff': { data: { data: staff } },
    };
    return Promise.resolve(map[url] ?? { data: {} });
  });
}

const drawer = () => screen.getByRole('dialog');

async function renderLawyers() {
  search = new URLSearchParams('section=lawyers');
  render(<OfficeSettingsPage />);
  await waitFor(() => expect(within(drawer()).getByRole('button', { name: 'AYSE ORTAK varsayılan ayarını değiştir' })).toBeTruthy());
  return within(drawer());
}

function rowOf(view: ReturnType<typeof within>, fullName: string): HTMLElement {
  const button = view.getByRole('button', { name: `${fullName} varsayılan ayarını değiştir` });
  const row = button.closest('[draggable="true"]') ?? button.parentElement?.parentElement;
  if (!row) throw new Error(`satır bulunamadı: ${fullName}`);
  return row as HTMLElement;
}

async function openEdit(view: ReturnType<typeof within>, fullName: string) {
  fireEvent.click(within(rowOf(view, fullName)).getByTitle('Düzenle'));
  await waitFor(() => expect(screen.getByText('Avukat Düzenle')).toBeTruthy());
}

let consoleErrors: unknown[][] = [];

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  primeReads();
  mocked.listUnlinkedAccounts.mockResolvedValue([]);
  mocked.getWorkScopePermissions.mockResolvedValue({ linked: true, permissions: [] });
  consoleErrors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  // Son beklemeden sonra kalan React işi (oturum kaybında penceresi kapanan sayfanın son çizimi) act içinde
  // tamamlanır; yavaş koşucuda aksi halde yanlış "act" uyarısı düşüyordu. Test gövdesindeki hatalar yine yakalanır.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  const errs = consoleErrors;
  cleanup();
  vi.restoreAllMocks();
  // console.error / act uyarısı PASS SAYILMAZ (içerik görünür olsun diye metinle karşılaştırılır).
  expect(errs.map((e) => `${String(e[0]).slice(0, 120)} | ${String(e[1] ?? '')}`)).toEqual([]);
});

describe('Büro yönetim ve onay yetkisi (delege) — ad ve görünür kapsam', () => {
  it('ortak olmayan avukatta ayar yeni adıyla gelir; kapsam görünür metin ve kutuya bağlı', async () => {
    const view = await renderLawyers();
    await openEdit(view, 'MERT YETKILI');

    const box = screen.getByLabelText('Büro yönetim ve onay yetkisi (delege)') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.queryByText('Ofis onay yetkisi (delege)')).toBeNull();

    const scope = screen.getByTestId('lawyer-office-delegate-scope');
    expect(box.getAttribute('aria-describedby')).toBe(scope.id);
    const text = scope.textContent ?? '';
    expect(text).toContain('Ofis onay taleplerini onaylar (kendi açtığı talebi onaylayamaz).');
    expect(text).toContain('Dosya ekibine avukat ve personel ekler ya da çıkarır; dosya yetkisi verir.');
    expect(text).toContain("Büro Ayarları'nda yönetim değişikliği yapar");
    expect(text).toContain('Müvekkil ve borçlu kaydını arşivler ya da siler');
    expect(text).toContain('Bu ayarı yalnız ADMIN veya ortak avukat değiştirebilir.');
    expect(within(scope).getAllByRole('listitem')).toHaveLength(4);
    // eski davranış: kapsam yalnız fare ipucundaydı
    expect(box.closest('label')?.getAttribute('title')).toBeNull();
  });

  it('ortak avukatta (PARTNER) ayar ve açıklama yok', async () => {
    const view = await renderLawyers();
    await openEdit(view, 'AYSE ORTAK');
    expect(screen.queryByLabelText('Büro yönetim ve onay yetkisi (delege)')).toBeNull();
    expect(screen.queryByTestId('lawyer-office-delegate-scope')).toBeNull();
  });

  it('işaretleyip kaydetmek mevcut güncelleme yolunda aynı alanı gönderir (yetki modeli değişmez)', async () => {
    mocked.put.mockResolvedValue({ data: {} });
    mocked.patch.mockResolvedValue({ data: {} });
    const view = await renderLawyers();
    await openEdit(view, 'MERT YETKILI');
    fireEvent.click(screen.getByLabelText('Büro yönetim ve onay yetkisi (delege)'));
    fireEvent.click(screen.getByRole('button', { name: /^Kaydet$|^Güncelle$/ }));
    await waitFor(() => expect(mocked.put.mock.calls.length + mocked.patch.mock.calls.length).toBeGreaterThan(0));
    const call = [...mocked.put.mock.calls, ...mocked.patch.mock.calls].find(([url]) => String(url).startsWith('/lawyers/l2'));
    expect(call).toBeTruthy();
    expect((call as unknown[])[1]).toEqual(expect.objectContaining({ canApproveOfficeActions: true }));
  });
});

describe('Büro yönetiminde son etkin ortak veya yönetici korunur', () => {
  const reasons = [
    ['LAST_ACTIVE_PARTNER', 'etkin ortak avukat'],
    ['LAST_ACTIVE_ADMIN', 'etkin yönetici'],
    ['APPROVAL_IDENTITY_PROTECTED', 'TCKN bilgisi mali onayda iki ayrı kişi şartını belirler; yalnız büronun mali yetki sahibi'],
  ];

  it.each(reasons)('%s güncelleme hatasını açık kartta gösterir ve yeni karta taşımaz', async (code, reason) => {
    const view = await renderLawyers();
    await openEdit(view, 'AYSE ORTAK');
    const panel = within(screen.getByTestId('person-modal-panel'));
    fireEvent.click(panel.getByRole('button', { name: /Avukat Temel yetkiler/ }));
    mocked.put.mockRejectedValueOnce({ status: 409, body: { code } });
    fireEvent.click(panel.getByRole('button', { name: 'Kaydet' }));

    const alert = await panel.findByRole('alert');
    expect(alert.textContent).toContain(reason);
    expect(alert.closest('[data-testid="person-modal-body"]')).toBeNull();
    expect(mocked.put.mock.calls).toEqual([['/lawyers/l1', expect.objectContaining({ lawyerRank: 'LAWYER' })]]);
    fireEvent.click(panel.getByRole('button', { name: 'İptal' }));
    await openEdit(view, 'MERT YETKILI');
    expect(within(screen.getByTestId('person-modal-panel')).queryByRole('alert')).toBeNull();
  });

  it('geciken hata sonradan açılan farklı avukatın kartında görünmez', async () => {
    const view = await renderLawyers();
    await openEdit(view, 'AYSE ORTAK');
    const panel = within(screen.getByTestId('person-modal-panel'));
    let reject!: (error: unknown) => void;
    mocked.put.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    fireEvent.click(panel.getByRole('button', { name: /Avukat Temel yetkiler/ }));
    fireEvent.click(panel.getByRole('button', { name: 'Kaydet' }));
    fireEvent.click(panel.getByRole('button', { name: 'İptal' }));
    await openEdit(view, 'MERT YETKILI');
    reject({ status: 409, body: { code: 'LAST_ACTIVE_PARTNER' } });
    const current = within(screen.getByTestId('person-modal-panel'));
    await current.findByRole('button', { name: 'Kaydet' });
    expect(current.queryByRole('alert')).toBeNull();
  });

  it('personelin silinmesi son etkin yönetici hesabını kapatacaksa satır korunur', async () => {
    search = new URLSearchParams('section=staff');
    const staff = { id: 's1', firstName: 'AYLA', lastName: 'TEST', staffType: 'SEKRETER' };
    primeReads([staff]);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocked.delete.mockRejectedValueOnce({ status: 409, body: { code: 'LAST_ACTIVE_ADMIN' } });
    render(<OfficeSettingsPage />);
    const view = within(await screen.findByRole('dialog'));
    const button = await view.findByRole('button', { name: 'AYLA TEST personelini sil' });
    fireEvent.click(button);

    expect((await view.findByRole('alert')).textContent).toContain('etkin yönetici');
    expect(view.getByRole('button', { name: 'AYLA TEST personelini sil' })).toBe(button);
    expect(mocked.delete.mock.calls).toEqual([['/staff/s1']]);
  });

  it.each(reasons)('%s pasifleştirme hatasını avukatlar listesinde gösterir', async (code, reason) => {
    const view = await renderLawyers();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocked.delete.mockRejectedValueOnce({ status: 409, body: { code } });
    const button = view.getByRole('button', { name: 'AYSE ORTAK avukatını pasifleştir' });
    fireEvent.click(button);

    expect((await view.findByRole('alert')).textContent).toContain(reason);
    expect(view.getByRole('button', { name: 'AYSE ORTAK avukatını pasifleştir' })).toBe(button);
    expect(mocked.delete.mock.calls).toEqual([['/lawyers/l1']]);
  });
});

describe('Kişi listesinden ayrılış işlemi', () => {
  it('aynı adlı personeli kart numarası ile ayırır', async () => {
    search = new URLSearchParams('section=staff');
    primeReads(['s1', 's2'].map(id => ({ id, firstName: 'AYLA', lastName: 'TEST', staffType: 'DIGER', isActive: true })));
    render(<OfficeSettingsPage />);
    const choice = await screen.findByRole('button', { name: 'AYLA TEST · Kart s2 için ayrılış işlemleri' });
    fireEvent.click(choice);
    expect(await screen.findByRole('dialog', { name: 'Bürodan ayrılış' })).toHaveTextContent('AYLA TEST · Kart s2');
    await waitFor(() => expect(mocked.get.mock.calls.some(([url]) =>
      url === '/office-lifecycle/people/STAFF/s2/open-work')).toBe(true));
  });

  it.each([
    ['lawyers', 'MERT YETKILI', 'LAWYER/l2'],
    ['staff', 'AYLA TEST', 'STAFF/s1'],
  ])('%s satırının güncel durumu okunur, silme veya dondurma yapılmaz', async (section, name, path) => {
    search = new URLSearchParams('section=' + section);
    primeReads([{ id: 's1', firstName: 'AYLA', lastName: 'TEST', staffType: 'DIGER', isActive: true }]);
    render(<OfficeSettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: name + ' için ayrılış işlemleri' }));
    expect(await screen.findByRole('dialog', { name: 'Bürodan ayrılış' })).toBeTruthy();
    await waitFor(() => expect(mocked.get.mock.calls.some(([url]) =>
      url === '/office-lifecycle/people/' + path + '/open-work')).toBe(true));
    expect(mocked.delete).not.toHaveBeenCalled();
    expect(mocked.post.mock.calls.filter(([url]) => String(url).includes('office-lifecycle'))).toEqual([]);
  });
});

describe('Büro izinleri', () => {
  function withLeave(read: () => Promise<unknown>) {
    primeReads([{ id: 's1', firstName: 'AYLA', lastName: 'TEST', staffType: 'DIGER', isActive: true }], read);
  }

  it.each([
    ['lawyers', 'LAWYER', 'l2', 'MERT YETKILI'],
    ['staff', 'STAFF', 's1', 'AYLA TEST'],
  ])('%s özetinde ve ayrıntıda yalnız izinli etiketi, doğru kartta açık istek', async (section, type, id, label) => {
    search = new URLSearchParams('section=' + section);
    withLeave(async () => ({ data: { asOf: '2026-12-22', people: [
      { cardType: type, cardId: id, startsAt: '2026-10-01', substituteLabel: 'OZEL' },
    ] } }));
    render(<OfficeSettingsPage />);
    await waitFor(() => expect(screen.getAllByText('İzinli')).toHaveLength(2));
    expect(document.body).not.toHaveTextContent(/2026-10-01|OZEL/);
    expect(mocked.get.mock.calls.filter(([url]) => String(url).endsWith('/absences'))).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: label + ' için izin işlemleri' }));
    await waitFor(() => expect(mocked.get).toHaveBeenCalledWith('/office-lifecycle/people/' + type + '/' + id + '/absences'));
    expect(mocked.post).not.toHaveBeenCalledWith(expect.stringContaining('/absences'), expect.anything());
  });

  it.each([401, 403])('açık yönetim penceresinde genel erişim kaybı veriyi kaldırır (%s)', async status => {
    search = new URLSearchParams('section=staff');
    const action = vi.fn().mockResolvedValueOnce({ data: { asOf: '2026-12-22', people: [{ cardType: 'STAFF', cardId: 's1' }] } })
      .mockRejectedValue({ status });
    withLeave(action);
    render(<OfficeSettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'AYLA TEST için izin işlemleri' }));
    expect(await screen.findByRole('dialog', { name: 'İzin yönetimi' })).toBeTruthy();
    fireEvent.focus(window);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'İzin yönetimi' })).toBeNull());
    expect(screen.queryByText('İzinli')).toBeNull();
  });

  it.each([401, 403])('oturum kaybı kişisel bilgileri temizler, F01 reddi kişisel okumayı korur (%s)', async status => {
    search = new URLSearchParams('');
    const action = vi.fn().mockResolvedValueOnce({ data: { asOf: '2026-12-22', people: [] } })
      .mockRejectedValue({ status });
    withLeave(action);
    render(<OfficeSettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'İzinlerim' }));
    expect(await screen.findByRole('dialog', { name: 'İzinlerim' })).toBeTruthy();
    fireEvent.focus(window);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    await screen.findByText(/İzin durumlarını görme yetkiniz yok|Oturumunuz sona erdi/);
    expect(!!screen.queryByRole('dialog', { name: 'İzinlerim' })).toBe(status === 403);
  });

  it('genel izin listesi 403 iken yalnız kendi dönemlerini okuyabilir', async () => {
    search = new URLSearchParams('');
    withLeave(async () => { throw { status: 403 }; });
    render(<OfficeSettingsPage />);
    await screen.findByText(/İzin durumlarını görme yetkiniz yok/);
    fireEvent.click(screen.getByRole('button', { name: 'İzinlerim' }));
    await waitFor(() => expect(mocked.get).toHaveBeenCalledWith('/office-lifecycle/people/me/absences'));
    expect(screen.queryByRole('button', { name: 'İzin ekle' })).toBeNull();
  });

  it('teknik hatayı boş liste saymaz, yenileme yalnız işaretleri okur', async () => {
    search = new URLSearchParams('');
    const action = vi.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValue({ data: { asOf: '2026-12-22', people: [] } });
    withLeave(action);
    render(<OfficeSettingsPage />);
    await screen.findByText(/İzin durumları yüklenemedi/);
    fireEvent.click(screen.getByRole('button', { name: 'İzin durumlarını yenile' }));
    await waitFor(() => expect(screen.queryByText(/İzin durumları yüklenemedi/)).toBeNull());
    expect(action).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('İzinli')).toBeNull();
  });
});
