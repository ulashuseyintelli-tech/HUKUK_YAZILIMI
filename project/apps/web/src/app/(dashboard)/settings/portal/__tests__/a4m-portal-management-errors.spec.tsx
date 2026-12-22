import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import PortalManagementPage from '../page';
import { api } from '@/lib/api';

/**
 * WSMR-A4m — PORTAL YÖNETİMİ, DÖRT BAĞIMSIZ OKUMA/GÖNDERME HATASI.
 *
 * `fetchPendingDocs` — okuma hatası "Bekleyen belge yok" ile aynı görünüyordu
 * (admin bekleyen onayları kaçırabilirdi).
 * `fetchClients` — okuma hatası "Portal erişimi olan müvekkil yok" ile aynı
 * görünüyordu.
 * `selectClient` — mesaj okuma hatasında dahi okunmamış rozeti sıfırlanıyordu
 * (admin gerçekte okunmamış duran bir mesajı görmüş sanabilirdi).
 * `sendMessage` — gönderim hatasında hiçbir geri bildirim yoktu.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>; post: ReturnType<typeof vi.fn> };

const PENDING_DOCS = [
  // F09 R03 PR-6: büro inceleme listesi ham clientId yerine müvekkil adı + dosya numarası taşır.
  {
    id: 'd1', type: 'VEKALET', title: 'Vekaletname', fileName: 'v.pdf', fileSize: 1024, createdAt: '2026-08-01T10:00:00.000Z',
    client: { id: 'c1', displayName: 'Sentetik Müvekkil' }, case: { id: 'k1', fileNumber: 'SENTETIK-2026/1' },
  },
];
const CLIENTS = [{ id: 'c1', displayName: 'Ayşe Yılmaz', type: 'PERSON', unreadCount: 2 }];
const MESSAGES = { messages: [{ id: 'm1', content: 'Merhaba', senderType: 'CLIENT', senderName: 'Ayşe', createdAt: '2026-08-01T10:00:00.000Z' }] };

type Overrides = Partial<{
  docs: () => unknown;
  clients: () => unknown;
  messages: () => unknown;
  send: () => unknown;
  read: () => unknown;
}>;

function routeApi(o: Overrides = {}) {
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes('/documents/pending')) return Promise.resolve(o.docs?.() ?? { data: PENDING_DOCS });
    if (u.includes('/messages/clients')) return Promise.resolve(o.clients?.() ?? { data: CLIENTS });
    if (u.includes('/messages/')) return Promise.resolve(o.messages?.() ?? { data: MESSAGES });
    return Promise.resolve({ data: [] });
  });
  mocked.post.mockImplementation((url: string) => {
    if (String(url).endsWith('/read')) return o.read?.() ?? Promise.resolve({ data: { success: true } });
    if (String(url).includes('/messages/')) return o.send?.() ?? Promise.resolve({ data: {} });
    return Promise.resolve({ data: {} });
  });
}

const fail = () => Promise.reject(new Error('network down'));

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe('4c — iç not ve müvekkile gösterilen ret gerekçesi', () => {
  async function open() {
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reddet' }));
  }
  function fill() {
    fireEvent.change(screen.getByLabelText('Müvekkile gösterilecek ret gerekçesi'), { target: { value: '  İmza sayfası eksik.  ' } });
    fireEvent.change(screen.getByLabelText('İç inceleme notu (isteğe bağlı)'), { target: { value: 'INTERNAL-STRATEGY' } });
  }
  it('iki ayrı alan gönderilir; yalnız kabul sonrası form ve bekleyen belge kaldırılır', async () => {
    let reads = 0;
    routeApi({ docs: () => ({ data: ++reads === 1 ? PENDING_DOCS : [] }) });
    await open(); fill();
    fireEvent.click(screen.getByRole('button', { name: 'Ret kararını kaydet' }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith('/portal/admin/documents/d1/reject', { note: 'INTERNAL-STRATEGY', clientRejectionReason: 'İmza sayfası eksik.' }));
    await screen.findByText('Bekleyen belge yok');
    expect(screen.queryByRole('form', { name: 'Belge ret kararı' })).toBeNull();
  });
  it('vazgeçme veya yalnız boşluk gerekçe ret isteği göndermez', async () => {
    routeApi(); await open();
    fireEvent.change(screen.getByLabelText('Müvekkile gösterilecek ret gerekçesi'), { target: { value: '   ' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Belge ret kararı' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(mocked.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç' }));
    expect(screen.queryByRole('form', { name: 'Belge ret kararı' })).toBeNull();
    expect(mocked.post).not.toHaveBeenCalled(); expect(screen.getByText('v.pdf')).toBeTruthy();
  });
  it('sunucu reddi görünür; iki metin ve belge korunur, başarı yenilemesi yapılmaz', async () => {
    routeApi(); mocked.post.mockRejectedValue(new Error('rejected'));
    await open(); fill(); const reads = mocked.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Ret kararını kaydet' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByLabelText('İç inceleme notu (isteğe bağlı)')).toHaveProperty('value', 'INTERNAL-STRATEGY');
    expect(screen.getByLabelText('Müvekkile gösterilecek ret gerekçesi')).toHaveProperty('value', '  İmza sayfası eksik.  ');
    expect(screen.getByText('v.pdf')).toBeTruthy(); expect(mocked.get.mock.calls.length).toBe(reads);
  });
  it('bekleyen istekte ikinci gönderim engellenir', async () => {
    let complete!: (value: unknown) => void;
    routeApi(); mocked.post.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    await open(); fill(); fireEvent.click(screen.getByRole('button', { name: 'Ret kararını kaydet' }));
    const waiting = await screen.findByRole('button', { name: 'Reddediliyor…' });
    expect(waiting).toHaveProperty('disabled', true); fireEvent.click(waiting);
    expect(mocked.post).toHaveBeenCalledTimes(1);
    complete({ data: {} }); await waitFor(() => expect(screen.queryByRole('form', { name: 'Belge ret kararı' })).toBeNull());
  });
});

describe('F09 R03 PR-6 — bekleyen belge listesinde müvekkil ve dosya; mesaj uzunluk sınırı', () => {
  it('müvekkil adı ve dosya numarası kendi sütunlarında görünür', async () => {
    routeApi();
    render(<PortalManagementPage />);
    expect(await screen.findByText('Sentetik Müvekkil')).toBeTruthy();
    expect(screen.getByText('SENTETIK-2026/1')).toBeTruthy();
    expect(screen.getAllByRole('columnheader').map(th => th.textContent)).toEqual(['Belge', 'Müvekkil', 'Dosya', 'Tür', 'Boyut', 'Tarih', 'İşlem']);
  });

  it('müvekkil / dosya eşleşmesi yoksa ad uydurulmaz: "—" gösterilir, satır ve karar düğmeleri kalır', async () => {
    routeApi({ docs: () => ({ data: [{ ...PENDING_DOCS[0], client: null, case: null }] }) });
    render(<PortalManagementPage />);
    expect((await screen.findByTestId('pending-doc-client-d1')).textContent).toBe('—');
    expect(screen.getByTestId('pending-doc-case-d1').textContent).toBe('—');
    expect(screen.getByRole('button', { name: 'Onayla' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reddet' })).toBeTruthy();
  });

  it('büro mesaj girişi sunucudaki üst sınırla (5000) sınırlıdır', async () => {
    routeApi();
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz'));
    const input = await screen.findByPlaceholderText('Mesajınızı yazın...');
    expect(input.getAttribute('maxlength')).toBe('5000');
  });
});

describe('Bekleyen Belgeler — okuma hatası', () => {
  it('HATASI: "bekleyen belge yok" YAZILMAZ, gorunur hata cikar', async () => {
    routeApi({ docs: fail });
    render(<PortalManagementPage />);

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Bekleyen belge yok')).toBeNull();
  });

  it('retry BASARILI: liste gorunur, hata YOK', async () => {
    let attempt = 0;
    routeApi({
      docs: () => {
        attempt += 1;
        return attempt === 1 ? fail() : { data: PENDING_DOCS };
      },
    });
    render(<PortalManagementPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Tekrar dene' }));

    expect(await screen.findByText('v.pdf')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('GERCEKTEN bos: hata YOK, "bekleyen belge yok" DOGRU', async () => {
    routeApi({ docs: () => ({ data: [] }) });
    render(<PortalManagementPage />);

    expect(await screen.findByText('Bekleyen belge yok')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Mesajlar — müvekkil listesi okuma hatası', () => {
  const openMessagesTab = async () =>
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));

  it('HATASI: "portal erisimi olan muvekkil yok" YAZILMAZ', async () => {
    routeApi({ clients: fail });
    render(<PortalManagementPage />);
    await openMessagesTab();

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Portal erişimi olan müvekkil yok')).toBeNull();
  });
});

describe('Mesajlar — mesaj okuma hatası (unread rozeti)', () => {
  it('okuma HATASI: unread rozeti SIFIRLANMAZ, gorunur hata cikar', async () => {
    routeApi({ messages: fail });
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz'));

    expect(await screen.findByRole('alert')).toBeTruthy();
    // Unread rozeti (2) — sekme basligi + musteri satiri — hala GORUNUR;
    // sessizce sifirlanmadi.
    expect(screen.getAllByText('2').length).toBeGreaterThan(0);
  });

  it('4d successful listing does not clear the unread badge or write a receipt', async () => {
    routeApi({});
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz'));

    await screen.findByText('Merhaba');
    expect(screen.getAllByText('2').length).toBeGreaterThan(0);
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it('4d opening one received message refreshes the real remaining count, not zero', async () => {
    let reads = 0;
    routeApi({ clients: () => ({ data: [{ ...CLIENTS[0], unreadCount: ++reads === 1 ? 2 : 1 }] }) });
    render(<PortalManagementPage />); fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz'));
    const details = (await screen.findByText('Merhaba')).closest('details')!;
    expect(details.open).toBe(false); details.open = true; fireEvent(details, new Event("toggle"));
    await vi.waitFor(() => expect(mocked.post).toHaveBeenCalledWith('/portal/admin/messages/c1/m1/read', {}));
    expect(await screen.findAllByText('1')).not.toHaveLength(0);
  });
  it('4d failed open receipt is visible and does not refresh/clear the badge', async () => {
    routeApi({ read: fail }); render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ })); fireEvent.click(await screen.findByText('Ayşe Yılmaz'));
    const details = (await screen.findByText('Merhaba')).closest('details')!;
    const clientReads = mocked.get.mock.calls.filter(([url]) => String(url).endsWith('/messages/clients')).length;
    details.open = true; fireEvent(details, new Event("toggle"));
    await screen.findByRole('alert'); expect(screen.getAllByText('2').length).toBeGreaterThan(0);
    expect(mocked.get.mock.calls.filter(([url]) => String(url).endsWith('/messages/clients'))).toHaveLength(clientReads);
  });
  it('4d stale conversation response cannot replace the selected client or emit a read', async () => {
    let release!: (value: unknown) => void;
    routeApi({ clients: () => ({ data: [...CLIENTS, { id: 'c2', displayName: 'Other Client', type: 'PERSON', unreadCount: 1 }] }) });
    const original = mocked.get.getMockImplementation()!;
    mocked.get.mockImplementation((url: string) => url.endsWith('/messages/c1') ? new Promise(resolve => { release = resolve; }) : url.endsWith('/messages/c2') ? Promise.resolve({ data: { messages: [{ ...MESSAGES.messages[0], id: 'm2', content: 'OTHER-MESSAGE' }] } }) : original(url));
    render(<PortalManagementPage />); fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz')); fireEvent.click(screen.getByText('Other Client'));
    await screen.findByText('OTHER-MESSAGE'); release({ data: MESSAGES });
    await vi.waitFor(() => expect(screen.queryByText('Merhaba')).toBeNull()); expect(mocked.post).not.toHaveBeenCalled();
  });
});

describe('Mesajlar — gönderim hatası', () => {
  it('gonderim HATASI: gorunur hata cikar, yazi KORUNUR', async () => {
    routeApi({ send: fail });
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz'));
    await screen.findByText('Merhaba');

    const input = screen.getByPlaceholderText('Mesajınızı yazın...') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Dosyanız hazır' } });
    fireEvent.click(screen.getByRole('button', { name: /Gönder/ }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(input.value).toBe('Dosyanız hazır');
  });

  it('gonderim BASARILI: hata YOK, metin temizlenir', async () => {
    routeApi({});
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText('Ayşe Yılmaz'));
    await screen.findByText('Merhaba');

    const input = screen.getByPlaceholderText('Mesajınızı yazın...') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Dosyanız hazır' } });
    fireEvent.click(screen.getByRole('button', { name: /Gönder/ }));

    await vi.waitFor(() => expect(input.value).toBe(''));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/**
 * F09 R03 PR-7 (tercih 12, paket §7 madde 10) — büro yazışma penceresi EN YENİ sayfayı gösterir; eski mesajlar
 * `?before=<mesajId>` ile okunur. 51+ mesajlı yazışmada en yeni müvekkil mesajı görünür, açılınca okundu kaydı o
 * kimlikle gider ve rozet sunucudaki gerçek kalan sayıya (0) yenilenir.
 */
describe('F09 R03 PR-7 — Mesajlar: en yeni sayfa ve sayfalama', () => {
  const row = (n: number, over: Record<string, unknown> = {}) => ({
    id: `m-${String(n).padStart(3, '0')}`, content: `Sentetik mesaj ${n}`, senderType: n % 2 ? 'OFFICE' : 'CLIENT',
    senderName: 'Sentetik', isRead: true, createdAt: new Date(Date.UTC(2026, 2, 1, 8, 0, n)).toISOString(), ...over,
  });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
  /** 51 mesajlı yazışmanın en yeni sayfası: 2..51; en yenisi (51) okunmamış müvekkil mesajı. */
  const NEWEST_PAGE = [...range(2, 50), row(51, { senderType: 'CLIENT', isRead: false })];
  const shown = () => Array.from(document.querySelectorAll('p.whitespace-pre-wrap')).map(p => p.textContent);
  const olderCalls = () => mocked.get.mock.calls.filter(([url]) => String(url).includes('?before='));

  /** `latest` ilk sayfa (sorgu parametresiz), `older` `?before=` sayfası. */
  function routePaged(o: { latest: () => unknown[]; older?: (url: string) => unknown; clients?: () => unknown; send?: () => unknown }) {
    routeApi({ clients: o.clients, send: o.send });
    const base = mocked.get.getMockImplementation()!;
    mocked.get.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/messages/clients') || !u.includes('/messages/')) return base(url);
      if (u.includes('?before=')) return Promise.resolve(o.older ? o.older(u) : { data: { messages: [row(1)] } });
      return Promise.resolve({ data: { messages: o.latest() } });
    });
  }
  async function openConversation(name = 'Ayşe Yılmaz') {
    render(<PortalManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Mesajlar/ }));
    fireEvent.click(await screen.findByText(name));
  }

  it('51 mesajlı yazışmada en yeni müvekkil mesajı görünür; açılınca okundu o kimlikle gider ve rozet 0 olur', async () => {
    let clientReads = 0;
    routePaged({ latest: () => NEWEST_PAGE, clients: () => ({ data: [{ ...CLIENTS[0], unreadCount: ++clientReads === 1 ? 7 : 0 }] }) });
    await openConversation();
    const newest = await screen.findByText('Sentetik mesaj 51');
    expect(shown()).toHaveLength(50);
    expect(shown().at(-1)).toBe('Sentetik mesaj 51');
    // İlk sayfa çağrısı sorgu parametresizdir; listeleme okundu kaydı üretmez (4d).
    expect(mocked.get).toHaveBeenCalledWith('/portal/admin/messages/c1');
    expect(mocked.post).not.toHaveBeenCalled();
    expect(screen.getAllByText('7').length).toBeGreaterThan(0);
    const details = newest.closest('details')!;
    details.open = true; fireEvent(details, new Event('toggle'));
    await vi.waitFor(() => expect(mocked.post).toHaveBeenCalledWith('/portal/admin/messages/c1/m-051/read', {}));
    await vi.waitFor(() => expect(screen.queryAllByText('7')).toHaveLength(0));
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it("tam sayfa (50) geldiyse 'Daha eski mesajları göster' görünür; eksik sayfada görünmez", async () => {
    routePaged({ latest: () => NEWEST_PAGE });
    await openConversation();
    expect(await screen.findByRole('button', { name: 'Daha eski mesajları göster' })).toBeTruthy();
    cleanup();
    routePaged({ latest: () => range(1, 49) });
    await openConversation();
    await screen.findByText('Sentetik mesaj 49');
    expect(screen.queryByRole('button', { name: 'Daha eski mesajları göster' })).toBeNull();
  });

  it('eski sayfa en eski yüklü kimlikle istenir ve listenin BAŞINA eklenir; en yeni mesaj kalır, okundu kaydı gitmez', async () => {
    routePaged({ latest: () => NEWEST_PAGE });
    await openConversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha eski mesajları göster' }));
    await screen.findByText('Sentetik mesaj 1');
    expect(olderCalls()).toHaveLength(1);
    expect(olderCalls()[0][0]).toBe('/portal/admin/messages/c1?before=m-002');
    expect(shown()).toHaveLength(51);
    expect(shown()[0]).toBe('Sentetik mesaj 1');
    expect(shown().at(-1)).toBe('Sentetik mesaj 51');
    expect(screen.queryByRole('button', { name: 'Daha eski mesajları göster' })).toBeNull();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it('gönderim sonrası yenileme yüklenmiş eski sayfayı SİLMEZ; yeni mesaj sona eklenir', async () => {
    let latest: unknown[] = NEWEST_PAGE;
    routePaged({ latest: () => latest, send: () => { latest = [...NEWEST_PAGE.slice(1), row(52, { senderType: 'OFFICE' })]; return Promise.resolve({ data: {} }); } });
    await openConversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha eski mesajları göster' }));
    await screen.findByText('Sentetik mesaj 1');
    fireEvent.change(screen.getByPlaceholderText('Mesajınızı yazın...'), { target: { value: 'Sentetik yanıt' } });
    fireEvent.click(screen.getByRole('button', { name: /Gönder/ }));
    await screen.findByText('Sentetik mesaj 52');
    expect(shown()).toHaveLength(52);
    expect(shown().slice(0, 3)).toEqual(['Sentetik mesaj 1', 'Sentetik mesaj 2', 'Sentetik mesaj 3']);
    expect(new Set(shown()).size).toBe(52);
  });

  it('eski sayfa okuma hatası görünür olur, yüklü liste korunur; yeniden deneme başarılı olur', async () => {
    let attempt = 0;
    routePaged({ latest: () => NEWEST_PAGE, older: () => (++attempt === 1 ? fail() : { data: { messages: [row(1)] } }) });
    await openConversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha eski mesajları göster' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Daha eski mesajlar yüklenemedi');
    expect(shown()).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: 'Daha eski mesajları göster' }));
    await screen.findByText('Sentetik mesaj 1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('eski sayfa gövdesi sözleşmeye uymuyorsa başarı sayılmaz; liste değişmez', async () => {
    routePaged({ latest: () => NEWEST_PAGE, older: () => ({ data: [row(1)] }) });
    await openConversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha eski mesajları göster' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(shown()).toHaveLength(50);
  });

  it('müvekkil değişince bekleyen eski sayfa yanıtı yeni seçimin listesine yazılmaz', async () => {
    let release!: (value: unknown) => void;
    routePaged({
      latest: () => NEWEST_PAGE, older: () => new Promise(resolve => { release = resolve; }),
      clients: () => ({ data: [...CLIENTS, { id: 'c2', displayName: 'Other Client', type: 'PERSON', unreadCount: 0 }] }),
    });
    const paged = mocked.get.getMockImplementation()!;
    mocked.get.mockImplementation((url: string) => String(url).endsWith('/messages/c2')
      ? Promise.resolve({ data: { messages: [row(900, { content: 'OTHER-MESSAGE' })] } }) : paged(url));
    await openConversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha eski mesajları göster' }));
    await screen.findByRole('button', { name: 'Yükleniyor...' });
    fireEvent.click(screen.getByText('Other Client'));
    await screen.findByText('OTHER-MESSAGE');
    release({ data: { messages: [row(1)] } });
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Yükleniyor...' })).toBeNull());
    expect(shown()).toEqual(['OTHER-MESSAGE']);
    expect(screen.queryByRole('button', { name: 'Daha eski mesajları göster' })).toBeNull();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it('ilk okuma ve gönderimde liste sonuna inilir; eski sayfa eklenince kaydırılmaz', async () => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      routePaged({ latest: () => NEWEST_PAGE });
      await openConversation();
      await screen.findByText('Sentetik mesaj 51');
      await vi.waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'Daha eski mesajları göster' }));
      await screen.findByText('Sentetik mesaj 1');
      expect(scroll).toHaveBeenCalledTimes(1);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('eski sayfa yanıtı ile gönderim sonrası yenileme aynı anda çözülürse eklenen eski sayfa EZİLMEZ', async () => {
    let releaseOlder!: (value: unknown) => void;
    let releaseRefresh!: (value: unknown) => void;
    let latestReads = 0;
    routePaged({ latest: () => NEWEST_PAGE, older: () => new Promise(resolve => { releaseOlder = resolve; }) });
    const paged = mocked.get.getMockImplementation()!;
    mocked.get.mockImplementation((url: string) => {
      const u = String(url);
      if (u.endsWith('/messages/c1') && ++latestReads === 2) return new Promise(resolve => { releaseRefresh = resolve; });
      return paged(url);
    });
    await openConversation();
    fireEvent.click(await screen.findByRole('button', { name: 'Daha eski mesajları göster' }));
    await screen.findByRole('button', { name: 'Yükleniyor...' });
    fireEvent.change(screen.getByPlaceholderText('Mesajınızı yazın...'), { target: { value: 'Sentetik yanıt' } });
    fireEvent.click(screen.getByRole('button', { name: /Gönder/ }));
    await vi.waitFor(() => expect(latestReads).toBe(2));
    // İki yanıt aynı render aralığında çözülür: önce eski sayfa, hemen ardından gönderim sonrası yenileme.
    await act(async () => {
      releaseOlder({ data: { messages: [row(1)] } });
      releaseRefresh({ data: { messages: [...NEWEST_PAGE, row(52, { senderType: 'OFFICE' })] } });
    });
    await screen.findByText('Sentetik mesaj 52');
    expect(shown()).toHaveLength(52);
    expect(shown()[0]).toBe('Sentetik mesaj 1');
    expect(shown().at(-1)).toBe('Sentetik mesaj 52');
  });
});
