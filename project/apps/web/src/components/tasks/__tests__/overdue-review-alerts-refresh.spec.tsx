/**
 * Owner kararı 1-A — uyarı kutusu aynı sayfada bayat kalmaz: görev yazımından sonra ve açık sayfada aralıklı yeniden okunur.
 * İstemci (`api`) gerçektir; yalnız `fetch` sentetik sunucudur.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DashboardLayout from '@/app/(dashboard)/layout';
import TasksPage from '@/app/(dashboard)/tasks/page';
import { api } from '@/lib/api';
import { apiClient } from '@/lib/api/client';

vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ loading: false, isAuthenticated: true, user: { id: 'creator', tenantId: 'tenant', role: 'USER' } }) }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/tasks', useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/header', () => ({ Header: () => null }));
vi.mock('@/components/keyboard-shortcuts', () => ({ KeyboardShortcuts: () => null }));
vi.mock('@/components/quick-actions', () => ({ QuickActions: () => null }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));

const BOX = 'overdue-review-alerts';
const MINUTE = 60_000;
let awaiting: boolean;
let alertReads: number;
let failReads: boolean;
let gate: Promise<void> | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const task = () => ({
  id: 'g1', title: 'Sentetik kontrol', createdById: 'creator', priority: 'MEDIUM', createdAt: '2026-01-05T10:00:00Z',
  status: awaiting ? 'IN_PROGRESS' : 'COMPLETED', reviewRequired: true, reviewStatus: awaiting ? 'AWAITING' : 'APPROVED',
  reviewSubmittedByUserId: 'doer', reviewNote: null,
});

async function server(url: string | URL | Request, init?: RequestInit) {
  const path = String(url).split('/api')[1];
  if ((init?.method ?? 'GET') !== 'GET') { awaiting = false; return json(task()); }
  if (path === '/tasks/review-alerts') {
    alertReads++;
    const data = awaiting ? [{ id: 'g1', title: 'Sentetik kontrol', reviewSubmittedAt: '2026-11-16T11:00:00.000Z' }] : [];
    if (gate) await gate;
    return failReads ? json({ message: 'sentetik' }, 500) : json({ data });
  }
  if (path.startsWith('/tasks?')) {
    return json({ data: [task()], meta: { total: 1, page: 1, limit: 20, totalPages: 1, awaitingReview: awaiting ? 1 : 0, summary: { pending: 0, inProgress: 0, operationalOpen: 0 } } });
  }
  return json({ data: [] });
}

const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
};
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  awaiting = true; alertReads = 0; failReads = false; gate = null;
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'hidden');
});

it('Görevler sayfasında onaylanan işin uyarısı aynı sayfada kalkar', async () => {
  render(<DashboardLayout><TasksPage /></DashboardLayout>);
  await screen.findByTestId(BOX);
  fireEvent.click(await screen.findByRole('button', { name: 'Onayla' }));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Kontrol: onayla' })).getByRole('button', { name: 'Onayla' }));
  await waitFor(() => expect(screen.queryByTestId(BOX)).toBeNull());
  expect(alertReads).toBe(2);
});

describe('yeniden okuma', () => {
  const open = async () => {
    vi.useFakeTimers();
    render(<DashboardLayout>içerik</DashboardLayout>);
    await advance(0);
    expect(alertReads).toBe(1);
    expect(screen.getByTestId(BOX)).toBeInTheDocument();
  };

  it.each([
    ['kontrol kararı', () => api.reviewTask('g1', 'REQUEST_REVISION', 'Eksik')],
    ['kontrol işaretini kaldırma', () => api.setTaskReviewRequirement('g1', false, 'Gerekçe')],
    ['iptal', () => api.cancelTask('g1', 'Gerekçe')],
    ['pano / liste durum değişikliği', () => api.put('/tasks/g1', { status: 'PENDING' })],
    ['ikinci istemci', () => apiClient.request('/tasks/g1/complete', { method: 'POST' })],
  ])('%s sonrası uyarı yeniden okunur ve kalkar', async (_ad, write) => {
    await open();
    await act(async () => { await write(); });
    await advance(0);
    expect(screen.queryByTestId(BOX)).toBeNull();
    expect(alertReads).toBe(2);
  });

  it('görev okuması ve ilgisiz yazım yeniden okutmaz; art arda yazımlar tek ek okumada birleşir', async () => {
    await open();
    await act(async () => { await api.get('/tasks?page=1'); await api.post('/tasks-disi', {}); });
    await advance(0);
    expect(alertReads).toBe(1);

    awaiting = true;
    let release!: () => void;
    gate = new Promise(resolve => { release = resolve; });
    await act(async () => { for (let i = 0; i < 5; i++) await api.cancelTask('g' + i, 'Gerekçe'); });
    expect(alertReads).toBe(2);
    await act(async () => { release(); });
    await advance(0);
    expect(alertReads).toBe(3);
    expect(screen.queryByTestId(BOX)).toBeNull();
  });

  it('açık sayfada beş dakikada bir okur; gizli sekmede istek atmaz, geri dönünce okur', async () => {
    await open();
    awaiting = false; // başka kontrolcü karar verdi
    await advance(5 * MINUTE - 1);
    expect(alertReads).toBe(1);
    await advance(1);
    expect(alertReads).toBe(2);
    expect(screen.queryByTestId(BOX)).toBeNull();

    await act(async () => setHidden(true));
    await advance(30 * MINUTE);
    expect(alertReads).toBe(2);
    awaiting = true;
    await act(async () => setHidden(false));
    await advance(0);
    expect(alertReads).toBe(3);
    expect(screen.getByTestId(BOX)).toBeInTheDocument();
  });

  it('pencere odağı dakikada en çok bir okuma başlatır; okuma hatasında eski uyarı durur, sonraki okuma sürer', async () => {
    await open();
    await act(async () => { for (let i = 0; i < 10; i++) window.dispatchEvent(new Event('focus')); });
    expect(alertReads).toBe(1);
    failReads = true;
    await advance(MINUTE);
    await act(async () => { for (let i = 0; i < 10; i++) window.dispatchEvent(new Event('focus')); });
    await advance(0);
    expect(alertReads).toBe(2);
    expect(screen.getByTestId(BOX)).toBeInTheDocument();
    failReads = false; awaiting = false;
    await advance(5 * MINUTE);
    expect(alertReads).toBe(3);
    expect(screen.queryByTestId(BOX)).toBeNull();
  });

  it('sayfa kapanınca okuma durur', async () => {
    vi.useFakeTimers();
    const view = render(<DashboardLayout>içerik</DashboardLayout>);
    await advance(0);
    view.unmount();
    await act(async () => { await api.cancelTask('g1', 'Gerekçe'); });
    await advance(30 * MINUTE);
    expect(alertReads).toBe(1);
  });
});
