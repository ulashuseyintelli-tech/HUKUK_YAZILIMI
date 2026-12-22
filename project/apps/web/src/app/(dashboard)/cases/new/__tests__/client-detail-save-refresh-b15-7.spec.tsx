import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import NewCasePage from '../page';
import { api } from '@/lib/api';
import { saveCaseWizardDraftState } from '@/lib/case-wizard-draft';

// FINAL-R01 B15-7 — dosya açma sihirbazı: müvekkil penceresinde kayıt başarılı olunca müvekkil
// rehberi listesi YENİDEN okunur ve satır yeni değeri gösterir. Kusur: pencere yalnız kapanıyor,
// rehber satırı eski değeri göstermeye devam ediyordu. Kayıt reddedilirse (409 sürüm çakışması)
// liste okunmaz ve pencere açık kalır. Yeni uç yok: mevcut `GET /clients` okuması yinelenir.
// Bütün değerler sentetiktir.
const fixture = vi.hoisted(() => ({ scan: {} as Record<string, unknown> }));
vi.mock('@/lib/api', () => ({ api: { getLawyers: vi.fn(), searchDebtors: vi.fn(), getNextFileNumber: vi.fn(), createCase: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn(async () => ({ data: [] })) } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(''), usePathname: () => '/cases/new' }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'b157-user', tenantId: 'b157-tenant', role: 'USER' }, loading: false }) }));
vi.mock('@/components/client/PoaScannerWizard', () => ({ PoaScannerWizard: ({ asButton, onScanComplete }: { asButton?: boolean; onScanComplete: (result: any) => unknown }) => <button onClick={() => void onScanComplete(fixture.scan)}>{asButton ? 'B157 step3 scan' : 'B157 other scan'}</button> }));
vi.mock('@/components/case/DocumentSourceSelector', () => ({ DocumentSourceSelector: ({ onPoaScan }: { onPoaScan: (result: any) => unknown }) => <button onClick={() => void onPoaScan(fixture.scan)}>B157 document scan</button> }));

const scope = { tenantId: 'b157-tenant', userId: 'b157-user' };
const OLD_NAME = 'Sentetik Müvekkil';
const NEW_NAME = 'Yenilenen Müvekkil';
const listRow = {
  id: 'b157-client', type: 'PERSON', firstName: 'Sentetik', lastName: 'Müvekkil', name: OLD_NAME, displayName: OLD_NAME,
  phone: '0555****33', email: 'se****@example.test', version: 7,
};
const detail = { ...listRow, phone: '05550000033', email: 'sentetik@example.test', version: 8 };
const savedRow = { ...listRow, firstName: 'Yenilenen', name: NEW_NAME, displayName: NEW_NAME, version: 9 };

/** Sunucudaki liste: kayıt başarılı olunca yeni değeri döner (liste okuması bu değişkeni okur). */
let serverList: Array<Record<string, unknown>>;
let listRead: () => Promise<unknown>;
const listReads = () => vi.mocked(api.get).mock.calls.filter(([url]) => url === '/clients').length;

beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  serverList = [listRow];
  listRead = async () => ({ data: { data: serverList } });
  vi.mocked(api.getLawyers).mockResolvedValue([]); vi.mocked(api.searchDebtors).mockResolvedValue([]); vi.mocked(api.getNextFileNumber).mockResolvedValue('2026/B157');
  vi.mocked(api.get).mockImplementation(async url => {
    if (url === '/clients') return listRead() as any;
    if (url === '/clients/b157-client') return { data: { data: detail } } as any;
    if (url === '/lookups') return { data: { data: { takipTuru: [], asama: [], risk: [], durumEtiketi: [], mahiyetTipi: [] } } } as any;
    return { data: { data: [] } } as any;
  });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

/** Sihirbazı müvekkil adımında açar; `selected` doluysa müvekkil "seçili" kartta, boşsa rehber listesindedir. */
async function openEdit(selected: boolean) {
  window.history.replaceState(null, '', '/cases/new');
  saveCaseWizardDraftState({ currentStep: 3, showDocumentSelector: true, formSelection: { formCode: 'FORM_7', subFormCode: null }, creditors: selected ? [{ ...listRow, isNew: false }] : [] }, scope);
  render(<NewCasePage />);
  await waitFor(() => expect(api.get).toHaveBeenCalledWith('/clients'));
  // Rehber satırındaki (ya da seçili karttaki) "Düzenle" düğmesi pencereyi açar.
  fireEvent.click(await screen.findByTitle('Düzenle'));
  const modal = screen.getAllByText(OLD_NAME).find(e => e.tagName === 'H3')!.closest('.max-w-lg') as HTMLElement;
  fireEvent.click(within(modal).getByRole('button', { name: 'Düzenle' }));
  await waitFor(() => expect(within(modal).getByRole('button', { name: 'Kaydet' })).toBeInTheDocument());
  fireEvent.change(within(modal).getByDisplayValue('Sentetik'), { target: { value: 'Yenilenen' } });
  return modal;
}
const save = (modal: HTMLElement) => fireEvent.click(within(modal).getByRole('button', { name: 'Kaydet' }));
/** Rehber satırı: adı taşıyan, pencere başlığı (H3) OLMAYAN öğe. */
const directoryRow = (name: string) => screen.queryAllByText(name).filter(e => e.tagName !== 'H3');

describe('FINAL-R01 B15-7 sihirbaz müvekkil penceresi — kayıttan sonra rehber listesi yenilenir', () => {
  it('rehber satırından kayıt: liste BİR kez daha okunur, satır yeni değeri gösterir, pencere kapanır', async () => {
    vi.mocked(api.put).mockImplementation(async () => { serverList = [savedRow]; return {} as any; });
    const modal = await openEdit(false);
    expect(directoryRow(OLD_NAME)).toHaveLength(1); // kontrol: satır rehberde ve eski değerle
    const readsBefore = listReads();

    save(modal);

    await waitFor(() => expect(directoryRow(NEW_NAME)).toHaveLength(1));
    expect(directoryRow(OLD_NAME)).toHaveLength(0);
    expect(listReads()).toBe(readsBefore + 1);
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.put).toHaveBeenCalledWith('/clients/b157-client', { firstName: 'Yenilenen', expectedVersion: 8 });
    expect(window.alert).toHaveBeenCalledWith('Müvekkil bilgileri güncellendi');
    expect(screen.queryByRole('button', { name: 'Kaydet' })).toBeNull(); // pencere kapandı
    expect(api.post).not.toHaveBeenCalled(); // yeni uç / ek yazım yok
  });

  it('seçili karttan kayıt: liste yine BİR kez daha okunur', async () => {
    vi.mocked(api.put).mockImplementation(async () => { serverList = [savedRow]; return {} as any; });
    const modal = await openEdit(true);
    const readsBefore = listReads();

    save(modal);

    await waitFor(() => expect(listReads()).toBe(readsBefore + 1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Kaydet' })).toBeNull());
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('409 sürüm çakışması: liste YENİDEN okunmaz, pencere açık kalır, taslak ve rehber satırı korunur', async () => {
    vi.mocked(api.put).mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409, body: { code: 'CLIENT_VERSION_CONFLICT', message: 'Conflict' } }));
    const modal = await openEdit(false);
    const readsBefore = listReads();

    save(modal);

    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('başka bir işlemde değişti')));
    expect(listReads()).toBe(readsBefore);
    expect(within(modal).getByRole('button', { name: 'Kaydet' })).toBeInTheDocument();
    expect(within(modal).getByDisplayValue('Yenilenen')).toBeInTheDocument();
    expect(directoryRow(OLD_NAME)).toHaveLength(1);
    expect(window.alert).not.toHaveBeenCalledWith('Müvekkil bilgileri güncellendi');
  });

  it('karşı örnek — kaydetmeden kapatma: liste yeniden okunmaz', async () => {
    const modal = await openEdit(false);
    const readsBefore = listReads();

    fireEvent.click(within(modal).getByRole('button', { name: 'İptal' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Kaydet' })).toBeNull());
    expect(listReads()).toBe(readsBefore);
    expect(api.put).not.toHaveBeenCalled();
    expect(directoryRow(OLD_NAME)).toHaveLength(1);
  });

  it('kayıt başarılı ama liste okuması başarısız: kayıt geri alınmaz, eski liste silinmez, kullanıcı uyarılır', async () => {
    vi.mocked(api.put).mockImplementation(async () => {
      listRead = async () => { throw new Error('Sentetik ağ hatası'); };
      return {} as any;
    });
    const modal = await openEdit(false);
    const readsBefore = listReads();

    save(modal);

    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('liste yenilenemedi')));
    expect(listReads()).toBe(readsBefore + 1);
    expect(window.alert).toHaveBeenCalledWith('Müvekkil bilgileri güncellendi');
    expect(api.put).toHaveBeenCalledTimes(1);
    // Okuma hatası rehberi boşaltmaz: eski satır yerinde kalır.
    expect(directoryRow(OLD_NAME)).toHaveLength(1);
  });
});
