import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import NewCasePage from '../page';
import { api } from '@/lib/api';

/**
 * Elle girilen çek / senet kaydı kapalıyken (varsayılan) seri no, banka ve ibraz dayanağı gönderilen istekte yer almaz; bilgi sessizce
 * kaybolurdu. Son adımda, "Takibi Oluştur" düğmesinin hemen üstünde hangi bilgilerin kaydedilmeyeceği yazar. İstek ve bayrak değişmez.
 * Gerçek sayfa render edilir; yalnız ağ, yönlendirme ve borçlu adımının tarama bileşeni taklittir.
 */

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
  takipTuru: [{ id: 'tt-ilamsiz', name: 'İlamsız Genel Haciz', code: 'ILAMSIZ_GENEL' }],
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

const KEY = 'case_wizard_draft:t1:u1';
const COMMON = { toplamTutar: 10000, bakiyeTutar: 10000, currency: 'TRY', vadeTarihi: '2026-02-01', limitationCheckedKey: 'ILAMSIZ||2026-02-01', takipOncesiFaiz: 'YOK', takipSonrasiFaiz: 'YOK', faizsizGerekce: 'test' };
const CEK = { ...COMMON, kalemTuru: 'CEK', cekBilgileri: { ibrazTarihi: '2026-02-03', ibrazDayanagi: 'sentetik banka şerhi', duzenlemeYeri: '', cekSeriNo: 'SENTETIK-CEK-7', hesapNo: '', bankaVeSube: 'Sentetik Bankası - Deneme Şubesi', cekiImzalayanlar: '' } };
const SENET = { ...COMMON, kalemTuru: 'SENET', senetBilgileri: { senetNo: 'SENTETIK-SENET-9', duzenlemeYeri: '', duzenlemeTarihi: '2026-01-05' } };
const FATURA = { ...COMMON, kalemTuru: 'FATURA', faturaBilgileri: { faturaNo: 'FTR-9', faturaTarihi: '2026-01-05' } };

function open(...raws: object[]) {
  routeApi();
  mocked.createCase.mockResolvedValue({ id: 'case-new' });
  window.localStorage.setItem(KEY, JSON.stringify({
    currentStep: 5,
    caseData: { fileNumber: '2026/7', takipTuruId: 'tt-ilamsiz', startDate: '2026-09-01', currency: 'TRY', interestType: 'YASAL', interestTypeSelected: true },
    formSelection: { formCode: 'FORM_7', subFormCode: null },
    hesapTarihi: '2026-09-15',
    lawyers: [{ id: 'l1', name: 'Bir', surname: 'Avukat', isResponsible: true }],
    creditors: [{ id: 'c1', type: 'COMPANY', name: 'Müvekkil A.Ş.' }],
    caseDebtors: [{ debtorId: 'd1', role: 'ASIL_BORCLU', debtor: { id: 'd1', type: 'COMPANY', name: 'Borçlu Ltd.' } }],
    responsiblePerson: { type: 'LAWYER', id: 'l1' },
    claimDraftItems: raws.map((raw, i) => ({ id: `k${i}`, raw })),
    tenantId: 't1', userId: 'u1', savedAt: new Date().toISOString(),
  }));
  render(<NewCasePage />);
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/cases/new');
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); window.history.replaceState(null, '', '/'); });

describe('sihirbaz — kaydedilmeyen çek / senet bilgisi', () => {
  it('kaydetmeden önce hangi bilgilerin kaydedilmeyeceğini söyler; ölçüm: bu bilgiler gönderilen istekte yoktur', async () => {
    open(CEK, SENET);
    await screen.findByRole('button', { name: 'Takibi Oluştur' });
    const notice = (screen.queryByTestId('unsaved-instrument-notice')?.textContent ?? '');
    fireEvent.click(screen.getByRole('button', { name: 'Takibi Oluştur' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sadece Oluştur (Mail Sonra)' }));
    await waitFor(() => expect(mocked.createCase).toHaveBeenCalledTimes(1));
    const sent = JSON.stringify(mocked.createCase.mock.calls[0]);
    expect(sent).toContain('10000');
    for (const lost of ['SENTETIK-CEK-7', 'Sentetik Bankası', 'sentetik banka şerhi', 'SENTETIK-SENET-9', '2026-02-03', '2026-01-05']) expect([lost, sent.includes(lost)]).toEqual([lost, false]);
    expect(notice).toContain('KAYDEDİLMEYECEK: çekte çek seri no, banka ve şube, ibraz günü, ibraz gününün dayanağı; senette senet no, düzenleme tarihi.');
  });

  it('çek / senet bilgisi yoksa uyarı görünmez', async () => {
    open(FATURA);
    await screen.findByRole('button', { name: 'Takibi Oluştur' });
    expect(screen.queryByTestId('unsaved-instrument-notice')).toBeNull();
  });
});
