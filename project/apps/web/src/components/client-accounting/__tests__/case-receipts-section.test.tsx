import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { api } from '@/lib/api';
import * as download from '@/lib/verified-download';
import { CaseReceiptsSection } from '../CaseReceiptsSection';

/** Dosyaya dekont yükleme ekranı (owner kararı 27.12.2026, soru 8-A). */
const receipt = (id: string, clientId: string, clientName: string) => ({
  id, title: `Dekont ${id}`, fileName: `${id}.pdf`, fileSize: 2048, mimeType: 'application/pdf', createdAt: '2026-12-27T09:30:00.000Z', clientId, clientName, uploadedBy: 'Sentetik Kullanıcı',
});
const SHARED = {
  canUpload: true, selectionRequired: true, canSeeAll: true,
  clients: [{ id: 'a', name: 'Müvekkil A', detached: false }, { id: 'b', name: 'Müvekkil B', detached: false }, { id: 'c', name: 'Müvekkil C', detached: true }],
  receipts: [receipt('d1', 'a', 'Müvekkil A')],
};
/** Sunucu, müvekkil belirtilince `clients` alanında yalnız onu verir. */
const NARROW = { ...SHARED, clients: [SHARED.clients[0]] };
let data: unknown;
let get: MockInstance;
let post: MockInstance;
const file = (name = 'dekont.pdf', type = 'application/pdf', size = 10) => { const f = new File(['x'], name, { type }); Object.defineProperty(f, 'size', { value: size }); return f; };
const show = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><CaseReceiptsSection caseId="case-1" clientId="a" /></QueryClientProvider>);
  return client;
};
const openForm = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Dekont Yükle' })); };
const choose = (f: File) => fireEvent.change(screen.getByLabelText(/Dekont dosyası/), { target: { files: [f] } });
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Yükle' }));

beforeEach(() => {
  data = SHARED;
  get = vi.spyOn(api, 'get').mockImplementation(async (path: string) => ({ data: data === SHARED && path.includes('clientId=a') ? NARROW : data }) as never);
  post = vi.spyOn(api, 'post').mockResolvedValue({ data: { status: 'UPLOADED', receiptId: 'yeni', clientId: 'b', message: 'Dekont yüklendi.' } } as never);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Dosyanın dekontları', () => {
  it('yalnız sayfadaki müvekkilin dekontlarını ister; satırda yükleyen, zaman ve müvekkil görünür', async () => {
    show();
    const row = (await screen.findByText('Dekont d1')).closest('li')!;
    expect(row).toHaveTextContent(/Müvekkil A.*Sentetik Kullanıcı/);
    expect(row).toHaveTextContent('27.12.2026');
    expect(get).toHaveBeenCalledWith('/cases/case-1/receipts?clientId=a');
    expect(screen.queryByRole('button', { name: /[Ss]il|[Dd]eğiştir|[Dd]üzenle/ })).toBeNull();
  });

  it('yanlış dekont gerekçeyle geçersiz işaretlenir; gerekçesiz gönderilmez; işaretli satır nedenini gösterir (soru 63-A)', async () => {
    data = { ...SHARED, canInvalidate: true, receipts: [receipt('d1', 'a', 'Müvekkil A'), { ...receipt('d2', 'a', 'Müvekkil A'), invalid: { reason: 'Yanlış müvekkil.', by: 'Sentetik Yönetici', at: '2026-12-27T10:00:00.000Z' } }] };
    const client = show();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const marked = (await screen.findByText('Dekont d2')).closest('li')!;
    expect(marked).toHaveTextContent(/Geçersiz.*Sentetik Yönetici.*Yanlış müvekkil\..*Yeni işlemde kullanılamaz/);
    expect(within(marked).queryByRole('button', { name: /Geçersiz işaretle/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Geçersiz işaretle: Dekont d1' }));
    const form = screen.getByRole('form', { name: 'Geçersiz işaretle: Dekont d1' });
    expect(form).toHaveTextContent(/Belge silinmez.*geri alınamaz/);
    fireEvent.submit(form);
    expect(await within(form).findByRole('alert')).toHaveTextContent('neden geçersiz');
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(within(form).getByLabelText('Neden geçersiz?'), { target: { value: ' Yanlış müvekkil ' } });
    post.mockRejectedValueOnce({ status: 409, body: { code: 'RECEIPT_IN_USE', message: 'Bu dekont bir onay talebinin ya da kaydın dayanağı; geçersiz işaretlenemez.' } });
    fireEvent.submit(form);
    expect(await within(form).findByRole('alert')).toHaveTextContent('onay talebinin');
    post.mockResolvedValueOnce({ data: { status: 'INVALIDATED', receiptId: 'd1', message: 'Dekont geçersiz işaretlendi.' } });
    fireEvent.submit(form);
    expect(await screen.findByRole('status')).toHaveTextContent('Dekont geçersiz işaretlendi.');
    expect(post).toHaveBeenLastCalledWith('/cases/case-1/receipts/d1/invalidate', { reason: 'Yanlış müvekkil' });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['case-advance-ownership', 'case-1'] });
  });

  it('yetkisi olmayana geçersiz işaretleme düğmesi çıkmaz', async () => {
    show();
    await screen.findByText('Dekont d1');
    expect(screen.queryByRole('button', { name: /Geçersiz işaretle/ })).toBeNull();
  });

  it('ortak dosyada müvekkil kullanıcı seçmeden gönderilmez; seçilince dosya ve müvekkil birlikte gider, avans listesi yenilenir', async () => {
    const client = show();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    fireEvent.click(await screen.findByRole('button', { name: /bütün dekontları göster/ })); // öteki müvekkiller yalnız bütün listede
    await openForm();
    expect(screen.getByText(/para kaydı oluşturmaz/)).toHaveTextContent(/değiştirilemez ve silinemez/);
    choose(file());
    send();
    expect(await screen.findByRole('alert')).toHaveTextContent('hangi müvekkile ait');
    expect(post).not.toHaveBeenCalled();
    const select = screen.getByLabelText('Dekontun müvekkili');
    expect(select).toHaveValue('');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Müvekkil seçin', 'Müvekkil A', 'Müvekkil B', 'Müvekkil C (ayrılmış)']);
    fireEvent.change(select, { target: { value: 'b' } });
    fireEvent.change(screen.getByLabelText(/Açıklama/), { target: { value: ' Şubat havalesi ' } });
    send();
    expect(await screen.findByRole('status')).toHaveTextContent('Dekont yüklendi. Müvekkil: Müvekkil B');
    const [path, body] = post.mock.calls[0] as [string, FormData];
    expect([path, (body.get('file') as File).name, body.get('clientId'), body.get('title')]).toEqual(['/cases/case-1/receipts', 'dekont.pdf', 'b', 'Şubat havalesi']);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['case-advance-ownership', 'case-1'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['case-receipts', 'case-1'] });
  });

  it('daraltılmış ekranda yalnız sayfadaki müvekkile yüklenir; bütün listede seçilen öteki müvekkil daraltınca formda kalmaz', async () => {
    show();
    await openForm();
    const options = () => within(screen.getByLabelText('Dekontun müvekkili')).getAllByRole('option').map((o) => o.textContent);
    expect(options()).toEqual(['Müvekkil seçin', 'Müvekkil A']);
    expect(screen.getByText(/Başka bir müvekkil için önce/)).toHaveTextContent('bütün dekontları gösterin');
    fireEvent.click(screen.getByRole('button', { name: /bütün dekontları göster/ }));
    await waitFor(() => expect(options()).toHaveLength(4));
    expect(screen.queryByText(/Başka bir müvekkil için önce/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Dekontun müvekkili'), { target: { value: 'b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Yalnız bu müvekkilin dekontlarını göster' }));
    await waitFor(() => expect(options()).toHaveLength(2));
    choose(file());
    send();
    expect(await screen.findByRole('alert')).toHaveTextContent('hangi müvekkile ait');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValue({ data: { status: 'UPLOADED', receiptId: 'yeni', clientId: 'a', message: 'Dekont yüklendi.' } } as never);
    fireEvent.change(screen.getByLabelText('Dekontun müvekkili'), { target: { value: 'a' } });
    send();
    expect(await screen.findByRole('status')).toHaveTextContent('Müvekkil: Müvekkil A');
    expect((post.mock.calls[0][1] as FormData).get('clientId')).toBe('a');
  });

  it('tek müvekkilli dosyada seçim gösterilmez ve müvekkili sunucu belirler', async () => {
    data = { ...SHARED, selectionRequired: false, canSeeAll: false, clients: [SHARED.clients[0]], receipts: [] };
    show();
    expect(await screen.findByText(/Bu müvekkil için yüklenmiş dekont yok/)).toBeInTheDocument();
    await openForm();
    expect(screen.queryByLabelText('Dekontun müvekkili')).toBeNull();
    choose(file());
    send();
    await screen.findByRole('status');
    expect((post.mock.calls[0][1] as FormData).has('clientId')).toBe(false);
  });

  it('dosya seçilmeden, desteklenmeyen türde ya da 10 MB üstünde istek gönderilmez', async () => {
    data = { ...SHARED, selectionRequired: false };
    show();
    await openForm();
    send();
    expect(await screen.findByRole('alert')).toHaveTextContent('Dosya seçin');
    choose(file('a.html', 'text/html'));
    send();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('PDF, JPG ya da PNG'));
    choose(file('a.pdf', 'application/pdf', 10 * 1024 * 1024 + 1));
    send();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('10 MB'));
    expect(post).not.toHaveBeenCalled();
  });

  it('sunucu reddinde neden yazılır ve form korunur; sonuç belirsizse yeniden denemenin güvenli olduğu söylenir', async () => {
    data = { ...SHARED, selectionRequired: false };
    post.mockRejectedValueOnce({ status: 400, body: { message: 'Dosyanın içeriği türüyle uyuşmuyor ya da dosya boş. Dekont yüklenmedi.' } });
    show();
    await openForm();
    choose(file());
    send();
    expect(await screen.findByRole('alert')).toHaveTextContent('içeriği türüyle uyuşmuyor');
    post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    send();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('ikinci kayıt oluşturmaz'));
    expect(screen.queryByRole('status')).toBeNull();
    send();
    expect(await screen.findByRole('status')).toBeInTheDocument();
  });

  it('bütün dekontlar yalnız sunucunun izin verdiği kişiye ve kendi isteğiyle gelir', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Dosyada görebildiğiniz bütün dekontları göster' }));
    await waitFor(() => expect(get).toHaveBeenLastCalledWith('/cases/case-1/receipts'));
    cleanup();
    data = { ...SHARED, canSeeAll: false };
    show();
    await screen.findByText('Dekont d1');
    expect(screen.queryByRole('button', { name: /bütün dekont/ })).toBeNull();
  });

  it('kısıtlı kurulumda yükleme düğmesi yoktur, neden yazar; boş liste "dekont yok" diye gösterilmez', async () => {
    data = { canUpload: false, notice: 'Bu kurulumda dosyaya dekont yüklenemez.', selectionRequired: false, canSeeAll: false, clients: [], receipts: [] };
    show();
    expect(await screen.findByRole('note')).toHaveTextContent('Bu kurulumda dosyaya dekont yüklenemez.');
    expect(screen.queryByRole('button', { name: 'Dekont Yükle' })).toBeNull();
    expect(screen.queryByText(/yüklenmiş dekont yok/)).toBeNull();
  });

  it('yetkisiz kişi sunucunun nedenini görür; indirme doğrulanmadan başarılı sayılmaz', async () => {
    get.mockRejectedValueOnce({ status: 403, body: { code: 'RECEIPT_ACCESS_DENIED', message: 'Dekontlar mali belgedir.' } });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Dekontlar mali belgedir.');
    expect(screen.queryByRole('button', { name: 'Dekont Yükle' })).toBeNull();
    cleanup();
    const verified = vi.spyOn(download, 'downloadVerified').mockReturnValue({ ok: false, reason: 'ZERO_BYTES', message: 'Sunucudan boş dosya geldi; indirme yapılmadı.' });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /İndir/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boş dosya');
    expect(get).toHaveBeenCalledWith('/cases/case-1/receipts/d1/content', { responseType: 'blob' });
    expect(verified).toHaveBeenCalledWith(expect.anything(), { fileName: 'd1.pdf', fallbackFileName: 'dekont' });
  });
});
