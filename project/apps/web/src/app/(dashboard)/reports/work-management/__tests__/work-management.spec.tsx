import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkManagementPage from '../page';
import { OFFICE_APPROVAL_DENIED } from '@/components/office-approval/status-labels';

const getWorkManagement = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ user: { tenantId: 't1', id: 'u1', role: 'ADMIN' }, loading: false }));
vi.mock('@/lib/work-distribution-api', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/work-distribution-api')>(), getWorkManagement,
}));
vi.mock('@/lib/api', () => ({ api: { get: vi.fn().mockRejectedValue({ status: 403 }) } }));
vi.mock('@/lib/api/office-approval', () => ({ officeApprovalApi: { getDetail: vi.fn().mockRejectedValue({ status: 403 }) } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => auth }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

const meta = { taskScope: 'OFFICE', asOf: '2026-11-28T12:00:00.000Z' };
const counts = { openTasks: 1, overdueTasks: 1, awaitingReview: 1 };
const data = {
  ...counts,
  unassignedTasks: 0,
  byPerson: [{ ...counts, assigneeId: 'hidden-user-id', displayName: 'Örnek Kişi' }],
  byPool: [{ ...counts, poolId: 'hidden-pool-id', displayName: 'Örnek Havuz' }],
  withoutApprover: { scope: 'OWN_AND_INBOX', count: 1, requests: [{ id: 'hidden-request-id', actionCode: 'CHANGE_STATUS', createdAt: meta.asOf }] },
  tasks: [{
    taskId: 't1', taskUrl: '/tasks?taskId=t1', unassigned: false, overdue: true, awaitingReview: true,
    reviewSubmittedAt: '2026-11-27T09:55:00.000Z', waitingMs: 93_900_000,
  }],
};
const empty = {
  openTasks: 0, overdueTasks: 0, awaitingReview: 0, unassignedTasks: 0,
  byPerson: [], byPool: [], tasks: [], withoutApprover: { scope: 'OWN', count: 0, requests: [] },
};
const report = { success: true, meta, data };
const metric = (name: string) => screen.getByText(name, { selector: 'dt' }).nextElementSibling?.textContent;

beforeEach(() => {
  auth.user = { tenantId: 't1', id: 'u1', role: 'ADMIN' };
  getWorkManagement.mockReset().mockResolvedValue(report);
});
afterEach(cleanup);

describe('İş yönetimi ve günlük özet', () => {
  it('birbirini kapsayan ölçüleri toplamaz, kişi ve havuzu ayrı gösterir ve istek kimliklerini açmaz', async () => {
    render(<WorkManagementPage />);
    await screen.findByText('Bürodaki tüm görevler');
    expect(metric('Açık görev')).toBe('1');
    expect(metric('Atanmamış')).toBe('0');
    expect(metric('Geciken')).toBe('1');
    expect(metric('Kontrolde bekleyen')).toBe('1');
    expect(metric('Şu an karara bağlanamayan talep')).toBe('1');
    expect(screen.getByText('Örnek Kişi')).toBeTruthy();
    expect(screen.getByText('Örnek Havuz')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('hidden-');
    expect(document.querySelector('time')?.dateTime).toBe(meta.asOf);
    expect(screen.getByText(/zamanlanmış işlerin ve eskalasyonun/i)).toBeTruthy();
    expect(getWorkManagement).toHaveBeenCalledOnce();
  });

  it.each([
    [{ enabled: false, lastRunAt: null, lastRunFailed: false }, 'Kapalı', 'bilinmiyor'],
    [{ enabled: true, lastRunAt: null, lastRunFailed: false }, 'Açık', 'bilinmiyor (sunucu başladığından beri biten tur yok)'],
    [{ enabled: true, lastRunAt: '2026-11-28T11:00:00.000Z', lastRunFailed: false }, 'Açık', '28.11.2026 14:00:00 TSİ'],
    [{ enabled: true, lastRunAt: '2026-11-28T11:00:00.000Z', lastRunFailed: true }, 'Açık', '28.11.2026 14:00:00 TSİ (tur hatayla bitti)'],
  ])('yöneticiye uyarı motorunun durumunu salt okunur yazar %j', async (escalationEngine, state, lastRun) => {
    getWorkManagement.mockResolvedValue({ ...report, data: { ...data, escalationEngine } });
    render(<WorkManagementPage />);
    const box = await screen.findByTestId('escalation-engine');
    expect(box).toHaveTextContent(`Ayar: ${state}.`);
    expect(box).toHaveTextContent(`Son çalışma: ${lastRun}`);
    expect(box).not.toHaveTextContent(/çalışıyor/);
    expect(within(box).queryByRole('button')).toBeNull();
    expect(within(box).queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText(/zamanlanmış işlerin ve eskalasyonun/i)).toBeNull();
  });

  it('görevleri büro genelinde gören VIEWER için kısıtlı havuzlar boş dağılım gibi sunulmaz', async () => {
    auth.user.role = 'VIEWER';
    getWorkManagement.mockResolvedValue({ ...report, data: { ...data, byPool: null, withoutApprover: null } });
    render(<WorkManagementPage />);
    await screen.findByText('Bürodaki tüm görevler');
    const pools = within(screen.getByRole('heading', { name: 'Havuz bazında dağılım' }).closest('section')!);
    expect(pools.getByText('Kapsam dışı')).toBeTruthy();
    expect(pools.queryByText('Bu kapsamda gösterilecek dağılım yok.')).toBeNull();
    expect(pools.queryByRole('table')).toBeNull();
    expect(screen.getByText('Örnek Kişi')).toBeTruthy();
    expect(metric('Şu an karara bağlanamayan talep')).toBe('Kapsam dışı');
    expect(screen.queryByText(/kendi talepleriniz/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Dosya durumu değişikliği/ })).toBeNull();
  });

  it('kapsam daralınca eski onay kutusunu, açık ayrıntıları ve havuz verisini kaldırır', async () => {
    render(<WorkManagementPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Dosya durumu değişikliği/ }));
    await screen.findByText(OFFICE_APPROVAL_DENIED);
    expect(screen.getByText(/yetkili olduğunuz gelen kutusu/)).toBeTruthy();
    getWorkManagement.mockResolvedValue({ ...report, data: { ...empty, byPool: null } });
    fireEvent.click(screen.getByRole('button', { name: 'Yenile' }));
    await screen.findByText('Yalnızca kendi talepleriniz');
    expect(screen.queryByText(/yetkili olduğunuz gelen kutusu|Yetkiniz yok|Örnek Havuz/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Kapat' })).toBeNull();
    expect(document.body.innerHTML).not.toContain('hidden-');
    expect(metric('Şu an karara bağlanamayan talep')).toBe('0');
  });

  it('talep içeriği ve karar yetkisi ayrıntı açılırken yeniden okunur', async () => {
    render(<WorkManagementPage />);
    const open = await screen.findByRole('button', { name: /Dosya durumu değişikliği/ });
    expect(screen.queryByText(OFFICE_APPROVAL_DENIED)).toBeNull();
    fireEvent.click(open);
    expect(await screen.findByText(OFFICE_APPROVAL_DENIED)).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('hidden-request-id');
    fireEvent.click(screen.getByRole('button', { name: 'Kapat' }));
    expect(screen.queryByText(OFFICE_APPROVAL_DENIED)).toBeNull();
  });

  it('20 üzerindeki görevleri kesmez, sunucunun en eski önce sırasını ve bilinen, sıfır, bilinmeyen süreleri korur', async () => {
    const task = data.tasks[0];
    const tasks = [
      task,
      { ...task, taskId: 't2', taskUrl: '/tasks?taskId=t2', reviewSubmittedAt: meta.asOf, waitingMs: 0 },
      { ...task, taskId: 't3', taskUrl: '/tasks?taskId=t3', reviewSubmittedAt: null, waitingMs: null },
      ...Array.from({ length: 21 }, (_, i) => ({
        taskId: 'd' + i, taskUrl: '/tasks?taskId=d' + i, unassigned: true, overdue: false,
        awaitingReview: false, reviewSubmittedAt: null, waitingMs: null,
      })),
    ];
    getWorkManagement.mockResolvedValue({
      ...report,
      data: { ...data, openTasks: 24, unassignedTasks: 21, overdueTasks: 3, awaitingReview: 3, tasks },
    });
    render(<WorkManagementPage />);
    const links = await screen.findAllByRole('link');
    expect(links.map(link => link.getAttribute('href'))).toEqual(tasks.map(row => row.taskUrl));
    const row = (i: number) => within(links[i].closest('tr')!);
    expect(row(0).getByText('1 gün 2 sa 5 dk')).toBeTruthy();
    expect(row(1).getByText('0 dk')).toBeTruthy();
    expect(row(2).getByText('Gönderim zamanı bilinmiyor')).toBeTruthy();
    expect(row(23).getByText('Atanmamış')).toBeTruthy();
    expect(row(23).queryByText(/bilinmiyor/)).toBeNull();
  });

  it.each(['https://example.invalid/tasks?taskId=t1', '//example.invalid', '/tasks?taskId=başka', '/tasks?taskId=t1&scope=all'])(
    'yerel görev ve kimlik eşleşmeyen bağlantıyı göstermez (%s)',
    async taskUrl => {
      getWorkManagement.mockResolvedValue({ ...report, data: { ...data, tasks: [{ ...data.tasks[0], taskUrl }] } });
      render(<WorkManagementPage />);
      await screen.findByText('Bağlantı kullanılamıyor');
      expect(screen.queryByRole('link')).toBeNull();
    },
  );

  it('boş kapsam ve gerçek sıfır, yetkisiz durumdan ayrılır', async () => {
    getWorkManagement.mockResolvedValue({ ...report, data: empty });
    render(<WorkManagementPage />);
    await screen.findByText('Bu kapsamda açık görev yok.');
    expect(metric('Açık görev')).toBe('0');
    expect(metric('Şu an karara bağlanamayan talep')).toBe('0');
    expect(screen.getByText('Yalnızca kendi talepleriniz')).toBeTruthy();
    const pools = within(screen.getByRole('heading', { name: 'Havuz bazında dağılım' }).closest('section')!);
    expect(pools.getByText('Bu kapsamda gösterilecek dağılım yok.')).toBeTruthy();
    expect(pools.queryByText('Kapsam dışı')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('yenilemede önceki kapsamı kaldırır, dar görünümü ve kapsam dışı onaycı alanını gösterir', async () => {
    render(<WorkManagementPage />);
    await screen.findByText('Örnek Kişi');
    getWorkManagement.mockResolvedValue({
      ...report, meta: { ...meta, taskScope: 'VISIBLE' }, data: { ...empty, withoutApprover: null },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Yenile' }));
    expect(screen.queryByText('Örnek Kişi')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    await screen.findByText('Yalnızca görebildiğiniz görevler');
    expect(metric('Şu an karara bağlanamayan talep')).toBe('Kapsam dışı');
    expect(screen.queryByText('Örnek Havuz')).toBeNull();
  });

  it('aktör değişiminde önceki yanıt geç gelse bile 403 durumunu ve gizliliği korur', async () => {
    let finish!: (value: typeof report) => void;
    getWorkManagement.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockRejectedValue({ status: 403 });
    const { rerender } = render(<WorkManagementPage />);
    auth.user = { tenantId: 't2', id: 'u2', role: 'USER' };
    rerender(<WorkManagementPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Bu özeti görme yetkiniz yok.');
    await act(async () => { finish(report); });
    expect(screen.queryByText('Örnek Kişi')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('Bu kapsamda açık görev yok.')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Bu özeti görme yetkiniz yok.');
  });

  it('teknik hatada eski veriyi ve hata ayrıntısını göstermez, yeniden okur', async () => {
    render(<WorkManagementPage />);
    await screen.findByText('Örnek Kişi');
    getWorkManagement.mockRejectedValueOnce(new Error('internal detail'));
    fireEvent.click(screen.getByRole('button', { name: 'Yenile' }));
    expect((await screen.findByRole('alert')).textContent).toContain('İş özeti yüklenemedi.');
    expect(screen.queryByText(/internal detail|Örnek Kişi|Bu kapsamda açık görev yok/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));
    await screen.findByText('Örnek Kişi');
    expect(getWorkManagement).toHaveBeenCalledTimes(3);
  });
});

it('rapor sekmelerinden uygulama içi özete geçer, eski raporlar kullanılabilir kalır', async () => {
  const { default: ReportsPage } = await import('../../page');
  render(<ReportsPage />);
  await screen.findAllByRole('alert');
  expect(screen.getByRole('link', { name: 'İş yönetimi' })).toHaveAttribute('href', '/reports/work-management');
  expect(screen.getByRole('button', { name: 'Avukat İş Yükü' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Kişi Bazlı İş Dağılımı' })).toBeEnabled();
});
