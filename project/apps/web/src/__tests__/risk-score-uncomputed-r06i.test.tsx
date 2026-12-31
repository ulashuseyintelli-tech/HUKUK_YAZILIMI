/** S30-A: borcu hesaplanamayan dosyada risk puanı ve tahsilat olasılığı yerine "Hesaplanamadı" yazar; %0 ya da 0 puan gösterilmez. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReportsPage from '@/app/(dashboard)/reports/page';
import { CaseSummaryCard } from '@/components/case/CaseSummaryCard';
import { AiSuggestionsModal } from '@/components/ui/AiSuggestionsModal';
import { api } from '@/lib/api';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/reports' }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }) }));
afterEach(() => vi.restoreAllMocks());

const card = (riskScore?: number | null) =>
  render(<CaseSummaryCard fileNumber="2026/1" caseStatus="DERDEST" isAutomationEnabled={false} hasUyapWarning={false} riskScore={riskScore} />);

it.each([[null], [undefined]])('dosya kartı: puan %s ise yüzde sıfır yazılmaz', (score) => {
  const { container } = card(score);
  expect(screen.getByText('Hesaplanamadı')).toBeTruthy();
  expect(container.textContent).not.toMatch(/%\s*0/);
});

it('dosya kartı: gerçek sıfır puan yine %0 görünür', () => {
  expect(card(0).container.textContent).toContain('%0');
});

it('tahmin penceresi olasılık yerine nedeni yazar', () => {
  const unavailableReason = 'Tahsilat olasılığı hesaplanamadı. Faiz hesaplanamadı: faiz türü eksik.';
  const { container } = render(<AiSuggestionsModal isOpen onClose={vi.fn()} suggestions={[]} loading={false} error={null} caseFileNumber="2026/1"
    prediction={{ collectionProbability: null, estimatedDays: null, riskFactors: [], recommendations: [], unavailableReason }} />);
  fireEvent.click(screen.getByRole('button', { name: /Tahmin/ }));
  expect(screen.getByText(unavailableReason)).toBeTruthy();
  expect(container.textContent).not.toMatch(/%\d|null|\d+ gün/);
});

it('risk raporu: puansız dosya 0 puanla yeşil görünmez', async () => {
  vi.spyOn(api as any, 'get').mockImplementation(async (url: unknown) => (url === '/reports/risk'
    ? { data: { data: { summary: [], cases: [{ fileNumber: '2026/7', riskScore: null }, { fileNumber: '2026/8', riskScore: 0 }] } } }
    : url === '/reports/dashboard' ? { data: { data: { totalCases: 0, activeCases: 0, closedCases: 0, totalCollection: 0, byTakipTuru: [] } } } : { data: { data: [] } }) as never);
  render(<ReportsPage />);
  fireEvent.click(await screen.findByRole('button', { name: /Risk Analizi/ }));
  await waitFor(() => expect(screen.getByText('2026/7')).toBeTruthy());
  const satir = (no: string) => screen.getByText(no).closest('.justify-between')!.textContent;
  expect(satir('2026/7')).toBe('2026/7Hesaplanamadı');
  expect(satir('2026/8')).toBe('2026/80');
});
