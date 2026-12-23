import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import DashboardPage from '../page';
import { VIEW_SCOPE_TEXT, VIEW_SCOPE_UNAVAILABLE } from '@/components/scope/ViewScopeBadge';
import { api } from '@/lib/api';

/**
 * FINAL-R03 Z-16 (K-EK-09) — dashboard'daki dosya sayaçları (istatistik kartları ve özet şeridi) sunucuda dosya görünüm
 * kapsamıyla üretilir. Başlık, sayaçların hangi kapsamı gösterdiğini TEK rozetle yazar; kapsam bilinmiyorsa uydurmaz.
 */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('@/lib/user-settings', () => ({
  useUserSettings: () => ({
    settings: { dashboardLocked: true, dashboardWidgets: { stats: true }, dashboardWidgetOrder: ['stats'] },
    updateSettings: vi.fn(),
  }),
}));
vi.mock('@/components/dashboard/activity-feed', () => ({ ActivityFeed: () => null }));
vi.mock('@/components/dashboard/upcoming-events', () => ({ UpcomingEvents: () => null }));
vi.mock('@/components/dashboard/recent-cases', () => ({ RecentCases: () => null }));
vi.mock('@/components/dashboard/favorite-cases', () => ({ FavoriteCases: () => null }));
vi.mock('@/components/dashboard/quick-summary', () => ({ QuickSummary: () => null }));
vi.mock('@/components/reminders/reminder-widget', () => ({ ReminderWidget: () => null }));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn> };
const area = (mode: string) => ({ flagEnabled: mode !== 'OFF', resolution: mode === 'TENANT' ? 'ALLOW' : 'NONE', mode });

function serve(scope: () => unknown) {
  mocked.get.mockImplementation((url: string) => {
    if (url === '/office/view-scope') return Promise.resolve(scope());
    if (url === '/cases/stats') {
      return Promise.resolve({ data: { total: 42, active: 30, closed: 12, thisMonth: 3, ownerless: 0, legalResponsibleMissing: 0 } });
    }
    return Promise.reject(new Error('bu testin konusu değil'));
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Dashboard — dosya sayaçlarının kapsamı görünür (Z-16, K-EK-09)', () => {
  it.each(['BOUND', 'TENANT', 'OFF'] as const)('sunucu kapsamı %s: başlıkta tek rozet aynı kapsamı yazar, sayaçlar görünür', async (mode) => {
    serve(() => ({ data: { cases: area(mode), tasks: area('OFF'), expenses: area('OFF') } }));
    render(<DashboardPage />);
    const badges = await screen.findAllByTestId('view-scope-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0].textContent).toBe(VIEW_SCOPE_TEXT.cases[mode]);
    expect(badges[0].parentElement!.textContent).toContain('Dosya sayaçları');
    expect(await screen.findByText('42')).toBeTruthy();
  });

  it('kapsam bilgisi alınamazsa büro geneli yazılmaz; sayaçlar etkilenmez', async () => {
    serve(() => Promise.reject(new Error('ağ')));
    render(<DashboardPage />);
    expect((await screen.findByTestId('view-scope-badge')).textContent).toBe(VIEW_SCOPE_UNAVAILABLE);
    expect(await screen.findByText('42')).toBeTruthy();
  });
});
