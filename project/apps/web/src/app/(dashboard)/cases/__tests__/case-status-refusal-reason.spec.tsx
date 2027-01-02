import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import EditCasePage from '@/app/(dashboard)/cases/[id]/edit/page';
import CasesPage from '@/app/(dashboard)/cases/page';
import { api } from '@/lib/api';

/**
 * FINAL R03 K-EK-04 (ekran tarafı) — reddedilen statü değişikliği:
 *  - toplu işlem hangi dosyanın neden değişmediğini söyler, listeyi yeniler, yalnız işlenmeyenleri seçili bırakır;
 *  - düzenleme formu öteki alanların kaydedilip kaydedilmediğini söyler.
 */

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api');
  const registry: Record<string, ReturnType<typeof vi.fn>> = {};
  return {
    ...actual,
    api: new Proxy({}, {
      get(_t, prop: string) {
        if (!(prop in registry)) registry[prop] = vi.fn().mockResolvedValue([]);
        return registry[prop];
      },
    }),
  };
});
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-1' }),
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/cases/case-1',
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }),
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const OK = { success: true, data: { id: 'case-1' }, message: 'Statü başarıyla değiştirildi' };
const REASON = 'Bekleyen kapanış talebi var; önce talep sonuçlanmalı.';
const refusal = () => Object.assign(new Error('istek reddedildi'), { status: 409, body: { message: REASON } });

const CASE = {
  id: 'case-1', fileNumber: '2026/1', type: 'GENERAL_EXECUTION', status: 'ACTIVE', caseStatus: 'DERDEST', currency: 'TRY',
  principalAmount: '10000', workflowStage: 'INITIAL', debtors: [], caseClients: [], lawyers: [], claimItems: [],
  createdAt: '2026-08-01T10:00:00.000Z',
};
const WAIT = { timeout: 8_000 };
vi.setConfig({ testTimeout: 30_000 });

let alertSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  alertSpy = vi.fn();
  vi.stubGlobal('alert', alertSpy);
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocked.getCase.mockResolvedValue(CASE);
  mocked.getCaseDebtors.mockResolvedValue({ summary: { total: 0, delivered: 0, pending: 0, returned: 0, danger: 0 }, items: [] });
  mocked.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  mocked.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  mocked.getActiveCaseFeeAgreement.mockResolvedValue(null);
  mocked.getCaseResponsibilityAt.mockResolvedValue({
    caseId: 'case-1', asOf: new Date().toISOString(),
    operationOwner: { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' },
    legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' }, horizon: {},
  });
  mocked.getCaseResponsibilityHistory.mockResolvedValue({ caseId: 'case-1', from: null, to: null, events: [], horizon: {} });
  mocked.get.mockImplementation((url: string) =>
    Promise.resolve({ data: { data: url === '/cases/case-1' ? CASE : url.startsWith('/lookups') ? { risk: [], asama: [] } : [] } }));
  mocked.put.mockResolvedValue({ data: { data: CASE } });
  mocked.getCases.mockResolvedValue({
    data: [1, 2, 3].map((n) => ({ ...CASE, id: `case-${n}`, fileNumber: `2026/${n}` })), meta: { total: 3, totalPages: 1 },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const selectWith = (value: string) =>
  screen.getAllByRole('combobox').find((s) => Array.from((s as HTMLSelectElement).options).some((o) => o.value === value)) as HTMLSelectElement;

describe('Dosya listesi — toplu statü reddi', () => {
  const checkbox = async (no: string) =>
    within((await screen.findByText(no, undefined, WAIT)).closest('tr') as HTMLElement).getByRole('checkbox') as HTMLInputElement;

  async function applyToAll() {
    render(<CasesPage />);
    for (const no of ['2026/1', '2026/2', '2026/3']) fireEvent.click(await checkbox(no));
    fireEvent.click(screen.getByRole('button', { name: 'Statü Ata' }));
    fireEvent.change(screen.getByDisplayValue('Statü Seçin'), { target: { value: 'INFAZ' } });
    mocked.getCases.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Uygula' }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalled(), WAIT);
  }

  it('değişmeyen dosyayı ve gerekçeyi, işlenmeyen dosyaları söyler; liste yenilenir, değişen dosya seçimden çıkar', async () => {
    mocked.changeCaseStatus.mockResolvedValueOnce(OK).mockRejectedValueOnce(refusal());
    await applyToAll();
    expect(alertSpy.mock.calls).toEqual([[`2026/2: statü değişmedi. ${REASON}\n\nİşlenmeyen dosyalar: 2026/3`]]);
    // İlk hatada durma korunur: üçüncü dosya için istek yoktur.
    expect(mocked.changeCaseStatus.mock.calls.map((c) => c[0])).toEqual(['case-1', 'case-2']);
    await waitFor(() => expect(mocked.getCases).toHaveBeenCalled(), WAIT);
    await waitFor(async () => expect((await checkbox('2026/1')).checked).toBe(false), WAIT);
    expect((await checkbox('2026/2')).checked).toBe(true);
    expect((await checkbox('2026/3')).checked).toBe(true);
  });

  it('toplu arşivde reddedilen dosyanın nedeni yazılır, ötekiler yine arşivlenir (soru 19-A)', async () => {
    mocked.patch.mockImplementation((url: string) =>
      url === '/cases/case-2' ? Promise.reject(new Error('Dosyada işlemiş faiz yazılmamış.')) : Promise.resolve({ data: {} }));
    render(<CasesPage />);
    for (const no of ['2026/1', '2026/2', '2026/3']) fireEvent.click(await checkbox(no));
    fireEvent.click(screen.getAllByRole('button', { name: 'Arşivle' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: '3 Dosyayı Arşivle' }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalled(), WAIT);
    expect(alertSpy.mock.calls).toEqual([['Arşivlenemeyen dosyalar:\n2026/2: Dosyada işlemiş faiz yazılmamış.']]);
    expect(mocked.patch.mock.calls.map((call) => call[0])).toEqual(['/cases/case-1', '/cases/case-2', '/cases/case-3']);
  });

  it('yanıt gelmediyse "değişmedi" demez, doğrulanamadığını söyler', async () => {
    mocked.changeCaseStatus.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await applyToAll();
    expect(alertSpy.mock.calls).toEqual([[
      '2026/1: statünün değişip değişmediği doğrulanamadı. Yenilenen listeden kontrol edin.\n\nİşlenmeyen dosyalar: 2026/2, 2026/3',
    ]]);
  });
});

describe('Düzenleme formu — statü reddi', () => {
  async function submit() {
    const { container } = render(<EditCasePage />);
    await waitFor(() => expect(selectWith('INFAZ')).toBeTruthy(), WAIT);
    fireEvent.change(selectWith('INFAZ'), { target: { value: 'INFAZ' } });
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);
  }

  it('öteki alanlar kaydedildiyse bunu ve statünün neden değişmediğini söyler; statü alanı kayıtlı değere döner', async () => {
    mocked.changeCaseStatus.mockRejectedValue(refusal());
    await submit();
    expect(await screen.findByText(`Diğer değişiklikler kaydedildi; statü değişmedi. ${REASON}`, undefined, WAIT)).toBeTruthy();
    expect(selectWith('INFAZ').value).toBe('DERDEST');
    expect(push).not.toHaveBeenCalled();
  });

  it('statü isteğine yanıt gelmediyse "değişmedi" demez; dosyayı yeniden okuyup kayıtlı statüyü gösterir', async () => {
    mocked.changeCaseStatus.mockImplementation(() => {
      mocked.get.mockImplementation((url: string) =>
        Promise.resolve({ data: { data: url === '/cases/case-1' ? { ...CASE, caseStatus: 'INFAZ' } : [] } }));
      return Promise.reject(new TypeError('Failed to fetch'));
    });
    await submit();
    expect(await screen.findByText(/statünün değişip değişmediği doğrulanamadı/, undefined, WAIT)).toBeTruthy();
    expect(screen.queryByText(/statü değişmedi/)).toBeNull();
    expect(selectWith('INFAZ').value).toBe('INFAZ');
    expect(push).not.toHaveBeenCalled();
  });

  it('form kaydı reddedilirse hiçbir değişikliğin kaydedilmediğini söyler; statü isteği gitmez', async () => {
    mocked.put.mockRejectedValue(refusal());
    await submit();
    expect(await screen.findByText(`Değişiklikler kaydedilmedi. ${REASON}`, undefined, WAIT)).toBeTruthy();
    expect(mocked.changeCaseStatus).not.toHaveBeenCalled();
    expect(selectWith('INFAZ').value).toBe('INFAZ');
  });
});

describe('Dosya listesi — arşivden çıkarma', () => {
  it('yalnız arşivdeki satırda düğme vardır; dosyayı arşivden çıkarır ve listeyi yeniler', async () => {
    mocked.getCases.mockResolvedValue({ data: [{ ...CASE, isArchived: true }, { ...CASE, id: 'case-2', fileNumber: '2026/2' }], meta: { total: 2, totalPages: 1 } });
    render(<CasesPage />);
    await screen.findByText('2026/2', undefined, WAIT);
    const buttons = screen.getAllByRole('button', { name: 'Arşivden çıkar' });
    expect(buttons).toHaveLength(1);
    mocked.getCases.mockClear();
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(mocked.patch).toHaveBeenCalledWith('/cases/case-1', { isArchived: false }));
    await waitFor(() => expect(mocked.getCases).toHaveBeenCalled(), WAIT);
    expect(push).not.toHaveBeenCalled();
  });
});
