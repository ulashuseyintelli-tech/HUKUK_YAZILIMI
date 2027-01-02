import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { apiClient } from '@/lib/api/client';
import { AffectedStatements } from '../AffectedStatements';

/** FINAL R04 K3-A — liste hiçbir şeyi değiştirmez; yenileme tek tek, onayla ve mevcut uçlarla. */
const item = (id: string, kind: string, extra = {}) => ({
  id, kind, caseId: kind === 'CASE' ? 'case-1' : null, caseNumber: kind === 'CASE' ? 'SENT/1' : null, clientId: 'c1', clientName: `Müvekkil ${id}`,
  periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-10-31T20:59:59.999Z', createdAt: '2026-11-01T00:00:00.000Z', reasons: ['CASE_TOTAL_INTEREST'], ...extra,
});
let request: MockInstance;
let list: { items: unknown[]; incomplete: boolean };
let answer: () => unknown;
const posts = () => request.mock.calls.filter(([, options]) => options?.method === 'POST').map(([path, options]) => [path, options.body && JSON.parse(options.body)]);

beforeEach(() => {
  list = { items: [item('dosya', 'CASE', { reasons: ['CASE_TOTAL_INTEREST', 'OTHER_CLIENT_MOVEMENTS'] }), item('genel', 'CLIENT'), item('set', 'CURRENCY_SET')], incomplete: false };
  answer = () => ({ id: 'yeni' });
  request = vi.spyOn(apiClient, 'request').mockImplementation(async (_path: string, options?: RequestInit) => (options?.method === 'POST' ? answer() : list) as never);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AffectedStatements /></QueryClientProvider>,
);
const rowOf = async (id: string) => (await screen.findByText(`Müvekkil ${id}`)).closest('tr') as HTMLElement;
const renew = async (id: string) => {
  fireEvent.click(within(await rowOf(id)).getByRole('button', { name: 'Yenile' }));
  fireEvent.click(within(await rowOf(id)).getByRole('button', { name: 'Yenilemeyi onayla' }));
};

describe('Yenilenmesi gerekebilecek ekstreler', () => {
  it('nedenleriyle listeler; açılış ve onaysız tıklama istek üretmez; toplu işlem düğmesi yoktur', async () => {
    show();
    expect(await rowOf('dosya')).toHaveTextContent('toplam faizini');
    expect(await rowOf('dosya')).toHaveTextContent('başka müvekkilin hareketini');
    expect(screen.queryByRole('button', { name: /tüm|toplu|gönder/i })).toBeNull();
    fireEvent.click(within(await rowOf('genel')).getByRole('button', { name: 'Yenile' }));
    fireEvent.click(within(await rowOf('genel')).getByRole('button', { name: 'Vazgeç' }));
    expect(posts()).toEqual([]);
  });

  it('tahsilat ayrımı doğrulanamayan ekstrenin nedeni sade Türkçe yazar', async () => {
    list.items = [item('ayrim', 'CLIENT', { reasons: ['COLLECTION_SPLIT_UNVERIFIED'] })];
    show();
    expect(await rowOf('ayrim')).toHaveTextContent('Bir tahsilatın anapara ve faiz ayrımı doğrulanamadı');
    expect(await rowOf('ayrim')).not.toHaveTextContent(/COLLECTION|_/);
  });

  it('pasif müvekkilin seti listede kalır; çalışmayan düğme yerine neden yazar', async () => {
    list.items = [item('pasif', 'CURRENCY_SET', { clientInactive: true }), item('etkin', 'CURRENCY_SET')];
    show();
    const row = within(await rowOf('pasif'));
    expect(row.getByText(/Müvekkil pasif; etkinleştirilmeden yenilenemez\. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor\./)).toBeTruthy();
    expect(row.queryByRole('button')).toBeNull();
    expect(within(await rowOf('etkin')).getByRole('button', { name: 'Yenile' })).toBeEnabled();
  });

  it('onaylanan tek ekstre mevcut yenileme ucuna aynı dönemle gider; para birimi seti kendi ucuna', async () => {
    show();
    await renew('dosya');
    expect(await screen.findByRole('status')).toHaveTextContent('Ekstre yenilendi. Gönderim yapılmadı.');
    await renew('set');
    await waitFor(() => expect(posts()).toEqual([
      ['/client-statements/dosya/supersede', { periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-10-31T20:59:59.999Z' }],
      ['/client-statement-sets/set/supersede', undefined],
    ]));
  });

  it('sahibi belirsizse sunucunun gerekçesi görünür, başarı yazılmaz', async () => {
    answer = () => { throw Object.assign(new Error('x'), { status: 409, body: { message: 'Hareketin müvekkili belirlenemiyor.' } }); };
    show();
    await renew('dosya');
    expect(await screen.findByRole('alert')).toHaveTextContent('Hareketin müvekkili belirlenemiyor.');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('yenilenemeyen para birimi setinde sunucunun nedeni ve çıkışı görünür; set ekranına giden bağlantı satırda durur', async () => {
    const reason = 'Bu dönemde bu müvekkile ait hareket ya da devir yok; seti geçersiz kılın.';
    answer = () => { throw Object.assign(new Error('x'), { status: 400, body: { code: 'E2_EMPTY_PERIOD', message: reason } }); };
    show();
    await renew('set');
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(within(await rowOf('set')).getByRole('link')).toHaveAttribute('href', '/clients/c1/accounting');
  });

  it.each([
    ['E2_DELIVERY_BOUND_SET', 409, /gönderimi daha önce denenmiş.*yenilenemez.*geçersiz kılınamaz/],
    ['E2_SET_NOT_ACTIVE', 409, /başka bir işlem/],
    ['E2_CONCURRENT_SET_CHANGE', 409, /başka bir işlem/],
    ['E2_SOURCE_PARENT_NOT_PROVEN', 403, /dosya.*bağı/],
    ['E2_COMPLETE_CLIENT_SCOPE_REQUIRED', 403, /bütün dosyalarını görme yetki/],
    ['E2_BILINMEYEN_KOD', 409, /^Ekstre yenilenemedi\.$/],
  ])('ham makine kodu (%s) gösterilmez; Türkçe neden yazar', async (code, status, text) => {
    answer = () => { throw Object.assign(new Error(code), { status, body: { message: code, error: 'Conflict', statusCode: status } }); };
    show();
    await renew('set');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert.textContent).not.toMatch(/[A-Z0-9]+_[A-Z0-9_]+/);
  });

  it('sunucu hiç yanıt vermezse bağlantı nedeni kaybolmaz', async () => {
    answer = () => { throw new TypeError('Failed to fetch'); };
    show();
    await renew('set');
    expect(await screen.findByRole('alert')).toHaveTextContent('Sunucuya ulaşılamadı');
  });

  it('bekleyen aylık teslimi olan set yenilenince yeni sürümün sonraki koşuda gideceği söylenir', async () => {
    answer = () => ({ id: 'yeni', artifactOutcome: 'COMPLETE', deliveries: [{ status: 'FAILED', attempts: 0, nextRetryAt: null, sentAt: null }] });
    show();
    await renew('set');
    expect(await screen.findByRole('status')).toHaveTextContent(/Gönderim yapılmadı.*bekleyen aylık teslim.*yeni sürümü/);
  });

  it('eksik liste ve okuma hatası "sorun yok" diye sunulmaz', async () => {
    list = { items: [], incomplete: true };
    const view = show();
    expect(await screen.findByRole('note')).toHaveTextContent('liste eksik olabilir');
    expect(screen.queryByText('Yenilenmesi gereken ekstre bulunmadı.')).toBeNull();
    view.unmount();
    request.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403, body: { message: 'Forbidden' } }));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('yönetici avukat yetkisi');
  });
});
