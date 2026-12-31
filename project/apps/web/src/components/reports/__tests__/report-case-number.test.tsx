import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CaseDebtReport } from '../CaseDebtReport';
import { CollectionHistoryReport } from '../CollectionHistoryReport';
import { InterestReport } from '../InterestReport';
import { buildApiHttpError } from '@/lib/api-error';
import { api } from '@/lib/api';

/** D09-4: rapor ekranı dosya numarasıyla çalışır; sistem kimliği istemez. Bütün değerler sentetiktir. */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn() } }));
const get = vi.mocked(api.get);

const DEBT = {
  caseInfo: { id: 'd1', fileNumber: 'SENTETIK-1', clientName: 'Sentetik', status: 'DERDEST', openDate: '2026-01-01T00:00:00.000Z' },
  debtors: [],
  claimDetails: { principalAmount: 777.43, currency: 'TRY', interestAmount: 0, interestEndDate: '2026-02-01', expenseAmount: 0, feeAmount: 0, attorneyFeeAmount: 0, otherAmount: 0, totalClaim: 777.43 },
  collectionDetails: { totalCollected: 0, collectionCount: 0, byType: {} },
  balance: { remainingDebt: 777.43, remainingPrincipal: 777.43, remainingInterest: 0, remainingExpense: 0, remainingFee: 0, remainingAttorneyFee: 0 },
  calculationDate: '2026-02-01', generatedAt: '2026-02-01',
};
const INTEREST = {
  caseInfo: { id: 'd1', fileNumber: 'SENTETIK-1', principalAmount: 777.43, currency: 'TRY' },
  interestDetails: { type: 'YASAL', rate: 9, startDate: '2026-01-01', endDate: '2026-02-01', days: 31, calculatedAmount: 1 },
  summary: { totalDays: 31, averageRate: 9, totalInterest: 1 }, generatedAt: '2026-02-01',
};
const NOT_FOUND = () => buildApiHttpError({ statusCode: 404, message: 'Dosya bulunamadı', error: 'Not Found' }, 404);
const match = (id: string, executionFileNumber: string | null = '2026/77') => ({ id, fileNumber: `BÜRO-${id}`, executionFileNumber, clientName: `Müvekkil ${id}` });
/** `matches`: numara aramasının sonucu; rapor yalnız gerçek kimlikle döner. */
const serve = (matches: ReturnType<typeof match>[], report: object) => get.mockImplementation((async (url: string) => {
  if (url.startsWith('/reports/cases-with-summary?fileNo=')) return { data: { data: matches } };
  if (/^\/reports\/(case-debt|interest)\/d\d\?/.test(url)) return { data: { data: report } };
  if (url.startsWith('/reports/collection-history')) return { data: { data: { collections: [], summary: {}, byChannel: [], bySource: [], byMonth: [], currency: 'TRY' } } };
  if (url.startsWith('/reports/debt-change/')) return new Promise(() => undefined);
  throw NOT_FOUND();
}) as never);
const calculate = (text: string) => {
  fireEvent.change(screen.getByLabelText('Dosya numarası'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
};
const urls = () => get.mock.calls.map(([url]) => String(url));

beforeEach(() => {
  get.mockReset();
});

describe.each([
  ['borç', CaseDebtReport, DEBT, 'case-debt'],
  ['faiz', InterestReport, INTEREST, 'interest'],
] as const)('%s raporu dosya numarasıyla', (_ad, Report, body, yol) => {
  it('icra dosya numarası dosyaya çevrilir ve rapor gelir', async () => {
    serve([match('d1')], body);
    render(<Report />);
    calculate(' 2026/77 ');
    await waitFor(() => expect(urls().some((url) => url.startsWith(`/reports/${yol}/d1?`))).toBe(true));
    expect(urls()[0]).toBe('/reports/cases-with-summary?fileNo=2026%2F77');
    expect((await screen.findAllByText(/SENTETIK-1|31 gün/)).length).toBeGreaterThan(0);
  });

  it('eğik çizgisiz büro numarası da bulunur', async () => {
    serve([match('d1')], body);
    render(<Report />);
    calculate('BÜRO-1');
    await waitFor(() => expect(urls().some((url) => url.startsWith(`/reports/${yol}/d1?`))).toBe(true));
    expect(screen.queryByText('Dosya bulunamadı')).toBeNull();
  });

  it('aynı numarada birden çok dosya varsa seçtirir, kendiliğinden seçmez', async () => {
    serve([match('d1'), match('d2')], body);
    render(<Report />);
    calculate('2026/77');
    const second = await screen.findByRole('button', { name: /BÜRO-d2.*Müvekkil d2/ });
    expect(urls().some((url) => url.startsWith(`/reports/${yol}/`))).toBe(false);
    fireEvent.click(second);
    await waitFor(() => expect(urls().some((url) => url.startsWith(`/reports/${yol}/d2?`))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: /BÜRO-d2/ })).toBeNull());
  });

  it('bulunmayan ya da görme yetkisi olmayan numara aynı yanıtı alır', async () => {
    serve([], body);
    render(<Report />);
    calculate('2026/99');
    expect(await screen.findByText('Dosya bulunamadı')).toBeInTheDocument();
  });
});

it.each(['.', '..', ' .. '])('yalnız noktadan oluşan giriş (%s) adresi bozmaz; dosya bulunamadı yazılır (D09-Y6)', async (text) => {
  serve([], DEBT);
  render(<CaseDebtReport />);
  calculate(text);
  expect(await screen.findByText('Dosya bulunamadı')).toBeInTheDocument();
  expect(urls().filter((url) => url.startsWith('/reports/case-debt'))).toEqual([]);
});

it('tutarı okunamayan ana para sıfır değil "Hesaplanamadı" yazılır (D09-Y4)', async () => {
  serve([match('d1')], { ...INTEREST, caseInfo: { ...INTEREST.caseInfo, principalAmount: null } });
  render(<InterestReport />);
  calculate('2026/77');
  expect(await screen.findByText('Hesaplanamadı')).toBeInTheDocument();
});

it('tahsilat geçmişi süzgeci dosya numarasını kabul eder; bulunmayan numarada liste göstermez', async () => {
  serve([match('d1')], {});
  render(<CollectionHistoryReport />);
  fireEvent.click(await screen.findByRole('button', { name: /Filtrele/ }));
  const ara = (text: string) => {
    fireEvent.change(screen.getByLabelText('Dosya numarası'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: /^(Ara|Filtrele|Uygula|Listele)$/ }));
  };
  ara('2026/77');
  await waitFor(() => expect(urls().some((url) => url.startsWith('/reports/collection-history?caseId=d1'))).toBe(true));
  serve([], {});
  const before = urls().filter((url) => url.startsWith('/reports/collection-history')).length;
  ara('2026/99');
  expect(await screen.findByText('Dosya bulunamadı')).toBeInTheDocument();
  expect(urls().filter((url) => url.startsWith('/reports/collection-history'))).toHaveLength(before);
});
