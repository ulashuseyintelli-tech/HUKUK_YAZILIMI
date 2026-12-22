import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpensePaymentAction } from '../ExpensePaymentAction';
import { api } from '@/lib/api';
import { classifyExpensePaymentFailure } from '@/lib/expense-payment-attempt';
import { describeExpensePaymentFailure } from '@/lib/api/expense-payment';

/**
 * F07 R03 PR-6 (§3.10) — sonucu bilinmeyen denemenin AYNI anahtarla yinelenmesi reddedilirse.
 *
 * KUSUR (bu testler düzeltmeden önce kırmızıdır): yinelemeye gelen her 4xx "ödeme yazılmadı" sayılıyor, saklı deneme ve anahtarı
 * siliniyordu. 4xx yalnız BU isteğin yazmadığını kanıtlar; aynı anahtarlı İLK isteğin yazıp yazmadığını kanıtlamaz (401 / 403 /
 * 404 / 429 işleyiciden önce, kilit hedefi ve iptal retleri sunucuda tekrar bakışından önce döner). Anahtar silinince aynı
 * içerik YENİ anahtarla gidip ikinci kez yazılabiliyordu.
 *
 * Katman: bileşen (vitest + jsdom, gerçek `sessionStorage`); `api` bellek içi sentetik sunucu ikamesidir, gerçek ağ yoktur.
 */
const identity = vi.hoisted(() => ({ user: { id: 'actor', tenantId: 'tenant', role: 'ADMIN' }, tenant: { id: 'tenant' } }));
const keys = vi.hoisted(() => ({ issued: 0 }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => identity }));
vi.mock('@/lib/api', () => ({ api: { getExpenseRequest: vi.fn(), getExpenseThreeView: vi.fn(), recordExpensePayment: vi.fn() } }));
vi.mock('@/lib/idempotency-key', () => ({ createIdempotencyKey: vi.fn(() => `synthetic-key-${++keys.issued}`) }));

type Row = { id: string; amount: number; date: string; method: string; reference?: string };
type Rejection = { status: number; body: Record<string, unknown> };
const rejected = ({ status, body }: Rejection) => Object.assign(new Error(String(body.message ?? 'ret')), { status, body });

/** `loseNext`: sıradaki POST yazılır ama yanıtı kaybolur. `rejectNext`: sıradaki POST işlenmeden bu yanıtla reddedilir. */
function fakeServer(total = 1000) {
  const state = { payments: [] as Row[], loseNext: false, rejectNext: null as Rejection | null };
  const byKey = new Map<string, Row>();
  const paid = () => state.payments.reduce((sum, row) => sum + row.amount, 0);
  vi.mocked(api.getExpenseRequest).mockImplementation(async (id: string) => ({ id, caseId: 'case-a', currency: 'TRY' }));
  vi.mocked(api.getExpenseThreeView).mockImplementation(async (id: string) => ({
    task: {}, clientRequest: {},
    finance: { id, totalAmount: total, paidAmount: paid(), remainingAmount: total - paid(), payments: state.payments.map((row) => ({ ...row })) },
  }));
  vi.mocked(api.recordExpensePayment).mockImplementation(async (id, command) => {
    const rejection = state.rejectNext; state.rejectNext = null;
    if (rejection) throw rejected(rejection);
    const lose = state.loseNext; state.loseNext = false;
    const replay = byKey.has(command.idempotencyKey);
    if (!replay) {
      const row = { id: `pay-${state.payments.length + 1}`, amount: command.amount, date: command.paymentDate, method: command.method, reference: command.reference || undefined };
      state.payments.push(row); byKey.set(command.idempotencyKey, row);
    }
    if (lose) throw new TypeError('Failed to fetch');
    return { id, caseId: 'case-a', currency: 'TRY', status: paid() >= total ? 'PAID' : 'PARTIAL', idempotentReplay: replay };
  });
  return state;
}

const open = async () => { fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydet' })); await screen.findByLabelText('Masraf ödeme tutarı'); };
const fill = (amount: string) => {
  fireEvent.change(screen.getByLabelText('Masraf ödeme tutarı'), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme tarihi'), { target: { value: '2031-03-09' } });
  fireEvent.change(screen.getByLabelText('Masraf ödeme referansı'), { target: { value: 'SENTETIK-REF-R' } });
};
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Ödeme kaydını onayla' }));
const postedKeys = () => vi.mocked(api.recordExpensePayment).mock.calls.map(([, command]) => command.idempotencyKey);
const storedKeys = () => Object.keys(sessionStorage).filter((key) => key.startsWith('hy.expensePayment.'));
const mount = () => render(<ExpensePaymentAction expenseId="expense" caseId="case-a" status="PENDING" />);

const RETRY_REJECTIONS: ReadonlyArray<[string, Rejection]> = [
  ['401 (oturum süresi doldu)', { status: 401, body: { message: 'Unauthorized' } }],
  ['403 (yetki kapısı)', { status: 403, body: { message: 'Forbidden' } }],
  ['404 (görünüm kapsamı)', { status: 404, body: { message: 'Talep bulunamadı' } }],
  ['429 (istek sınırı)', { status: 429, body: { message: 'Too Many Requests' } }],
  ['409 kilit hedefi değişti', { status: 409, body: { code: 'EXPENSE_REMAINING_LOCK_TARGET_CHANGED', message: 'sentetik' } }],
  ['409 talep iptal', { status: 409, body: { code: 'EXPENSE_PAYMENT_PARENT_CANCELLED', message: 'sentetik' } }],
  ['400 (iş kuralı metni)', { status: 400, body: { message: 'Ödeme tutarı kalan tutarı aşıyor. Kalan: 700.00 TRY' } }],
];

beforeEach(() => { sessionStorage.clear(); keys.issued = 0; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('Ödeme ekranı — yinelemenin reddi ilk denemeyi kapatmaz', () => {
  it.each(RETRY_REJECTIONS)('kayıp yanıt + yinelemede %s: deneme ve anahtar korunur, üçüncü istek AYNI anahtarla gider', async (_label, rejection) => {
    const server = fakeServer(); server.loseNext = true; // POST#1 yazıldı, yanıt kayboldu
    mount(); await open(); fill('300.00'); confirm();
    expect((await screen.findByRole('alert')).textContent).toMatch(/sonucu alınamadı/);
    expect(server.payments).toHaveLength(1);
    expect(storedKeys()).toHaveLength(1);

    server.rejectNext = rejection; // POST#2 (aynı anahtar) işlenmeden reddedilir
    confirm();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/ilk denemenin sonucu hâlâ bilinmiyor/));
    expect(screen.getByRole('alert').textContent).not.toMatch(/Ödeme kaydedilmedi/);
    expect(storedKeys()).toHaveLength(1);
    expect(screen.getByTestId('expense-payment-unresolved')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Denemeyi bırak' })).toBeTruthy();

    confirm(); // POST#3
    await screen.findByText(/daha önce kaydedilmişti; yeni ödeme kaydı oluşmadı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-1', 'synthetic-key-1']);
    expect(server.payments).toHaveLength(1);
    expect(storedKeys()).toEqual([]);
  });

  it('yinelemenin reddinden sonra sayfa yenilense de aynı anahtar bulunur', async () => {
    const server = fakeServer(); server.loseNext = true;
    const first = mount(); await open(); fill('300.00'); confirm();
    await screen.findByRole('alert');
    server.rejectNext = { status: 401, body: { message: 'Unauthorized' } };
    confirm();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/ilk denemenin sonucu hâlâ bilinmiyor/));
    first.unmount();

    mount();
    expect(screen.getByTestId('expense-payment-unresolved')).toBeTruthy();
    await open(); fill('300.00'); confirm();
    await screen.findByText(/daha önce kaydedilmişti; yeni ödeme kaydı oluşmadı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-1', 'synthetic-key-1']);
    expect(server.payments).toHaveLength(1);
  });

  it('İLK gönderimin 401 reddi kesindir: deneme kapanır (bu anahtarla daha önce istek gitmedi)', async () => {
    const server = fakeServer();
    server.rejectNext = { status: 401, body: { message: 'Unauthorized' } };
    mount(); await open(); fill('300.00'); confirm();
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).not.toMatch(/ilk denemenin sonucu/);
    expect(storedKeys()).toEqual([]);
    expect(screen.queryByTestId('expense-payment-unresolved')).toBeNull();
    expect(server.payments).toHaveLength(0);
  });

  it('sınıflandırma: yinelemede 4xx kesin ret DEĞİLDİR; ilk gönderimde kesin rettir', () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429]) {
      expect([status, classifyExpensePaymentFailure({ status }, true)]).toEqual([status, 'RESEND_REJECTED']);
      expect([status, classifyExpensePaymentFailure({ status }, false)]).toEqual([status, 'REJECTED']);
      expect([status, classifyExpensePaymentFailure({ status })]).toEqual([status, 'REJECTED']);
    }
    for (const status of [408, 500, 503]) expect([status, classifyExpensePaymentFailure({ status }, true)]).toEqual([status, 'UNKNOWN']);
    expect(classifyExpensePaymentFailure(new TypeError('Failed to fetch'), true)).toBe('UNKNOWN');
    const failure = describeExpensePaymentFailure(rejected({ status: 409, body: { code: 'EXPENSE_PAYMENT_PARENT_CANCELLED', message: 'sentetik' } }), true);
    expect(failure.kind).toBe('RESEND_REJECTED');
    expect(failure.code).toBe('EXPENSE_PAYMENT_PARENT_CANCELLED');
    expect(failure.message).toMatch(/ilk denemenin sonucu hâlâ bilinmiyor/);
    expect(failure.message).not.toMatch(/Ödeme kaydedilmedi/);
  });
});

describe('Ödeme ekranı — sekme kaydının sınırları kullanıcıya söylenir', () => {
  it('sekme kaydı yazılamazsa istek yine gider; sonuç bilinmiyorsa "yenilemede korunamaz" uyarısı görünür ve bellekteki anahtar kullanılır', async () => {
    const server = fakeServer(); server.loseNext = true;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('sentetik: kayıt alanı dolu'); });
    mount(); await open(); fill('300.00'); confirm();
    expect((await screen.findByRole('alert')).textContent).toMatch(/sonucu alınamadı/);
    expect(storedKeys()).toEqual([]);
    await waitFor(() => expect(screen.getByTestId('expense-payment-unresolved').textContent).toMatch(/tarayıcı kaydına yazılamadı/));
    expect(screen.getByTestId('expense-payment-unresolved').textContent).toMatch(/sayfayı yenilemeyin/);
    confirm();
    await screen.findByText(/daha önce kaydedilmişti; yeni ödeme kaydı oluşmadı/);
    expect(postedKeys()).toEqual(['synthetic-key-1', 'synthetic-key-1']);
    expect(server.payments).toHaveLength(1);
  });

  it('sekme kaydı yazılabildiyse "yazılamadı" uyarısı çıkmaz; kaydın yalnız bu sekmede tutulduğu söylenir', async () => {
    const server = fakeServer(); server.loseNext = true;
    mount(); await open(); fill('300.00'); confirm();
    await screen.findByRole('alert');
    const banner = await screen.findByTestId('expense-payment-unresolved');
    expect(banner.textContent).not.toMatch(/yazılamadı/);
    expect(banner.textContent).toMatch(/yalnız bu sekmede tutulur/);
    expect(banner.textContent).toMatch(/önceki ödemeleri kontrol edin/);
  });
});
