import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { apiClient } from '@/lib/api/client';
import { AdvanceMovementsSection } from '../AdvanceMovementsSection';

vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, tenant: { id: 't1' } }) }));

/** FINAL R04 K2-A — çok müvekkilli dosyada seçim zorunlu, anahtar içeriğe bağlı, belgeli atama tek hareketle sınırlı. */
const row = (id: string, state: string, clientId: string | null, history: unknown[] = []) => ({
  id, type: 'CREDIT', entryKind: null, amount: '150', currency: 'TRY', description: `satır ${id}`, createdAt: '2026-10-10T10:00:00.000Z',
  state, clientId, assignable: state === 'UNDETERMINED' || state === 'RECORDED', history,
});
const documented = { id: 'kayit-1', clientId: 'b', basis: 'DOCUMENTED', version: 1, reason: 'Sentetik gerekçe', documentRef: 'SENT-1', createdAt: '2026-11-01T10:00:00.000Z' };
const OWNERSHIP = {
  caseId: 'case-1', selectionRequired: true, canWrite: true, canPostActualExpense: true,
  clients: [{ id: 'a', name: 'Müvekkil A', linked: true }, { id: 'b', name: 'Müvekkil B', linked: true }, { id: 'eski', name: 'Müvekkil C', linked: false, detached: true }, { id: 'izsiz', name: 'Eski kayıt', linked: false, detached: false }],
  documents: ['b', 'SENT-9', 'SENT-10'].map((id) => ({ id, title: `Evrak ${id}`, createdAt: '2026-10-10T10:00:00.000Z' })),
  rows: [row('belirsiz', 'UNDETERMINED', null), row('kayitli', 'RECORDED', 'b', [documented]), row('turetilen', 'DERIVED', 'a'), row('kayip', 'SOURCE_UNVERIFIED', null)],
};
let request: MockInstance;
let data: unknown;
let fail: unknown;
let hold: Promise<unknown> | null; // verilirse yazım yanıtı bekletilir
let listFails: unknown;
let previewFails: unknown;
const PREVIEW = { currency: 'TRY', note: 'n', clients: [{ clientId: 'b', name: 'Müvekkil B', advanceBefore: '100.00', advanceAfter: '-50.00', openAmount: '50.00' }, { clientId: 'a', name: 'Müvekkil A', advanceBefore: '0.00', advanceAfter: '150.00', openAmount: '0.00' }] };
const OTHERS = 'Bu belirleme öteki müvekkillerin kullanılabilir avansını da değiştirir.';
let othersNote: string | undefined;
const effect = () => screen.findByText(/^Müvekkil A: /);
const posts = () => request.mock.calls.filter(([, options]) => options?.method === 'POST')
  .map(([path, options]) => ({ path, key: options.headers?.['Idempotency-Key'], body: JSON.parse(options.body) }));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  data = OWNERSHIP;
  fail = null;
  hold = null;
  listFails = null;
  previewFails = null;
  othersNote = undefined;
  sessionStorage.clear();
  request = vi.spyOn(apiClient, 'request').mockImplementation(async (path: string, options?: RequestInit) => {
    if (path.includes('/preview')) { if (previewFails) throw previewFails; return { ...PREVIEW, ...(othersNote ? { othersNote } : {}) } as never; }
    if (options?.method !== 'POST') { if (listFails) throw listFails; return data as never; }
    if (hold) return (await hold) as never;
    if (fail) throw fail;
    return { ledgerId: 'yeni', status: 'PENDING_APPROVAL', officeApprovalRequestId: 'onay-1', message: 'Onay talebi oluşturuldu, yetkili onayı bekleniyor.' } as never;
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
type Account = Parameters<typeof AdvanceMovementsSection>[0]['account'];
const TRY_ACCOUNT: Account = { exists: true, balance: '1000', currency: 'TRY' };
const show = (account: Account = TRY_ACCOUNT, caseCurrency = 'TRY', caseId = 'case-1') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (current: Account) => <QueryClientProvider client={client}><AdvanceMovementsSection key={caseId} caseId={caseId} caseCurrency={caseCurrency} account={current} /></QueryClientProvider>;
  const view = render(ui(account));
  return { client, setAccount: (next: Account) => view.rerender(ui(next)) };
};
const openForm = async (account?: Account, caseCurrency?: string, caseId?: string) => {
  const shown = show(account, caseCurrency, caseId);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Hareket Ekle' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Hareket Ekle' }));
  return shown;
};
const UNCERTAIN = /Sonuç doğrulanamadı; hareket kaydedilmiş olabilir/;
const lost = () => new TypeError('Failed to fetch');
const set = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const checked = () => screen.getByRole('button', { name: 'Listeyi kontrol ettim' });
const add = () => screen.getByRole('button', { name: 'Hareket Ekle' });
const deferred = () => { let resolve!: (v: unknown) => void, reject!: (e: unknown) => void; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));

describe('Masraf avansı hareketleri', () => {
  it('çok müvekkilli dosyada müvekkil seçilmeden istek gönderilmez; yalnız dosyaya bağlı müvekkiller seçilebilir', async () => {
    await openForm();
    set(/Tutar/, '1250,50');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('hareketin müvekkilini seçin');
    expect(posts()).toEqual([]);
    expect(within(screen.getByLabelText('Hareketin müvekkili')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Müvekkil seçin', 'Müvekkil A', 'Müvekkil B']);
    set('Hareketin müvekkili', 'b');
    save();
    expect(await screen.findByRole('status')).toHaveTextContent(/^Hareket kaydedildi\.$/);
    expect(posts()).toEqual([{ path: '/cases/case-1/balance/credit', key: expect.stringMatching(/.{16,}/), body: { amount: 1250.5, currency: 'TRY', clientId: 'b', source: 'manual' } }]);
  });

  it('karar 20: borç ve gerçekleşen masrafta seçilen müvekkilin kullanılabilir avansı yazar; Kaydet kapanmaz, kararı sunucu verir', async () => {
    data = { ...OWNERSHIP, clients: [{ ...OWNERSHIP.clients[0], availableAdvance: '400.00' }, { ...OWNERSHIP.clients[1], availableAdvance: '-600.00', availableAdvanceNote: 'Avans eksi; eksi kapanmadan yeni gider yazılamaz.' }] };
    await openForm();
    const shown = () => screen.queryByText(/kullanılabilir avansı/)?.textContent ?? null;
    set('Hareketin müvekkili', 'a');
    expect(shown()).toBeNull(); // avans girişinde sınır yoktur
    set('Hareket türü', 'debit');
    expect(shown()).toMatch(/^Bu müvekkilin kullanılabilir avansı: .*400,00/);
    expect(shown()).not.toMatch(/600|eksi/); // öteki müvekkilin tutarı yazılmaz
    set('Hareketin müvekkili', 'b');
    expect(shown()).toMatch(/: \D*0,00.*Avans eksi; eksi kapanmadan yeni gider yazılamaz\.$/);
    set('Hareketin müvekkili', '');
    expect(shown()).toBeNull();
    set('Hareket türü', 'expense-actual');
    set('Hareketin müvekkili', 'a');
    expect(shown()).toMatch(/400,00/);
    set(/Tutar/, '1000');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it('karar 20: tutarın nedenini sunucu yazar; belirsiz borçtan gelen eksi "Avans eksi" diye gösterilmez, neden gelmezse uydurulmaz', async () => {
    const note = 'Müvekkili belirsiz hareketlerin net eksiği bu tutardan düşüldü; eksi kapanmadan yeni gider yazılamaz.';
    data = { ...OWNERSHIP, clients: [{ ...OWNERSHIP.clients[0], availableAdvance: '-400.00' }, { ...OWNERSHIP.clients[1], availableAdvance: '-400.00', availableAdvanceNote: note }] };
    await openForm();
    const shown = () => screen.getByText(/kullanılabilir avansı/).textContent;
    set('Hareket türü', 'debit');
    set('Hareketin müvekkili', 'b');
    expect(shown()).toMatch(/: \D*0,00/);
    expect(shown()).toContain(`. ${note}`);
    expect(shown()).not.toContain('Avans eksi');
    set('Hareketin müvekkili', 'a');
    expect(shown()).toMatch(/: \D*0,00\D*$/);
    expect(shown()).not.toContain('eksi');
  });

  it('K-8: sunucu tutar yerine yalnız neden gönderirse neden yazılır, tutar uydurulmaz', async () => {
    data = { ...OWNERSHIP, clients: [{ ...OWNERSHIP.clients[0], availableAdvanceNote: 'Kullanılabilir tutar yazılmadı.' }, OWNERSHIP.clients[1]] };
    await openForm();
    set('Hareket türü', 'debit');
    set('Hareketin müvekkili', 'a');
    expect(screen.getByText('Kullanılabilir tutar yazılmadı.')).toBeInTheDocument();
    expect(screen.queryByText(/kullanılabilir avansı/)).toBeNull();
  });

  it('karar 20: sunucu kullanılabilir avans göndermiyorsa (tek müvekkil, eski sunucu) hiçbir tutar uydurulmaz', async () => {
    await openForm();
    set('Hareket türü', 'debit');
    set('Hareketin müvekkili', 'a');
    expect(screen.queryByText(/kullanılabilir avansı/)).toBeNull();
  });

  it('dövizli dosyada TL avans hesabı varsa hareket TL gider; para birimi sorulmaz', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    await openForm(TRY_ACCOUNT, 'USD');
    expect(screen.queryByLabelText('Para birimi')).toBeNull();
    set('Tutar (TRY)', '500');
    save();
    await waitFor(() => expect(posts().map((p) => p.body)).toEqual([{ amount: 500, currency: 'TRY', source: 'manual' }]));
  });

  it('dövizli dosyada hesap yoksa para birimi seçilmeden yazılmaz; seçilen gider', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    await openForm({ exists: false }, 'USD');
    set('Tutar', '5000');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('para birimini seçin');
    expect(posts()).toEqual([]);
    expect(within(screen.getByLabelText('Para birimi')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Para birimi seçin', 'TRY', 'USD']);
    set('Para birimi', 'TRY');
    save();
    await waitFor(() => expect(posts().map((p) => p.body)).toEqual([{ amount: 5000, currency: 'TRY', source: 'manual' }]));
  });

  it('TL dosyada hesap yoksa seçim sorulmaz, hareket TL gider', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    await openForm({ exists: false }, 'TRY');
    expect(screen.queryByLabelText('Para birimi')).toBeNull();
    set('Tutar (TRY)', '5');
    save();
    await waitFor(() => expect(posts().map((p) => p.body)).toEqual([{ amount: 5, currency: 'TRY', source: 'manual' }]));
  });

  it('hesap okunamadıysa hareket eklenemez ve nedeni yazar', async () => {
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AdvanceMovementsSection caseId="case-1" caseCurrency="USD" account={undefined} accountFailed /></QueryClientProvider>);
    expect(await screen.findByText(/para birimi okunamadığı için/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hareket Ekle' })).toBeDisabled();
  });

  it('hatadan sonra aynı içerik aynı anahtarla, değişen müvekkil yeni anahtarla gider; sunucunun nedeni gösterilir', async () => {
    fail = Object.assign(new Error('Bakiye yetersiz'), { status: 400, body: { message: 'Bakiye yetersiz' } });
    await openForm();
    set('Hareket türü', 'debit');
    set(/Tutar/, '10');
    set('Hareketin müvekkili', 'a');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Bakiye yetersiz');
    save();
    await waitFor(() => expect(posts()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kaydet' })).not.toBeDisabled());
    set('Hareketin müvekkili', 'b');
    save();
    await waitFor(() => expect(posts()).toHaveLength(3));
    const keys = posts().map((p) => p.key);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(posts()[0].path).toBe('/cases/case-1/balance/debit');
  });

  it.each([
    ['ağ hatası', lost()],
    ['zaman aşımı', Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })],
    ['5xx', Object.assign(new Error('Bad Gateway'), { status: 502, body: { message: 'Bad Gateway' } })],
  ])('sonucu belirsiz yazımda (%s) "yapılmadı" denmez; liste ve bakiye yenilenir', async (_name, error) => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = error;
    const { client } = await openForm();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const reads = () => request.mock.calls.filter(([, options]) => options?.method !== 'POST').length;
    const before = reads();
    set(/Tutar/, '5000');
    save();
    expect(await screen.findByText(UNCERTAIN)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/YAPILMADI|kaydedilemedi|Bad Gateway/);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['client-accounting-balance', 'case-1'] });
    expect(screen.getByLabelText(/Tutar/)).toHaveValue('5000');
  });

  it('belirsiz yazımdan sonra Vazgeç + yeniden açma aynı içerikte aynı anahtarı gönderir; başarıdan sonraki aynı kayıt yeni anahtar alır', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = lost();
    await openForm();
    set(/Tutar/, '5000');
    save();
    await screen.findByText(UNCERTAIN);
    // Düzeltilmiş içerik başka anahtarla gider; ilk içeriğe dönülünce ilk anahtar kullanılır.
    set('Açıklama', 'düzeltme');
    save();
    await waitFor(() => expect(posts()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Vazgeç' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç' }));
    fail = null;
    for (const count of [3, 4]) {
      fireEvent.click(screen.getByRole('button', { name: 'Hareket Ekle' }));
      if (count === 3) expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
      set(/Tutar/, '5000');
      save();
      expect(await screen.findByRole('status')).toHaveTextContent(count === 3 ? /ikinci hareket oluşmadı/ : /^Hareket kaydedildi\.$/);
      expect(posts()).toHaveLength(count);
      // Başarı yalnız kendi içeriğini doğrular; sonucu belirsiz "düzeltme" kaydının uyarısı sürer.
      expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
    }
    await waitFor(() => expect(checked()).not.toBeDisabled());
    fireEvent.click(checked());
    expect(screen.queryByText(UNCERTAIN)).toBeNull();
    const [first, corrected, again, deliberate] = posts().map((p) => p.key);
    expect(corrected).not.toBe(first);
    expect(again).toBe(first);
    expect(deliberate).not.toBe(first);
    // Onay anahtarı silmez: onaylanan içerik yine kendi anahtarıyla gider, ancak ondan sonraki aynı kayıt yenidir.
    for (const same of [true, false]) {
      fireEvent.click(add());
      set(/Tutar/, '5000');
      set('Açıklama', 'düzeltme');
      save();
      await screen.findByRole('status');
      expect(posts().at(-1)!.key === corrected).toBe(same);
    }
  });

  it('başka içerikli başarı, belirsiz kalan ilk kaydın uyarısını ve anahtarını silmez; aynı içeriğin başarısı uyarıyı kaldırır', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = lost();
    await openForm();
    set(/Tutar/, '5000');
    save();
    await screen.findByText(UNCERTAIN);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kaydet' })).not.toBeDisabled());
    fail = null;
    set('Açıklama', 'düzeltme');
    save();
    expect(await screen.findByRole('status')).toHaveTextContent(/^Hareket kaydedildi\.$/);
    expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hareket Ekle' }));
    set(/Tutar/, '5000');
    save();
    await waitFor(() => expect(posts()).toHaveLength(3));
    await waitFor(() => expect(screen.queryByText(UNCERTAIN)).toBeNull());
    expect(posts()[2].key).toBe(posts()[0].key);
  });

  it('belirsiz kaydın tekrarında yanıt beklenirken liste onayı ve yeni form kapalıdır; o yanıt da kaybolursa anahtar aynı kalır', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = lost();
    await openForm();
    set(/Tutar/, '5000');
    save();
    await waitFor(() => expect(checked()).not.toBeDisabled());
    const answer = deferred();
    hold = answer.promise;
    save();
    await waitFor(() => expect(checked()).toBeDisabled());
    expect(add()).toBeDisabled();
    fireEvent.click(checked());
    answer.reject(lost());
    await waitFor(() => expect(checked()).not.toBeDisabled());
    hold = null;
    fail = null;
    save();
    expect(await screen.findByRole('status')).toHaveTextContent('ikinci hareket oluşmadı');
    expect(new Set(posts().map((p) => p.key)).size).toBe(1);
    expect(posts()).toHaveLength(3);
  });

  it('liste yenilenemediyse kontrol edildi denemez; yenilenince onay formu da kapatır', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    await openForm();
    fail = lost();
    listFails = lost();
    set(/Tutar/, '5000');
    save();
    expect(await screen.findByText(/Liste okunamadı/)).toBeInTheDocument();
    expect(checked()).toBeDisabled();
    listFails = null;
    fireEvent.click(screen.getByRole('button', { name: 'Listeyi yenile' }));
    await waitFor(() => expect(checked()).not.toBeDisabled());
    fireEvent.click(checked());
    expect(screen.queryByText(UNCERTAIN)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Kaydet' })).toBeNull();
    expect(Object.values(sessionStorage).join()).toContain('ACKNOWLEDGED');
  });

  it('başka dosyaya geçip dönmek ya da sayfayı yenilemek uyarıyı ve anahtarı silmez; öteki dosyada uyarı yoktur; kayıtta ham içerik bulunmaz', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = lost();
    await openForm();
    set(/Tutar/, '5000');
    set('Açıklama', 'gizli açıklama');
    save();
    await screen.findByText(UNCERTAIN);
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toMatch(/5000|gizli/);
    cleanup();
    show(TRY_ACCOUNT, 'TRY', 'case-2');
    await screen.findByText('satır belirsiz');
    expect(screen.queryByText(UNCERTAIN)).toBeNull();
    cleanup();
    fail = null;
    await openForm();
    expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
    set(/Tutar/, '5000');
    set('Açıklama', 'gizli açıklama');
    save();
    await waitFor(() => expect(screen.queryByText(UNCERTAIN)).toBeNull());
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it.each([['kaybolursa uyarı çıkar', false], ['gelirse kayıt kapanır', true]])('yanıt beklenirken dosya değişip dönülürse yeni gönderim kapalıdır; yanıt %s', async (_name, ok) => {
    data = { ...OWNERSHIP, selectionRequired: false };
    const answer = deferred();
    hold = answer.promise;
    await openForm();
    set(/Tutar/, '5000');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    cleanup();
    show();
    await screen.findByText('satır belirsiz');
    expect(add()).toBeDisabled();
    if (ok) answer.resolve({ ledgerId: 'yeni' }); else answer.reject(lost());
    await waitFor(() => expect(add()).not.toBeDisabled());
    expect(screen.queryAllByText(UNCERTAIN)).toHaveLength(ok ? 0 : 1);
  });

  it('sunucu yazımı geç bitirir, sayfa yenilenir ve kullanıcı hareketi görmeden onaylarsa aynı kayıt yine tek harekettir', async () => {
    const written = new Set<string>(); // anahtar başına tek hareket yazan sunucu
    data = { ...OWNERSHIP, selectionRequired: false };
    hold = deferred().promise;
    await openForm(undefined, undefined, 'case-yenilenen'); // yanıtı hiç gelmeyen istek öteki testlerin dosyasını meşgul etmesin
    set(/Tutar/, '5000');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    cleanup();
    vi.resetModules(); // sayfa yenilendi: modül belleği boş, yanıt artık gelmeyecek
    const fresh = await import('../AdvanceMovementsSection');
    const { apiClient: freshClient } = await import('@/lib/api/client');
    const { QueryClient: Client, QueryClientProvider: Provider } = await import('@tanstack/react-query');
    vi.spyOn(freshClient, 'request').mockImplementation(async (_path: string, options?: RequestInit) => {
      if (options?.method !== 'POST') return data as never;
      written.add((options.headers as Record<string, string>)['Idempotency-Key']);
      return { ledgerId: 'yeni' } as never;
    });
    render(<Provider client={new Client()}><fresh.AdvanceMovementsSection caseId="case-yenilenen" caseCurrency="TRY" account={TRY_ACCOUNT} /></Provider>);
    expect(await screen.findByText(UNCERTAIN)).toBeInTheDocument();
    await waitFor(() => expect(checked()).not.toBeDisabled());
    fireEvent.click(checked());
    expect(screen.queryByText(UNCERTAIN)).toBeNull();
    written.add(posts()[0].key); // ilk yazım onaydan SONRA bitti
    fireEvent.click(add());
    set(/Tutar/, '5000');
    save();
    expect(await screen.findByRole('status')).toHaveTextContent('ikinci hareket oluşmadı');
    expect(written.size).toBe(1);
  });

  it('uyarı ilk ve son gönderim anını yazar; ret metni başka dosyada görünmez, Vazgeç ve onayla kalkar', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    vi.setSystemTime(new Date(2026, 9, 10, 10, 0));
    fail = lost();
    await openForm();
    set(/Tutar/, '5000');
    save();
    expect(await screen.findByText(UNCERTAIN)).toHaveTextContent(/gönderim: 10\.10\.2026 10:00\)/);
    vi.setSystemTime(new Date(2026, 9, 10, 14, 0));
    const refused = Object.assign(new Error('x'), { status: 403, body: { message: 'Yetkiniz yok.' } });
    fail = refused;
    save();
    expect(await screen.findByText(/Yetkiniz yok/)).toBeInTheDocument();
    expect(screen.getByText(UNCERTAIN)).toHaveTextContent('10:00, son deneme 10.10.2026 14:00');
    cleanup();
    show(TRY_ACCOUNT, 'TRY', 'case-2');
    await screen.findByText('satır belirsiz');
    expect(screen.queryByText(/Yetkiniz yok/)).toBeNull();
    cleanup();
    show();
    expect(await screen.findByText(/Yetkiniz yok/)).toBeInTheDocument();
    await waitFor(() => expect(checked()).not.toBeDisabled());
    fireEvent.click(checked());
    expect(screen.queryByText(/Yetkiniz yok/)).toBeNull();
    fireEvent.click(add());
    set(/Tutar/, '6000');
    save();
    await screen.findByText(/Yetkiniz yok/);
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç' }));
    expect(screen.queryByText(/Yetkiniz yok/)).toBeNull();
  });

  it('bekleyen hareket kaydedilince açık müvekkil atama formu ve girilenler kalır', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    const answer = deferred();
    hold = answer.promise;
    await openForm();
    set(/Tutar/, '5000');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili belirle' }));
    set('Gerekçe', 'Dekont');
    answer.resolve({ ledgerId: 'yeni' });
    expect(await screen.findByRole('status')).toHaveTextContent(/^Hareket kaydedildi\.$/);
    expect(screen.getByLabelText('Gerekçe')).toHaveValue('Dekont');
  });

  it('yanıt beklenirken müvekkil ataması bitse ya da dosya değişip dönülse de ret nedeni görünür; atama hareket formunu kapatmaz', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    const answer = deferred();
    hold = answer.promise;
    await openForm();
    set(/Tutar/, '77');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    hold = null;
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili belirle' }));
    set('Hareketin müvekkili', 'a');
    set('Gerekçe', 'g');
    set('Dayanak evrak', 'b');
    await effect();
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    expect(await screen.findByText(/Onaylanana kadar müvekkil kaydı değişmez/)).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Avans hareketi ekle' })).toBeInTheDocument();
    cleanup();
    show();
    answer.reject(Object.assign(new Error('x'), { status: 400, body: { message: 'Bakiye yetersiz.' } }));
    expect(await screen.findByText(/Avans hareketi \(.+\): Bakiye yetersiz\./)).toBeInTheDocument();
    expect(screen.queryByText(UNCERTAIN)).toBeNull();
    fireEvent.click(add());
    expect(screen.queryByText(/Avans hareketi \(.+\): Bakiye yetersiz\./)).toBeNull();
  });

  it('gönderim bilgisi tarayıcıda saklanamazsa yanıt beklenirken de uyarılır; anahtar aynı sayfada korunur', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('kota'); });
    const answer = deferred();
    hold = answer.promise;
    await openForm();
    set(/Tutar/, '5000');
    save();
    expect(await screen.findByText(/tarayıcıda saklanamadı/)).toBeInTheDocument();
    answer.reject(lost());
    await screen.findByText(UNCERTAIN);
    hold = null;
    save();
    await screen.findByText(/ikinci hareket oluşmadı/);
    expect(new Set(posts().map((p) => p.key)).size).toBe(1);
  });

  it('belirsiz kaydın tekrarı reddedilirse neden gösterilir ama ilk gönderim belirsiz kalır', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = lost();
    await openForm();
    set(/Tutar/, '5000');
    save();
    await screen.findByText(UNCERTAIN);
    fail = Object.assign(new Error('Oturum'), { status: 403, body: { message: 'Bu işlem için yetkiniz yok.' } });
    save();
    expect(await screen.findByText(/Bu işlem için yetkiniz yok\./)).toBeInTheDocument();
    expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
  });

  it('belirsiz yazım hesabı açtıysa form baştan kurulur ama uyarı ve anahtar korunur', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = lost();
    const { setAccount } = await openForm({ exists: false }, 'USD');
    set('Para birimi', 'TRY');
    set(/Tutar/, '5000');
    save();
    await screen.findByText(UNCERTAIN);
    setAccount(TRY_ACCOUNT);
    expect(screen.queryByLabelText('Para birimi')).toBeNull();
    expect(screen.getByLabelText('Tutar (TRY)')).toHaveValue('');
    expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
    fail = null;
    set('Tutar (TRY)', '5000');
    save();
    await screen.findByText(/tekrarıdır; ikinci hareket oluşmadı/);
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it('kesin ret ve hiç gönderilmemiş istek belirsiz sayılmaz; belgeli atama belirsizlik uyarısını silmez', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    fail = Object.assign(new Error('Bakiye yetersiz'), { status: 400, body: { message: 'Bakiye yetersiz' } });
    await openForm();
    set(/Tutar/, '10');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Bakiye yetersiz');
    expect(screen.queryByText(UNCERTAIN)).toBeNull();
    vi.stubGlobal('crypto', {});
    set(/Tutar/, '11');
    save();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Hareket kaydedilemedi.'));
    vi.unstubAllGlobals();
    expect(posts()).toHaveLength(1);
    expect(screen.queryByText(UNCERTAIN)).toBeNull();

    fail = lost();
    save();
    await screen.findByText(UNCERTAIN);
    fail = null;
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç' }));
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili belirle' }));
    set('Hareketin müvekkili', 'a');
    set('Gerekçe', 'Dekont');
    set('Dayanak evrak', 'SENT-9');
    await effect();
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    await screen.findByText(/Onaylanana kadar müvekkil kaydı değişmez/);
    expect(screen.getByText(UNCERTAIN)).toBeInTheDocument();
  });

  it('gerçekleşen masraf yalnız hesap rolü ADMIN olana sunulur', async () => {
    const kinds = () => within(screen.getByLabelText('Hareket türü')).getAllByRole('option').map((o) => o.textContent);
    await openForm();
    expect(kinds()).toEqual(['Avans', 'Borç', 'Gerçekleşen masraf']);
    cleanup();
    data = { ...OWNERSHIP, canPostActualExpense: false };
    await openForm();
    expect(kinds()).toEqual(['Avans', 'Borç']);
  });

  it('gerçekleşen masraf anahtarı gövdede taşır; tek müvekkilli dosyada seçim sorulmaz ve bildirim uyarısı görünür', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    await openForm();
    set('Hareket türü', 'expense-actual');
    expect(screen.queryByLabelText('Hareketin müvekkili')).not.toBeInTheDocument();
    expect(screen.getByText(/kendiliğinden gönderilmez, dosyanın sorumlu avukatı onaylayarak gönderir/)).toBeInTheDocument();
    for (const [bad, message] of [['', 'Tutar girin'], ['0', 'sıfırdan büyük'], ['1.250,50', 'Binlik ayraç kullanmadan'], ['-5', 'Geçerli bir tutar'], ['1,234', 'Binlik ayraç kullanmadan']]) {
      set(/Tutar/, bad);
      save();
      expect(await screen.findByRole('alert')).toHaveTextContent(message);
    }
    expect(posts()).toEqual([]);
    set(/Tutar/, '25');
    save();
    await waitFor(() => expect(posts()).toEqual([{ path: '/cases/case-1/balance/expense-actual', key: undefined, body: { amount: 25, currency: 'TRY', postingKey: expect.stringMatching(/.{16,}/) } }]));
  });

  it('S12: ortak dosyada bildirimin gönderilmeyeceği önceden yazılır; sonuç neden hazırlanmadığını / gönderilmediğini söyler', async () => {
    const write = async (notification: unknown) => {
      hold = Promise.resolve({ ledgerId: 'yeni', notification });
      await openForm();
      set('Hareket türü', 'expense-actual');
      expect(screen.getByText(/kendiliğinden gönderilmez/)).toBeInTheDocument();
      expect(screen.queryByText(/gönderebilir/)).not.toBeInTheDocument();
      set('Hareketin müvekkili', 'a');
      set(/Tutar/, '25');
      save();
      const text = (await screen.findByText(/^Hareket kaydedildi\./)).textContent;
      cleanup();
      return text;
    };
    expect(await write({ outcome: 'PREPARED_NOT_SENT' })).toBe('Hareket kaydedildi. Müvekkile bildirim hazırlandı, gönderilmedi: mali ileti avukat onayı olmadan çıkmaz. Sorumlu avukat, o müvekkilin muhasebe sayfasındaki Bekleyen Müvekkil İletileri bölümünden önizleyip gönderebilir.');
    expect(await write({ outcome: 'NOT_PREPARED', reason: 'CLIENT_INACTIVE' })).toBe('Hareket kaydedildi. Müvekkil pasif olduğu için bildirim hazırlanmadı.');
    expect(await write({ outcome: 'NOT_PREPARED', reason: 'RECIPIENT_MISSING' })).toBe('Hareket kaydedildi. Müvekkilin e-posta adresi olmadığı için bildirim hazırlanmadı.');
  });

  it('Eski 20: sahibi belirsiz net eksik "incelemede" diye ayrı yazılır; yoksa hiçbir şey yazılmaz', async () => {
    data = { ...OWNERSHIP, unownedShortfall: '100.00' };
    show();
    expect(await screen.findByText(/^Sahibi belirsiz, incelemede:/)).toHaveTextContent(/100,00.*her müvekkilin kullanılabilir avansından ayrılır/);
    cleanup();
    data = OWNERSHIP;
    show();
    await screen.findByRole('button', { name: 'Müvekkili belirle' });
    expect(screen.queryByText(/incelemede/)).not.toBeInTheDocument();
  });

  it('soru 64 (A): eksik fark yazılır; etki görülüp müvekkil, neden ve evrak seçilmeden talep gitmez; talep tutarı metin olarak gönderilir', async () => {
    data = { ...OWNERSHIP, balanceDifference: '-300.00' };
    show();
    expect(await screen.findByText(/toplamından .*300,00.* düşük; farkın nedeni kayıtlı değil/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Farkı belgeyle düzelt' }));
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Müvekkil, gerekçe ve dayanak evrak zorunludur');
    set('Farkın müvekkili', 'a');
    await effect();
    set(/Düzeltilecek tutar/, '120,50');
    set('Farkın nedeni', 'Sentetik neden');
    set('Dayanak evrak', 'SENT-9');
    expect(posts()).toEqual([]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Onaya gönder' })).not.toBeDisabled());
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent(/Onay talebi oluşturuldu.*Onaylanana kadar hiçbir kayıt değişmez/);
    expect(posts()).toEqual([expect.objectContaining({ path: '/cases/case-1/balance/difference', body: { clientId: 'a', amount: '120.50', reason: 'Sentetik neden', documentRef: 'SENT-9' } })]);
    expect(request.mock.calls.map(([path]) => path)).toContain('/cases/case-1/balance/difference/preview?clientId=a&amount=120.50');
  });

  it('S33 (A): eksik, belge ve gerekçeyle büro zararı talebine gider; müvekkil seçilmez', async () => {
    data = { ...OWNERSHIP, balanceDifference: '-300.00' };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Büro zararı olarak yaz' }));
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Gerekçe ve dayanak evrak zorunludur');
    expect(screen.getByText(/hiçbir müvekkile hareket ya da ekstre satırı yazılmaz/)).toBeInTheDocument();
    set(/Büronun üstlendiği tutar/, '277,43');
    set('Eksiği neden büro üstleniyor', 'Sentetik neden');
    set('Dayanak evrak', 'SENT-9');
    expect(posts()).toEqual([]);
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent(/Onaylanana kadar hiçbir kayıt değişmez/);
    expect(posts()).toEqual([expect.objectContaining({ path: '/cases/case-1/balance/office-loss', body: { amount: '277.43', reason: 'Sentetik neden', documentRef: 'SENT-9' } })]);
  });

  it('S33 (A): yazılmış büro zararı ve bekleyen talep, fark kapansa da görünür; fazla bakiyede düğme yoktur', async () => {
    data = { ...OWNERSHIP, officeLossPending: 1, officeLosses: [{ id: 'z', amount: '277.43', currency: 'TRY', reason: 'Sentetik neden', documentRef: 'Sentetik tutanak', createdAt: '2026-12-31T10:00:00.000Z' }] };
    show();
    expect(await screen.findByRole('group', { name: 'Büro zararı kayıtları' })).toHaveTextContent(/bekleyen büro zararı talebi: 1.*277,43.*Sentetik neden.*Sentetik tutanak/);
    cleanup();
    data = { ...OWNERSHIP, balanceDifference: '250.00' };
    show();
    await screen.findByText(/250,00.* yüksek/);
    expect(screen.queryByRole('button', { name: 'Büro zararı olarak yaz' })).toBeNull();
  });

  it('soru 64 (A): fazla fark hiçbir müvekkile yazdırılmaz; fark yoksa hiçbir şey yazmaz', async () => {
    data = { ...OWNERSHIP, balanceDifference: '250.00' };
    show();
    expect(await screen.findByText(/250,00.* yüksek; kaynağı bilinmeyen tutar hiçbir müvekkilin avansına yazılmaz/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Farkı belgeyle düzelt' })).toBeNull();
    cleanup();
    data = OWNERSHIP;
    show();
    await screen.findByRole('button', { name: 'Hareket Ekle' });
    expect(screen.queryByText(/kayıtlı hareketlerin toplamından/)).toBeNull();
  });

  it('S7: avans mahsubu satırda ve müvekkil bazında "incelemede" yazılır', async () => {
    const [first, ...rest] = OWNERSHIP.clients;
    data = { ...OWNERSHIP, clients: [{ ...first, offsetInReview: '300.00' }, ...rest], rows: OWNERSHIP.rows.map((row, index) => (index === 0 ? { ...row, offsetInReview: true } : row)) };
    show();
    expect(await screen.findByText(/avans mahsubu incelemede:/)).toHaveTextContent(new RegExp(`${first.name}.*300,00.*kullanılabilir avansa eklenmez`));
    expect(screen.getAllByText('Avans mahsubu (incelemede)')).toHaveLength(1);
  });

  it('soru 12 (A): mahsup "borç kapattı" / "serbest avans" diye ayrılır; toplam, ad beyanı ve gerekirse ikinci evrak istenir', async () => {
    const target = OWNERSHIP.rows.find((r) => r.clientId === 'a')!;
    data = { ...OWNERSHIP, rows: [{ ...target, amount: '500.00', assignable: false, offsetInReview: true, splittable: true }] };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Mahsubu ayır' }));
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    set(/^Borç kapattı/, '300');
    set(/^Serbest avans/, '199,99');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(/toplamı mahsup tutarına .*500,00.* eşit olmalıdır/);
    set(/^Serbest avans/, '200');
    await effect();
    set('Gerekçe', 'Sentetik ayrım');
    set('Dayanak evrak', 'SENT-9');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('adının yazıp yazmadığını seçin');
    fireEvent.click(screen.getByLabelText('Yazmıyor'));
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('farklı bir ikinci evrak seçin');
    set('İkinci (destekleyici) evrak', 'SENT-10');
    expect(posts()).toEqual([]);
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('Onaylanana kadar kullanılabilir avans değişmez');
    expect(posts()).toEqual([expect.objectContaining({ path: `/cases/case-1/balance/ledger/${target.id}/offset-split`, body: {
      closedAmount: '300.00', freeAmount: '200.00', reason: 'Sentetik ayrım', documentRef: 'SENT-9', clientNamedInDocument: false, supportingDocumentRef: 'SENT-10',
    } })]);
  });

  it('soru 12 (A): ayrılmış mahsup iki tutarıyla yazar; ayıramayan kişiye düğme sunulmaz', async () => {
    const target = OWNERSHIP.rows.find((r) => r.clientId === 'a')!;
    const offsetSplit = { closedAmount: '300.00', freeAmount: '200.00', reason: 'Sentetik ayrım', documentRef: 'Dekont', supportingDocumentRef: null, createdAt: target.createdAt, voided: true };
    data = { ...OWNERSHIP, rows: [{ ...target, offsetSplit }] };
    show();
    expect(await screen.findByText('Avans mahsubu (ayrıldı)')).toBeInTheDocument();
    expect(screen.getByText(/Borç kapattı .*300,00.* Serbest avans .*200,00/)).toHaveTextContent('serbest kısım kullanılamaz');
    expect(screen.queryByRole('button', { name: 'Mahsubu ayır' })).toBeNull();
  });

  it('S9 (22): kaynağı doğrulanamayan satırda atama düğmesi yoktur, nedeni yazılır', async () => {
    data = { ...OWNERSHIP, rows: [{ ...row('bozuk', 'UNDETERMINED', null), assignable: false, assignRefusal: 'Bu hareketin kaynağı doğrulanamadı; elle atanamaz.' }] };
    show();
    expect(await screen.findByText('Bu hareketin kaynağı doğrulanamadı; elle atanamaz.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Müvekkili belirle' })).toBeNull();
  });

  describe('S41 / K-8: müvekkilin sayfasında liste o müvekkile daralır', () => {
    const own = { ...row('kendi', 'RECORDED', 'b', [documented]), assignable: false };
    const NARROW = { ...OWNERSHIP, narrowed: true, clients: [{ id: 'b', name: 'Müvekkil B', linked: true, availableAdvance: '200.00' }], rows: [own] };
    const gets = () => request.mock.calls.filter(([, options]) => options?.method !== 'POST').map(([path]) => path);
    const showFor = (narrow: unknown) => {
      request.mockImplementation(async (path: string, options?: RequestInit) => (options?.method === 'POST' ? { ledgerId: 'yeni' } : path.includes('clientId=') ? narrow : OWNERSHIP) as never);
      render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AdvanceMovementsSection caseId="case-1" clientId="b" caseCurrency="TRY" account={TRY_ACCOUNT} /></QueryClientProvider>);
    };
    const toggle = (name: string) => screen.findByRole('button', { name });

    it('yalnız seçilen müvekkil istenir; yetkili kişi bütün hareketleri kendisi açar ve geri döner', async () => {
      showFor(NARROW);
      expect(await screen.findByText('satır kendi')).toBeInTheDocument();
      expect(gets()).toEqual(['/cases/case-1/balance/ownership?clientId=b']);
      expect(screen.queryByText(/Müvekkil A/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Müvekkili düzelt' })).toBeNull();
      fireEvent.click(await toggle('Dosyanın bütün hareketlerini göster'));
      expect(await screen.findByRole('button', { name: 'Müvekkili belirle' })).toBeInTheDocument();
      expect(gets()).toContain('/cases/case-1/balance/ownership');
      fireEvent.click(await toggle('Yalnız bu müvekkilin hareketlerini göster'));
      await waitFor(() => expect(screen.queryByText('satır belirsiz')).toBeNull());
    });

    it('hareket ekleme formu sayfanın müvekkiliyle açılır, öteki müvekkil seçeneklerde yoktur', async () => {
      showFor(NARROW);
      fireEvent.click(await toggle('Hareket Ekle'));
      expect(within(screen.getByLabelText('Hareketin müvekkili')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Müvekkil seçin', 'Müvekkil B']);
      set(/Tutar/, '10');
      save();
      await waitFor(() => expect(posts().map(({ body }) => body.clientId)).toEqual(['b']));
    });

    it('yetkisi olmayan kişiye ve tek müvekkilli dosyada bütün hareketler düğmesi sunulmaz', async () => {
      showFor({ ...NARROW, canWrite: false });
      expect(await screen.findByText('satır kendi')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /hareketlerini göster/ })).toBeNull();
      cleanup();
      showFor({ ...OWNERSHIP, selectionRequired: false, clients: [OWNERSHIP.clients[1]], rows: [row('tek', 'RECORDED', 'b')] });
      expect(await screen.findByText('satır tek')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /hareketlerini göster/ })).toBeNull();
    });
  });

  it('belgeli atama: gerekçe ve belge zorunlu; ilk atama önceki kaydı göstermez, düzeltme gösterir; tutar gönderilmez', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    set('Hareketin müvekkili', 'a');
    await effect();
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('gerekçe ve dayanak evrak zorunludur');
    expect(posts()).toEqual([]);
    set('Gerekçe', 'Dekont açıklaması');
    set('Dayanak evrak', 'SENT-9');
    await effect();
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    await waitFor(() => expect(posts()).toEqual([{ path: '/cases/case-1/balance/ledger/belirsiz/owner', key: undefined, body: { clientId: 'a', reason: 'Dekont açıklaması', documentRef: 'SENT-9' } }]));
    await waitFor(() => expect(screen.queryByLabelText('Gerekçe')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili düzelt' }));
    set('Hareketin müvekkili', 'a');
    set('Gerekçe', 'Düzeltme');
    set('Dayanak evrak', 'SENT-10');
    await effect();
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    await waitFor(() => expect(posts()[1]?.body).toEqual({ clientId: 'a', reason: 'Düzeltme', documentRef: 'SENT-10', supersedesId: 'kayit-1' }));
  });

  it('R06b S9: ayrılmış müvekkil yalnız belgeli düzeltmede, "ayrılmış" yazısıyla seçilir; tarih istenir', async () => {
    await openForm();
    const options = () => within(screen.getByLabelText('Hareketin müvekkili')).getAllByRole('option').map((o) => o.textContent);
    expect(options()).toEqual(['Müvekkil seçin', 'Müvekkil A', 'Müvekkil B']);
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç' }));
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili düzelt' }));
    expect(options()).toEqual(['Müvekkil seçin', 'Müvekkil A', 'Müvekkil B', 'Müvekkil C (ayrılmış)']);
    set('Hareketin müvekkili', 'eski');
    expect(screen.getByRole('note')).toHaveTextContent('tarihi yazın');
  });

  it('R06b A2: talepten önce iki müvekkilin önce / sonra avansı ve açık görünür; etki okunamazsa talep gönderilmez', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili düzelt' }));
    set('Hareketin müvekkili', 'a');
    await effect();
    const text = screen.getByRole('group', { name: 'Avans etkisi' }).textContent;
    expect(text).toMatch(/Müvekkil B: .*100,00.*→.*50,00.*Açık tutar .*50,00.*yeni gider yazılamaz/);
    expect(text).toMatch(/Müvekkil A: .*0,00.*→.*150,00/);
    cleanup();
    previewFails = Object.assign(new Error('x'), { status: 409, body: { message: 'Hesaplanamadı.' } });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    set('Hareketin müvekkili', 'a');
    set('Gerekçe', 'g');
    set('Dayanak evrak', 'b');
    await screen.findByText(/Hesaplanamadı\./);
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    expect(await screen.findByText(/etkisi görülmeden talep gönderilemez/)).toBeInTheDocument();
    expect(posts()).toEqual([]);
  });

  it('belirleme öteki müvekkilleri de etkiliyorsa sunucunun tutarsız notu gösterilir; etkilemiyorsa uydurulmaz', async () => {
    for (const note of [OTHERS, undefined]) {
      othersNote = note;
      show();
      fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
      set('Hareketin müvekkili', 'a');
      await effect();
      if (note) expect(within(screen.getByRole('group', { name: 'Avans etkisi' })).getByRole('note')).toHaveTextContent(note);
      else expect(screen.queryByText(OTHERS)).toBeNull();
      cleanup();
    }
  });

  it('müvekkil belirleme formu tablonun değil görünen alanın enindedir: dar ekranda yatay kaydırma istemez', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    const pinned = screen.getByRole('form', { name: 'Hareketin müvekkilini belirle' }).parentElement!;
    expect(pinned).toHaveClass('sticky', 'left-2.5', 'w-[calc(100cqw-1.25rem)]');
    expect(pinned.closest('.overflow-auto')).toHaveClass('[container-type:inline-size]');
  });

  it('R06b S13: evrak yalnız dosyanın kayıtlı evrakından seçilir; onay bekleyen talep yazar; dosyada evrak yoksa nedeni görünür', async () => {
    data = { ...OWNERSHIP, rows: [{ ...OWNERSHIP.rows[0], pendingApproval: true }] };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    expect(screen.getByText(/talebi onay bekliyor/)).toBeInTheDocument();
    expect(within(screen.getByLabelText('Dayanak evrak')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Evrak seçin', 'Evrak b', 'Evrak SENT-9', 'Evrak SENT-10']);
    cleanup();
    data = { ...OWNERSHIP, documents: [] };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    expect(screen.getByText(/kayıtlı evrak yok/)).toHaveTextContent(/Dekontlar bölümünden/);
  });

  it('8-A: yüklenmiş dekont yalnız ilgili müvekkil seçiliyken dayanak olarak sunulur; müvekkil değişince seçim düşer', async () => {
    const dekont = (id: string, clientId: string) => ({ id, title: `Dekont ${id}`, createdAt: '2026-12-27T10:00:00.000Z', clientId });
    data = { ...OWNERSHIP, documents: [...OWNERSHIP.documents.slice(0, 1), dekont('da', 'a'), dekont('db', 'b')], rows: [OWNERSHIP.rows[0]] };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    const options = () => within(screen.getByLabelText('Dayanak evrak')).getAllByRole('option').map((o) => o.textContent);
    expect(options()).toEqual(['Evrak seçin', 'Evrak b']);
    set('Hareketin müvekkili', 'a');
    expect(options()).toEqual(['Evrak seçin', 'Evrak b', 'Dekont da']);
    set('Dayanak evrak', 'da');
    set('Hareketin müvekkili', 'b');
    expect(options()).toEqual(['Evrak seçin', 'Evrak b', 'Dekont db']);
    expect(screen.getByLabelText('Dayanak evrak')).toHaveValue('');
  });

  it('R06b S13: alacaklısı yazılmamış eski mahsup ayrıca incelendiği işaretlenmeden gönderilmez', async () => {
    data = { ...OWNERSHIP, rows: [{ ...OWNERSHIP.rows[0], unattributedOffset: true }] };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    set('Hareketin müvekkili', 'a');
    set('Gerekçe', 'g');
    set('Dayanak evrak', 'b');
    await effect();
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ayrıca inceleyip işaretleyin');
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Onaya gönder' }));
    await waitFor(() => expect(posts()[0]?.body).toEqual({ clientId: 'a', reason: 'g', documentRef: 'b', offsetReviewed: true }));
  });

  it('kayıttan türeyen ve kaynağı doğrulanamayan satırda atama düğmesi yoktur; belirsizlik ve belge izi görünür', async () => {
    show();
    const cells = async (text: string) => (await screen.findByText(text)).closest('tr') as HTMLElement;
    expect(within(await cells('satır turetilen')).queryByRole('button')).toBeNull();
    expect(within(await cells('satır kayip')).queryByRole('button')).toBeNull();
    expect(await cells('satır kayip')).toHaveTextContent('Kaynağı doğrulanamadı');
    expect(await cells('satır belirsiz')).toHaveTextContent('Müvekkili belirsiz');
    expect(await cells('satır kayitli')).toHaveTextContent('Belge: SENT-1 · Sentetik gerekçe');
  });

  it('yazma yetkisi olmayan kullanıcı hareketleri görür; ekleme, belirleme ve düzeltme girişi sunulmaz, nedeni yazar', async () => {
    data = { ...OWNERSHIP, canWrite: false };
    show();
    expect(await screen.findByText('satır belirsiz')).toBeInTheDocument();
    for (const name of ['Hareket Ekle', 'Müvekkili belirle', 'Müvekkili düzelt']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('note')).toHaveTextContent('ortak ya da yönetici yetkisi');
    cleanup();
    data = OWNERSHIP;
    show();
    expect(await screen.findByRole('button', { name: 'Müvekkili belirle' })).toBeInTheDocument();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('okunamayan liste boş sayılmaz', async () => {
    request.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403, body: { message: 'Masrafları görme yetkiniz yok.' } }));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Masrafları görme yetkiniz yok.');
    expect(screen.queryByText('Avans hareketi yok.')).not.toBeInTheDocument();
    // Yazma yetkisi sunucudan okunmadan giriş gösterilmez (önceden düğme pasif duruyordu).
    expect(screen.queryByRole('button', { name: 'Hareket Ekle' })).toBeNull();
  });
});
