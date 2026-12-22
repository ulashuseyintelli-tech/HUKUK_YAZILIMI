import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import KanbanPage from '../page';
import { api } from '@/lib/api';

/**
 * F01-B (OFP-01 + OFP-02 dürüstlük) — KANBAN: SAYFALI YÜKLEME, SALT OKUNUR İPTAL SÜTUNU, ATANANA GÖRE SÜZGEÇ.
 * stable key: app/(dashboard)/tasks/kanban/page.tsx#loadTasks
 *
 * Sahte /tasks sunucu gibi davranır (page/limit/assigneeId); /users iki kullanıcı döner (biri pasif). 104 görev →
 * ilk sayfa 100; pano "100 / 104 görev yüklendi" der ve kalan sayfa "Daha fazla yükle" ile gelir. (100+ kartın
 * jsdom'da çizimi CI koşucusunda 5 sn'yi aşabildi → ağır testlere açık zaman aşımı verildi; süzgeç testleri küçük
 * fixture kullanır.) "İnceleme" sütunu yoktur (API REVIEW'u reddeder); iptal edilen görevler etiketiyle salt okunur
 * sütunda durur, sürüklenemez ve sütun bırakma hedefi değildir. "Atanana göre" süzgeci liste sayfasıyla aynı
 * sözleşmeyi kullanır: "" / "me" / <userId> → assigneeId; /users düşerse pano yine gelir.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), put: vi.fn() },
}));

const auth = vi.hoisted(() => ({ user: { id: 'u-me', tenantId: 't1', role: 'USER' }, loading: false }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => auth,
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const mocked = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
};

const USERS = [
  { id: 'u-me', name: 'Ben', surname: 'Kendim', isActive: true },
  { id: 'u-2', name: 'Ayşe', surname: 'Diğer', isActive: false },
];

const STATUSES = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'];
const ALL = Array.from({ length: 104 }, (_, i) => ({
  id: `k${i}`,
  title: `Kart ${i}`,
  status: STATUSES[i % 4],
  priority: 'LOW',
  assignee: i % 2 === 0 ? { id: 'u-me', name: 'Ben', surname: 'Kendim' } : { id: 'u-2', name: 'Ayşe', surname: 'Diğer' },
}));
/** Süzgeç testleri için hafif fixture: 4 bana (çift), 4 Ayşe'ye (tek) atanmış. */
const SMALL = ALL.slice(0, 8);

function serveTasks(url: string, source: typeof ALL) {
  const qs = new URLSearchParams(url.split('?')[1] ?? '');
  const page = Number(qs.get('page') ?? '1');
  const limit = Number(qs.get('limit') ?? '20');
  const assignee = qs.get('assigneeId');
  const rows = source.filter((t) => !assignee || t.assignee.id === assignee);
  return {
    data: {
      data: rows.slice((page - 1) * limit, page * limit),
      meta: {
        total: rows.length,
        page,
        limit,
        totalPages: Math.ceil(rows.length / limit),
        summary: { pending: 0, inProgress: 0, operationalOpen: 0 },
      },
    },
  };
}

/** Sahte sunucu: /users (ok | fail) + /tasks (verilen kaynaktan sayfalı). */
function serve(url: string, opts: { users?: 'ok' | 'fail'; tasks?: typeof ALL } = {}) {
  if (url.startsWith('/users')) {
    if (opts.users === 'fail') return Promise.reject(new Error('users down'));
    return Promise.resolve({ data: { data: USERS } });
  }
  return Promise.resolve(serveTasks(url, opts.tasks ?? ALL));
}

const calls = (prefix: string) => mocked.get.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(prefix));
const taskCalls = () => calls('/tasks');
const lastTaskQuery = () => new URLSearchParams(taskCalls().at(-1)!.split('?')[1] ?? '');
const cards = () => screen.getAllByText(/^Kart \d+$/);
const assigneeSelect = () => screen.getByLabelText('Atanana göre') as HTMLSelectElement;

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { id: 'u-me', tenantId: 't1', role: 'USER' };
  mocked.get.mockImplementation((url: string) => serve(String(url)));
});
afterEach(() => cleanup());

describe('Kanban — sayfalı yükleme ve sunucu toplamı', () => {
  it('ilk yükleme page=1&limit=100: 100 kart, "100 / 104 görev yüklendi"; Daha fazla yükle → page=2 → 104 kart', { timeout: 20_000 }, async () => {
    render(<KanbanPage />);
    await screen.findByText('Kart 0');

    expect(lastTaskQuery().get('page')).toBe('1');
    expect(lastTaskQuery().get('limit')).toBe('100');
    expect(cards()).toHaveLength(100);
    expect(screen.getByTestId('kanban-loaded').textContent).toContain('100 / 104 görev yüklendi');

    fireEvent.click(screen.getByRole('button', { name: /Daha fazla yükle \(100 \/ 104\)/ }));
    await screen.findByText('Kart 103');
    expect(lastTaskQuery().get('page')).toBe('2');
    expect(cards()).toHaveLength(104);
    expect(screen.getByTestId('kanban-loaded').textContent).toContain('104 / 104 görev yüklendi');
    expect(screen.queryByRole('button', { name: /Daha fazla yükle/ })).toBeNull();
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it("meta'sız dizi yanıtı: pano çalışır, 'Daha fazla yükle' ve yüklenme etiketi yoktur", async () => {
    mocked.get.mockResolvedValue({ data: [{ id: 'x', title: 'Tek görev', status: 'PENDING', priority: 'LOW' }] });
    render(<KanbanPage />);

    await screen.findByText('Tek görev');
    expect(screen.queryByRole('button', { name: /Daha fazla yükle/ })).toBeNull();
    expect(screen.queryByTestId('kanban-loaded')).toBeNull();
  });
});

describe('Kanban — dürüst durumlar', () => {
  it('"İnceleme" sütunu yok; iptal edilenler etiketli SALT OKUNUR sütunda, kartlar sürüklenemez, sütun bırakma hedefi değil', async () => {
    render(<KanbanPage />);
    await screen.findByText('Kart 0');

    expect(screen.queryByText('İnceleme')).toBeNull();
    const col = screen.getByTestId('kanban-cancelled-column');
    expect(within(col).getByText('İptal Edilen')).toBeInTheDocument();
    const cancelledCard = within(col).getByText('Kart 3').closest('.bg-white') as HTMLElement;
    expect(cancelledCard.getAttribute('draggable')).toBe('false');
    expect(within(col).getAllByText('İptal edildi').length).toBeGreaterThan(0);

    const pendingCard = screen.getByText('Kart 0').closest('.bg-white') as HTMLElement;
    expect(pendingCard.getAttribute('draggable')).toBe('true');

    // Bekleyen kartı iptal sütununa bırakmak hiçbir mutasyon üretmez; kart yerinde kalır.
    fireEvent.dragStart(pendingCard);
    fireEvent.dragOver(col);
    fireEvent.drop(col);
    await Promise.resolve();
    expect(mocked.put).not.toHaveBeenCalled();
    expect(within(screen.getByText('Bekliyor').closest('div')!.parentElement!).getByText('Kart 0')).toBeInTheDocument();
  });

  it('Yeni Görev bağlantısı çalışan yola gider: /tasks#yeni (eski /tasks/new 404 idi)', async () => {
    render(<KanbanPage />);
    await screen.findByText('Kart 0');
    expect(screen.getByRole('link', { name: /Yeni Görev/ })).toHaveAttribute('href', '/tasks#yeni');
  });
});

describe('Kanban — atanana göre süzgeci', () => {
  it("seçenekler /users kaynağından gelir: Tüm atananlar, Bana atananlar, kullanıcılar (pasif '(pasif)' ekiyle); açılışta süzgeç yok", async () => {
    mocked.get.mockImplementation((url: string) => serve(String(url), { tasks: SMALL }));
    render(<KanbanPage />);
    await screen.findByText('Kart 0');

    const select = assigneeSelect();
    expect(select.value).toBe('');
    expect(within(select).getByRole('option', { name: 'Tüm atananlar' })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: 'Bana atananlar' })).toBeInTheDocument();
    await within(select).findByRole('option', { name: 'Ayşe Diğer (pasif)' });
    expect(within(select).getByRole('option', { name: 'Ben Kendim' })).toBeInTheDocument();
    expect(calls('/users')).toHaveLength(1);
    expect(lastTaskQuery().has('assigneeId')).toBe(false);
    expect(screen.getByTestId('kanban-loaded').textContent).toBe(' · 8 / 8 görev yüklendi');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('Bana atananlar seçilince assigneeId=u-me ile sayfa 1 olarak yeniden yükler; yalnız benim kartlarım ve kapsam etiketi', { timeout: 20_000 }, async () => {
    render(<KanbanPage />);
    await screen.findByText('Kart 0');

    fireEvent.change(assigneeSelect(), { target: { value: 'me' } });
    await waitFor(() => expect(lastTaskQuery().get('assigneeId')).toBe('u-me'));
    expect(lastTaskQuery().get('page')).toBe('1');
    await waitFor(() => expect(cards()).toHaveLength(52));
    expect(screen.queryByText('Kart 1')).toBeNull();
    expect(screen.getByTestId('kanban-loaded').textContent).toContain('52 / 52 görev yüklendi (bana atananlar)');
    expect(screen.queryByRole('button', { name: /Daha fazla yükle/ })).toBeNull();
  });

  it('bir kullanıcı seçilince assigneeId=<id>, page=1 ve etiket "(atanan: Ad Soyad)"; "Tüm atananlar" süzgeci kaldırır', async () => {
    mocked.get.mockImplementation((url: string) => serve(String(url), { tasks: SMALL }));
    render(<KanbanPage />);
    await screen.findByText('Kart 0');
    await within(assigneeSelect()).findByRole('option', { name: 'Ayşe Diğer (pasif)' });

    fireEvent.change(assigneeSelect(), { target: { value: 'u-2' } });
    await waitFor(() => expect(lastTaskQuery().get('assigneeId')).toBe('u-2'));
    expect(lastTaskQuery().get('page')).toBe('1');
    await waitFor(() => expect(cards()).toHaveLength(4));
    expect(screen.queryByText('Kart 0')).toBeNull();
    expect(screen.getByText('Kart 1')).toBeInTheDocument();
    expect(screen.getByTestId('kanban-loaded').textContent).toContain('4 / 4 görev yüklendi (atanan: Ayşe Diğer)');

    fireEvent.change(assigneeSelect(), { target: { value: '' } });
    await waitFor(() => expect(lastTaskQuery().has('assigneeId')).toBe(false));
    await waitFor(() => expect(cards()).toHaveLength(8));
    expect(screen.getByTestId('kanban-loaded').textContent).toBe(' · 8 / 8 görev yüklendi');
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it('/users düşerse: pano ve "Tüm / Bana atananlar" çalışır, durum iletisi alert DEĞİLDİR; "Kullanıcıları yeniden dene" yalnız /users isteğini yineler', async () => {
    mocked.get.mockImplementation((url: string) => serve(String(url), { users: 'fail', tasks: SMALL }));
    render(<KanbanPage />);
    await screen.findByText('Kart 0');

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Kullanıcılar yüklenemedi');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(cards()).toHaveLength(8);
    const select = assigneeSelect();
    expect(within(select).getByRole('option', { name: 'Tüm atananlar' })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: 'Bana atananlar' })).toBeInTheDocument();
    expect(within(select).queryByRole('option', { name: 'Ayşe Diğer (pasif)' })).toBeNull();

    // Bana atananlar süzgeci /users olmadan da çalışır.
    fireEvent.change(select, { target: { value: 'me' } });
    await waitFor(() => expect(lastTaskQuery().get('assigneeId')).toBe('u-me'));
    await waitFor(() => expect(cards()).toHaveLength(4));

    const taskCallsBefore = taskCalls().length;
    mocked.get.mockImplementation((url: string) => serve(String(url), { tasks: SMALL }));
    fireEvent.click(screen.getByRole('button', { name: 'Kullanıcıları yeniden dene' }));
    await within(assigneeSelect()).findByRole('option', { name: 'Ayşe Diğer (pasif)' });
    expect(calls('/users')).toHaveLength(2);
    expect(taskCalls().length).toBe(taskCallsBefore);
    expect(screen.queryByRole('status')).toBeNull();
    expect(assigneeSelect().value).toBe('me');
  });
});

describe('Kanban — görev ve bağlı nesne kapsamı', () => {
  const base = { id: 't1', title: 'Görünür görev', status: 'PENDING', priority: 'MEDIUM', assigneeId: null };
  const envelope = (data: unknown[], pages = 1) => ({
    data: { data, meta: { total: data.length * pages, page: 1, limit: 100, totalPages: pages } },
  });
  const mockTasks = (load: (url: string) => unknown) => {
    mocked.get.mockImplementation(async (url: string) => url.startsWith('/tasks') ? load(url) : serve(url));
  };

  it('yalnız doğrulanmış dosyaya gider, gizli alanları ve ham kimlikleri açmaz', async () => {
    mockTasks(() => envelope([
      { ...base, caseId: 'c1', case: { id: 'c1', fileNumber: '2026/1' } },
      { ...base, id: 't2', title: 'Gizli başlık', description: 'Gizli içerik', scopeRestricted: true,
        caseId: 'hidden-case', case: null, assigneeId: 'hidden-assignee', assignee: null },
      { ...base, id: 't3', caseId: 'c3', case: { id: 'hidden-mismatch', fileNumber: 'Gizli dosya' },
        title: 'Üçüncü görev', assigneeId: 'u1', assignee: { id: 'u1', name: 'Örnek', surname: 'Kişi' } },
    ]));
    render(<KanbanPage />);
    const link = await screen.findByRole('link', { name: /2026\/1/ });
    expect(link.getAttribute('href')).toBe('/cases/c1');
    expect(screen.getByText('Atanmamış')).toBeTruthy();
    expect(screen.getByText('Atanan bilgisi görüntülenemiyor')).toBeTruthy();
    expect(screen.getByText('Görev ayrıntıları kapsam dışı')).toBeTruthy();
    expect(screen.queryByText(/Gizli/)).toBeNull();
    expect(document.body.innerHTML).not.toContain('hidden-');
  });

  it('boş sonuç ile 403 ve teknik hata ayrılır', async () => {
    mockTasks(() => { throw { status: 403 }; });
    render(<KanbanPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Görevleri görme yetkiniz yok.');
    expect(screen.queryByText('Bu kapsamda görev yok.')).toBeNull();
    mockTasks(() => { throw new TypeError('Failed to fetch'); });
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Sunucuya ulaşılamadı.');
    mockTasks(() => envelope([]));
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));
    expect(await screen.findByText('Bu kapsamda görev yok.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ek sayfada 403 önceki kartları ve metayı kaldırır', async () => {
    mockTasks(() => envelope([base], 2));
    render(<KanbanPage />);
    await screen.findByText(base.title);
    mockTasks(() => { throw { status: 403 }; });
    fireEvent.click(screen.getByRole('button', { name: /Daha fazla yükle/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('Görevleri görme yetkiniz yok.');
    expect(screen.queryByText(base.title)).toBeNull();
    expect(screen.queryByTestId('kanban-loaded')).toBeNull();
  });

  it('ek sayfada toplam daralırsa önceki kartları ilk sayfadan yeniden doğrular', async () => {
    mockTasks(() => envelope([base], 2));
    render(<KanbanPage />);
    await screen.findByText(base.title);
    mockTasks(() => envelope([]));
    fireEvent.click(screen.getByRole('button', { name: /Daha fazla yükle/ }));
    expect(await screen.findByText('Bu kapsamda görev yok.')).toBeTruthy();
    expect(screen.queryByText(base.title)).toBeNull();
    expect(lastTaskQuery().get('page')).toBe('1');
  });

  it('yetkisiz atananı atanmamış olarak sunmaz', async () => {
    mockTasks(() => envelope([{ ...base, assignee: null, assigneeRestricted: true }]));
    render(<KanbanPage />);
    await screen.findByText(base.title);
    expect(screen.queryByText('Atanmamış')).toBeNull();
    expect(screen.getByText('Atanan bilgisi görüntülenemiyor')).toBeTruthy();
  });

  it('eski süzgecin gecikmiş ek sayfası yeni okumaya karışmaz', async () => {
    let finish!: (value: unknown) => void;
    mockTasks(url => url.includes('page=2') ? new Promise(resolve => { finish = resolve; })
      : url.includes('assigneeId=') ? envelope([]) : envelope([base], 2));
    render(<KanbanPage />);
    await screen.findByText(base.title);
    fireEvent.click(screen.getByRole('button', { name: /Daha fazla yükle/ }));
    fireEvent.change(assigneeSelect(), { target: { value: 'me' } });
    await waitFor(() => expect(screen.queryByText(base.title)).toBeNull());
    await act(async () => { finish(envelope([{ ...base, title: 'Eski kapsam' }])); });
    expect(screen.queryByText('Eski kapsam')).toBeNull();
    expect(screen.getByText('Bu kapsamda görev yok.')).toBeTruthy();
  });

  it('aktör değiştiğinde önceki kartları kaldırır ve aynı kullanıcı kimliğinde de tekrar okur', async () => {
    mockTasks(() => envelope([base]));
    const { rerender } = render(<KanbanPage />);
    await screen.findByText(base.title);
    auth.user = { ...auth.user, tenantId: 't2', role: 'VIEWER' };
    mockTasks(() => envelope([]));
    rerender(<KanbanPage />);
    expect(screen.queryByText(base.title)).toBeNull();
    await screen.findByText('Bu kapsamda görev yok.');
    expect(taskCalls()).toHaveLength(2);
  });

  const move = (name: string, target: string) => {
    fireEvent.dragStart(screen.getByText(name).closest('[draggable]')!);
    fireEvent.drop(screen.getByRole('heading', { name: target }).closest('div.flex-shrink-0')!);
  };

  it('izin teyidi gerekiyorsa taşımayı geri alır ve yalnız düzenlemeye yönlendirir', async () => {
    mockTasks(() => envelope([{ ...base, status: 'COMPLETED' }]));
    mocked.put.mockRejectedValue({ status: 409, body: {
      code: 'ON_LEAVE_CONFIRMATION_REQUIRED', confirmation: 'opaque', message: 'Özel izin ayrıntısı',
    } });
    render(<KanbanPage />);
    await screen.findByText(base.title);
    move(base.title, 'Devam Ediyor');
    await screen.findByText(/Atamayı doğrulamak için/);
    expect(screen.queryByText('Özel izin ayrıntısı')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Tamamlandı' }).closest('div.flex-shrink-0')).toHaveTextContent(base.title);
    expect(mocked.put).toHaveBeenCalledTimes(1);
  });

  it('taşıma sonunda görev kapsam dışındaysa kartı kaldırır, geç gelen sayfadan geri getirmez', async () => {
    let finish!: (value: unknown) => void;
    const old = { ...base, caseId: 'c1', case: { id: 'c1', fileNumber: '2026/11' }, description: 'Önceki açıklama' };
    const other = { ...base, id: 't2', title: 'Diğer kart' };
    mockTasks(url => url.includes('page=2') ? new Promise(resolve => { finish = resolve; }) : envelope([old, other], 2));
    mocked.put.mockResolvedValue({ data: { id: base.id, scopeRestricted: true } });
    render(<KanbanPage />);
    await screen.findByText(base.title);
    fireEvent.click(screen.getByRole('button', { name: /Daha fazla yükle/ }));
    move(base.title, 'Devam Ediyor');
    expect(mocked.put).toHaveBeenCalledWith('/tasks/t1', { status: 'IN_PROGRESS' });
    await screen.findByRole('button', { name: 'Panoyu yenile' });
    expect(screen.queryByText(base.title)).toBeNull();
    expect(screen.queryByText('Önceki açıklama')).toBeNull();
    expect(screen.queryByRole('link', { name: /2026\/11/ })).toBeNull();
    expect(screen.queryByTestId('kanban-loaded')).toBeNull();
    await act(async () => { finish(envelope([old, other], 2)); });
    expect(screen.queryByText(base.title)).toBeNull();
    expect(screen.getByText(other.title)).toBeTruthy();
    expect(taskCalls()).toHaveLength(2);
    mockTasks(() => envelope([other]));
    fireEvent.click(screen.getByRole('button', { name: 'Panoyu yenile' }));
    await screen.findByText(other.title);
    expect(lastTaskQuery().get('page')).toBe('1');
    expect(mocked.put).toHaveBeenCalledOnce();
  });

  it('taşıma sürerken aynı kart tekrar yazılamaz ve yetki kaybı boş sonuç gibi görünmez', async () => {
    let finish!: (value: unknown) => void;
    mockTasks(() => envelope([base]));
    mocked.put.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<KanbanPage />);
    await screen.findByText(base.title);
    move(base.title, 'Devam Ediyor');
    move(base.title, 'Tamamlandı');
    expect(mocked.put).toHaveBeenCalledOnce();
    await act(async () => { finish({ data: { id: base.id, scopeRestricted: true } }); });
    expect(screen.queryByText(base.title)).toBeNull();
    expect(screen.queryByText('Bu kapsamda görev yok.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Panoyu yenile' })).toBeTruthy();
  });

  it('eski aktöre ait gecikmiş 403 yeni oturumda pano okuması başlatmaz', async () => {
    let reject!: (value: unknown) => void;
    mockTasks(() => envelope([base]));
    mocked.put.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const { rerender } = render(<KanbanPage />);
    await screen.findByText(base.title);
    move(base.title, 'Devam Ediyor');
    auth.user = { ...auth.user, tenantId: 'other' };
    mockTasks(() => envelope([]));
    rerender(<KanbanPage />);
    await screen.findByText('Bu kapsamda görev yok.');
    await act(async () => { reject({ status: 403 }); });
    expect(taskCalls()).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('eski süzgecin geç taşıma sonucu farklı kapsamda doğrulanmış kartı değiştirmez', async () => {
    let finish!: (value: unknown) => void;
    mockTasks(url => envelope([url.includes('assigneeId=') ? { ...base, title: 'Yeni kart' } : base]));
    mocked.put.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<KanbanPage />);
    await screen.findByText(base.title);
    move(base.title, 'Devam Ediyor');
    fireEvent.change(assigneeSelect(), { target: { value: 'me' } });
    await screen.findByText('Yeni kart');
    await act(async () => { finish({ data: { id: base.id, scopeRestricted: true } }); });
    expect(screen.getByText('Yeni kart')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Panoyu yenile' })).toBeNull();
  });

  it('gecikmiş ek sayfa aynı görevdeki yeni maskeyi ve durumu geri alamaz', async () => {
    let finish!: (value: unknown) => void;
    const old = { ...base, caseId: 'c1', case: { id: 'c1', fileNumber: '2026/11' }, description: 'Önceki açıklama' };
    mockTasks(url => url.includes('page=2') ? new Promise(resolve => { finish = resolve; }) : envelope([old], 2));
    mocked.put.mockResolvedValue({ data: { id: base.id, status: 'IN_PROGRESS', scopeRestricted: true, caseId: null, case: null } });
    render(<KanbanPage />);
    await screen.findByText(base.title);
    fireEvent.click(screen.getByRole('button', { name: /Daha fazla yükle/ }));
    move(base.title, 'Devam Ediyor');
    await screen.findByText('Görev ayrıntıları kapsam dışı');
    await act(async () => { finish(envelope([old], 2)); });
    expect(screen.queryByText(base.title)).toBeNull();
    expect(screen.queryByText('Önceki açıklama')).toBeNull();
    expect(screen.queryByRole('link', { name: /2026\/11/ })).toBeNull();
    expect(screen.getByText('Görev ayrıntıları kapsam dışı')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Daha fazla yükle/ })).toBeEnabled();
  });

  it('durum güncellemesinde maske değişirse önceki kartın metni ve dosya bağlantısı kaybolur', async () => {
    mockTasks(() => envelope([{ ...base, caseId: 'c1', case: { id: 'c1', fileNumber: '2026/1' }, description: 'Eski içerik' }]));
    mocked.put.mockResolvedValue({ data: { id: base.id, status: 'IN_PROGRESS', scopeRestricted: true, caseId: null, case: null } });
    render(<KanbanPage />);
    const card = (await screen.findByText(base.title)).closest('[draggable]')!;
    fireEvent.dragStart(card);
    fireEvent.drop(screen.getByText('Devam Ediyor').closest('div')!.parentElement!);
    expect(await screen.findByText('Görev ayrıntıları kapsam dışı')).toBeTruthy();
    expect(screen.queryByText(base.title)).toBeNull();
    expect(screen.queryByText('Eski içerik')).toBeNull();
    expect(screen.queryByText('2026/1')).toBeNull();
    expect(mocked.put).toHaveBeenCalledWith('/tasks/t1', { status: 'IN_PROGRESS' });
  });
});
