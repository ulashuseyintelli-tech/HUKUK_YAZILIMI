import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import ReportsPage from '../page';
import { VIEW_SCOPE_TEXT, VIEW_SCOPE_UNAVAILABLE } from '@/components/scope/ViewScopeBadge';
import { api } from '@/lib/api';

/**
 * FINAL R03 K-EK-09 — rapor toplamları sunucuda dosya görünüm kapsamıyla üretilir. Ekran, gösterdiği sayıların büro geneli mi
 * yoksa yalnız kullanıcının görebildiği dosyalar mı olduğunu yazar; kapsam bilgisi yoksa uydurmaz.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), getPersonelReport: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/components/dashboard/advanced-stats', () => ({ AdvancedStats: () => null }));
vi.mock('@/components/reports', () => ({
  ClientPerformanceReport: () => null, LawyerWorkloadReport: () => null, CustomReportBuilder: () => null, PdfExportModal: () => null, ScheduledReports: () => null,
  EmailReportModal: () => null, CaseDebtReport: () => null, InterestReport: () => null, CollectionHistoryReport: () => null,
}));
vi.mock('@/components/case/responsible-candidate-select', () => ({ ResponsibleCandidateSelect: () => null }));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn> };
const area = (mode: string) => ({ flagEnabled: mode !== 'OFF', resolution: mode === 'TENANT' ? 'ALLOW' : 'NONE', mode });
const STATS = { totalCases: 1, activeCases: 1, closedCases: 0, totalCollection: 100, byTakipTuru: [] };

function serve(scope: () => unknown) {
  mocked.get.mockImplementation((url: string) => {
    if (url === '/office/view-scope') return Promise.resolve(scope());
    if (url === '/reports/dashboard') return Promise.resolve({ data: { data: STATS } });
    return Promise.resolve({ data: { data: [] } });
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Raporlar — uygulanan dosya kapsamı görünür (K-EK-09)', () => {
  it.each(['BOUND', 'TENANT', 'OFF'] as const)('sunucu kapsamı %s: rapor başlığında aynı kapsam yazar', async (mode) => {
    serve(() => ({ data: { cases: area(mode), tasks: area('OFF'), expenses: area('OFF') } }));
    render(<ReportsPage />);
    const badge = await screen.findByTestId('view-scope-badge');
    expect(badge.textContent).toBe(VIEW_SCOPE_TEXT.cases[mode]);
    expect(badge.getAttribute('data-scope-mode')).toBe(mode);
    expect(await screen.findByText('Toplam Dosya')).toBeTruthy();
  });

  it('kapsam bilgisi alınamazsa büro geneli yazılmaz', async () => {
    serve(() => Promise.reject(new Error('ağ')));
    render(<ReportsPage />);
    expect((await screen.findByTestId('view-scope-badge')).textContent).toBe(VIEW_SCOPE_UNAVAILABLE);
    expect(await screen.findByText('Toplam Dosya')).toBeTruthy();
  });
});
