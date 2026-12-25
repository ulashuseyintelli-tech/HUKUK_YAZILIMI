import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { apiClient } from '@/lib/api/client';
import { AdvanceMovementsSection } from '../AdvanceMovementsSection';

/** FINAL R04 K2-A — çok müvekkilli dosyada seçim zorunlu, anahtar içeriğe bağlı, belgeli atama tek hareketle sınırlı. */
const row = (id: string, state: string, clientId: string | null, history: unknown[] = []) => ({
  id, type: 'CREDIT', entryKind: null, amount: '150', currency: 'TRY', description: `satır ${id}`, createdAt: '2026-10-10T10:00:00.000Z',
  state, clientId, assignable: state === 'UNDETERMINED' || state === 'RECORDED', history,
});
const documented = { id: 'kayit-1', clientId: 'b', basis: 'DOCUMENTED', version: 1, reason: 'Sentetik gerekçe', documentRef: 'SENT-1', createdAt: '2026-11-01T10:00:00.000Z' };
const OWNERSHIP = {
  caseId: 'case-1', selectionRequired: true, canWrite: true,
  clients: [{ id: 'a', name: 'Müvekkil A', linked: true }, { id: 'b', name: 'Müvekkil B', linked: true }, { id: 'eski', name: 'Ayrılmış', linked: false }],
  rows: [row('belirsiz', 'UNDETERMINED', null), row('kayitli', 'RECORDED', 'b', [documented]), row('turetilen', 'DERIVED', 'a'), row('kayip', 'SOURCE_UNVERIFIED', null)],
};
let request: MockInstance;
let data: unknown;
let fail: unknown;
const posts = () => request.mock.calls.filter(([, options]) => options?.method === 'POST')
  .map(([path, options]) => ({ path, key: options.headers?.['Idempotency-Key'], body: JSON.parse(options.body) }));

beforeEach(() => {
  data = OWNERSHIP;
  fail = null;
  request = vi.spyOn(apiClient, 'request').mockImplementation(async (_path: string, options?: RequestInit) => {
    if (options?.method !== 'POST') return data as never;
    if (fail) throw fail;
    return { ledgerId: 'yeni' } as never;
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
type Account = Parameters<typeof AdvanceMovementsSection>[0]['account'];
const TRY_ACCOUNT: Account = { exists: true, balance: '1000', currency: 'TRY' };
const show = (account: Account = TRY_ACCOUNT, caseCurrency = 'TRY') => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AdvanceMovementsSection caseId="case-1" caseCurrency={caseCurrency} account={account} /></QueryClientProvider>,
);
const openForm = async (account?: Account, caseCurrency?: string) => {
  show(account, caseCurrency);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Hareket Ekle' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Hareket Ekle' }));
};
const set = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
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
    expect(await screen.findByRole('status')).toHaveTextContent('Hareket kaydedildi.');
    expect(posts()).toEqual([{ path: '/cases/case-1/balance/credit', key: expect.stringMatching(/.{16,}/), body: { amount: 1250.5, currency: 'TRY', clientId: 'b', source: 'manual' } }]);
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

  it('gerçekleşen masraf anahtarı gövdede taşır; tek müvekkilli dosyada seçim sorulmaz ve bildirim uyarısı görünür', async () => {
    data = { ...OWNERSHIP, selectionRequired: false };
    await openForm();
    set('Hareket türü', 'expense-actual');
    expect(screen.queryByLabelText('Hareketin müvekkili')).not.toBeInTheDocument();
    expect(screen.getByText(/bildirim e-postası gönderebilir/)).toBeInTheDocument();
    for (const bad of ['', '0', '1.250,50', '-5', '1,234']) {
      set(/Tutar/, bad);
      save();
      expect(await screen.findByRole('alert')).toHaveTextContent('Geçerli bir tutar');
    }
    expect(posts()).toEqual([]);
    set(/Tutar/, '25');
    save();
    await waitFor(() => expect(posts()).toEqual([{ path: '/cases/case-1/balance/expense-actual', key: undefined, body: { amount: 25, currency: 'TRY', postingKey: expect.stringMatching(/.{16,}/) } }]));
  });

  it('belgeli atama: gerekçe ve belge zorunlu; ilk atama önceki kaydı göstermez, düzeltme gösterir; tutar gönderilmez', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Müvekkili belirle' }));
    set('Hareketin müvekkili', 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili kaydet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('gerekçe ve belge başvurusu zorunludur');
    expect(posts()).toEqual([]);
    set('Gerekçe', 'Dekont açıklaması');
    set('Belge başvurusu', 'SENT-9');
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili kaydet' }));
    await waitFor(() => expect(posts()).toEqual([{ path: '/cases/case-1/balance/ledger/belirsiz/owner', key: undefined, body: { clientId: 'a', reason: 'Dekont açıklaması', documentRef: 'SENT-9' } }]));
    await waitFor(() => expect(screen.queryByLabelText('Gerekçe')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili düzelt' }));
    set('Hareketin müvekkili', 'a');
    set('Gerekçe', 'Düzeltme');
    set('Belge başvurusu', 'SENT-10');
    fireEvent.click(screen.getByRole('button', { name: 'Müvekkili kaydet' }));
    await waitFor(() => expect(posts()[1]?.body).toEqual({ clientId: 'a', reason: 'Düzeltme', documentRef: 'SENT-10', supersedesId: 'kayit-1' }));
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
