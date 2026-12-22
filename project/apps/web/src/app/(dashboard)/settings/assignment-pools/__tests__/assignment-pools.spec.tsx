import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import AssignmentPoolsPage from '../page';

const { api, session } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
  session: { user: { id: 'admin', tenantId: 't1', role: 'ADMIN' } },
}));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => session }));

const base = '/assignment-pools';
const people = [{ userId: 'u1', displayName: 'Bir Örnek' }, { userId: 'u2', displayName: 'İki Örnek' }];
const pool = { id: 'p1', name: 'Takip', memberUserIds: ['u1', 'u2'], isActive: true, version: 1 };
const envelope = (data: unknown) => ({ data: { success: true, data } });
const list = vi.fn();
const candidates = vi.fn();
const confirm = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  session.user = { id: 'admin', tenantId: 't1', role: 'ADMIN' };
  list.mockResolvedValue(envelope([]));
  candidates.mockResolvedValue(envelope(people));
  api.get.mockImplementation(async (path: string) => {
    if (path === base) return list();
    if (path === base + '/candidates') return candidates();
    if (path.startsWith(base + '/operations/')) return confirm(path);
    throw new Error('Beklenmeyen okuma');
  });
});
afterEach(cleanup);

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
async function createForm() {
  render(<AssignmentPoolsPage />);
  const name = await screen.findByLabelText('Havuz adı');
  fireEvent.change(name, { target: { value: '  Takip  ' } });
}

describe('Atama havuzları', () => {
  it.each([true, false])('yalnız düzenlenen havuzun seçim sürümünü taşır, eski üyeyi otomatik seçmez (yeniden seçim %s)', async reselect => {
    const selectionRevision = '0123456789abcdef'.repeat(4);
    const changed = { ...pool, isActive: false, version: 2, memberUserIds: reselect ? ['u1', 'u2'] : ['u1'] };
    list.mockResolvedValue(envelope([
      { ...pool, memberUserIds: ['u1'], selectionRevision },
      { ...pool, id: 'p2', name: 'Diğer', selectionRevision: 'f'.repeat(64) },
    ]));
    api.put.mockResolvedValueOnce(envelope(changed));
    render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Diğer düzenle' }));
    click('Takip düzenle');
    expect(screen.getByRole('list', { name: 'Atama sırası' })).not.toHaveTextContent('İki Örnek');
    expect(document.body.innerHTML).not.toContain(selectionRevision);
    if (reselect) click('İki Örnek ekle');
    fireEvent.click(screen.getByLabelText('Etkin havuz'));
    click('Değişiklikleri kaydet');
    await screen.findByText('Havuz güncellendi.');
    expect(api.put).toHaveBeenCalledWith(base + '/p1', {
      name: 'Takip', memberUserIds: changed.memberUserIds, isActive: false, version: 1, selectionRevision,
      idempotencyKey: expect.any(String),
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('eski üyelik uyarısı yalnız ilgili havuzda görünür, seçim sürümü başka havuza taşınmaz', async () => {
    list.mockResolvedValue(envelope([{ ...pool, id: 'p2', name: 'Diğer', selectionRevision: 'b'.repeat(64) }, pool]));
    api.put.mockResolvedValueOnce(envelope({ ...pool, version: 2 }));
    render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Diğer düzenle' }));
    expect(screen.getByText(/yeniden seçin/)).toBeTruthy();
    click('Takip düzenle');
    expect(screen.queryByText(/yeniden seçin/)).toBeNull();
    click('Değişiklikleri kaydet');
    await screen.findByText('Havuz güncellendi.');
    expect(api.put.mock.calls[0][1]).not.toHaveProperty('selectionRevision');
  });

  it.each(['a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)])('geçersiz seçim sürümüyle düzenlemeyi açmaz (%s)', async selectionRevision => {
    list.mockResolvedValue(envelope([{ ...pool, selectionRevision }]));
    render(<AssignmentPoolsPage />);
    await screen.findByText('Atama havuzları yüklenemedi.');
    expect(screen.queryByLabelText('Havuz adı')).toBeNull();
  });

  it('belirsiz güncellemeden sonra yeniden açılış listeyi okur, yazımı tekrarlamaz', async () => {
    list.mockResolvedValue(envelope([{ ...pool, selectionRevision: 'a'.repeat(64) }]));
    api.put.mockRejectedValue({ status: 503 });
    confirm.mockRejectedValue({ status: 404 });
    const view = render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Takip düzenle' }));
    click('Değişiklikleri kaydet');
    await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' });
    view.unmount();
    render(<AssignmentPoolsPage />);
    await screen.findByRole('button', { name: 'Takip düzenle' });
    expect(list).toHaveBeenCalledTimes(2);
    expect(api.put).toHaveBeenCalledOnce();
    expect(api.post).not.toHaveBeenCalled();
  });

  it.each(['doğrudan', 'işlem kaydından'])('%s doğrulanan yazımda aynı React güncellemesi yeni formu kilitlemez', async source => {
    const first = { ...pool, memberUserIds: [] };
    let finish!: () => void;
    const write = new Promise((resolve, reject) => {
      finish = () => { if (source === 'doğrudan') resolve(envelope(first)); else reject({ status: 503 }); };
    });
    api.post.mockReturnValueOnce(write);
    confirm.mockResolvedValueOnce(envelope({ operation: 'CREATE', result: first }));
    await createForm();
    list.mockResolvedValueOnce(envelope([first]));
    // Gerçek istek bitiminde onConfirmed ve devamındaki kod aynı grupta işlenebilir.
    click('Havuz oluştur');
    expect(screen.getByLabelText('Havuz adı')).toBeDisabled();
    await act(async () => { finish(); });
    const next = await screen.findByLabelText('Havuz adı');
    expect(next).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Yenile' })).toBeEnabled();
    expect(api.post).toHaveBeenCalledOnce();
    const second = { ...first, id: 'p2', name: 'İkinci havuz' };
    api.post.mockResolvedValueOnce(envelope(second));
    list.mockResolvedValueOnce(envelope([first, second]));
    fireEvent.change(next, { target: { value: second.name } });
    await act(async () => { click('Havuz oluştur'); });
    await screen.findByText(second.name);
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1].idempotencyKey).not.toBe(api.post.mock.calls[0][1].idempotencyKey);
  });

  it('güncelleme sonucundaki ilk 404 yazımı tekrarlamaz, ikinci 404 üzerine aynı sürümü ve anahtarı kullanır', async () => {
    const selectionRevision = 'a'.repeat(64);
    list.mockResolvedValue(envelope([{ ...pool, selectionRevision }]));
    const changed = { ...pool, name: 'İkinci ad', version: 2 };
    api.put.mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce(envelope(changed));
    confirm.mockRejectedValue({ status: 404 });
    render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Takip düzenle' }));
    fireEvent.change(screen.getByLabelText('Havuz adı'), { target: { value: changed.name } });
    click('Değişiklikleri kaydet');
    const retry = await screen.findByRole('button', { name: 'Aynı işlemle tekrar dene' });
    expect(screen.getByLabelText('Havuz adı')).toBeDisabled();
    expect(api.put).toHaveBeenCalledOnce();
    list.mockResolvedValueOnce(envelope([changed]));
    await act(async () => { fireEvent.click(retry); });
    await screen.findByText('Havuz güncellendi.');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(api.put).toHaveBeenCalledTimes(2);
    expect(api.put.mock.calls[1]).toEqual(api.put.mock.calls[0]);
    expect(api.put.mock.calls[1][1]).toHaveProperty('selectionRevision', selectionRevision);
    expect(screen.getByLabelText('Havuz adı')).toBeEnabled();
  });

  it('boş liste doğrulanır, açık seçim olmadan üye eklemez ve boş havuz oluşturabilir', async () => {
    const empty = { ...pool, memberUserIds: [] };
    api.post.mockImplementation(async () => { list.mockResolvedValue(envelope([empty])); return envelope(empty); });
    await createForm();
    expect(screen.getByText('Henüz atama havuzu yok.')).toBeTruthy();
    click('Havuz oluştur');
    await screen.findByText('Havuz oluşturuldu.');
    expect(api.post).toHaveBeenCalledWith(base, { name: 'Takip', memberUserIds: [], idempotencyKey: expect.stringMatching(/^[a-f\d-]{36}$/i) });
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Takip')).toBeTruthy();
    expect(screen.getByLabelText('Havuz adı')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Yenile' })).toBeEnabled();
  });

  it('yönetici seçim sırasını değiştirir, üye çıkarır ve kayıt sürümünü gönderir', async () => {
    list.mockResolvedValue(envelope([{ ...pool, memberUserIds: ['former-id', 'u1', 'u2'] }]));
    const changed = { ...pool, memberUserIds: ['u2'], version: 2, isActive: false };
    api.put.mockImplementation(async () => { list.mockResolvedValue(envelope([changed])); return envelope(changed); });
    render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Takip düzenle' }));
    expect(document.body.textContent).not.toContain('former-id');
    expect(screen.getByText(/artık seçilebilir değil/)).toBeTruthy();
    click('İki Örnek yukarı taşı');
    expect(screen.getByRole('list', { name: 'Atama sırası' }).firstElementChild?.textContent).toContain('İki Örnek');
    click('Bir Örnek çıkar');
    fireEvent.click(screen.getByLabelText('Etkin havuz'));
    click('Değişiklikleri kaydet');
    await screen.findByText('Havuz güncellendi.');
    expect(api.put).toHaveBeenCalledWith(base + '/p1', {
      name: 'Takip', memberUserIds: ['u2'], isActive: false, version: 1, idempotencyKey: expect.any(String),
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('oluşturma yanıtı kaybolursa işlem anahtarı ve üye sırasını doğrular, yazımı tekrarlamaz', async () => {
    api.post.mockRejectedValue(new TypeError('Failed to fetch'));
    confirm.mockResolvedValue(envelope({ operation: 'CREATE', result: pool }));
    await createForm();
    click('Bir Örnek ekle');
    click('İki Örnek ekle');
    click('Havuz oluştur');
    await screen.findByText('Havuz oluşturuldu.');
    expect(api.post).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(base + '/operations/' + api.post.mock.calls[0][1].idempotencyKey);
  });

  it('başka havuzdaki güncelleme aynı işlem sayılmaz, sonuç doğrulanana kadar form değişmez', async () => {
    list.mockResolvedValue(envelope([pool]));
    api.put.mockRejectedValue({ status: 500 });
    confirm.mockResolvedValue(envelope({ operation: 'UPDATE', result: { ...pool, id: 'p2', version: 2 } }));
    render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Takip düzenle' }));
    click('Değişiklikleri kaydet');
    await screen.findByRole('button', { name: 'Sonucu doğrula' });
    expect(screen.getByLabelText('Havuz adı')).toBeDisabled();
    expect(screen.queryByText('Havuz güncellendi.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Aynı işlemle tekrar dene' })).toBeNull();
    confirm.mockResolvedValue(envelope({ operation: 'UPDATE', result: { ...pool, version: 2 } }));
    click('Sonucu doğrula');
    await screen.findByText('Havuz güncellendi.');
    expect(api.put).toHaveBeenCalledOnce();
  });

  it('sürüm uyuşmazlığını başarı saymaz ve otomatik yazmaz', async () => {
    list.mockResolvedValue(envelope([pool]));
    api.put.mockRejectedValue({ status: 409 });
    render(<AssignmentPoolsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Takip düzenle' }));
    click('Değişiklikleri kaydet');
    expect((await screen.findByRole('alert')).textContent).toContain('yenileyin');
    expect(api.put).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('USER yalnız etkin havuz adını okur, VIEWER okuma yapmaz ve önceki veriyi görmez', async () => {
    session.user.role = 'USER';
    list.mockResolvedValue(envelope([{ id: 'p1', name: 'Takip' }]));
    const { rerender } = render(<AssignmentPoolsPage />);
    await screen.findByText('Takip');
    expect(screen.queryByLabelText('Havuz adı')).toBeNull();
    expect(candidates).not.toHaveBeenCalled();
    session.user.role = 'VIEWER';
    rerender(<AssignmentPoolsPage />);
    expect(screen.queryByText('Takip')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('yetkiniz yok');
    expect(list).toHaveBeenCalledOnce();
  });

  it.each([[403, 'yetkiniz yok'], [500, 'yüklenemedi']])('liste %s ise boş sonuç ve düzenleme göstermez', async (status, expected) => {
    list.mockRejectedValue({ status });
    render(<AssignmentPoolsPage />);
    expect((await screen.findByRole('alert')).textContent).toContain(expected);
    expect(screen.queryByText('Henüz atama havuzu yok.')).toBeNull();
    expect(screen.queryByLabelText('Havuz adı')).toBeNull();
  });

  it('aday okuma hatasını boş üye listesi sayıp mevcut üyeleri silmez', async () => {
    list.mockResolvedValue(envelope([pool]));
    candidates.mockRejectedValue({ status: 403 });
    render(<AssignmentPoolsPage />);
    await screen.findByText('Takip');
    expect(screen.queryByRole('button', { name: 'Takip düzenle' })).toBeNull();
    expect(screen.queryByLabelText('Havuz adı')).toBeNull();
    expect(api.put).not.toHaveBeenCalled();
  });
});
