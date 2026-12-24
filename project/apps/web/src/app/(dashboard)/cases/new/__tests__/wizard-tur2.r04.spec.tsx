import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import NewCasePage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R04 (sihirbaz, 2. tur) — gerçek sayfa; yalnız ağ, yönlendirme, borçlu adımı ve kalem formu taklittir:
 *  1. "Genel Alacak" kalemi listede ve istekte adıyla gider.
 *  2. Taslak belgeye giden borçlu: seçili adres; kapsam dışı kayıtlı borçluda yazılan ad.
 *  3. Borçlu adımında yeni eklenen adres seçildiyse istekte de gider.
 *  8. Avukat adımında bürodaki avukatlardan seçilebilir; seçilemiyorsa nedeni doğru yazar.
 */
const { push, form, step } = vi.hoisted(() => ({
  push: vi.fn(),
  form: { props: null as any },
  step: { props: null as any },
}));

vi.mock('@/lib/api', () => ({
  api: {
    getLawyers: vi.fn(), getCaseLawyerCandidates: vi.fn(), searchDebtors: vi.fn(), getNextFileNumber: vi.fn(), createCase: vi.fn(),
    previewCekFormation: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn(),
  },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }), useSearchParams: () => new URLSearchParams(''), usePathname: () => '/cases/new',
}));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1' }, loading: false }) }));
vi.mock('@/components/debtor', () => ({ DebtorStep: (props: any) => { step.props = props; return <div data-testid="borclu-adimi" />; } }));
vi.mock('@/components/claim-item', async (original) => ({
  ...(await original<typeof import('@/components/claim-item')>()),
  ProfessionalClaimItemForm: (props: any) => { form.props = props; return <div data-testid="kalem-formu" />; },
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const DRAFT_KEY = 'case_wizard_draft:t1:u1';
const adres = (id: string, isPrimary = false) => ({ id, street: `Sentetik Sokak ${id}`, city: 'Ankara', district: 'Çankaya', isPrimary });
const BORCLU = { id: 'd1', type: 'COMPANY', name: 'Borçlu Ltd.', debtorAddresses: [adres('a1', true), adres('a2')] };
const AVUKATLAR = [
  { id: 'l1', name: 'Bir', surname: 'Avukat', isActive: true, isDefaultForNewCases: false, canSign: true, tckn: '10000000146' },
  { id: 'l2', name: 'İki', surname: 'Avukat', isActive: false, isDefaultForNewCases: false },
];
const kalem = (raw: object) => ({
  id: 'k1',
  raw: { toplamTutar: 10000, bakiyeTutar: 10000, currency: 'TRY', vadeTarihi: '2026-02-01', takipOncesiFaiz: 'YOK', takipSonrasiFaiz: 'YOK', faizsizGerekce: 'test', ...raw },
});

function seed(extra: object = {}) {
  window.localStorage.setItem(DRAFT_KEY, JSON.stringify({
    currentStep: 5,
    caseData: { fileNumber: '2026/7', takipTuruId: 'tt-ilamsiz', startDate: '2026-09-01', currency: 'TRY', interestType: 'YASAL', interestTypeSelected: true },
    formSelection: { formCode: 'FORM_7', subFormCode: null },
    hesapTarihi: '2026-09-15',
    lawyers: [{ id: 'l1', name: 'Bir', surname: 'Avukat', isResponsible: true }],
    creditors: [{ id: 'c1', type: 'COMPANY', name: 'Müvekkil A.Ş.' }],
    caseDebtors: [{ debtorId: 'd1', role: 'ASIL_BORCLU', debtor: BORCLU, selectedAddressId: 'a2' }],
    responsiblePerson: { type: 'LAWYER', id: 'l1' },
    claimDraftItems: [kalem({ kalemTuru: 'ASIL_ALACAK' })],
    tenantId: 't1', userId: 'u1', savedAt: new Date().toISOString(),
    ...extra,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  form.props = null; step.props = null;
  window.localStorage.clear();
  window.history.replaceState(null, '', '/cases/new');
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  mocked.getLawyers.mockResolvedValue(AVUKATLAR);
  mocked.searchDebtors.mockResolvedValue({ data: [BORCLU] });
  mocked.getNextFileNumber.mockResolvedValue('2026/1');
  mocked.get.mockImplementation((url: string) => Promise.resolve({
    data: {
      data: String(url).startsWith('/lookups')
        ? { takipTuru: [{ id: 'tt-ilamsiz', name: 'İlamsız Genel Haciz', code: 'ILAMSIZ_GENEL' }], asama: [{ id: 'as-1', name: 'Dosya Açıldı', code: 'DOSYA_ACILDI' }], risk: [], durumEtiketi: [], mahiyetTipi: [] }
        : String(url).startsWith('/cases/responsible-candidates') ? [{ type: 'LAWYER', id: 'l1', displayName: 'Av. Bir', subtitle: '' }] : [],
    },
  }));
  mocked.post.mockResolvedValue({ data: {} });
  mocked.createCase.mockResolvedValue({ id: 'case-new' });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); window.history.replaceState(null, '', '/'); });

async function gonder() {
  fireEvent.click(await screen.findByRole('button', { name: 'Takibi Oluştur' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Sadece Oluştur (Mail Sonra)' }));
  await waitFor(() => expect(mocked.createCase).toHaveBeenCalledTimes(1));
  return mocked.createCase.mock.calls[0][0];
}

describe('kalem adı', () => {
  it('"Genel Alacak" listede ve dosya açma isteğinde adıyla yazılır', async () => {
    seed();
    render(<NewCasePage />);
    expect(await screen.findByText('Genel Alacak')).toBeTruthy();
    const body = await gonder();
    expect(body.dues.map((d: any) => [d.type, d.description])).toEqual([['PRINCIPAL', 'Genel Alacak']]);
    expect(JSON.stringify(body)).not.toContain('türü seçilmelidir');
  });

  it('eski taslaktan gelen doğrulama iletisi kalem adı olarak gösterilmez ve gönderilmez', async () => {
    const due = { type: 'PRINCIPAL', description: 'Alacak kalemi türü seçilmelidir.', amount: '10000', dueDate: '2026-02-01', interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'test' };
    seed({ claimDraftItems: [], dues: [due] });
    render(<NewCasePage />);
    expect(await screen.findByText('Genel Alacak')).toBeTruthy();
    expect(JSON.stringify(await gonder())).not.toContain('türü seçilmelidir');
  });
});

describe('taslak belgenin borçlusu', () => {
  it('seçili adres ve kapsam dışı borçluda yazılan ad forma gider', async () => {
    const typed = { id: 'kimlik-ref:x', type: 'INDIVIDUAL', name: 'Yazılan Ad', identityNo: '10000000146' };
    seed({ caseDebtors: [
      { debtorId: 'd1', role: 'ASIL_BORCLU', debtor: BORCLU, selectedAddressId: 'a2' },
      { debtorId: 'kimlik-ref:x', identityNo: '10000000146', role: 'ASIL_BORCLU', debtor: typed },
    ] });
    render(<NewCasePage />);
    await waitFor(() => expect(form.props?.debtors?.[0]).toMatchObject({ name: 'Borçlu Ltd.', address: 'Sentetik Sokak a2', city: 'Ankara', district: 'Çankaya' }));
    expect(form.props.debtors[1]).toMatchObject({ name: 'Yazılan Ad', identityNo: '10000000146', address: '' });
    expect(form.props.debtors[1].addressNotice).toContain('dosya açılınca');
  });

  it('borçlu adımında eklenip seçilen yeni adres dosya açma isteğinde de gider', async () => {
    seed({ currentStep: 4 });
    render(<NewCasePage />);
    await waitFor(() => expect(step.props).toBeTruthy());
    await waitFor(() => expect(mocked.getNextFileNumber).toHaveBeenCalled());
    const [row] = step.props.selectedDebtors;
    act(() => step.props.onDebtorsChange([{ ...row, debtor: { ...BORCLU, debtorAddresses: [...BORCLU.debtorAddresses, adres('yeni')] } }]));
    act(() => step.props.onDebtorsChange([{ ...step.props.selectedDebtors[0], selectedAddressId: 'yeni' }]));
    fireEvent.click(screen.getByRole('button', { name: /^İleri/ }));
    expect((await gonder()).caseDebtors[0].selectedAddressId).toBe('yeni');
  });
});

describe('avukat adımı', () => {
  const ac = async () => { seed({ currentStep: 2, lawyers: [] }); render(<NewCasePage />); await screen.findByText(/Seçili Avukatlar/); };

  it('varsayılan avukat yokken bürodaki etkin avukat seçilip eklenir', async () => {
    await ac();
    const secim = await screen.findByLabelText('Bürodaki avukatlardan ekle') as HTMLSelectElement;
    expect([...secim.options].map((o) => o.textContent)).toEqual(['Avukat seçin…', 'Av. Bir Avukat']);
    fireEvent.change(secim, { target: { value: 'l1' } });
    await waitFor(() => expect(screen.queryByLabelText('Bürodaki avukatlardan ekle')).toBeNull());
    expect(screen.getByText('Av. Bir Avukat')).toBeTruthy();
    // Taslak tarayıcıda saklanır: seçim için gerekmeyen kimlik numarası taslağa girmez.
    await waitFor(() => expect(window.localStorage.getItem(DRAFT_KEY)).toContain('"l1"'));
    expect(window.localStorage.getItem(DRAFT_KEY)).not.toContain('10000000146');
  });

  it('büroda etkin avukat yoksa bunu yazar', async () => {
    mocked.getLawyers.mockResolvedValue([AVUKATLAR[1]]);
    await ac();
    expect(await screen.findByText(/Büroda seçilebilecek etkin avukat kaydı yok/)).toBeTruthy();
  });

  it('liste okunamadıysa "avukat yok" demez', async () => {
    mocked.getLawyers.mockRejectedValue(Object.assign(new Error('x'), { status: 500 }));
    await ac();
    expect(await screen.findByText(/Avukat listesi yüklenemedi/)).toBeTruthy();
    expect(screen.queryByText(/etkin avukat kaydı yok/)).toBeNull();
  });
});
