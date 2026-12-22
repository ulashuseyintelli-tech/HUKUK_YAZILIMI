import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { CaseTaskCreateModal } from '../CaseTaskCreateModal';
import { api } from '@/lib/api';
import { buildApiHttpError } from '@/lib/api-error';

/**
 * F03-B2 — dosyadan görev oluşturma penceresi.
 * stable key: components/case-detail/CaseTaskCreateModal.tsx
 *
 * Sözleşme: mevcut `POST /tasks` (api.createTask) çağrılır; dosya kimliği pencereden SEÇİLMEZ, açık dosyanınki gider;
 * başarısız kayıtta pencere açık kalır, değerler korunur, hata görünür ve başarı yan etkisi (onCreated / onClose) ÇALIŞMAZ.
 */
vi.mock('@/lib/api', () => ({ api: { createTask: vi.fn(), get: vi.fn() } }));
const createTask = (api as unknown as { createTask: ReturnType<typeof vi.fn> }).createTask;

const mount = () => {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  render(<CaseTaskCreateModal caseId="case-1" caseLabel="2026/1" onClose={onClose} onCreated={onCreated} />);
  return { onClose, onCreated };
};
const saveButton = () => screen.getByRole('button', { name: 'Görevi Oluştur' }) as HTMLButtonElement;

const getUsers = vi.mocked(api.get);
const active = { id: 'u2', name: 'Duru', surname: 'Deneme', isActive: true, email: 'private@example.invalid', role: 'ADMIN' };
beforeEach(() => {
  createTask.mockReset();
  getUsers.mockReset().mockResolvedValue({ data: { data: [] } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('CaseTaskCreateModal', () => {
  it('başlık boşken kayıt kapalıdır ve istek çıkmaz', () => {
    mount();
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: '   ' } });
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(saveButton());
    expect(createTask).not.toHaveBeenCalled();
  });

  it('açık dosyanın kimliğiyle tek istek gönderir; başarıda önce listeyi yeniletir, sonra kapanır', async () => {
    createTask.mockResolvedValue({ id: 'task-1' });
    const { onClose, onCreated } = mount();
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: '  Sentetik dosya görevi  ' } });
    fireEvent.change(screen.getByLabelText('Açıklama'), { target: { value: 'Sentetik açıklama' } });
    fireEvent.change(screen.getByLabelText('Öncelik'), { target: { value: 'HIGH' } });
    fireEvent.change(screen.getByLabelText('Bitiş Tarihi'), { target: { value: '2026-12-01' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledWith({
      title: 'Sentetik dosya görevi',
      description: 'Sentetik açıklama',
      priority: 'HIGH',
      dueDate: '2026-12-01',
      caseId: 'case-1',
    });
  });

  it('boş açıklama ve tarih gönderilmez (tanımsız); varsayılan öncelik ORTA', async () => {
    createTask.mockResolvedValue({ id: 'task-1' });
    mount();
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: 'Yalnız başlık' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
    expect(createTask.mock.calls[0][0]).toEqual({ title: 'Yalnız başlık', description: undefined, priority: 'MEDIUM', dueDate: undefined, caseId: 'case-1' });
  });

  it.each([403, 400, 500])('%s → pencere açık, değerler duruyor, hata görünür; başarı yan etkisi yok', async (status) => {
    createTask.mockRejectedValue(buildApiHttpError({ statusCode: status, message: 'Sunucu reddetti' }, status));
    const { onClose, onCreated } = mount();
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: 'Reddedilecek görev' } });
    fireEvent.click(saveButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Görev oluşturulmadı.');
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Başlık *') as HTMLInputElement).value).toBe('Reddedilecek görev');
    expect(saveButton().disabled).toBe(false);
    expect(createTask).toHaveBeenCalledTimes(1);
  });

  it('yetkili kullanıcı listesinden yalnız etkin adları gösterir ve seçilen kimliği dosya ile gönderir', async () => {
    getUsers.mockResolvedValue({ data: { data: [active, { ...active, id: 'u3', name: 'Pasif', isActive: false }] } });
    createTask.mockResolvedValue({ id: 'task-1' });
    const { onCreated } = mount();
    await screen.findByRole('option', { name: 'Duru Deneme' });
    expect(getUsers).toHaveBeenCalledWith('/users');
    expect(screen.queryByText(/Pasif|private@example|ADMIN/)).toBeNull();
    const assignee = screen.getByLabelText('Atanan kişi') as HTMLSelectElement;
    expect(assignee.value).toBe('');
    expect(screen.getByRole('option', { name: 'Atanmamış' })).toBeTruthy();
    fireEvent.change(assignee, { target: { value: 'u2' } });
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: 'Seçim' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ caseId: 'case-1', assigneeId: 'u2' }));
  });

  it('adaylar okunamazsa 403 için seçimi kaldırır, atanmadan oluşturmayı korur', async () => {
    getUsers.mockRejectedValue(buildApiHttpError({ statusCode: 403 }, 403));
    createTask.mockResolvedValue({ id: 'task-1' });
    mount();
    await screen.findByText(/kişileri görme yetkiniz yok/);
    expect(screen.queryByLabelText('Atanan kişi')).toBeNull();
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: 'Görev' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(createTask).toHaveBeenCalledOnce());
    expect(createTask.mock.calls[0][0]).not.toHaveProperty('assigneeId');
  });

  it('bozuk yanıtı boş liste saymaz, yalnız adayları yeniden okur ve kayıt reddinde seçimi korur', async () => {
    getUsers.mockResolvedValueOnce({ data: {} }).mockResolvedValue({ data: { data: [active] } });
    createTask.mockRejectedValue(buildApiHttpError({ statusCode: 403, message: 'Uygun atanan bulunamadı.' }, 403));
    const { onCreated, onClose } = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Kişileri yeniden yükle' }));
    await screen.findByRole('option', { name: 'Duru Deneme' });
    expect(createTask).not.toHaveBeenCalled();
    const assignee = screen.getByLabelText('Atanan kişi') as HTMLSelectElement;
    fireEvent.change(assignee, { target: { value: 'u2' } });
    fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: 'Görev' } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toContain('Uygun atanan bulunamadı.');
    expect(assignee.value).toBe('u2');
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(createTask).toHaveBeenCalledOnce();
  });

  describe('İzinli kişiye manuel atama', () => {
    const conflict = buildApiHttpError({
      code: 'ON_LEAVE_CONFIRMATION_REQUIRED', confirmation: 'tek-teyit', message: 'Özel izin ayrıntısı',
    }, 409);

    const prepare = async (assigned = true) => {
      getUsers.mockResolvedValue({ data: { data: [active] } });
      const callbacks = mount();
      await screen.findByRole('option', { name: 'Duru Deneme' });
      if (assigned) fireEvent.change(screen.getByLabelText('Atanan kişi'), { target: { value: 'u2' } });
      fireEvent.change(screen.getByLabelText('Başlık *'), { target: { value: 'Görev' } });
      return callbacks;
    };

    it('gecikmeli başarı beklenirken dosya görevinde yeni taslak başlatılamaz', async () => {
      let finish!: (value: unknown) => void;
      createTask.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const { onCreated, onClose } = await prepare();
      fireEvent.click(saveButton());
      expect(screen.getByLabelText('Başlık *')).toBeDisabled();
      expect(screen.getByLabelText('Öncelik')).toBeDisabled();
      expect(screen.getByLabelText('Kapat')).toBeDisabled();
      await act(async () => { finish({ id: 'task' }); });
      expect(onCreated).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it('eski teyitte adayları yeniler, taslak kalır ve önceki seçim tekrar gönderilmez', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      createTask.mockRejectedValueOnce(conflict).mockRejectedValueOnce(buildApiHttpError({
        code: 'ON_LEAVE_CONFIRMATION_STALE', message: 'Özel izin bilgisi',
      }, 409));
      const { onCreated } = await prepare();
      let selectionAtReload: string | undefined;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      getUsers.mockImplementationOnce(async () => {
        selectionAtReload = (screen.queryByLabelText('Atanan kişi') as HTMLSelectElement | null)?.value;
        await pending;
        return { data: { data: [active] } };
      });
      fireEvent.click(saveButton());
      await screen.findByText(/Atama teyidi geçersiz/);
      await waitFor(() => expect(getUsers).toHaveBeenCalledTimes(2));
      expect(selectionAtReload).toBeUndefined();
      expect(screen.queryByLabelText('Atanan kişi')).toBeNull();
      await act(async () => { release(); });
      expect(await screen.findByLabelText('Atanan kişi')).toHaveValue('');
      expect(screen.getByLabelText('Başlık *')).toHaveValue('Görev');
      expect(screen.queryByText('Özel izin bilgisi')).toBeNull();
      expect(confirm).toHaveBeenCalledOnce();
      expect(createTask).toHaveBeenCalledTimes(2);
      expect(onCreated).not.toHaveBeenCalled();
    });

    it('onay sonrası yalnız teyit ekler, çift tıklamada da tek görev oluşturur', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      createTask.mockRejectedValueOnce(conflict).mockResolvedValue({ id: 'task-1' });
      const { onCreated, onClose } = await prepare();
      const save = saveButton();
      act(() => { save.click(); save.click(); });
      await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
      expect(onClose).toHaveBeenCalledOnce();
      expect(confirm).toHaveBeenCalledExactlyOnceWith('Bu kişi izinli. Yine de atamak istiyor musunuz?');
      const first = createTask.mock.calls[0][0];
      expect(first).toMatchObject({ caseId: 'case-1', assigneeId: 'u2', title: 'Görev' });
      expect(first).not.toHaveProperty('leaveConfirmation');
      expect(createTask.mock.calls).toEqual([[first], [{ ...first, leaveConfirmation: 'tek-teyit' }]]);
    });

    it.each([
      { assigned: false, consent: true, count: 1 },
      { assigned: true, consent: false, count: 1 },
      { assigned: true, consent: true, count: 2 },
    ])('atanan=$assigned onay=$consent için son 409 sonrasında yeni deneme yok', async ({ assigned, consent, count }) => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(consent);
      createTask.mockRejectedValue(conflict);
      const { onCreated, onClose } = await prepare(assigned);
      fireEvent.click(saveButton());
      await waitFor(() => expect(saveButton()).toBeEnabled());
      expect(confirm).toHaveBeenCalledTimes(assigned ? 1 : 0);
      expect(createTask).toHaveBeenCalledTimes(count);
      expect(screen.getByLabelText('Başlık *')).toHaveValue('Görev');
      expect(screen.queryByText(/Özel izin ayrıntısı|tek-teyit/)).toBeNull();
      expect(onCreated).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('dosya görevinin içeriği değiştiyse geç gelen 409 için teyit istemez', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      let reject!: (error: unknown) => void;
      createTask.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
      await prepare();
      fireEvent.click(saveButton());
      fireEvent.change(screen.getByLabelText('Öncelik'), { target: { value: 'HIGH' } });
      await act(async () => { reject(conflict); });
      expect(confirm).not.toHaveBeenCalled();
      expect(createTask).toHaveBeenCalledOnce();
      expect(saveButton()).toBeEnabled();
    });
  });

  it('boş aday listesi ve dosya etiketi görünür', async () => {
    mount();
    expect(screen.getByRole('dialog').textContent).toContain('Manuel Görev Ekle — 2026/1');
    expect(await screen.findByText(/Listede etkin kişi yok/)).toBeTruthy();
  });
});
