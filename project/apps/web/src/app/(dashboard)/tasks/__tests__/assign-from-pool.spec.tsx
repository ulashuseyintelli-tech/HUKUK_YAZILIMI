import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TasksPage from '../page';

const { api, auth } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  auth: { user: { id: 'u', tenantId: 'office', role: 'USER' } },
}));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => auth }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));

const pools = vi.fn(), operations = vi.fn(), tasks = vi.fn();
const base = '/assignment-pools';
const task = { id: 't1', title: 'Görev A', priority: 'MEDIUM', status: 'PENDING', assigneeId: null, assignee: null };
const result = { taskId: 't1', poolId: 'p1', assigneeId: 'assigned-user' };
const envelope = (data: unknown) => ({ data: { success: true, data } });
const assigned = () => tasks.mockResolvedValue(envelope([{ ...task, assigneeId: 'assigned-user', assignee: { id: 'assigned-user', name: 'Bir', surname: 'Örnek' } }]));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.resetAllMocks();
  auth.user = { id: 'u', tenantId: 'office', role: 'USER' };
  tasks.mockResolvedValue(envelope([task]));
  pools.mockResolvedValue(envelope([{ id: 'p1', name: 'Takip' }]));
  api.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/tasks?')) return tasks();
    if (path === base) return pools();
    if (path.startsWith(base + '/operations/')) return operations(path);
    if (path.startsWith('/cases?') || path === '/users') return envelope([]);
    throw new Error('Beklenmeyen okuma');
  });
});
afterEach(cleanup);

async function open() {
  render(<TasksPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Havuza ata' }));
}
async function select() {
  await open();
  fireEvent.change(await screen.findByLabelText('Atama havuzu'), { target: { value: 'p1' } });
}

it('yalnız açık, atanmamış ve kontrolde beklemeyen görevde kullanıcıya sunulur', async () => {
  tasks.mockResolvedValue(envelope([
    task,
    { ...task, id: 't2', status: 'IN_PROGRESS' },
    { ...task, id: 't3', status: 'CANCELLED' },
    { ...task, id: 't4', status: 'COMPLETED' },
    { ...task, id: 't5', status: 'IN_PROGRESS', reviewStatus: 'AWAITING' },
    { ...task, id: 't6', assigneeId: 'u' },
    { ...task, id: 't7', assigneeRestricted: true },
  ]));
  const { rerender } = render(<TasksPage />);
  expect(await screen.findAllByRole('button', { name: 'Havuza ata' })).toHaveLength(2);
  auth.user = { ...auth.user, role: 'VIEWER' };
  rerender(<TasksPage />);
  expect(screen.queryByRole('button', { name: 'Havuza ata' })).toBeNull();
  expect(pools).not.toHaveBeenCalled();
});

it('ADMIN kapalı havuzu kullanamaz, açık havuzu elle seçer ve tek POST sonrası listeyi okur', async () => {
  auth.user.role = 'ADMIN';
  pools.mockResolvedValue(envelope([true, false].map((isActive, i) => ({
    id: 'p' + (i + 1), isActive, name: i ? 'Kapalı' : 'Takip', memberUserIds: [], version: 1,
  }))));
  api.post.mockImplementation(async () => { assigned(); return envelope(result); });
  await select();
  expect(screen.queryByText('Kapalı')).toBeNull();
  const submit = screen.getByRole('button', { name: 'Atamayı yap' });
  fireEvent.click(submit);
  fireEvent.click(submit);
  await screen.findByText(/Bir Örnek/);
  expect(api.post).toHaveBeenCalledOnce();
  expect(api.post).toHaveBeenCalledWith('/tasks/t1/assign-from-pool', { poolId: 'p1', idempotencyKey: expect.stringMatching(/^[a-f\d-]{36}$/i) });
  expect(operations).not.toHaveBeenCalled();
});

it('409 NO_ELIGIBLE_MEMBER sonucunda izin ayrıntısı veya sahte atama göstermez', async () => {
  api.post.mockRejectedValue({ status: 409, body: { code: 'NO_ELIGIBLE_MEMBER', message: 'Gizli izin nedeni' } });
  await select();
  click('Atamayı yap');
  expect((await screen.findByRole('alert')).textContent).toContain('Uygun üye yok');
  expect(screen.queryByText(/Gizli/)).toBeNull();
  expect(operations).not.toHaveBeenCalled();
  expect(tasks).toHaveBeenCalledOnce();
});

it('yanıt kaybında aynı görev ve havuz kimliğiyle uzlaşır, işlem tekrarlanmaz', async () => {
  api.post.mockRejectedValue({ status: 503 });
  operations.mockImplementation(async () => { assigned(); return envelope({ operation: 'ASSIGN', result }); });
  await select();
  click('Atamayı yap');
  await screen.findByText(/Bir Örnek/);
  expect(api.post).toHaveBeenCalledOnce();
  expect(operations).toHaveBeenCalledWith(base + '/operations/' + api.post.mock.calls[0][1].idempotencyKey);
});

it('başka görevin sonucu kabul edilmez, geri okuma reddedilirse tekrar yazılmaz', async () => {
  api.post.mockRejectedValue(new TypeError('Failed to fetch'));
  operations.mockResolvedValueOnce(envelope({ operation: 'ASSIGN', result: { ...result, taskId: 'other' } })).mockRejectedValue({ status: 403 });
  await select();
  click('Atamayı yap');
  fireEvent.click(await screen.findByRole('button', { name: 'Sonucu doğrula' }));
  await waitFor(() => expect(operations).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('button', { name: 'Aynı işlemle tekrar dene' })).toBeNull();
  expect(api.post).toHaveBeenCalledOnce();
  expect(tasks).toHaveBeenCalledOnce();
});

it('404 sonrası açık kullanıcı seçimiyle aynı anahtar ve aynı gövdeyle dener', async () => {
  api.post.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementation(async () => { assigned(); return envelope(result); });
  operations.mockRejectedValue({ status: 404 });
  await select();
  click('Atamayı yap');
  const retry = await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' });
  expect(api.post).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('Atama havuzu')).toBeDisabled();
  fireEvent.click(retry);
  await screen.findByText(/Bir Örnek/);
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.post.mock.calls[1]).toEqual(api.post.mock.calls[0]);
});

it('atama doğrulanıp liste yenilenemezse yalnız listeyi yeniden okur', async () => {
  await select();
  api.post.mockResolvedValue(envelope(result));
  tasks.mockRejectedValue(new Error('okuma hatası'));
  click('Atamayı yap');
  fireEvent.click(await screen.findByRole('button', { name: 'Listeyi yeniden yükle' }));
  await waitFor(() => expect(tasks).toHaveBeenCalledTimes(3));
  expect(api.post).toHaveBeenCalledOnce();
});

it.each([[403, 'yetkiniz yok'], [500, 'yüklenemedi'], [0, 'Etkin havuz yok']])('havuz listesi %s durumunu ayırır', async (status, message) => {
  if (status) pools.mockRejectedValue({ status });
  else pools.mockResolvedValue(envelope([]));
  await open();
  const dialog = within(await screen.findByRole('dialog'));
  expect(await dialog.findByText(new RegExp(String(message)))).toBeTruthy();
  expect(dialog.queryByRole('button', { name: 'Atamayı yap' })).toBeNull();
});

it('tekrar deneme öncesi kayıt görünür olursa aynı yazımı yeniden göndermez', async () => {
  api.post.mockRejectedValue(new TypeError('Failed to fetch'));
  operations.mockRejectedValueOnce({ status: 404 }).mockImplementation(async () => {
    assigned();
    return envelope({ operation: 'ASSIGN', result });
  });
  await select();
  click('Atamayı yap');
  fireEvent.click(await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' }));
  await screen.findByText(/Bir Örnek/);
  expect(operations).toHaveBeenCalledTimes(2);
  expect(api.post).toHaveBeenCalledOnce();
});

it('tekrar öncesi geri okuma beklerken aktör değişirse yazım yapılmaz', async () => {
  let finish!: (error: unknown) => void;
  api.post.mockRejectedValue(new TypeError('Failed to fetch'));
  operations.mockRejectedValueOnce({ status: 404 }).mockReturnValueOnce(new Promise((_, reject) => { finish = reject; }));
  const { rerender } = render(<TasksPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Havuza ata' }));
  fireEvent.change(await screen.findByLabelText('Atama havuzu'), { target: { value: 'p1' } });
  click('Atamayı yap');
  fireEvent.click(await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' }));
  await waitFor(() => expect(operations).toHaveBeenCalledTimes(2));
  auth.user = { id: 'other', tenantId: 'other', role: 'VIEWER' };
  rerender(<TasksPage />);
  await act(async () => { finish({ status: 404 }); });
  expect(api.post).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('doğrulama geçici olarak yapılamazsa pencereyi kapatıp işlemi aynı anahtarla sorgular', async () => {
  api.post.mockRejectedValue({ status: 503 });
  operations.mockRejectedValueOnce({ status: 503 }).mockImplementation(async () => {
    assigned();
    return envelope({ operation: 'ASSIGN', result });
  });
  await select();
  click('Atamayı yap');
  fireEvent.click(await screen.findByRole('button', { name: 'Kapat' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  click('Atama sonucunu kontrol et');
  click('Sonucu doğrula');
  await screen.findByText(/Bir Örnek/);
  expect(api.post).toHaveBeenCalledOnce();
  expect(operations.mock.calls[1]).toEqual(operations.mock.calls[0]);
});

it.each(['ret', 'aktör değişimi'])('ikinci işin yenilemesinde ilk belirsiz atamayı aynı anahtarla doğrular (%s)', async scenario => {
  const other = { ...task, id: 't2', title: 'Görev B' };
  tasks.mockResolvedValue(envelope([task, other]));
  api.post.mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce(envelope({ ...result, taskId: other.id }));
  operations.mockRejectedValue({ status: 404 });
  const { rerender } = render(<TasksPage />);
  const assign = async (button: HTMLElement) => {
    fireEvent.click(button);
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(await dialog.findByLabelText('Atama havuzu'), { target: { value: 'p1' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Atamayı yap' }));
  };
  await assign((await screen.findAllByRole('button', { name: 'Havuza ata' }))[0]);
  await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' });
  click('Kapat');
  tasks.mockResolvedValue(envelope([task]));
  await assign(screen.getByRole('button', { name: 'Havuza ata' }));
  await waitFor(() => expect(tasks).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByText('Görev B')).toBeNull());
  fireEvent.click(await screen.findByRole('button', { name: 'Atama sonucunu kontrol et' }));
  expect(screen.queryByRole('button', { name: 'Atamayı yap' })).toBeNull();
  click('Sonucu doğrula');
  await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' });
  expect(operations.mock.calls[1]).toEqual(operations.mock.calls[0]);
  expect(api.post).toHaveBeenCalledTimes(2);
  if (scenario === 'ret') {
    api.post.mockRejectedValueOnce({ status: 409, body: { code: 'NO_ELIGIBLE_MEMBER' } });
    click('Aynı işlemle tekrar dene');
    expect(await screen.findByText('Uygun üye yok. Görev atanmadı.')).toBeTruthy();
    expect(screen.queryByText('Etkin havuz yok.')).toBeNull();
    expect(api.post.mock.calls[2]).toEqual(api.post.mock.calls[0]);
    click('Vazgeç');
    expect(screen.getByRole('button', { name: 'Havuza ata' })).toBeTruthy();
    return;
  }
  auth.user = { ...auth.user, id: 'other' };
  rerender(<TasksPage />);
  expect(await screen.findByRole('button', { name: 'Havuza ata' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Atama sonucunu kontrol et' })).toBeNull();
});
