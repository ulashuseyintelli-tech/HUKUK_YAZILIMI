import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '@/app/(dashboard)/cases/[id]/page';
import EditCasePage from '@/app/(dashboard)/cases/[id]/edit/page';
import CasesPage from '@/app/(dashboard)/cases/page';
import { BulkOperationsPanel } from '@/components/case/BulkOperationsPanel';
import { approvalBlockedText } from '@/components/office-approval/approval-blocked-reason';
import { api } from '@/lib/api';

/**
 * FINAL R01 / F10 S01 — onaya düşen kapanış sessiz kalmaz, başarı gibi gösterilmez.
 *
 * Kusur (gerçek tarayıcı, yalıtılmış API + PostgreSQL): "İnfaz" seçilince sunucu APPROVAL_REQUIRED zarfı döner ve statü
 * DEĞİŞMEZ. Dosya ekranı hiçbir şey söylemiyor, düzenleme formu "Değişiklikler kaydedildi" yazıyordu.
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
const envelope = (outcome: string, reasonCode?: string) => ({
  axis: 'GUIDED_OPEN_PERMISSION',
  outcome,
  actionCode: 'FINANCIAL_CASE_CLOSE',
  target: { resourceType: 'LegalCase', caseId: 'case-1' },
  reasonCode,
  ...(outcome === 'APPROVAL_REQUIRED' ? { approval: { requestId: 'req-1', status: 'PENDING_APPROVAL' } } : {}),
});
const PENDING = envelope('APPROVAL_REQUIRED', 'FINANCIAL_CASE_CLOSE_REQUIRES_APPROVAL');
const EXISTS = envelope('APPROVAL_REQUIRED', 'FINANCIAL_CASE_CLOSE_PENDING_EXISTS');
const OK = { success: true, data: { id: 'case-1' }, message: 'Statü başarıyla değiştirildi' };
const SENT = 'Statü değişmedi: değişiklik yetkili onayına gönderildi.';
const ALREADY = 'Statü değişmedi: bu dosya için zaten bekleyen bir kapanış onayı var, yeni talep oluşturulmadı.';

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
    data: [CASE, { ...CASE, id: 'case-2', fileNumber: '2026/2' }], meta: { total: 2, totalPages: 1 },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const selectWith = (value: string) =>
  screen.getAllByRole('combobox').find((s) => Array.from((s as HTMLSelectElement).options).some((o) => o.value === value)) as HTMLSelectElement;

describe('Dosya ekranı', () => {
  async function changeStatus() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><CaseDetailPage /></QueryClientProvider>);
    fireEvent.click(await screen.findByTitle('Statüyü Değiştir', undefined, WAIT));
    fireEvent.change(selectWith('INFAZ'), { target: { value: 'INFAZ' } });
    fireEvent.click(within(selectWith('INFAZ').parentElement as HTMLElement).getByTitle('Kaydet'));
    await screen.findByTitle('Statüyü Değiştir', undefined, WAIT);
  }

  it('onaya düşünce statünün değişmediğini ve Taleplerim bağlantısını gösterir', async () => {
    mocked.changeCaseStatus.mockResolvedValue(PENDING);
    await changeStatus();
    const notice = (await screen.findByText(SENT, { exact: false }, WAIT)).closest('[role=status]') as HTMLElement;
    expect(within(notice).getByRole('link').getAttribute('href')).toBe('/office-approvals?view=mine');
    fireEvent.click(screen.getByTitle('Statüyü Değiştir'));
    expect(screen.queryByText(SENT, { exact: false })).toBeNull();
  });

  it('kapanış onayı zaten bekliyorsa yeni talep oluşmadığını söyler', async () => {
    mocked.changeCaseStatus.mockResolvedValue(EXISTS);
    await changeStatus();
    expect(await screen.findByText(ALREADY, { exact: false }, WAIT)).toBeTruthy();
  });

  it.each([['yeni talep', PENDING, SENT], ['zaten bekleyen talep', EXISTS, ALREADY]])(
    'K-EK-03: tek kişilik büroda (%s) kapanışın neden beklediğini ve ikinci onaycı çözümünü yazar', async (_label, sent, text) => {
      const { title, reason, solution } = approvalBlockedText('NO_INDEPENDENT_APPROVER')!;
      const message = `${title}. ${reason} ${solution}`;
      mocked.changeCaseStatus.mockResolvedValue({ ...sent, message, approval: { ...sent.approval, blockedReason: 'NO_INDEPENDENT_APPROVER' } });
      await changeStatus();
      const notice = (await screen.findByText(text, { exact: false }, WAIT)).closest('[role=status]') as HTMLElement;
      expect(notice).toHaveTextContent(`${text} ${message}`);
      expect(notice).toHaveTextContent(/İkinci onaycı ekleyin: .*Büro Ayarları/);
    });

  it('büro onayı kapısında sunucunun "uygun onaycı yok" bilgisi kaybolmaz', async () => {
    mocked.changeCaseStatus.mockResolvedValue({
      ...envelope('APPROVAL_REQUIRED', 'STAFF_NOT_APPROVER'),
      actionCode: 'CHANGE_STATUS',
      message: 'Onay talebi oluşturuldu. Uygun bağımsız onaycı yok.',
    });
    await changeStatus();
    expect(await screen.findByText(/Statü değişmedi\. Onay talebi oluşturuldu\. Uygun bağımsız onaycı yok\./, undefined, WAIT)).toBeTruthy();
  });

  it('statü gerçekten değişince uyarı çıkmaz', async () => {
    mocked.changeCaseStatus.mockResolvedValue(OK);
    await changeStatus();
    expect(screen.queryByText(/Statü değişmedi/)).toBeNull();
  });
});

describe('Düzenleme formu', () => {
  async function submit() {
    const { container } = render(<EditCasePage />);
    await waitFor(() => expect(selectWith('INFAZ')).toBeTruthy(), WAIT);
    fireEvent.change(selectWith('INFAZ'), { target: { value: 'INFAZ' } });
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    await waitFor(() => expect(mocked.changeCaseStatus).toHaveBeenCalledTimes(1), WAIT);
  }

  it('onaya düşünce başarı yazmaz, yönlendirmez; statü alanı kayıtlı değere döner', async () => {
    mocked.changeCaseStatus.mockResolvedValue(PENDING);
    await submit();
    expect(await screen.findByText(`Diğer değişiklikler kaydedildi. ${SENT}`, { exact: false }, WAIT)).toBeTruthy();
    expect(screen.queryByText(/yönlendiriliyorsunuz/)).toBeNull();
    expect(selectWith('INFAZ').value).toBe('DERDEST');
    expect(push).not.toHaveBeenCalled();

    // Yeniden kaydetme: statü artık değişmemiş sayılır, ikinci onay talebi doğmaz.
    fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    expect(await screen.findByText(/Değişiklikler kaydedildi, yönlendiriliyorsunuz/, undefined, WAIT)).toBeTruthy();
    expect(mocked.changeCaseStatus).toHaveBeenCalledTimes(1);
    expect(mocked.put.mock.calls.at(-1)?.[1]).toMatchObject({ caseStatus: 'DERDEST' });
  });

  it('statü değişince başarı iletisi sürer', async () => {
    mocked.changeCaseStatus.mockResolvedValue(OK);
    await submit();
    expect(await screen.findByText(/Değişiklikler kaydedildi, yönlendiriliyorsunuz/, undefined, WAIT)).toBeTruthy();
    expect(screen.queryByText(/Statü değişmedi/)).toBeNull();
  });
});

describe('Dosya listesi — toplu statü', () => {
  async function applyBulk() {
    render(<CasesPage />);
    for (const no of ['2026/1', '2026/2']) {
      const row = (await screen.findByText(no, undefined, WAIT)).closest('tr') as HTMLElement;
      fireEvent.click(within(row).getByRole('checkbox'));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Statü Ata' }));
    fireEvent.change(screen.getByDisplayValue('Statü Seçin'), { target: { value: 'INFAZ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Uygula' }));
    await waitFor(() => expect(screen.queryByText('Toplu Statü Atama')).toBeNull(), WAIT);
  }

  it('onaya düşen dosyaları numarasıyla bildirir; kalan dosyalar işlenmeye devam eder', async () => {
    mocked.changeCaseStatus.mockResolvedValueOnce(PENDING).mockResolvedValueOnce(OK);
    await applyBulk();
    expect(mocked.changeCaseStatus).toHaveBeenCalledTimes(2);
    expect(alertSpy.mock.calls).toEqual([[`2026/1: ${SENT}`]]);
  });

  it('sonraki dosya hata verse de önceki onay bildirimi kaybolmaz', async () => {
    mocked.changeCaseStatus.mockResolvedValueOnce(PENDING).mockRejectedValueOnce(Object.assign(new Error('istek'), { status: 409, body: { message: 'Sunucu reddi' } }));
    render(<CasesPage />);
    for (const no of ['2026/1', '2026/2']) {
      const row = (await screen.findByText(no, undefined, WAIT)).closest('tr') as HTMLElement;
      fireEvent.click(within(row).getByRole('checkbox'));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Statü Ata' }));
    fireEvent.change(screen.getByDisplayValue('Statü Seçin'), { target: { value: 'INFAZ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Uygula' }));
    await waitFor(() => expect(alertSpy.mock.calls).toEqual([['2026/2: statü değişmedi. Sunucu reddi'], [`2026/1: ${SENT}`]]), WAIT);
  });

  it('hepsi değişince uyarı çıkmaz', async () => {
    mocked.changeCaseStatus.mockResolvedValue(OK);
    await applyBulk();
    expect(alertSpy).not.toHaveBeenCalled();
  });
});

describe('Toplu işlem paneli', () => {
  it('onay ve teyit zarfı başarı sayılmaz; gerçek değişiklik başarıdır', async () => {
    mocked.changeCaseStatus
      .mockResolvedValueOnce(PENDING).mockResolvedValueOnce(envelope('CONFIRM_REQUIRED')).mockResolvedValueOnce(OK);
    render(<BulkOperationsPanel cases={['1', '2', '3'].map((n) => ({ id: `case-${n}`, fileNumber: `2026/${n}`, caseStatus: 'DERDEST' }))} />);
    fireEvent.change(screen.getByDisplayValue('İşlem seçin'), { target: { value: 'status' } });
    const target = screen.getAllByRole('combobox').at(-1) as HTMLSelectElement;
    const value = Array.from(target.options).map((o) => o.value).filter(Boolean).at(-1) as string;
    fireEvent.change(target, { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Tümünü Seç' }));
    fireEvent.click(screen.getByRole('button', { name: /3 Dosya İçin İşlemi Başlat/ }));
    await screen.findByText('İşlem Sonuçları', undefined, WAIT);
    expect(screen.getByText(SENT)).toBeTruthy();
    expect(screen.getByText('Statü değişmedi: dosya ekranından teyit gerekiyor.')).toBeTruthy();
    expect(screen.getByText(`Durum ${value} olarak güncellendi`)).toBeTruthy();
  });
});
