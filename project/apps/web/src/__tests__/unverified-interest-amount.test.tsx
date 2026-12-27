/** Soru 56-A (owner kararı 27.12.2026): faiz tutarı iç ekranda uyarıyla görünür; yazdırılmaz, dosya olarak inmez; eski belge uyarıyla iner. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';
import { interestEngineApi } from '@/lib/api/interest-engine';
import { nativeStatementApi } from '@/lib/api/client-statement-native';
import { CaseDebtReport } from '@/components/reports/CaseDebtReport';
import { InterestReport } from '@/components/reports/InterestReport';
import { FaizDokumuPanel } from '@/components/interest/FaizDokumuPanel';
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
      fireEvent.change(screen.getByPlaceholderText('Dosya ID girin...'), { target: { value: 'd' } });
      fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
      expect((await screen.findAllByText(/777,43/)).length).toBeGreaterThan(0);
      expect(screen.queryAllByTestId('unverified-interest')).toHaveLength(verified ? 0 : 1);
      cleanup();
    }
  });
});

describe('faiz dökümü ve hesaplayıcı', () => {
  it('döküm: tutar uyarıyla görünür; Yazdır kapalıdır, nedeni yazar ve bölüm yazdırmaya girmez', async () => {
    vi.spyOn(interestEngineApi, 'calculateForCase').mockResolvedValue({
      segments: [{ periodStart: '2026-01-01', periodEnd: '2026-02-01', days: 31, rate: 0.24, rateSource: 'sentetik', principal: 1000, segmentInterest: 777.43 }],
      totalInterest: 777.43, totalDue: 1777.43, asOfDate: '2026-02-01', policyWarnings: [], auditLogId: 'kayit-1',
    } as never);
    const { container } = wrap(<FaizDokumuPanel caseId="d" defaultExpanded />);
    const button = (await screen.findByRole('button', { name: /Yazdır/ })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('unverified-interest')).toBeTruthy();
    expect(page()).toContain('faiz tutarı yazdırılamaz ve dosya olarak indirilemez');
    expect(container.querySelector('.print\\:hidden')?.textContent).toContain('777,43');
  });

  it('hesaplayıcı: sonuç uyarıyla görünür, CSV indirme yoktur', async () => {
    vi.spyOn(apiClient, 'post').mockResolvedValue({ data: { success: true, result: { segments: [], totalInterest: 777.43, totalDue: 1777.43 } } } as never);
    render(<InterestCalculator caseId="d" initialPrincipal={1000} initialDate="2025-01-01" />);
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

  it('kayıtlı belge yoksa bölüm görünmez', async () => {
    stub([]);
    const { container } = render(<SavedCaseDocuments caseId="d" />);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
