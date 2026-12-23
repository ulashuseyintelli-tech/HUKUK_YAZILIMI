import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import NewCasePage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R03 Z-9 (K-EK-20) + Y-17 — türü şahıstan şirkete dönmüş müvekkilde sihirbaz eski TCKN'yi değil VKN'yi gösterir;
 * kalem formuna (taslak takip talebinin kaynağı) kimlik, türüne uygun alanda gider. Gerçek sayfa render edilir; yalnız ağ,
 * yönlendirme ve kalem formu taklittir. Bütün numaralar sentetiktir.
 */
const captured = vi.hoisted(() => ({ props: null as any }));
vi.mock('@/components/claim-item', () => ({
  ProfessionalClaimItemForm: (props: any) => {
    captured.props = props;
    return null;
  },
}));
vi.mock('@/lib/api', () => ({
  api: { getLawyers: vi.fn(), searchDebtors: vi.fn(), getNextFileNumber: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn() },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/cases/new',
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock('@/lib/api/interest-engine', () => ({
  interestEngineApi: { preview: vi.fn() },
  InterestTypeCode: { LEGAL_3095: 'LEGAL_3095', COMMERCIAL_AVANS_3095_2_2: 'COMMERCIAL_AVANS_3095_2_2' },
  requiresFixedRate: () => false,
  formatRate: (r: number) => String(r),
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1' }, loading: false }) }));

const mocked = api as unknown as Record<'getLawyers' | 'searchDebtors' | 'getNextFileNumber' | 'get', ReturnType<typeof vi.fn>>;
const TCKN = '10000000146';
const VKN = '1234567890';
const SIRKET = { id: 'c-1', type: 'COMPANY', name: 'Sentetik A.Ş.', displayName: 'Sentetik A.Ş.', companyName: 'Sentetik A.Ş.', tckn: TCKN, vkn: VKN, identityNo: VKN, taxOffice: 'Deneme VD' };
const SAHIS = { id: 'c-2', type: 'PERSON', name: 'Sentetik Kişi', displayName: 'Sentetik Kişi', tckn: TCKN, vkn: null, identityNo: TCKN };
const DEBTORS = [
  { id: 'd-1', type: 'COMPANY', name: 'Borçlu Ltd.', displayName: 'Borçlu Ltd.', tckn: TCKN, vkn: VKN, taxOffice: 'Borçlu VD' },
  { id: 'd-2', type: 'INDIVIDUAL', name: 'Borçlu Kişi', displayName: 'Borçlu Kişi', tckn: TCKN, vkn: null },
];

function serve(clients: unknown[]) {
  mocked.getLawyers.mockResolvedValue([]);
  mocked.searchDebtors.mockResolvedValue(DEBTORS);
  mocked.getNextFileNumber.mockResolvedValue('2026/1');
  mocked.get.mockImplementation((url: string) => {
    if (String(url).startsWith('/clients')) return Promise.resolve({ data: { data: clients } });
    if (String(url).startsWith('/lookups')) {
      return Promise.resolve({ data: { data: { takipTuru: [{ id: 'tt', name: 'İlamsız', code: 'ILAMSIZ_GENEL' }], asama: [{ id: 'a', name: 'Açıldı', code: 'DOSYA_ACILDI' }], risk: [], durumEtiketi: [], mahiyetTipi: [] } } });
    }
    return Promise.resolve({ data: { data: [] } });
  });
}
const seedDraft = (state: Record<string, unknown>) =>
  window.localStorage.setItem(
    'case_wizard_draft:t1:u1',
    JSON.stringify({ formSelection: { formCode: 'FORM_7', subFormCode: null }, ...state, tenantId: 't1', userId: 'u1', savedAt: new Date().toISOString() }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  captured.props = null;
  window.localStorage.clear();
  window.history.replaceState(null, '', '/cases/new');
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('Z-9: müvekkil adımında kimlik etkin türe göre', () => {
  it('rehber satırı ve ayrıntı penceresi şirkette VKN gösterir, eski TCKN hiç görünmez', async () => {
    serve([SIRKET]);
    seedDraft({ currentStep: 3 });
    render(<NewCasePage />);

    expect(await screen.findByText('Sentetik A.Ş.')).toBeTruthy();
    expect(screen.getByText(VKN)).toBeTruthy();
    expect(screen.queryByText(TCKN)).toBeNull();

    fireEvent.click(screen.getByTitle('Düzenle'));
    const modal = screen.getAllByText('Sentetik A.Ş.').find((e) => e.tagName === 'H3')!.closest('.max-w-lg') as HTMLElement;
    expect(within(modal).getByText('VKN:').parentElement!.textContent).toBe(`VKN: ${VKN}`);
    expect(screen.queryByText(TCKN)).toBeNull();
  });

  it('seçili müvekkil kartı şirkette VKN gösterir', async () => {
    serve([SIRKET]);
    seedDraft({ currentStep: 3, creditors: [{ ...SIRKET, isNew: false }] });
    render(<NewCasePage />);

    expect(await screen.findByText(VKN)).toBeTruthy();
    expect(screen.queryByText(TCKN)).toBeNull();
  });

  it('VKN kaydı olmayan şirkette eski TCKN şirket kimliği gibi gösterilmez', async () => {
    serve([{ ...SIRKET, vkn: null, identityNo: null }]);
    seedDraft({ currentStep: 3 });
    render(<NewCasePage />);

    expect(await screen.findByText('Sentetik A.Ş.')).toBeTruthy();
    expect(screen.queryByText(TCKN)).toBeNull();
  });

  it('KONTROL: şahıs müvekkilde TCKN aynen görünür', async () => {
    serve([SAHIS]);
    seedDraft({ currentStep: 3 });
    render(<NewCasePage />);

    expect(await screen.findByText(TCKN)).toBeTruthy();
    fireEvent.click(screen.getByTitle('Düzenle'));
    expect(screen.getByText('TCKN:').parentElement!.textContent).toBe(`TCKN: ${TCKN}`);
  });
});

describe('Y-17: kalem formuna giden taraf kimliği türüne uygun alandadır', () => {
  it('şirketin VKN ve vergi dairesi vergi alanında, şahsın TCKN kimlik alanında; borçlularda da aynı', async () => {
    serve([SIRKET, SAHIS]);
    seedDraft({
      currentStep: 5,
      hesapTarihi: '2026-09-15',
      creditors: [{ ...SIRKET, isNew: false }, { ...SAHIS, isNew: false }],
      caseDebtors: [{ debtorId: 'd-1', role: 'BORCLU' }, { debtorId: 'd-2', role: 'KEFIL' }],
    });
    render(<NewCasePage />);

    await vi.waitFor(() => expect(captured.props?.debtors?.[0]?.name).toBe('Borçlu Ltd.'));
    const pick = (p: any) => ({ name: p.name, identityNo: p.identityNo, taxNo: p.taxNo, taxOffice: p.taxOffice });
    expect(captured.props.creditors.map(pick)).toEqual([
      { name: 'Sentetik A.Ş.', identityNo: '', taxNo: VKN, taxOffice: 'Deneme VD' },
      { name: 'Sentetik Kişi', identityNo: TCKN, taxNo: '', taxOffice: undefined },
    ]);
    expect(captured.props.debtors.map(pick)).toEqual([
      { name: 'Borçlu Ltd.', identityNo: '', taxNo: VKN, taxOffice: 'Borçlu VD' },
      { name: 'Borçlu Kişi', identityNo: TCKN, taxNo: '', taxOffice: undefined },
    ]);
  });

  it('Y-60: sunucunun gerçek (maskeli) liste yanıtıyla rehberden seçilen müvekkilin numarası forma maskeli ulaşır', async () => {
    // Belgeye basılmaması kalem formunun işidir: taslak-takip-talebi-kimlik-y17.test.tsx, Y-60.
    const maskeli = { ...SIRKET, tckn: '100****46', vkn: '123****90', identityNo: '123****90' };
    serve([maskeli]);
    seedDraft({ currentStep: 5, hesapTarihi: '2026-09-15', creditors: [{ ...maskeli, isNew: false }] });
    render(<NewCasePage />);

    await vi.waitFor(() => expect(captured.props?.creditors?.[0]?.name).toBe('Sentetik A.Ş.'));
    expect(captured.props.creditors[0]).toMatchObject({ type: 'COMPANY', identityNo: '', taxNo: '123****90' });
  });
});
