import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import NewCasePage from '../page';
import { api } from '@/lib/api';
import { saveCaseWizardDraftState } from '@/lib/case-wizard-draft';

// F08 R03 PR-9 (§3.17) — sihirbazdaki müvekkil penceresi: maskeli liste satırı kaynak değer
// sayılmaz; düzenleme yetkili tekil okumadan (GET /clients/:id) kurulur, yalnız değişen ve
// sunucunun yazdığı alanlar gönderilir. Bütün değerler sentetiktir.
const fixture = vi.hoisted(() => ({ scan: {} as Record<string, unknown> }));
vi.mock('@/lib/api', () => ({ api: { getLawyers: vi.fn(), searchDebtors: vi.fn(), getNextFileNumber: vi.fn(), createCase: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn(async () => ({ data: [] })) } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(''), usePathname: () => '/cases/new' }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'f08-user', tenantId: 'f08-tenant', role: 'USER' }, loading: false }) }));
vi.mock('@/components/client/PoaScannerWizard', () => ({ PoaScannerWizard: ({ asButton, onScanComplete }: { asButton?: boolean; onScanComplete: (result: any) => unknown }) => <button onClick={() => void onScanComplete(fixture.scan)}>{asButton ? 'F08 step3 scan' : 'F08 other scan'}</button> }));
vi.mock('@/components/case/DocumentSourceSelector', () => ({ DocumentSourceSelector: ({ onPoaScan }: { onPoaScan: (result: any) => unknown }) => <button onClick={() => void onPoaScan(fixture.scan)}>F08 document scan</button> }));

const scope = { tenantId: 'f08-tenant', userId: 'f08-user' };
const MASK = /\*{3,}/;
// Liste projeksiyonu: kimlik / telefon / e-posta maskeli, adres yok.
const listRow = {
  id: 'f08-client', type: 'PERSON', firstName: 'Sentetik', lastName: 'Müvekkil', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil',
  tckn: '100****46', identityNo: '100****46', phone: '0555****33', email: 'se****@example.test', city: 'Sentetik İl', version: 23,
};
// Yetkili tekil okuma: kimlik maskeli kalır, telefon / e-posta / adres açık; sürüm daha yeni.
const detail = {
  ...listRow, phone: '05550000033', email: 'sentetik@example.test', address: 'Sentetik Mahallesi 1', district: 'Sentetik İlçe',
  canCollect: true, canWaive: false, canSettle: false, canRelease: false, version: 24,
};
let detailRead: () => Promise<unknown>;

beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  detailRead = async () => ({ data: { data: detail } });
  vi.mocked(api.getLawyers).mockResolvedValue([]); vi.mocked(api.searchDebtors).mockResolvedValue([]); vi.mocked(api.getNextFileNumber).mockResolvedValue('2026/F08');
  vi.mocked(api.get).mockImplementation(async url => {
    if (url === '/clients') return { data: { data: [listRow] } } as any;
    if (url === '/clients/f08-client') return detailRead() as any;
    if (url === '/lookups') return { data: { data: { takipTuru: [], asama: [], risk: [], durumEtiketi: [], mahiyetTipi: [] } } } as any;
    return { data: { data: [] } } as any;
  });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

async function openModal() {
  window.history.replaceState(null, '', '/cases/new');
  saveCaseWizardDraftState({ currentStep: 3, showDocumentSelector: true, formSelection: { formCode: 'FORM_7', subFormCode: null }, creditors: [{ ...listRow, isNew: false }] }, scope);
  render(<NewCasePage />); await waitFor(() => expect(api.get).toHaveBeenCalledWith('/clients'));
  fireEvent.click(await screen.findByTitle('Düzenle'));
  const modal = screen.getAllByText('Sentetik Müvekkil').find(e => e.tagName === 'H3')!.closest('.max-w-lg') as HTMLElement;
  fireEvent.click(within(modal).getByRole('button', { name: 'Düzenle' }));
  return modal;
}
async function openEdit() {
  const modal = await openModal();
  await waitFor(() => expect(within(modal).getByRole('button', { name: 'Kaydet' })).toBeInTheDocument());
  return modal;
}
const save = (modal: HTMLElement) => fireEvent.click(within(modal).getByRole('button', { name: 'Kaydet' }));

describe('F08 R03 PR-9 sihirbaz müvekkil penceresi — maskeli değer geri yazılmaz', () => {
  it('düzenleme yetkili tekil okumadan kurulur; PUT yalnız değişen alanı ve okunan sürümü taşır', async () => {
    vi.mocked(api.put).mockResolvedValue({} as any);
    const modal = await openEdit();
    expect(api.get).toHaveBeenCalledWith('/clients/f08-client');
    // Telefon / e-posta maskeli liste değeriyle değil, yetkili okumanın değeriyle gelir.
    expect(within(modal).getByDisplayValue('05550000033')).toBeInTheDocument();
    expect(within(modal).queryByDisplayValue('0555****33')).toBeNull();
    fireEvent.change(within(modal).getByDisplayValue('Sentetik'), { target: { value: 'Yeni Ad' } });
    save(modal);
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    const [url, body] = vi.mocked(api.put).mock.calls[0];
    expect(url).toBe('/clients/f08-client');
    expect(body).toEqual({ firstName: 'Yeni Ad', expectedVersion: 24 });
    expect(JSON.stringify(body)).not.toMatch(MASK);
  });

  it('değişen telefon tam değeriyle gider; dokunulmayan maskeli kimlik gövdeye girmez', async () => {
    vi.mocked(api.put).mockResolvedValue({} as any);
    const modal = await openEdit();
    fireEvent.change(within(modal).getByDisplayValue('05550000033'), { target: { value: '05550000044' } });
    save(modal);
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.put).mock.calls[0][1]).toEqual({ phone: '05550000044', expectedVersion: 24 });
  });

  it('yetkili okuma başarısızsa düzenleme kipi açılmaz, hata görünür, yazım yapılmaz', async () => {
    detailRead = async () => { throw Object.assign(new Error('Bu müvekkil kaydına erişim yetkiniz yok.'), { status: 403, body: { message: 'Bu müvekkil kaydına erişim yetkiniz yok.' } }); };
    const modal = await openModal();
    expect(await within(modal).findByRole('alert')).toHaveTextContent('Bu müvekkil kaydına erişim yetkiniz yok.');
    expect(within(modal).queryByRole('button', { name: 'Kaydet' })).toBeNull();
    expect(within(modal).queryAllByRole('textbox')).toHaveLength(0);
    expect(api.put).not.toHaveBeenCalled();
  });

  it('okuma gövdesi istenen kayıt değilse düzenleme kipi açılmaz', async () => {
    detailRead = async () => ({ data: { data: [] } });
    const modal = await openModal();
    expect(await within(modal).findByRole('alert')).toBeInTheDocument();
    expect(within(modal).queryByRole('button', { name: 'Kaydet' })).toBeNull();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('sunucunun yazmadığı adres ve vekâlet alanları etkin girdi değildir', async () => {
    const modal = await openEdit();
    // Etkin metin girdileri: Ad, Soyad, TC Kimlik No, Telefon, E-posta.
    expect(within(modal).getAllByRole('textbox')).toHaveLength(5);
    expect(modal.querySelector('textarea')).toBeNull();
    expect(modal.querySelector('input[type="date"]')).toBeNull();
    expect(modal.querySelector('select')).toBeNull();
    expect(within(modal).queryByPlaceholderText('12345')).toBeNull();
    expect(within(modal).queryByDisplayValue('Sentetik İl')).toBeNull();
    // Adres salt okunur metin olarak görünür.
    expect(within(modal).getByText(/Sentetik Mahallesi 1/)).toBeInTheDocument();
  });

  it('yıldız taşıyan kimlik değeri istemcide durdurulur; istek gitmez', async () => {
    const modal = await openEdit();
    fireEvent.change(within(modal).getByDisplayValue('100****46'), { target: { value: '100****47' } });
    save(modal);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Maskeli (yıldızlı) değer kaydedilemez')));
    expect(api.put).not.toHaveBeenCalled();
    expect(within(modal).getByDisplayValue('100****47')).toBeInTheDocument();
  });

  it('değişiklik yoksa istek gitmez', async () => {
    const modal = await openEdit();
    save(modal);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Değişiklik yapılmadı')));
    expect(api.put).not.toHaveBeenCalled();
  });

  it('sürüm çakışması (409) ve sunucu maske reddi anlaşılır Türkçe metinle gösterilir; taslak korunur', async () => {
    vi.mocked(api.put).mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409, body: { code: 'CLIENT_VERSION_CONFLICT', message: 'Conflict' } }));
    const modal = await openEdit();
    fireEvent.change(within(modal).getByDisplayValue('Sentetik'), { target: { value: 'Yeni Ad' } });
    save(modal);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('başka bir işlemde değişti')));
    expect(within(modal).getByDisplayValue('Yeni Ad')).toBeInTheDocument();

    vi.mocked(api.put).mockRejectedValueOnce(Object.assign(new Error('Bad Request'), { status: 400, body: { reasonCode: 'CLIENT_MASKED_VALUE_REJECTED', fields: ['phone'], message: 'Bad Request' } }));
    save(modal);
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Maskeli (yıldızlı) değer kaydedilemez')));
    expect(within(modal).getByDisplayValue('Yeni Ad')).toBeInTheDocument();
  });
});
