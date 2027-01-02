import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createdTask } from '@/__tests__/manual-task-browser';
import TasksPage from '../page';
import { api } from '@/lib/api';
import { buildApiHttpError } from '@/lib/api-error';

/**
 * F03-C (OFP-04; owner kararları K3-a, K4-b, K5-b, K5b-a, K8, K9 — 25.11.2026) — Görevler ekranında bağımsız ilk kontrol.
 * Sunucu "kontrolde" görevi `IN_PROGRESS` + `reviewStatus: AWAITING` olarak verir; ekran ayrı bir durum UYDURMAZ, kontrol
 * süzgeciyle okur ve kararı sunucuya bırakır (düğmeler yalnız sunumdur).
 * stable key: tasks/page.tsx + lib/task-review.ts
 */
const auth = vi.hoisted(() => ({ user: { id: 'creator', tenantId: 'tenant', role: 'USER' } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: auth.user, loading: false }) }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(), cancelTask: vi.fn(), getTaskHistory: vi.fn(), reviewTask: vi.fn(), setTaskReviewRequirement: vi.fn() },
}));
const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

type Row = Record<string, unknown> & { id: string; status: string };
const row = (id: string, over: Record<string, unknown> = {}): Row => ({
  id, title: `Görev ${id}`, createdById: 'creator', status: 'PENDING', priority: 'MEDIUM', createdAt: '2026-01-05T10:00:00Z',
  reviewRequired: false, reviewStatus: null, reviewSubmittedByUserId: null, reviewNote: null, ...over,
});
const awaiting = (id: string, over: Record<string, unknown> = {}) =>
  row(id, { status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'AWAITING', reviewSubmittedByUserId: 'doer', ...over });

let rows: Row[] = [];
const taskQueries = () => mocked.get.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/tasks?'));
const lastTaskQuery = () => new URLSearchParams(taskQueries().at(-1)!.split('?')[1]);

async function defaultGet(url: string) {
  if (url.startsWith('/tasks?')) {
    const awaitingCount = rows.filter((r) => r.status === 'IN_PROGRESS' && r.reviewStatus === 'AWAITING').length;
    return {
      data: {
        data: rows,
        meta: {
          total: rows.length, page: 1, limit: 20, totalPages: 1, awaitingReview: awaitingCount,
          summary: { pending: rows.filter((r) => r.status === 'PENDING').length, inProgress: rows.filter((r) => r.status === 'IN_PROGRESS').length - awaitingCount, operationalOpen: 0 },
        },
      },
    };
  }
  if (url === '/users') return { data: { data: [{ id: 'doer', name: 'İşi', surname: 'Yapan' }] } };
  return { data: { data: [] } };
}

beforeEach(() => {
  auth.user = { id: 'creator', tenantId: 'tenant', role: 'USER' };
  rows = [row('a')];
  for (const mock of Object.values(mocked)) mock.mockReset();
  mocked.get.mockImplementation(defaultGet);
  mocked.post.mockImplementation(async (_path, data) => ({ data: createdTask(data, 'tenant', 'creator') }));
  mocked.put.mockResolvedValue({ data: {} });
  mocked.reviewTask.mockResolvedValue({});
  mocked.setTaskReviewRequirement.mockResolvedValue({});
});
afterEach(cleanup);

const renderTasks = async (title = 'Görev a') => {
  render(<TasksPage />);
  await screen.findByText(title);
};

describe('F03-C — oluşturma: "Kontrol gerekli" işareti (K4-b, K5-b)', () => {
  const openCreate = async () => {
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Sentetik görev' } });
  };

  it.each(['TASK_REVIEW_NOT_APPLICABLE', 'TASK_REVIEW_NO_ELIGIBLE_REVIEWER'])('kesin ret %s formu kilitlemez', async code => {
    await openCreate();
    mocked.post.mockRejectedValueOnce({ status: 409, body: { code, message: 'Kontrol reddedildi' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Kontrol gerekli/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await screen.findByTestId('task-save-error');
    expect(screen.queryByText(/Sonucu kontrol et/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Kaydet' }) as HTMLButtonElement).disabled).toBe(false);
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it('sonuç belirsizse yeni görev penceresi yeniden açılınca da uyarır; düzenleme etkilenmez, görev bulununca kapanır', async () => {
    await openCreate();
    mocked.post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await screen.findByText(/Sonuç henüz doğrulanamadı/);
    fireEvent.click(screen.getByRole('button', { name: 'İptal' }));

    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    expect(screen.queryByText(/Sonuç henüz doğrulanamadı/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Güncelle' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'İptal' }));

    fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'İkinci görev' } });
    expect(screen.getByRole('button', { name: 'Kaydet' })).toBeDisabled();
    const { expectedTaskId } = mocked.post.mock.calls[0][1];
    mocked.get.mockImplementation(async (url: string) => url === '/tasks/' + expectedTaskId ? { data: {
      id: expectedTaskId, tenantId: 'tenant', createdById: 'creator', title: 'Sentetik görev', status: 'PENDING', reviewRequired: false, caseId: null,
    } } : defaultGet(url));
    mocked.getTaskHistory.mockResolvedValue({
      data: [{ id: 'event', eventType: 'CREATED', correlationId: 'corr', fromValue: null, toValue: 'PENDING', kind: 'HISTORY',
        actorType: 'USER', actorUserId: 'creator', authoritySource: 'CREATOR' }],
      meta: { page: 1, limit: 20, total: 1, totalPages: 1, coverage: { creationRecorded: true } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sonucu kontrol et' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Tamam' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kaydet' })).toBeEnabled());
    // Bulunan görev önceki taslağındır; yeni yazılan taslak silinmez.
    expect(screen.getByPlaceholderText('Görev başlığı')).toHaveValue('İkinci görev');
    expect(mocked.post).toHaveBeenCalledTimes(1);
  });

  it('varsayılan kapalıdır: işaretlenmeden kaydedilen görevde alan gönderilmez', async () => {
    await openCreate();
    expect((screen.getByRole('checkbox', { name: /Kontrol gerekli/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(1));
    expect(mocked.post.mock.calls[0][0]).toBe('/tasks');
    expect(mocked.post.mock.calls[0][1]).not.toHaveProperty('reviewRequired');
  });

  it('işaretlenince `reviewRequired: true` gönderilir', async () => {
    await openCreate();
    fireEvent.click(screen.getByRole('checkbox', { name: /Kontrol gerekli/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(1));
    expect(mocked.post.mock.calls[0][1]).toMatchObject({ title: 'Sentetik görev', reviewRequired: true });
  });

  it('kontrol edebilecek kişi yoksa sunucunun nedeni pencerede görünür ve pencere açık kalır', async () => {
    mocked.post.mockRejectedValue({ status: 409, body: { code: 'TASK_REVIEW_NO_ELIGIBLE_REVIEWER', message: 'Bu görevi, işi yapan kişiden başka kontrol edebilecek kişi yok.' } });
    await openCreate();
    fireEvent.click(screen.getByRole('checkbox', { name: /Kontrol gerekli/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect((await screen.findByTestId('task-save-error')).textContent).toContain('kontrol edebilecek kişi yok');
    expect(screen.getByPlaceholderText('Görev başlığı')).toBeTruthy();
    expect((screen.getByPlaceholderText('Görev başlığı') as HTMLInputElement).value).toBe('Sentetik görev');
  });

  it('düzenlemede işaret kutusu yoktur ve PUT gövdesi `reviewRequired` taşımaz', async () => {
    rows = [row('a', { reviewRequired: true })];
    await renderTasks();
    fireEvent.click(document.querySelector('button.p-2.text-gray-400') as HTMLButtonElement); // düzenle (kalem)
    expect(screen.queryByRole('checkbox', { name: /Kontrol gerekli/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledTimes(1));
    expect(mocked.put.mock.calls[0][1]).not.toHaveProperty('reviewRequired');
  });
});

describe('Manuel atamada izin teyidi', () => {
  const conflict = buildApiHttpError({ code: 'ON_LEAVE_CONFIRMATION_REQUIRED', confirmation: 'ilk-teyit' }, 409);
  const selectAssignee = () => fireEvent.change(screen.getByLabelText('Atanan Kişi'), { target: { value: 'doer' } });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['/cases', '/users'])('geç %s erişim reddi aynı görev formundaki yazım hatasını gizlemez', async lookup => {
    let refuse!: (error: unknown) => void, reject!: (error: unknown) => void;
    const delayed = new Promise((_, fail) => { refuse = fail; });
    mocked.get.mockImplementation((url: string) => url.startsWith(lookup) ? delayed : defaultGet(url));
    const update = lookup === '/users';
    const write = update ? mocked.put : mocked.post;
    write.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: update ? /görevini düzenle/i : /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Taslak' } });
    fireEvent.click(screen.getByRole('button', { name: update ? 'Güncelle' : 'Kaydet' }));
    await act(async () => { refuse({ status: 403 }); });
    await act(async () => { reject({ status: 500 }); });
    // Düzenleme hatası yazılır; görev açmada 500 sonucu belirsizdir (M-2).
    expect(await (update ? screen.findByTestId('task-save-error') : screen.findByText(/Sonuç henüz doğrulanamadı/))).toBeTruthy();
    expect(screen.getByPlaceholderText('Görev başlığı')).toHaveValue('Taslak');
    expect(write).toHaveBeenCalledOnce();
  });

  it('yanıt beklerken taslak ve kapatma kilitli kalır, geç hata görünür', async () => {
    let reject!: (error: unknown) => void;
    mocked.post.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
    const title = screen.getByPlaceholderText('Görev başlığı');
    fireEvent.change(title, { target: { value: 'Görev taslağı' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(title).toBeDisabled();
    expect(screen.getByLabelText('Atanan Kişi')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'İptal' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Görev formunu kapat' })).toBeDisabled();
    await act(async () => { reject({ status: 500 }); });
    expect(await screen.findByText(/Sonuç henüz doğrulanamadı/)).toBeTruthy();
    expect(title).toBeEnabled();
    expect(title).toHaveValue('Görev taslağı');
    expect(mocked.post).toHaveBeenCalledOnce();
  });

  it.each(['POST', 'PUT'])('%s eski teyitte yalnız okur, taslağı korur ve teyidi tekrar etmez', async method => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const editing = method === 'PUT';
    const write = editing ? mocked.put : mocked.post;
    write.mockRejectedValueOnce(conflict).mockRejectedValueOnce(buildApiHttpError({
      code: 'ON_LEAVE_CONFIRMATION_STALE', message: 'Özel izin bilgisi',
    }, 409));
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: editing ? /görevini düzenle/i : /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Taslak' } });
    selectAssignee();
    const button = screen.getByRole('button', { name: editing ? 'Güncelle' : 'Kaydet' });
    fireEvent.click(button);
    expect(await screen.findByTestId('task-save-error')).toHaveTextContent('Atama teyidi geçersiz');
    await waitFor(() => expect(mocked.get.mock.calls.filter(([url]) => url === '/users')).toHaveLength(2));
    expect(taskQueries()).toHaveLength(editing ? 2 : 1);
    expect(confirm).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Özel izin bilgisi')).toBeNull();
    expect(screen.getByPlaceholderText('Görev başlığı')).toHaveValue('Taslak');
    if (editing) expect(screen.getByRole('button', { name: 'Güncelle' })).toBeDisabled();
    else expect(screen.getByLabelText('Atanan Kişi')).toHaveValue('');
  });

  it('kullanıcı listesi geciktiğinde yeniden açılacak görevde görünen atananı gösterir', async () => {
    const actor = { id: 'owner', name: 'Görünen', surname: 'Kişi' };
    rows = [row('a', { status: 'COMPLETED', assigneeId: actor.id, assignee: actor })];
    let finish!: (data: unknown) => void;
    const delayed = new Promise(resolve => { finish = resolve; });
    mocked.get.mockImplementation((url: string) => url === '/users' ? delayed : defaultGet(url));
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    const select = screen.getByLabelText('Atanan Kişi');
    expect(select).toHaveDisplayValue('Görünen Kişi');
    await act(async () => { finish({ data: { data: [actor] } }); });
    expect(select).toHaveDisplayValue('Görünen Kişi');
    expect(within(select).getAllByRole('option', { name: 'Görünen Kişi' })).toHaveLength(1);
  });

  it('teyitten sonra artık görünmeyen dosyayı yeni istekte göndermez', async () => {
    let listed = true;
    mocked.get.mockImplementation((url: string) => url.startsWith('/cases?') && listed
      ? Promise.resolve({ data: { data: [{ id: 'old', fileNumber: 'Önceki dosya' }] } }) : defaultGet(url));
    mocked.post.mockRejectedValueOnce(conflict).mockRejectedValueOnce(buildApiHttpError({
      code: 'ON_LEAVE_CONFIRMATION_STALE',
    }, 409));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Taslak' } });
    fireEvent.change(screen.getByLabelText('İlgili Dosya'), { target: { value: 'old' } });
    selectAssignee();
    listed = false;
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await screen.findByTestId('task-save-error');
    expect(mocked.post.mock.calls[0][1].caseId).toBe('old');
    expect(screen.getByLabelText('İlgili Dosya')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledTimes(3));
    expect(mocked.post.mock.calls[2][1].caseId).toBeUndefined();
    expect(mocked.post.mock.calls[2][1].leaveConfirmation).toBeUndefined();
  });

  it.each(['yok', 'maskeli', 'atanan gizli', 'dosya değişti'])('eski teyitten sonra görev %s ise eski alanları ekranda bırakmaz', async mode => {
    rows = [row('a', { description: 'Eski açıklama', case: { id: 'c1', fileNumber: 'Önceki dosya' } })];
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocked.put.mockRejectedValueOnce(conflict).mockRejectedValueOnce(buildApiHttpError({
      code: 'ON_LEAVE_CONFIRMATION_STALE',
    }, 409));
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    selectAssignee();
    rows = mode === 'yok' ? [] : [row('a', {
      title: 'Yeni kart', scopeRestricted: mode === 'maskeli', assigneeRestricted: mode === 'atanan gizli',
      case: mode === 'dosya değişti' ? null : { id: 'c1', fileNumber: 'Yeni dosya' },
    })];
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(taskQueries()).toHaveLength(2));
    expect(screen.queryByDisplayValue('Eski açıklama')).toBeNull();
    expect(screen.queryByText('Görevi Düzenle')).toBeNull();
    expect(screen.queryByText('Önceki dosya')).toBeNull();
    expect(mocked.put).toHaveBeenCalledTimes(2);
  });

  it('açık onayla aynı POST gövdesini bir kez tekrarlar ve kontrol işaretini korur', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocked.post.mockRejectedValueOnce(conflict);
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Yeni iş' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Kontrol gerekli/ }));
    selectAssignee();
    const save = screen.getByRole('button', { name: 'Kaydet' });
    act(() => { save.click(); save.click(); });
    await waitFor(() => expect(screen.queryByPlaceholderText('Görev başlığı')).toBeNull());
    expect(confirm).toHaveBeenCalledExactlyOnceWith('Bu kişi izinli. Yine de atamak istiyor musunuz?');
    const first = mocked.post.mock.calls[0][1];
    expect(first).toMatchObject({ title: 'Yeni iş', assigneeId: 'doer', reviewRequired: true });
    expect(first).not.toHaveProperty('leaveConfirmation');
    const options = { signal: expect.any(AbortSignal) };
    expect(mocked.post.mock.calls).toEqual([['/tasks', first, options], ['/tasks', { ...first, leaveConfirmation: 'ilk-teyit' }, options]]);
  });

  it('POST teyidinden vazgeçilince makbuz kalmaz ve form yeniden kaydedilebilir', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    mocked.post.mockRejectedValueOnce(conflict);
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Yeni iş' } });
    selectAssignee();
    const save = screen.getByRole('button', { name: 'Kaydet' });
    fireEvent.click(save);
    await waitFor(() => expect(save).toBeEnabled());
    expect(confirm).toHaveBeenCalledOnce();
    expect(localStorage.length).toBe(0);
    expect(screen.queryByTestId('task-save-error')).toBeNull();
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByPlaceholderText('Görev başlığı')).toBeNull());
    expect(mocked.post).toHaveBeenCalledTimes(2);
    expect(mocked.post.mock.calls[1][1].manualAttempt).not.toBe(mocked.post.mock.calls[0][1].manualAttempt);
  });

  it('PUT teyidinden vazgeçilince formu korur, sonraki değişiklikte yalnız yeni teyidi kullanır', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    mocked.put.mockRejectedValueOnce(conflict).mockRejectedValueOnce(
      buildApiHttpError({ code: 'ON_LEAVE_CONFIRMATION_REQUIRED', confirmation: 'ikinci-teyit' }, 409),
    );
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    selectAssignee();
    const save = screen.getByRole('button', { name: 'Güncelle' });
    fireEvent.click(save);
    await waitFor(() => expect(save).toBeEnabled());
    expect(mocked.put).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('Atanan Kişi')).toHaveValue('doer');
    fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Değişti' } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByPlaceholderText('Görev başlığı')).toBeNull());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(mocked.put).toHaveBeenCalledTimes(3);
    const changed = mocked.put.mock.calls[1][1];
    expect(changed).toMatchObject({ title: 'Değişti', assigneeId: 'doer' });
    expect(changed).not.toHaveProperty('leaveConfirmation');
    expect(mocked.put).toHaveBeenNthCalledWith(3, '/tasks/a', { ...changed, leaveConfirmation: 'ikinci-teyit' });
  });

  it.each(['içerik', 'atanan', 'oturum'])('%s değişince geciken 409 için onay istemez', async (change) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    let reject!: (error: unknown) => void;
    mocked.put.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const { rerender } = render(<TasksPage />);
    await screen.findByText('Görev a');
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    selectAssignee();
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    if (change === 'oturum') {
      auth.user = { ...auth.user, id: 'other' };
      rerender(<TasksPage />);
    } else if (change === 'atanan') {
      fireEvent.change(screen.getByLabelText('Atanan Kişi'), { target: { value: '' } });
    } else {
      fireEvent.change(screen.getByPlaceholderText('Görev başlığı'), { target: { value: 'Yeni içerik' } });
    }
    await act(async () => { reject(conflict); });
    expect(confirm).not.toHaveBeenCalled();
    expect(mocked.put).toHaveBeenCalledOnce();
  });
});

describe('F03-C — liste: "Kontrolde" ayrı bir sunucu durumu değildir', () => {
  it('Kontrolde sekmesi review=AWAITING ile, Devam Eden sekmesi status=IN_PROGRESS + review=NOT_AWAITING ile okur', async () => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    expect(lastTaskQuery().get('review')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Kontrolde/ }));
    await waitFor(() => expect(lastTaskQuery().get('review')).toBe('AWAITING'));
    expect(lastTaskQuery().get('status')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Devam Eden' }));
    await waitFor(() => expect(lastTaskQuery().get('review')).toBe('NOT_AWAITING'));
    expect(lastTaskQuery().get('status')).toBe('IN_PROGRESS');

    fireEvent.click(screen.getByRole('button', { name: 'Tamamlanan' }));
    await waitFor(() => expect(lastTaskQuery().get('status')).toBe('COMPLETED'));
    expect(lastTaskQuery().get('review')).toBeNull();
  });

  it('sayaç sunucudan gelir: kontrolde bekleyen "devam eden"e katılmaz, ayrı yazılır', async () => {
    rows = [awaiting('k'), row('d', { status: 'IN_PROGRESS' }), row('p')];
    await renderTasks('Görev k');
    expect(screen.getByTestId('tasks-summary').textContent).toContain('1 bekleyen, 1 devam eden görev, 1 kontrolde');
    expect(screen.getByTestId('tasks-awaiting-review-count').textContent).toBe('1');
  });

  it('kontrolde görev "Kontrolde" etiketiyle görünür; "Tamamlandı" denmez ve durum düğmesi kilitlidir', async () => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    expect(screen.getByTestId('task-status-label').textContent).toBe('Kontrolde');
    expect(screen.queryByText('Tamamlandı')).toBeNull();
    const toggle = screen.getByTitle(/Görev kontrolde/) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it('rozetler: kontrol gerekli / revizyon istendi (gerekçesiyle) / kontrol edildi', async () => {
    rows = [
      row('g', { reviewRequired: true }),
      row('r', { status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'REVISION_REQUESTED', reviewNote: 'Sentetik eksik belge' }),
      row('o', { status: 'COMPLETED', reviewRequired: true, reviewStatus: 'APPROVED' }),
      row('n'),
    ];
    await renderTasks('Görev g');
    expect(screen.getAllByTestId('task-review-badge').map((el) => el.textContent)).toEqual(['Kontrol gerekli', 'Revizyon istendi', 'Kontrol edildi']);
    // karar satırı rozetin söylediğini yinelemez: notsuz "Kontrol edildi" yalnız rozettir
    expect(screen.getAllByTestId('task-review-decision').map((el) => el.textContent)).toEqual(['Revizyon istendi: Sentetik eksik belge']);
  });
});

describe('F03-C — karar (K5b-a, K9)', () => {
  it('karar düğmeleri yöneticiye ve görevi oluşturana sunulur; işi yapana ve ilgisiz kullanıcıya açıklama gösterilir', async () => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    for (const name of ['Onayla', 'Revizyon iste', 'Reddet']) expect(screen.getByRole('button', { name })).toBeTruthy();

    cleanup(); auth.user = { id: 'admin', tenantId: 'tenant', role: 'ADMIN' };
    await renderTasks('Görev k');
    expect(screen.getByRole('button', { name: 'Onayla' })).toBeTruthy();

    for (const user of [{ id: 'doer', role: 'ADMIN' }, { id: 'baskasi', role: 'USER' }, { id: 'creator', role: 'VIEWER' }]) {
      cleanup(); auth.user = { tenantId: 'tenant', ...user };
      await renderTasks('Görev k');
      expect(screen.queryByRole('button', { name: 'Onayla' })).toBeNull();
      expect(screen.getByText(/Kontrol bekleniyor: kararı işi yapandan başka bir kişi/)).toBeTruthy();
    }
  });

  it('onay: not isteğe bağlıdır; karar kendi ucuna gider ve liste yeniden okunur', async () => {
    rows = [awaiting('k')];
    mocked.reviewTask.mockImplementation(async () => { rows = [row('k', { status: 'COMPLETED', reviewRequired: true, reviewStatus: 'APPROVED' })]; return {}; });
    await renderTasks('Görev k');
    fireEvent.click(screen.getByRole('button', { name: 'Onayla' }));
    const dialog = screen.getByRole('dialog', { name: 'Kontrol: onayla' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Onayla' }));
    await waitFor(() => expect(mocked.reviewTask).toHaveBeenCalledWith('k', 'APPROVE', undefined));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('task-status-label').textContent).toBe('Tamamlandı');
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it.each([
    ['Reddet', 'Kontrol: reddet', 'Ret gerekçesi', 'REJECT'],
    ['Revizyon iste', 'Kontrol: revizyon iste', 'Revizyon gerekçesi', 'REQUEST_REVISION'],
  ])('%s: gerekçe yazılmadan gönderilemez; gerekçe kırpılarak gider', async (button, title, label, decision) => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    fireEvent.click(screen.getByRole('button', { name: button }));
    const dialog = screen.getByRole('dialog', { name: title });
    const confirm = within(dialog).getByRole('button', { name: button }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(label), { target: { value: '   ' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(label), { target: { value: '  Sentetik gerekçe  ' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mocked.reviewTask).toHaveBeenCalledWith('k', decision, 'Sentetik gerekçe'));
  });

  it('sunucu reddederse (aynı kişi) neden pencerede görünür; pencere ve yazılan metin kalır, başarı gösterilmez', async () => {
    rows = [awaiting('k')];
    mocked.reviewTask.mockRejectedValue({ status: 403, body: { code: 'TASK_REVIEW_SAME_PERSON', message: 'İşi yapan kişi kendi işini kontrol edemez (aynı kişinin başka hesabı da sayılır).' } });
    await renderTasks('Görev k');
    fireEvent.click(screen.getByRole('button', { name: 'Reddet' }));
    const dialog = screen.getByRole('dialog', { name: 'Kontrol: reddet' });
    fireEvent.change(within(dialog).getByLabelText('Ret gerekçesi'), { target: { value: 'Sentetik' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reddet' }));
    await within(dialog).findByText(/kendi işini kontrol edemez/);
    expect((within(dialog).getByLabelText('Ret gerekçesi') as HTMLTextAreaElement).value).toBe('Sentetik');
    expect(screen.getByTestId('task-status-label').textContent).toBe('Kontrolde');
  });

  it('karar kaydedilip liste yenilenemezse "kaydedildi, liste yenilenemedi" denir; ikinci karar gönderilmez', async () => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    fireEvent.click(screen.getByRole('button', { name: 'Onayla' }));
    mocked.get.mockRejectedValue(new Error('Yenileme yok'));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Kontrol: onayla' })).getByRole('button', { name: 'Onayla' }));
    await screen.findByText(/Kontrol kararı KAYDEDİLDİ, ancak liste yenilenemedi/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocked.reviewTask).toHaveBeenCalledTimes(1);
  });
});

describe('F03-C — işaret (K4-b, K8) ve kontrole gönderme', () => {
  it('"Kontrol işaretini kaldır" gerekçe ister ve kendi ucuna gider (oluşturan / yönetici)', async () => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    fireEvent.click(screen.getByRole('button', { name: 'Kontrol işaretini kaldır' }));
    const dialog = screen.getByRole('dialog', { name: 'Kontrol işaretini kaldır' });
    const confirm = within(dialog).getByRole('button', { name: 'İşareti kaldır' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Kaldırma gerekçesi'), { target: { value: 'Sentetik: büroda başka yetkili yok' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mocked.setTaskReviewRequirement).toHaveBeenCalledWith('k', false, 'Sentetik: büroda başka yetkili yok'));

    cleanup(); auth.user = { id: 'baskasi', tenantId: 'tenant', role: 'USER' };
    await renderTasks('Görev k');
    expect(screen.queryByRole('button', { name: 'Kontrol işaretini kaldır' })).toBeNull();
  });

  it('"Kontrol gerekli yap" yalnız görevi oluşturana, kullanıcının açtığı işaretsiz görevde sunulur', async () => {
    rows = [row('a'), row('s', { clientId: 'c1', taskCategory: 'OPERATIONAL_COMPLETENESS' })];
    await renderTasks();
    expect(screen.getAllByRole('button', { name: 'Kontrol gerekli yap' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Kontrol gerekli yap' }));
    const dialog = screen.getByRole('dialog', { name: 'Kontrol gerekli yap' });
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'İşaretle' }));
    await waitFor(() => expect(mocked.setTaskReviewRequirement).toHaveBeenCalledWith('a', true));

    cleanup(); auth.user = { id: 'admin', tenantId: 'tenant', role: 'ADMIN' };
    await renderTasks();
    expect(screen.queryByRole('button', { name: 'Kontrol gerekli yap' })).toBeNull();
  });

  it('işaretli görev tamamlanınca "tamamlandı" denmez: kontrole gönderildiği yazılır ve kart sunucu durumunu gösterir', async () => {
    rows = [row('a', { reviewRequired: true })];
    mocked.put.mockImplementation(async () => { rows = [awaiting('a', { reviewSubmittedByUserId: 'creator' })]; return { data: rows[0] }; });
    await renderTasks();
    fireEvent.click(document.querySelector('button.mt-0\\.5') as HTMLButtonElement); // durum düğmesi
    await waitFor(() => expect(mocked.put).toHaveBeenCalledWith('/tasks/a', { status: 'COMPLETED' }));
    expect((await screen.findByTestId('task-review-notice')).textContent).toContain('Görev kontrole gönderildi; onaylanınca tamamlanmış sayılır.');
    expect(screen.getByTestId('task-status-label').textContent).toBe('Kontrolde');
  });

  it('R06 / S34: kontrol edecek kişinin kartı eksikse sunucunun bilgisi teslim notuna eklenir', async () => {
    rows = [row('a', { reviewRequired: true })];
    mocked.put.mockImplementation(async () => { rows = [awaiting('a', { reviewSubmittedByUserId: 'creator' })]; return { data: { ...rows[0], reviewIdentityNotice: 'Sentetik kart nedeni.' } }; });
    await renderTasks();
    fireEvent.click(document.querySelector('button.mt-0\\.5') as HTMLButtonElement);
    expect((await screen.findByTestId('task-review-notice')).textContent).toContain('onaylanınca tamamlanmış sayılır. Sentetik kart nedeni.');
  });

  it('hızlı yeniden açmada izin teyidini kullanıcı adına vermez, düzenlemeye yönlendirir', async () => {
    rows = [row('a', { status: 'COMPLETED', assigneeId: 'doer' })];
    mocked.put.mockRejectedValue(buildApiHttpError({
      code: 'ON_LEAVE_CONFIRMATION_REQUIRED', confirmation: 'opaque', message: 'Özel izin ayrıntısı',
    }, 409));
    await renderTasks();
    fireEvent.click(document.querySelector('button.mt-0\\.5') as HTMLButtonElement);
    await screen.findByText(/Atamayı doğrulamak için/);
    expect(screen.queryByText('Özel izin ayrıntısı')).toBeNull();
    expect(mocked.put).toHaveBeenCalledTimes(1);
    expect(mocked.put).toHaveBeenCalledWith('/tasks/a', { status: 'PENDING' });
  });

  it('tamamlama reddedilirse (kontrol edebilecek kişi yok) neden görünür; kontrole gönderildi denmez', async () => {
    rows = [row('a', { reviewRequired: true })];
    mocked.put.mockRejectedValue({ status: 409, body: { code: 'TASK_REVIEW_NO_ELIGIBLE_REVIEWER', message: 'Bu görevi, işi yapan kişiden başka kontrol edebilecek kişi yok.' } });
    await renderTasks();
    fireEvent.click(document.querySelector('button.mt-0\\.5') as HTMLButtonElement);
    await screen.findByText(/kontrol edebilecek kişi yok/);
    expect(screen.queryByTestId('task-review-notice')).toBeNull();
    expect(screen.getByTestId('task-status-label').textContent).toBe('Bekliyor');
  });

  it('kontrolde görev düzenlenirken durum alanı kilitlidir ve nedeni yazılır', async () => {
    rows = [awaiting('k')];
    await renderTasks('Görev k');
    fireEvent.click(document.querySelector('button.p-2.text-gray-400') as HTMLButtonElement); // düzenle (kalem)
    expect((screen.getByLabelText('Durum') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByTestId('task-edit-review-hint').textContent).toContain('Görev kontrolde');
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledTimes(1));
    expect(mocked.put.mock.calls[0][1]).toMatchObject({ status: 'IN_PROGRESS' });
    expect(mocked.put.mock.calls[0][1]).not.toHaveProperty('reviewRequired');
  });
});

describe('Görev kartı — bağlantı, kapsam ve güvenli düzenleme', () => {
  it('görünür nesnelerin dosya ve müvekkil bağlantıları ile borçlu adı görünür, atanmamış etiketlenir', async () => {
    rows = [row('a', {
      caseId: 'c1', case: { id: 'c1', fileNumber: '2026/1' }, clientId: 'm1', client: { id: 'm1', displayName: 'Örnek Müvekkil' },
      debtorId: 'b1', debtor: { id: 'b1', name: 'Örnek Borçlu' }, assigneeId: null, assignee: null,
    })];
    await renderTasks();
    expect(screen.getByRole('link', { name: /2026\/1/ }).getAttribute('href')).toBe('/cases/c1');
    expect(screen.getByRole('link', { name: /Örnek Müvekkil/ }).getAttribute('href')).toBe('/clients/m1');
    expect(screen.getByText(/Örnek Borçlu/)).toBeTruthy();
    expect(screen.getByText('Atanmamış')).toBeTruthy();
  });

  it('yalnız kimlik veya tutarsız nesne bağlantı oluşturmaz, maske başka geçerli dosyayı gizlemez', async () => {
    rows = [
      row('a', { clientId: 'hidden-id', client: null, caseId: 'c1', case: { id: 'c2', fileNumber: 'Gizli dosya' },
        debtorId: 'b1', debtor: { id: 'b2', name: 'Gizli borçlu' } }),
      row('b', { scopeRestricted: true, caseId: 'c3', case: { id: 'c3', fileNumber: '2026/3' },
        clientId: 'hidden-mismatch', client: { id: 'other', displayName: 'Gizli kişi' } }),
    ];
    render(<TasksPage />);
    await screen.findByRole('link', { name: /2026\/3/ });
    expect(screen.queryByRole('link', { name: /Müvekkile git/ })).toBeNull();
    expect(screen.getByRole('link', { name: /2026\/3/ }).getAttribute('href')).toBe('/cases/c3');
    expect(screen.queryByText(/Gizli/)).toBeNull();
    expect(document.body.innerHTML).not.toContain('hidden-');
  });

  it('maske geçerliyken saklı alanlar korunur, kontrol uygunluğu yeniden türetilmez', async () => {
    rows = [row('a', {
      title: 'Gizli başlık', description: 'Gizli açıklama', scopeRestricted: true, reviewApplicable: false,
      caseId: null, case: null, assignee: null, assigneeId: null, assigneeRestricted: true,
      reviewNote: 'Gizli karar', reviewStatus: 'REJECTED',
    })];
    await renderTasks('Kapsamı sınırlı görev');
    expect(screen.queryByText(/Gizli/)).toBeNull();
    expect(screen.queryByText('Atanmamış')).toBeNull();
    expect(screen.getByText('Atanan bilgisi görüntülenemiyor')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Kontrol gerekli yap' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    expect(screen.getByText(/Başlık, açıklama ve dosya bağı değişmeden korunur/)).toBeTruthy();
    expect(screen.getByPlaceholderText('Görev başlığı')).toBeDisabled();
    expect(screen.getByPlaceholderText('Görev açıklaması')).toBeDisabled();
    expect(screen.getByLabelText('İlgili Dosya')).toBeDisabled();
    expect(document.getElementById('task-assignee')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Durum'), { target: { value: 'IN_PROGRESS' } });
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledOnce());
    const payload = mocked.put.mock.calls[0][1];
    expect(payload.status).toBe('IN_PROGRESS');
    for (const key of ['title', 'description', 'caseId', 'assigneeId']) expect(payload).not.toHaveProperty(key);
  });

  it('yetkili düzenlemede başlık ve açıklama gönderilmeye devam eder', async () => {
    rows = [row('a', { scopeRestricted: false, description: 'Önceki açıklama' })];
    await renderTasks();
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    fireEvent.change(screen.getByPlaceholderText('Görev açıklaması'), { target: { value: 'Yeni açıklama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Güncelle' }));
    await waitFor(() => expect(mocked.put).toHaveBeenCalledWith('/tasks/a', expect.objectContaining({ title: 'Görev a', description: 'Yeni açıklama' })));
  });

  it('geçmişte sistem kaydı ve gizli dosya bağı doğru görünür, kullanıcı kimliği ve kısıtlı gerekçe açılmaz', async () => {
    rows = [row('a', { scopeRestricted: true })];
    mocked.getTaskHistory.mockResolvedValue({
      meta: { total: 1, page: 1, limit: 20, totalPages: 1, coverage: { creationRecorded: true, systemWritersRecorded: false, systemEventsRecorded: true } },
      data: [{ id: 'e1', kind: 'HISTORY', actorType: 'USER', actorUserId: 'hidden-id', actorName: null, eventType: 'CASE_LINK_CHANGED',
        fromRestricted: true, fromValue: null, toValue: null, reason: 'Gizli gerekçe', createdAt: '2026-10-05T10:00:00Z' }],
    });
    await renderTasks('Kapsamı sınırlı görev');
    fireEvent.click(screen.getByRole('button', { name: /geçmişi/ }));
    expect(await screen.findByText(/Bu görevde sistem olayları kayıtlıdır/)).toBeTruthy();
    expect(screen.getByText(/görüntüleme yetkiniz olmayan dosya → dosyasız/)).toBeTruthy();
    expect(screen.queryByText(/Gizli|hidden-id/)).toBeNull();
  });

  it('başarılı okuma sonrası 403 eski görev ve sayaçları kaldırır, yalnız okuma tekrar edilir', async () => {
    await renderTasks();
    mocked.get.mockRejectedValueOnce({ status: 403, body: { message: 'Gizli ayrıntı' } });
    fireEvent.click(screen.getByRole('button', { name: 'Bekleyen' }));
    await screen.findByText('Görevleri görme yetkiniz yok.');
    expect(screen.queryByText(/Görev a|Gizli|Görev bulunamadı/)).toBeNull();
    expect(screen.queryByTestId('tasks-pagination')).toBeNull();
    expect(screen.getByTestId('tasks-summary').textContent).not.toContain('1 bekleyen');
    rows = [];
    fireEvent.click(screen.getByRole('button', { name: 'Tekrar dene' }));
    expect(await screen.findByText('Görev bulunamadı')).toBeTruthy();
    expect(mocked.put).not.toHaveBeenCalled();
  });

  it('bekleyen yenilemede erişim reddini boş sonuç olarak sunmaz ve teknik hatada eski kayıt kalmaz', async () => {
    await renderTasks();
    let reject!: (error: unknown) => void;
    mocked.get.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    fireEvent.click(screen.getByRole('button', { name: 'Bekleyen' }));
    expect(screen.queryByText('Görev a')).toBeNull();
    expect(screen.queryByText('Görev bulunamadı')).toBeNull();
    await act(async () => { reject(new TypeError('Failed to fetch')); });
    expect(screen.queryByText('Görev a')).toBeNull();
    expect(screen.queryByText('Görev bulunamadı')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Sunucuya ulaşılamadı.');
  });

  it('aktör değişince açık düzenleme formu ve önceki kayıtlar temizlenir', async () => {
    const { rerender } = render(<TasksPage />);
    await screen.findByText('Görev a');
    fireEvent.click(screen.getByRole('button', { name: /görevini düzenle/i }));
    auth.user = { ...auth.user, tenantId: 't2', role: 'VIEWER' };
    rows = [];
    rerender(<TasksPage />);
    expect(screen.queryByText('Görevi Düzenle')).toBeNull();
    expect(screen.queryByText('Görev a')).toBeNull();
    await screen.findByText('Görev bulunamadı');
  });

  it('süzgeç değişince eski isteğin geç gelen yanıtı yeni kapsamı değiştirmez', async () => {
    await renderTasks();
    let resolve!: (value: unknown) => void;
    mocked.get.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByRole('button', { name: 'Bekleyen' }));
    rows = [];
    fireEvent.click(screen.getByRole('button', { name: 'Devam Eden' }));
    await screen.findByText('Görev bulunamadı');
    await act(async () => { resolve({ data: { data: [row('eski')] } }); });
    expect(screen.queryByText('Görev eski')).toBeNull();
  });
});
