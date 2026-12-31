/** Soru 56-A (owner kararı 27.12.2026): faiz tutarı iç ekranda uyarıyla görünür; yazdırılmaz, dosya olarak inmez; eski belge uyarıyla iner. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';
import { nativeStatementApi } from '@/lib/api/client-statement-native';
import { CaseDebtReport } from '@/components/reports/CaseDebtReport';
import { InterestReport } from '@/components/reports/InterestReport';
import { HesapOzetiPanel } from '@/components/finance/HesapOzetiPanel';
import { InterestCalculator } from '@/components/case/interest-calculator';
import { SavedCaseDocuments } from '@/components/case/SavedCaseDocuments';
import { InternalInterest } from '@/components/client-accounting/InternalInterest';
import { NativeClientStatementSection } from '@/components/client-accounting/NativeClientStatementSection';

vi.mock('@/lib/api', () => ({ api: { get: vi.fn() } }));
vi.mock('@/lib/error-reporter', () => ({ reportClientError: vi.fn() }));

const createObjectURL = vi.fn(() => 'blob:sentetik');
beforeEach(() => {
  createObjectURL.mockClear();
  Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const wrap = (node: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const page = () => (document.body.textContent ?? '').replace(/\s/g, ' ');

const debt = (interestVerified: boolean) => ({
  caseInfo: { id: 'd', fileNumber: 'S-1', clientName: 'A', status: 'DERDEST', openDate: '2026-01-01' }, debtors: [],
  claimDetails: { principalAmount: 1000, currency: 'TRY', interestAmount: 777.43, interestVerified, interestEndDate: '2026-06-01', expenseAmount: 0, feeAmount: 0, attorneyFeeAmount: 0, otherAmount: 0, totalClaim: 1777.43 },
  collectionDetails: { totalCollected: 0, collectionCount: 0, allocationVerified: true, byType: {} },
  balance: { remainingDebt: 1777.43, remainingPrincipal: 1000, remainingInterest: 777.43, remainingExpense: 0, remainingFee: 0, remainingAttorneyFee: 0 },
  calculationDate: '2026-06-01', generatedAt: '2026-06-01',
});
const interest = (interestVerified: boolean) => ({
  caseInfo: { id: 'd', fileNumber: 'S-1', principalAmount: 1000, currency: 'TRY' },
  interestDetails: { type: 'YASAL', rate: 9, startDate: '2026-01-01', endDate: '2026-02-01', days: 31, calculatedAmount: 777.43, interestVerified },
  summary: { totalDays: 31, averageRate: 9, totalInterest: 777.43 }, generatedAt: '2026-02-01',
});

describe('raporlar', () => {
  it.each([['borç', CaseDebtReport, debt], ['faiz', InterestReport, interest]] as const)('%s raporu: tutar uyarıyla görünür; doğrulanmışsa uyarı yoktur', async (_ad, Report, body) => {
    for (const verified of [false, true]) {
      vi.mocked(api.get).mockResolvedValue({ data: { data: body(verified) } } as never);
      render(<Report />);
      fireEvent.change(screen.getByPlaceholderText('Dosya numarası girin...'), { target: { value: 'd' } });
      fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
      expect((await screen.findAllByText(/777,43/)).length).toBeGreaterThan(0);
      expect(screen.queryAllByTestId('unverified-interest')).toHaveLength(verified ? 0 : 1);
      cleanup();
    }
  });
});

describe('kapak hesabı: oran uyarısı', () => {
  const ac = async (ek: object) => {
    const body = debt(false);
    vi.mocked(api.get).mockResolvedValue({ data: { data: { ...body, claimDetails: { ...body.claimDetails, ...ek } } } } as never);
    render(<CaseDebtReport />);
    fireEvent.change(screen.getByPlaceholderText('Dosya numarası girin...'), { target: { value: 'd' } });
    fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
    expect((await screen.findAllByText(/777,43/)).length).toBeGreaterThan(0);
    return screen.queryAllByTestId('unverified-interest').length;
  };
  it.each([
    ['bütün dönemler doğrulanmış', { interestRatesVerified: true }, 0],
    ['tek dönem bile doğrulanmamış', { interestRatesVerified: false }, 1],
    ['bilgi gelmedi (eski sunucu)', {}, 1],
  ])('%s', async (_ad, ek, sayi) => { expect(await ac(ek)).toBe(sayi); });
});

describe('faiz dökümü ve hesaplayıcı', () => {
  // Dosyanın faiz dökümü artık Hesap Özeti'ndedir (ayrı Faiz Dökümü paneli kaldırıldı)
  it.each([[777.43, true], [0, false]] as const)('Hesap Özeti dökümü: faiz %s iken uyarı ve yazdırma kapısı %s', async (faiz, kapali) => {
    const donemler = faiz ? [{ alacakId: 'a', alacak: null, asama: 'TAKIP_ONCESI', baslangic: '2026-01-01', bitis: '2026-02-01', gun: 31, oranYuzde: 24, matrah: 1000, tutar: faiz, kaynak: 'sentetik' }] : [];
    vi.spyOn(apiClient, 'get').mockImplementation((async (url: string) => ({ data: String(url).includes('calculation-summary') ? {
      caseId: 'd', hesapTarihi: '2026-02-01', takipTarihi: '2026-02-01', kalemTuru: 'ASIL_ALACAK', asilAlacak: 1000, tazminat: 0, komisyon: 0, takipOncesiFaiz: 0, takipTutari: 1000,
      basvurmaHarci: 0, vekaletHarci: 0, pesinHarc: 0, dosyaGideri: 0, tebligatGideri: 0, vekaletPulu: 0, icraMasraflari: 0, pesinHarcDahilTahsilHarci: 0, pesinHarcHaricTahsilHarci: 0,
      vekaletUcreti: 0, takipSonrasiFaiz: 0, toplamBorc: 1000, sonBorc: 1000, toplamTahsilat: 0, kalanBorc: 1000, kalanAnapara: 1000, mahsupDetaylari: [], faizSegmentleri: { takipOncesi: [], takipSonrasi: [] }, tahsilOranlari: [],
      motorHesabi: { durum: 'HESAPLANDI', hesapGunu: '2026-02-01', gerekceler: [], faizIstenmiyor: !faiz, motorSurumu: '2', kuralSurumu: 'v2', oranTablosuSurumu: 'x', paraBirimleri: [{
        paraBirimi: 'TRY', durum: 'HESAPLANDI', gerekceler: [], asilAlacak: 1000, takipOncesiFaiz: faiz, takipSonrasiFaiz: 0, toplamFaiz: faiz, masrafVeFeri: 0, toplamBorc: 1000 + faiz, borcaSayilanTahsilat: 0,
        borcuAsanTahsilat: 0, sonrakiTahsilat: 0, kayitliFaizDahil: 0, kayitliFaizHaric: 0, kalanAnapara: 1000, kalanFaiz: faiz, kalanBorc: 1000 + faiz, uyarilar: [], donemler }] },
    } : null })) as never);
    wrap(<HesapOzetiPanel caseId="d" />);
    await screen.findByTestId('motor-hesabi');
    expect(screen.queryAllByTestId('unverified-interest')).toHaveLength(kapali ? 1 : 0);
    expect(screen.getByTestId('hesap-ozeti').classList.contains('print:hidden')).toBe(kapali);
    expect(page().includes('777,43')).toBe(kapali);
  });

  it('hesaplayıcı: sonuç uyarıyla görünür, CSV indirme yoktur', async () => {
    vi.spyOn(apiClient, 'post').mockResolvedValue({ data: { success: true, data: { segments: [], estimatedInterest: 777.43, currentRate: 24, days: 1, interestType: 'CONTRACTUAL' } } } as never);
    render(<InterestCalculator initialPrincipal={1000} initialDate="2025-01-01" />);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Hesapla' }));
    expect(await screen.findByTestId('unverified-interest')).toBeTruthy();
    expect(page()).toContain('777,43');
    expect(screen.queryByRole('button', { name: /CSV/ })).toBeNull();
  });
});

describe('müvekkil ekstresi', () => {
  it('iç ekranda tutar uyarıyla görünür', () => {
    render(<InternalInterest amount="777.43" currency="TRY" />);
    expect(page()).toMatch(/777,43.*Doğrulanmamış/);
  });

  it('eski sette uyarı görünür ve belge uyarıyla iner; yeni sette uyarı yoktur', async () => {
    const set = (id: string, amount: string | null) => ({
      id, clientId: 'm', status: 'ACTIVE', periodStart: '2026-10-01', periodEnd: '2026-10-31', sourceCutAt: '2026-11-01', memberCount: 1, memberHash: 'h',
      documents: [{ id: `${id}-d`, currency: 'TRY', renderHash: 'h', render: { currency: 'TRY', openingBalance: '0', closingBalance: '0', lines: [{ lineDate: '2026-10-31', label: 'Faiz', note: null, debit: '0', credit: '0', runningBalance: '0', isInformational: true, informationalAmount: amount, fileReference: null }] } }],
    });
    vi.spyOn(nativeStatementApi, 'pdf').mockResolvedValue(new Blob(['x']));
    for (const [amount, warned] of [['777.43', true], [null, false]] as const) {
      vi.spyOn(nativeStatementApi, 'list').mockResolvedValue([set('s', amount)] as never);
      wrap(<NativeClientStatementSection clientId="m" />);
      fireEvent.click(await screen.findByRole('button', { name: 'TRY PDF' }));
      expect((await screen.findByRole('status')).textContent).toMatch(warned ? /PDF indirildi\. Bu eski belge doğrulanmamış/ : /^PDF indirildi\.$/);
      expect(Boolean(screen.queryByRole('note'))).toBe(warned);
      cleanup();
    }
  });
});

describe('diskte kayıtlı eski belgeler', () => {
  const row = { id: 'b1', documentType: 'TAKIP_TALEBI', format: 'PDF', status: 'READY', filePath: 'x', fileName: 'eski.pdf', createdAt: '2026-01-01', interestUnverified: true };
  const stub = (rows: unknown[], warned = true) => vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url.endsWith('/download') ? new Response('x', { headers: warned ? { 'X-Faiz-Uyari': 'DOGRULANMAMIS_FAIZ' } : {} }) : Response.json(rows)));

  it('uyarı görünür, belge iner ve indirme sonrası uyarı yinelenir', async () => {
    stub([row, { ...row, id: 'dosyasiz', filePath: null }]);
    render(<SavedCaseDocuments caseId="d" />);
    const buttons = await screen.findAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Uyarıyla indir']);
    fireEvent.click(buttons[0]);
    expect((await screen.findByRole('status')).textContent).toMatch(/Belge indirildi\. Bu eski belge doğrulanmamış/);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('metni onaysız eski belge inmez, nedeni yazar', async () => {
    const message = 'Bu belge, içindeki metnin bugünkü onayından önce üretilmiş.';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/download') ? Response.json({ code: 'ESKI_BELGE_METNI_ONAYSIZ', message }, { status: 409 }) : Response.json([row]))));
    render(<SavedCaseDocuments caseId="d" />);
    fireEvent.click(await screen.findByRole('button'));
    expect((await screen.findByRole('status')).textContent).toBe(message);
  });

  it('kayıtlı belge yoksa bölüm görünmez', async () => {
    stub([]);
    const { container } = render(<SavedCaseDocuments caseId="d" />);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
