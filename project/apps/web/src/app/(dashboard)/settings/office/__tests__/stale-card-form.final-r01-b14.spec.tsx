import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';
import OfficeSettingsPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R01 B14 — bayat kart formu başka yöneticinin değişikliğini sessizce geri alamaz.
 *
 * Sözleşme (personel ve avukat düzenleme formu):
 *  1. Form, açıldığı andaki kart sürümünü (`updatedAt`) `expectedUpdatedAt` olarak gönderir.
 *  2. Sunucu 409 `STAFF_REVIEW_STALE` / `LAWYER_REVIEW_STALE` dönerse kullanıcı açık formda uyarılır, liste yeniden
 *     okunur, form KAPANMAZ ve istek kendiliğinden yeniden GÖNDERİLMEZ.
 *  3. Açık kalan bayat form yeniden kaydedilirse YİNE eski sürümü gönderir: yenilenen listenin sürümü bayat form
 *     değerleriyle birleşmez (sessiz ezme yolu yok). Güncel sürüm ancak kart yeniden açılınca gider.
 *  4. Satırda sürüm yoksa alan hiç gönderilmez (eski gövde birebir).
 * stable key: app/(dashboard)/settings/office/page.tsx#submitStaff, #submitLawyer
 */

let search = new URLSearchParams('');
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings/office',
  useSearchParams: () => search,
}));

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(),
    listUnlinkedAccounts: vi.fn(), getWorkScopePermissions: vi.fn(),
  },
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const V1 = '2026-01-05T08:00:00.000Z';
const V2 = '2026-01-05T09:30:00.000Z';
const staffRow = (updatedAt: string | undefined, phone: string) => ({
  id: 's1', firstName: 'Sentetik', lastName: 'Personel', staffType: 'SEKRETER', phone, isDefaultForNewCases: false,
  canCreateCase: false, canEditCase: false, canGenerateDocuments: false, canApproveDocuments: false,
  canSeeFinance: false, canApproveFinance: false, canPrepareCollectionDisposition: false,
  ...(updatedAt ? { updatedAt } : {}),
});
const lawyerRow = (updatedAt: string | undefined, phone: string) => ({
  id: 'l1', name: 'SENTETIK', surname: 'AVUKAT', lawyerRank: 'LAWYER', phone, isDefaultForNewCases: false, sortOrder: 0,
  ...(updatedAt ? { updatedAt } : {}),
});

/** Okuma yanıtları sıradaki sürümü döndürür: ilk okuma açılış, sonraki okumalar yenilenen liste. */
let staffReads: unknown[][] = [];
let lawyerReads: unknown[][] = [];
const nextRead = (reads: unknown[][]) => (reads.length > 1 ? reads.shift()! : reads[0] ?? []);

function primeReads() {
  mocked.get.mockImplementation((url: string) => {
    if (url === '/office-lifecycle/people/on-leave') return Promise.resolve({ data: { asOf: '2026-01-05', people: [] } });
    if (url.endsWith('/absences')) return Promise.resolve({ data: { asOf: '2026-01-05', periods: [], candidates: [], canManage: false } });
    if (url === '/staff') return Promise.resolve({ data: { data: nextRead(staffReads) } });
    if (url === '/office') return Promise.resolve({ data: { name: 'SENTETIK BURO', lawyers: nextRead(lawyerReads), bankAccounts: [] } });
    const map: Record<string, unknown> = {
      '/lawyers/default-permissions/status': { data: [] },
      '/office/smtp-settings': { data: {} },
      '/office/sms-settings': { data: {} },
      '/office/greeting-settings': { data: {} },
      '/office/escalation-settings': { data: {} },
    };
    return Promise.resolve(map[url] ?? { data: {} });
  });
}

const reads = (url: string) => mocked.get.mock.calls.filter(([called]) => called === url).length;
const drawer = () => screen.getByRole('dialog');
const panel = () => within(screen.getByTestId('person-modal-panel'));
const phoneInput = () => {
  const label = Array.from(screen.getByTestId('person-modal-panel').querySelectorAll('label'))
    .find((item) => item.textContent === 'Ofis Telefonu');
  const input = label?.parentElement?.querySelector('input') as HTMLInputElement | null;
  expect(input, 'Ofis Telefonu alanı bulunamadı').toBeTruthy();
  return input!;
};

const KINDS = {
  staff: {
    section: 'staff', listUrl: '/staff', putUrl: '/staff/s1', code: 'STAFF_REVIEW_STALE', title: 'Personel Düzenle',
    ready: 'Sentetik Personel personelini sil', notice: /Personel kartı .*değişti.*yazılmadı/,
    seed: (rows: unknown[][]) => { staffReads = rows; }, row: staffRow,
  },
  lawyers: {
    section: 'lawyers', listUrl: '/office', putUrl: '/lawyers/l1', code: 'LAWYER_REVIEW_STALE', title: 'Avukat Düzenle',
    ready: 'SENTETIK AVUKAT varsayılan ayarını değiştir', notice: /Avukat kartı .*değişti.*yazılmadı/,
    seed: (rows: unknown[][]) => { lawyerReads = rows; }, row: lawyerRow,
  },
} as const;
type Kind = keyof typeof KINDS;
const kinds = Object.keys(KINDS) as Kind[];

async function openEdit(kind: Kind, alreadyRendered = false) {
  const k = KINDS[kind];
  if (!alreadyRendered) {
    search = new URLSearchParams(`section=${k.section}`);
    render(<OfficeSettingsPage />);
  }
  await waitFor(() => expect(within(drawer()).getByRole('button', { name: k.ready })).toBeTruthy());
  fireEvent.click(within(drawer()).getByTitle('Düzenle'));
  await waitFor(() => expect(screen.getByText(k.title)).toBeTruthy());
}

const lastPut = () => mocked.put.mock.calls[mocked.put.mock.calls.length - 1] as [string, Record<string, unknown>];

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  staffReads = [];
  lawyerReads = [];
  primeReads();
  mocked.listUnlinkedAccounts.mockResolvedValue([]);
  mocked.getWorkScopePermissions.mockResolvedValue({ linked: true, permissions: [] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  cleanup();
  vi.restoreAllMocks();
});

describe.each(kinds)('FINAL-R01 B14 — %s düzenleme formu bayat kartı sessizce ezmez', (kind) => {
  const k = KINDS[kind];

  it('409: açık formda uyarır, listeyi yeniden okur, formu kapatmaz ve isteği kendiliğinden yeniden göndermez', async () => {
    k.seed([[k.row(V1, '0312 000 00 01')], [k.row(V2, '0312 000 00 99')]]);
    mocked.put.mockRejectedValue({ status: 409, body: { code: k.code, message: 'Kart değişti. Listeyi yenileyin.' } });
    await openEdit(kind);
    const readsBefore = reads(k.listUrl);

    fireEvent.change(phoneInput(), { target: { value: '0312 111 11 11' } });
    fireEvent.click(panel().getByRole('button', { name: 'Kaydet' }));

    const alert = await panel().findByRole('alert');
    expect(alert.textContent).toMatch(k.notice);
    await waitFor(() => expect(reads(k.listUrl)).toBe(readsBefore + 1));
    // Form açık ve kullanıcının yazdığı değer yerinde; istek yalnız BİR kez gitti (sessiz yeniden gönderim yok).
    expect(screen.getByText(k.title)).toBeTruthy();
    expect(phoneInput().value).toBe('0312 111 11 11');
    expect(mocked.put).toHaveBeenCalledTimes(1);
    expect(lastPut()).toEqual([k.putUrl, expect.objectContaining({ phone: '0312 111 11 11', expectedUpdatedAt: V1 })]);
    expect(mocked.post).not.toHaveBeenCalled();
    expect(mocked.patch).not.toHaveBeenCalled();
  });

  it('409 sonrası açık kalan bayat form yine ESKİ sürümü gönderir; güncel sürüm ancak kart yeniden açılınca gider', async () => {
    k.seed([[k.row(V1, '0312 000 00 01')], [k.row(V2, '0312 000 00 99')]]);
    mocked.put.mockRejectedValue({ status: 409, body: { code: k.code } });
    await openEdit(kind);
    fireEvent.change(phoneInput(), { target: { value: '0312 111 11 11' } });
    fireEvent.click(panel().getByRole('button', { name: 'Kaydet' }));
    await panel().findByRole('alert');
    await waitFor(() => expect(panel().getByRole('button', { name: 'Kaydet' })).toBeTruthy());

    // Liste V2 ile yenilendi; açık form bayat değerleriyle yeniden kaydedilirse yenilenen sürümü ALMAZ.
    fireEvent.click(panel().getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledTimes(2));
    expect(lastPut()[1]).toMatchObject({ expectedUpdatedAt: V1 });
    await waitFor(() => expect(panel().getByRole('button', { name: 'Kaydet' })).toBeTruthy());

    // Kart kapatılıp listeden yeniden açılınca form güncel değerle dolar ve güncel sürümü gönderir.
    fireEvent.click(panel().getByRole('button', { name: 'İptal' }));
    await waitFor(() => expect(screen.queryByText(k.title)).toBeNull());
    await openEdit(kind, true);
    expect(phoneInput().value).toBe('0312 000 00 99');
    expect(panel().queryByRole('alert')).toBeNull();
    mocked.put.mockReset();
    mocked.put.mockResolvedValue({ data: {} });
    fireEvent.change(phoneInput(), { target: { value: '0312 222 22 22' } });
    fireEvent.click(panel().getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledTimes(1));
    expect(lastPut()).toEqual([k.putUrl, expect.objectContaining({ phone: '0312 222 22 22', expectedUpdatedAt: V2 })]);
    await waitFor(() => expect(screen.queryByText(k.title)).toBeNull());
  });

  it('güncel sürümle kayıt: sürüm gövdede gider, form kapanır ve liste yenilenir', async () => {
    k.seed([[k.row(V1, '0312 000 00 01')]]);
    mocked.put.mockResolvedValue({ data: {} });
    await openEdit(kind);
    const readsBefore = reads(k.listUrl);
    fireEvent.change(phoneInput(), { target: { value: '0312 111 11 11' } });
    fireEvent.click(panel().getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(screen.queryByText(k.title)).toBeNull());
    expect(mocked.put).toHaveBeenCalledTimes(1);
    expect(lastPut()).toEqual([k.putUrl, expect.objectContaining({ phone: '0312 111 11 11', expectedUpdatedAt: V1 })]);
    expect(reads(k.listUrl)).toBe(readsBefore + 1);
  });

  it('satırda sürüm yoksa alan hiç gönderilmez (eski gövde birebir)', async () => {
    k.seed([[k.row(undefined, '0312 000 00 01')]]);
    mocked.put.mockResolvedValue({ data: {} });
    await openEdit(kind);
    fireEvent.change(phoneInput(), { target: { value: '0312 111 11 11' } });
    fireEvent.click(panel().getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledTimes(1));
    expect(lastPut()[0]).toBe(k.putUrl);
    expect(lastPut()[1]).toMatchObject({ phone: '0312 111 11 11' });
    expect(Object.prototype.hasOwnProperty.call(lastPut()[1], 'expectedUpdatedAt')).toBe(false);
  });
});
