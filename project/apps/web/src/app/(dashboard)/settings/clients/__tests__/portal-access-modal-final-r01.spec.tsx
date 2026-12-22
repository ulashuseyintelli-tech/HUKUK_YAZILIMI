/**
 * FINAL-R01 B06-a2 / B06-c — Ayarlar › Müvekkiller "Portal Erişimi" penceresi (tüketici testi; gerçek sayfa, taklit ağ).
 *
 * Liste okuması (`GET /clients`) e-postayı MASKELİ verir. Pencere alanı o değerle önden doldurmaz ve maske kalıbı
 * taşıyan değeri sunucuya göndermez (sunucudaki ret ikinci savunmadır).
 * Veriler sentetiktir; gerçek kişi / adres değildir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ClientsSettingsPage from '../page';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn(async () => ({ data: [] })) } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/client/PoaScannerWizard', () => ({ PoaScannerWizard: () => null }));
vi.mock('@/components/bulk-email-modal', () => ({ BulkEmailModal: () => null }));

const MASKED = 'sy****@example.test';
const CREATE_URL = '/portal/admin/create-user';
const row = (email: string | null) => ({
  id: 'final-r01-client', type: 'PERSON', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil', email, hasPortalAccess: false,
});
let listEmail: string | null;
let unexpectedFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetAllMocks(); listEmail = MASKED;
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  unexpectedFetch = vi.fn(() => { throw new Error('FINAL-R01 gerçek ağ çağrısı yasak'); });
  vi.stubGlobal('fetch', unexpectedFetch);
  vi.mocked(api.get).mockImplementation(async (url: string) => {
    if (url === '/clients/lifecycle-eligibility') return { data: { data: { eligible: false, capabilities: { canCreate: true, canUpdateStandard: true, canUpdateSensitive: false, canManageLifecycle: false } } } } as any;
    if (url === '/clients') return { data: { data: [row(listEmail)] } } as any;
    throw new Error(`Beklenmeyen GET ${url}`);
  });
  vi.mocked(api.post).mockImplementation(async (url: string) => {
    if (url === CREATE_URL) return { data: { success: true, portalUserId: 'final-r01-portal' } } as any;
    throw new Error(`Beklenmeyen POST ${url}`);
  });
});

afterEach(() => {
  cleanup();
  expect(unexpectedFetch).not.toHaveBeenCalled();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function openPortalModal() {
  render(<ClientsSettingsPage />);
  fireEvent.click(await screen.findByTitle('Portal Erişimi Ver'));
  const email = (await screen.findByPlaceholderText('ornek@email.com')) as HTMLInputElement;
  const password = document.querySelector('input[type="password"]') as HTMLInputElement;
  return { email, password, submit: screen.getByRole('button', { name: 'Portal Erişimi Oluştur' }) };
}
const createCalls = () => vi.mocked(api.post).mock.calls.filter(([url]) => url === CREATE_URL);

describe('FINAL-R01 B06-a2 — Portal Erişimi penceresi maskeli e-postayı taşımaz', () => {
  it('maskeli liste satırıyla açılan pencerede e-posta alanı BOŞ gelir', async () => {
    const { email } = await openPortalModal();
    expect(email.value).toBe('');
    expect(document.body.querySelectorAll(`input[value="${MASKED}"]`)).toHaveLength(0);
  });

  it('kullanıcı tam adresi yazınca yalnız o adres gönderilir; maskeli dize hiçbir istekte yer almaz', async () => {
    const { email, password, submit } = await openPortalModal();
    fireEvent.change(email, { target: { value: 'sentetik@example.test' } });
    fireEvent.change(password, { target: { value: 'Abc12345' } });
    fireEvent.click(submit);
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0][1]).toEqual({ clientId: 'final-r01-client', email: 'sentetik@example.test', password: 'Abc12345' });
    expect(JSON.stringify(vi.mocked(api.post).mock.calls)).not.toContain(MASKED);
  });

  it('alana maskeli değer yazılırsa istek gönderilmez, kullanıcı uyarılır', async () => {
    const { email, password, submit } = await openPortalModal();
    fireEvent.change(email, { target: { value: MASKED } });
    fireEvent.change(password, { target: { value: 'Abc12345' } });
    fireEvent.click(submit);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('maskeli')));
    expect(createCalls()).toHaveLength(0);
  });

  it('e-posta boş bırakılırsa istek gönderilmez (maskeli değer sessizce kullanılmaz)', async () => {
    const { password, submit } = await openPortalModal();
    fireEvent.change(password, { target: { value: 'Abc12345' } });
    fireEvent.click(submit);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('E-posta ve şifre zorunludur'));
    expect(createCalls()).toHaveLength(0);
  });

  it('KARŞI ÖRNEK: maskesiz e-posta taşıyan satırda alan önceki gibi önden dolar ve o adres gönderilir', async () => {
    listEmail = 'acik@example.test';
    const { email, password, submit } = await openPortalModal();
    expect(email.value).toBe('acik@example.test');
    fireEvent.change(password, { target: { value: 'Abc12345' } });
    fireEvent.click(submit);
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0][1]).toMatchObject({ email: 'acik@example.test' });
  });

  it('KARŞI ÖRNEK: tek / iki yıldız taşıyan adres maske sayılmaz, gönderilir', async () => {
    const { email, password, submit } = await openPortalModal();
    fireEvent.change(email, { target: { value: 'a**b@example.test' } });
    fireEvent.change(password, { target: { value: 'Abc12345' } });
    fireEvent.click(submit);
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0][1]).toMatchObject({ email: 'a**b@example.test' });
  });
});

/**
 * FINAL-R01 B06-c (KI-101) — ilk portal şifresi için bu pencere sunucuyla AYNI asgari uzunluğu (8) uygular.
 * Önceden 6 karakteri kabul edip isteği gönderiyor, sunucu 400 veriyordu. Personel parolası kuralı (6) ayrıdır.
 */
describe('FINAL-R01 B06-c — Portal Erişimi penceresi: ilk portal şifresi en az 8 karakter', () => {
  it.each([['6 karakter', 'Abc123'], ['7 karakter', 'Abc1234']])('OLUMSUZ: %s → istek gönderilmez, "en az 8" uyarısı verilir', async (_label, value) => {
    const { email, password, submit } = await openPortalModal();
    fireEvent.change(email, { target: { value: 'sentetik@example.test' } });
    fireEvent.change(password, { target: { value } });
    fireEvent.click(submit);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Şifre en az 8 karakter olmalıdır'));
    expect(createCalls()).toHaveLength(0);
  });

  it('OLUMLU: tam 8 karakter → istek gönderilir', async () => {
    const { email, password, submit } = await openPortalModal();
    fireEvent.change(email, { target: { value: 'sentetik@example.test' } });
    fireEvent.change(password, { target: { value: 'Abc12345' } });
    fireEvent.click(submit);
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(window.alert).not.toHaveBeenCalledWith(expect.stringContaining('en az'));
  });

  it('alan ipucu 8 karakteri söyler; eski "En az 6 karakter" ipucu yoktur', async () => {
    const { password } = await openPortalModal();
    expect(password.placeholder).toBe('En az 8 karakter');
    expect(screen.queryByPlaceholderText('En az 6 karakter')).toBeNull();
  });
});
