/** Owner kararı 1-A — kontrolcü, iki iş günüdür bekleyen kontrolü her panel sayfasında görür. Kimin göreceğine sunucu karar verir. */
import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import DashboardLayout from '@/app/(dashboard)/layout';

const { get, nav } = vi.hoisted(() => ({ get: vi.fn(), nav: { path: '/dashboard' } }));
vi.mock('@/lib/api', () => ({ api: { get } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ loading: false, isAuthenticated: true, user: { id: 'u1', tenantId: 't1', role: 'USER' } }) }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/header', () => ({ Header: () => null }));
vi.mock('@/components/keyboard-shortcuts', () => ({ KeyboardShortcuts: () => null }));
vi.mock('@/components/quick-actions', () => ({ QuickActions: () => null }));

const alert = { id: 'görev/1', title: 'Sentetik kontrol', reviewSubmittedAt: '2026-11-16T11:00:00.000Z' };
const respond = (rows: unknown) => get.mockResolvedValue({ data: { data: rows } });

beforeEach(() => { get.mockReset(); nav.path = '/dashboard'; });

it('bekleyen kontrolü gönderim günü ve görev bağlantısıyla yazar', async () => {
  respond([alert]);
  render(<DashboardLayout>içerik</DashboardLayout>);
  const box = await screen.findByTestId('overdue-review-alerts');
  expect(get).toHaveBeenCalledWith('/tasks/review-alerts');
  expect(box).toHaveTextContent('Kontrolünüzü en az iki iş günüdür bekleyen 1 görev var');
  expect(box).toHaveTextContent('16.11.2026');
  expect(screen.getByRole('link', { name: 'Sentetik kontrol' })).toHaveAttribute('href', '/tasks?taskId=' + encodeURIComponent('görev/1'));
});

it('R06 / S28: takvim eksikse uyarı yine görünür ve eksik yıl yazılır; yarım gün ve okunamayan takvim ayrı bildirilir', async () => {
  const meta = (value: object) => get.mockResolvedValue({ data: { data: [alert], meta: value } });
  meta({ calendarMissingYears: [2026, 2027], halfDay: true });
  const view = render(<DashboardLayout>içerik</DashboardLayout>);
  const box = await screen.findByTestId('overdue-review-alerts');
  expect(box).toHaveTextContent('Sentetik kontrol');
  expect(box).toHaveTextContent('Tatil takvimi eksik: 2026, 2027');
  expect(box).toHaveTextContent('arife ya da 28 Ekim var; yarım iş günü sayıldı');
  meta({ calendarMissingYears: [2026], calendarUnreadable: true });
  nav.path = '/tasks';
  view.rerender(<DashboardLayout>içerik</DashboardLayout>);
  await waitFor(() => expect(box).toHaveTextContent('Tatil takvimi okunamadı'));
  expect(box).not.toHaveTextContent('takvimi eksik');
  meta({ calendarMissingYears: [], calendarUnapprovedYears: [2026] });
  nav.path = '/clients';
  view.rerender(<DashboardLayout>içerik</DashboardLayout>);
  await waitFor(() => expect(box).toHaveTextContent('Büronun 2026 tatil takvimi henüz onaylanmadı'));
  meta({ calendarMissingYears: [] });
  nav.path = '/cases';
  view.rerender(<DashboardLayout>içerik</DashboardLayout>);
  await waitFor(() => expect(box).not.toHaveTextContent('takvimi'));
  expect(box).toHaveTextContent('Sentetik kontrol');
});

it('R06 / S34: kişi kartı eksik olduğu için karar verilemeyen görevde neden yazılır', async () => {
  respond([{ ...alert, decisionNotice: 'Sentetik kart nedeni' }, { ...alert, id: 'g2', title: 'İkinci' }]);
  render(<DashboardLayout>içerik</DashboardLayout>);
  await screen.findByTestId('overdue-review-alerts');
  expect(screen.getByRole('link', { name: 'Sentetik kontrol' }).closest('li')).toHaveTextContent('Sentetik kart nedeni');
  expect(screen.getByRole('link', { name: 'İkinci' }).closest('li')).not.toHaveTextContent('Sentetik kart nedeni');
});

it('soru 30: kaydı girilmemiş zamanaşımı görevi kontrol uyarısından ayrı kutuda, atanana ve yöneticiye gösterilir', async () => {
  const row = { id: 'z1', title: 'Zamanaşımı uyarısını inceleyin', createdAt: '2026-11-16T11:00:00.000Z', mine: true };
  get.mockResolvedValue({ data: { data: [], limitation: [row, { ...row, id: 'z2', title: 'İkinci', mine: false }] } });
  render(<DashboardLayout>içerik</DashboardLayout>);
  const box = await screen.findByTestId('overdue-limitation-alerts');
  expect(box).toHaveTextContent('En az üç iş gündür aksiyon ya da avukat kararı kaydı girilmemiş 2 zamanaşımı görevi var');
  expect(screen.getByRole('link', { name: row.title }).closest('li')).toHaveTextContent('açıldı: 16.11.2026');
  expect(screen.getByRole('link', { name: 'İkinci' }).closest('li')).toHaveTextContent('yönetici olarak');
  expect(screen.queryByTestId('overdue-review-alerts')).toBeNull();
});

it('S35-A: tebliğ günü değişen görev ayrı kutuda, görev bağlantısı ve iki günle yazılır', async () => {
  const text = 'Tebliğ günü düzeltildi: 15.12.2026 yerine 14.12.2026. Bu görevin vadesi değişmedi; kontrol edin.';
  get.mockResolvedValue({ data: { data: [], serviceDate: [{ id: 's1', title: 'Haciz talebi', text }] } });
  render(<DashboardLayout>içerik</DashboardLayout>);
  const box = await screen.findByTestId('service-date-alerts');
  expect(box).toHaveTextContent('Tebliğ günü değişen 1 görevinizin vadesini kontrol edin');
  expect(box).toHaveTextContent(text);
  expect(screen.getByRole('link', { name: 'Haciz talebi' })).toHaveAttribute('href', '/tasks?taskId=s1');
  expect(screen.queryByTestId('overdue-review-alerts')).toBeNull();
});

it('uyarı yoksa ya da okunamadıysa kutu çıkmaz, sayfa açık kalır', async () => {
  respond([]);
  const view = render(<DashboardLayout>içerik</DashboardLayout>);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  get.mockRejectedValue({ status: 500 });
  nav.path = '/cases';
  view.rerender(<DashboardLayout>içerik</DashboardLayout>);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId('overdue-review-alerts')).toBeNull();
  expect(screen.getByText('içerik')).toBeInTheDocument();
});

it('sayfa değişince yeniden okur: karar verilen iş uyarıdan düşer', async () => {
  respond([alert]);
  const view = render(<DashboardLayout>içerik</DashboardLayout>);
  await screen.findByTestId('overdue-review-alerts');
  respond([]);
  nav.path = '/tasks';
  view.rerender(<DashboardLayout>içerik</DashboardLayout>);
  await waitFor(() => expect(screen.queryByTestId('overdue-review-alerts')).toBeNull());
});
