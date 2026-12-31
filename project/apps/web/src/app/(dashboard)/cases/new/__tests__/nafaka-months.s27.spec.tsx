import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import NewCasePage from '../page';
import { api } from '@/lib/api';

/** S27: sihirbazda nafaka ay ay ayrı kalem olur; tek toplam olarak yazılmış nafaka kalemiyle dosya açılmaz. Değerler sentetiktir. */

const { push } = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: {
    getLawyers: vi.fn(),
    searchDebtors: vi.fn(),
    getNextFileNumber: vi.fn(),
    createCase: vi.fn(),
    previewCekFormation: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/cases/new',
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

vi.mock('@/lib/api/interest-engine', () => ({
  interestEngineApi: {
    preview: vi.fn(async () => ({
      success: true,
      data: { estimatedInterest: 0, currentRate: 0, days: 0, interestType: 'LEGAL_3095' },
      cached: false,
    })),
  },
  InterestTypeCode: {
    LEGAL_3095: 'LEGAL_3095',
    COMMERCIAL_AVANS_3095_2_2: 'COMMERCIAL_AVANS_3095_2_2',
    COMMERCIAL_FIXED: 'COMMERCIAL_FIXED',
    CONTRACTUAL: 'CONTRACTUAL',
    MEVDUAT_TL_BANKALARCA: 'MEVDUAT_TL_BANKALARCA',
    MEVDUAT_TL_KAMU: 'MEVDUAT_TL_KAMU',
  },
  requiresFixedRate: () => false,
  formatRate: (r: number) => String(r),
}));

vi.mock('@/lib/api/fee-engine', () => ({
  feeEngineApi: {
    preview: vi.fn(async () => ({ success: false, error: { code: 'UNAVAILABLE', message: 'test' }, cached: false })),
  },
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: { id: 'u1', tenantId: 't1' }, loading: false }),
}));

vi.mock('@/components/debtor', () => ({
  DebtorStep: () => <div data-testid="stub-debtor-step" />,
}));

const mocked = api as unknown as Record<
  'getLawyers' | 'searchDebtors' | 'getNextFileNumber' | 'createCase' | 'get' | 'post',
  ReturnType<typeof vi.fn>
>;

const LOOKUPS = {
  takipTuru: [{ id: 'tt-nafaka', name: 'Nafaka', code: 'NAFAKA' }],
  asama: [{ id: 'as-1', name: 'Dosya Açıldı', code: 'DOSYA_ACILDI' }],
  risk: [],
  durumEtiketi: [],
  mahiyetTipi: [],
};

function routeApi() {
  mocked.getLawyers.mockResolvedValue([]);
  mocked.searchDebtors.mockResolvedValue([]);
  mocked.getNextFileNumber.mockResolvedValue('2026/1');
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/lookups')) return Promise.resolve({ data: { data: LOOKUPS } });
    if (u.startsWith('/cases/responsible-candidates')) {
      return Promise.resolve({ data: { data: [{ type: 'LAWYER', id: 'l1', displayName: 'Av. Bir', subtitle: '' }] } });
    }
    return Promise.resolve({ data: { data: [] } });
  });
  mocked.post.mockResolvedValue({ data: {} });
}

const DRAFT_KEY = 'case_wizard_draft:t1:u1';

const seed = (claimDraftItems: object[]) =>
  window.localStorage.setItem(
    DRAFT_KEY,
    JSON.stringify({
      currentStep: 5,
      caseData: { fileNumber: '2026/7', takipTuruId: 'tt-nafaka', startDate: '2026-09-01', currency: 'TRY', interestType: 'YASAL', interestTypeSelected: true },
      formSelection: { formCode: 'FORM_7', subFormCode: null },
      hesapTarihi: '2026-09-15',
      lawyers: [{ id: 'l1', name: 'Bir', surname: 'Avukat', isResponsible: true }],
      creditors: [{ id: 'c1', type: 'COMPANY', name: 'Müvekkil A.Ş.' }],
      caseDebtors: [{ debtorId: 'd1', role: 'ASIL_BORCLU', debtor: { id: 'd1', type: 'COMPANY', name: 'Borçlu Ltd.' } }],
      responsiblePerson: { type: 'LAWYER', id: 'l1' },
      claimDraftItems,
      tenantId: 't1',
      userId: 'u1',
      savedAt: new Date().toISOString(),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  routeApi();
  mocked.createCase.mockResolvedValue({ id: 'case-n' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it('üç ay eklenir; her ay kendi vadesi ve faiz başlangıcıyla ayrı kalem olarak gönderilir', async () => {
  seed([]);
  render(<NewCasePage />);
  const form = within(await screen.findByRole('region', { name: 'Nafaka aylarını ekle' }));
  const fill = (label: string, value: string) => fireEvent.change(form.getByLabelText(label), { target: { value } });
  fill('Nafaka türü', 'ISTIRAK');
  fill('Aylık tutar (TL)', '777,43');
  fill('İlk ay', '2026-01');
  fill('Son ay', '2026-03');
  fill('Ayın kaçında ödenir', '5');
  fireEvent.change(form.getByLabelText(/Karar tarihi/), { target: { value: '2026-02-20' } });
  fireEvent.click(form.getByRole('button', { name: '3 ayı ekle' }));
  expect(await screen.findByText('Eklenen Alacak Kalemleri (3)')).toBeInTheDocument();
  expect(screen.getAllByText('İştirak nafakası - Mart 2026').length).toBeGreaterThan(0);

  fireEvent.click(screen.getByRole('button', { name: 'Takibi Oluştur' }));
  await screen.findByRole('heading', { name: 'Masraf Talebi Gönderimi' });
  fireEvent.click(screen.getByRole('button', { name: 'Sadece Oluştur (Mail Sonra)' }));
  await waitFor(() => expect(mocked.createCase).toHaveBeenCalledTimes(1));
  const { dues } = mocked.createCase.mock.calls[0][0] as { dues: Array<Record<string, unknown>> };
  expect(dues.map((due) => [due.type, due.nafakaPeriodKey, Number(due.amount), due.dueDate, due.interestTypeCode, due.interestStartDate, due.description])).toEqual([
    ['PRINCIPAL', 'ISTIRAK::2026-01', 777.43, '2026-01-05', 'LEGAL_3095', '2026-02-20', 'İştirak nafakası - Ocak 2026'],
    ['PRINCIPAL', 'ISTIRAK::2026-02', 777.43, '2026-02-05', 'LEGAL_3095', '2026-02-20', 'İştirak nafakası - Şubat 2026'],
    ['PRINCIPAL', 'ISTIRAK::2026-03', 777.43, '2026-03-05', 'LEGAL_3095', '2026-03-05', 'İştirak nafakası - Mart 2026'],
  ]);
});

it('tek toplam olarak yazılmış nafaka kalemiyle istek gitmez; aylık ekleme bölümüne yönlendirilir', async () => {
  seed([{ id: 'k1', raw: { kalemTuru: 'NAFAKA_BIRIKIMIS', toplamTutar: 9000, bakiyeTutar: 9000, currency: 'TRY', vadeTarihi: '2026-02-01', takipOncesiFaiz: 'YASAL', takipSonrasiFaiz: 'YASAL' } }]);
  render(<NewCasePage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Takibi Oluştur' }));
  expect((await screen.findAllByText(/Nafaka tek kalem olarak yazılmaz/)).length).toBeGreaterThan(0);
  expect(mocked.createCase).not.toHaveBeenCalled();
});
