import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { api } from '@/lib/api';

/**
 * F07 R03 PR-6 (§3.10) — yanıtı kaybolan ödeme isteğinin işlem anahtarı.
 *
 * KUSUR (bu testler düzeltmeden önce kırmızıdır): anahtar yalnız bileşen belleğindeydi; sayfa yenilenince siliniyor ve aynı ödeme
 * yeni anahtarla ikinci kez yazılabiliyordu. Yanıt kaybı ile sunucu reddi ayrılmıyor, geri okuma yapılmıyordu.
 *
 * Katman: bileşen (vitest + jsdom, gerçek `sessionStorage`). "Sayfa yenileme" = bileşenin sökülüp yeniden kurulması (bellek
 * sıfırlanır, sekme kaydı kalır). `api` bellek içi sentetik sunucu ikamesidir; gerçek ağ yoktur.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
const keys = vi.hoisted(() => ({ issued: 0 }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => `synthetic-key-${++keys.issued}`) }));

type Row = { id: string; amount: number; date: string; method: string; reference?: string };
const lostResponse = () => new TypeError('Failed to fetch');
const rejected = (status: number, body: Record<string, unknown>) => Object.assign(new Error(String(body.message ?? 'ret')), { status, body });

/** `loseNext`: bir sonraki POST'un yanıtı kaybolur; `recordWhenLost` ise sunucu yine de kaydetmiştir. */
function fakeServer(total = 1000) {
  const state = { payments: [] as Row[], loseNext: false, recordWhenLost: true, storageAtPost: [] as string[][] };
  const byKey = new Map<string, Row>();
  const paid = () => state.payments.reduce((sum, row) => sum + row.amount, 0);
  vi.mocked(api.getExpenseRequest).mockImplementation(async (id: string) => ({ id, caseId: 'case-a', currency: 'TRY' }));
  vi.mocked(api.getExpenseThreeView).mockImplementation(async (id: string) => ({
    task: {}, clientRequest: {},
    finance: { id, totalAmount: total, paidAmount: paid(), remainingAmount: total - paid(), payments: state.payments.map((row) => ({ ...row })) },
  }));
  vi.mocked(api.recordExpensePayment).mockImplementation(async (id, command) => {
    state.storageAtPost.push(Object.keys(sessionStorage).map((key) => `${key}=${sessionStorage.getItem(key)}`));
    const lose = state.loseNext; state.loseNext = false;
    const replay = byKey.has(command.idempotencyKey);
    if (!replay && (!lose || state.recordWhenLost)) {
      const row = { id: `pay-${state.payments.length + 1}`, amount: command.amount, date: command.paymentDate, method: command.method, reference: command.reference || undefined };
      state.payments.push(row); byKey.set(command.idempotencyKey, row);
    }
    if (lose) throw lostResponse();
    return { id, caseId: 'case-a', currency: 'TRY', status: paid() >= total ? 'PAID' : 'PARTIAL', idempotentReplay: replay };
  });
  return state;
}

const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' })); await screen.findByLabelText('Masraf ödeme tutarı'); };
const fill = (amount: string, date = '2031-03-09', reference = 'SENTETIK-REF-Q') => {
  fireEvent.change(screen.getByLabelText('Masraf ödeme tutarı'), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: date } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme referansı'), { target: { value: reference } });
};
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
const postedKeys = () => vi.mocked(api.recordExpensePayment).mock.calls.map(([, command]) => command.idempotencyKey);
const storedKeys = () => Object.keys(sessionStorage).filter((key) => key.startsWith('hy.expensePayment.'));
const mount = (expenseId = 'expense') => render(<ExpensePaymentAction expenseId={expenseId} caseId="case-a" status="PENDING" />);

beforeEach(() => {
  sessionStorage.clear(); keys.issued = 0;
  identity.user = { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }; identity.tenant = { id: 'tenant' };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Ödeme ekranı — yanıt kaybı, yenileme ve işlem anahtarı', () => {
  it('yanıt kaybında otomatik ikinci POST yoktur; geri okuma yapılır ve aynı içerik AYNI anahtarla yinelenir', async () => {
    const server = fakeServer(); server.loseNext = true; // sunucu kaydetti, yanıt kayboldu
    mount(); await open(); fill('731.45'); confirm();
    expect((await screen.findByRole('alert')).textContent).toMatch(/sonucu alınamadı/);
    // Geri okuma (salt okuma) yapıldı, POST tekrarlanmadı.
    await screen.findByText(/aynı içerikte yeni bir ödeme kaydı görünüyor/);
    expect(api.recordExpensePayment).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.getExpenseThreeView).mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(storedKeys()).toHaveLength(1);
    // Form korunur; kullanıcı aynı içeriği kendi tıklamasıyla yineler.
    expect((screen.getByLabelText('Masraf ödeme tutarı') as HTMLInputElement).value).toBe('731.45');
    confirm();
    await screen.findByText(/daha önce kaydedilmişti; yeni ödeme kaydı oluşmadı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-1']);
    expect(server.payments).toHaveLength(1);
    expect(storedKeys()).toEqual([]);
  });

  it('sayfa yenilemesinden sonra aynı içerik aynı anahtarı kullanır; açılışta kendiliğinden istek gitmez', async () => {
    const server = fakeServer(); server.loseNext = true; server.recordWhenLost = false; // istek sunucuya ulaşmadı
    const first = mount(); await open(); fill('731.45'); confirm();
    await screen.findByRole('alert');
    await screen.findByText(/uyan yeni bir ödeme kaydı görünmüyor/);
    first.unmount();

    mount(); // yenileme: bellek sıfır, sekme kaydı duruyor
    expect(screen.getByTestId('expense-payment-unresolved').textContent).toMatch(/Sonucu doğrulanmamış bir ödeme denemesi var/);
    await open();
    await screen.findByText(/uyan yeni bir ödeme kaydı görünmüyor/);
    expect(api.recordExpensePayment).toHaveBeenCalledTimes(1);
    fill('731.45'); confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-1']);
    expect(server.payments).toHaveLength(1);
    expect(storedKeys()).toEqual([]);
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
  });

  it('sonucu bilinmeyen deneme varken farklı içerik gönderilmez; deneme bırakılınca yeni içerik YENİ anahtar alır', async () => {
    const server = fakeServer(); server.loseNext = true; server.recordWhenLost = false;
    mount(); await open(); fill('731.45'); confirm();
    await screen.findByRole('alert');
    fill('100.00'); confirm();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/içerik o denemeden farklı/));
    expect(api.recordExpensePayment).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Denemeyi bırak' }));
    expect(storedKeys()).toEqual([]);
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
    confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-2']);
    expect(server.payments.map((row) => row.amount)).toEqual([100]);
  });

  it('kesin ret (4xx) denemeyi kapatır: değişen içerik yeni anahtarla gider, saklı kayıt kalmaz', async () => {
    fakeServer();
    vi.mocked(api.recordExpensePayment).mockRejectedValueOnce(rejected(400, { message: 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 1000.00 TRY' }));
    mount(); await open(); fill('5000.00'); confirm();
    expect((await screen.findByRole('alert')).textContent).toContain('Kalan: 1000.00 TRY');
    expect(storedKeys()).toEqual([]);
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
    fill('900.00'); confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-2']);
  });

  it('5xx yanıtı kesin ret sayılmaz: deneme ve anahtarı korunur', async () => {
    fakeServer();
    vi.mocked(api.recordExpensePayment).mockRejectedValueOnce(rejected(502, { message: 'geçit hatası' }));
    mount(); await open(); fill('731.45'); confirm();
    expect((await screen.findByRole('alert')).textContent).toMatch(/sonucu alınamadı/);
    expect(storedKeys()).toHaveLength(1);
    confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-1']);
  });

  it('talep, kullanıcı ve büro değişince eski deneme taşınmaz; eski kapsamın kaydı yerinde kalır', async () => {
    const server = fakeServer(); server.loseNext = true; server.recordWhenLost = false;
    const first = mount('expense'); await open(); fill('731.45'); confirm();
    await screen.findByRole('alert');
    const original = storedKeys();
    expect(original).toHaveLength(1);
    first.unmount();

    // Başka talep: uyarı yok, aynı içerik YENİ anahtarla gider.
    const other = mount('expense-b');
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
    await open(); fill('731.45'); confirm();
    await screen.findByText(/Ödeme kaydı tamamlandı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-2']);
    expect(storedKeys()).toEqual(original);
    other.unmount();

    // Başka kullanıcı ve başka büro aynı talepte eski denemeyi görmez.
    identity.user = { id: 'other-actor', tenantId: 'tenant', role: 'ADMIN' };
    const otherUser = mount('expense');
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
    otherUser.unmount();
    identity.user = { id: 'actor', tenantId: 'other-tenant', role: 'ADMIN' }; identity.tenant = { id: 'other-tenant' };
    const otherTenant = mount('expense');
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
    otherTenant.unmount();

    // İlk kapsam geri gelince deneme hâlâ oradadır.
    identity.user = { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }; identity.tenant = { id: 'tenant' };
    mount('expense');
    expect(screen.getByTestId('expense-payment-unresolved')).toBeTruthy();
  });

  it('deneme POST\'tan ÖNCE saklanır ve kayıtta ham tutar, tarih, referans ya da erişim bilgisi bulunmaz', async () => {
    const server = fakeServer(); server.loseNext = true; server.recordWhenLost = false;
    sessionStorage.setItem('token', 'sentetik-oturum-belirteci');
    mount(); await open(); fill('731.45', '2031-03-09', 'SENTETIK-REF-Q'); confirm();
    await screen.findByRole('alert');
    // POST çağrıldığı anda kayıt zaten yazılmıştı.
    expect(server.storageAtPost).toHaveLength(1);
    expect(server.storageAtPost[0].filter((entry) => entry.startsWith('hy.expensePayment.'))).toHaveLength(1);
    const [storageKey] = storedKeys();
    const raw = sessionStorage.getItem(storageKey)!;
    const stored = JSON.parse(raw);
    expect(Object.keys(stored).sort()).toEqual(['baselinePaymentIds', 'contentDigest', 'idempotencyKey', 'scopeDigest', 'startedAt', 'v']);
    expect(stored.idempotencyKey).toBe('synthetic-key-1');
    expect(stored.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.scopeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.baselinePaymentIds).toEqual([]);
    for (const forbidden of ['731.45', '731,45', '73145', '2031-03-09', 'SENTETIK-REF-Q', 'BANK_TRANSFER', 'sentetik-oturum-belirteci', 'expense', 'case-a', 'actor', 'tenant']) {
      expect([forbidden, `${storageKey.slice('hy.expensePayment.v1.'.length)}${raw}`.includes(forbidden)]).toEqual([forbidden, false]);
    }
  });

  it('eski davranışla uyum: durum kodu olmayan hata sonrası aynı içerik aynı komutla elle yinelenir', async () => {
    fakeServer();
    vi.mocked(api.recordExpensePayment).mockRejectedValue(new Error('sentetik: sonuç bilinmiyor'));
    mount(); await open(); fill('731.45'); confirm();
    await screen.findByRole('alert');
    confirm();
    await waitFor(() => expect(api.recordExpensePayment).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.recordExpensePayment).mock.calls[0]).toEqual(vi.mocked(api.recordExpensePayment).mock.calls[1]);
  });
});
