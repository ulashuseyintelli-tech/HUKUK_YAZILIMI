import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeClientStatementSection } from '@/components/client-accounting/NativeClientStatementSection';
import { ClientLevelStatementSection } from '@/components/client-accounting/ClientLevelStatementSection';
import { nativeStatementApi, type NativeStatementSet } from '@/lib/api/client-statement-native';
import { clientStatementApi } from '@/lib/api/client-statement';

vi.mock('@/lib/api/client-statement-native', () => ({ nativeStatementApi: { list: vi.fn(), create: vi.fn(), supersede: vi.fn(), void: vi.fn(), retry: vi.fn(), reopen: vi.fn(), pdf: vi.fn() } }));
vi.mock('@/lib/api/client-statement', async original => ({ ...await original<typeof import('@/lib/api/client-statement')>(),
  clientStatementApi: { listByClient: vi.fn(), get: vi.fn(), createClientLevel: vi.fn() } }));
const fixture: NativeStatementSet = { id: 'set1', clientId: 'client1', status: 'ACTIVE', memberCount: 2, memberHash: 'test',
  periodStart: '2026-09-30T21:00:00.000Z', periodEnd: '2026-10-31T20:59:59.999Z', sourceCutAt: '2026-11-01T01:00:00Z',
  documents: ['TRY', 'USD'].map(currency => ({ id: currency, currency, renderHash: 'test', render: { currency, openingBalance: currency === 'TRY' ? '5000' : '100', closingBalance: currency === 'TRY' ? '5000' : '100',
    lines: [{ lineDate: '2026-10-10T10:00:00Z', label: 'Faiz', note: 'Bilgi', debit: '0', credit: '0', runningBalance: currency === 'TRY' ? '5000' : '100', isInformational: true, informationalAmount: '8', fileReference: { value: '2026/1' } }] } })) };
const api = vi.mocked(nativeStatementApi);
function mount(clientId = 'client1') {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return { ...render(<QueryClientProvider client={cache}><NativeClientStatementSection key={clientId} clientId={clientId} /></QueryClientProvider>), cache };
}
beforeEach(() => { vi.clearAllMocks(); api.list.mockResolvedValue([]); api.create.mockResolvedValue(fixture); vi.mocked(clientStatementApi.listByClient).mockResolvedValue([]); });

describe('E2 set UI and canonical client context', () => {
  it('a source cut before period end is explicit and cannot imply monthly readiness', async () => {
    api.list.mockResolvedValue([{ ...fixture, sourceCutAt: '2026-10-15T10:00:00Z' }]); mount();
    await screen.findByText(/Aylık teslim için dönem kapandıktan sonra seti yenileyin/); expect(api.retry).not.toHaveBeenCalled();
  });
  it('the existing statement screen exposes E2 explicitly without replacing or auto-loading legacy/E2 data', async () => {
    const cache = new QueryClient();
    render(<QueryClientProvider client={cache}><ClientLevelStatementSection clientId="client1" currency="TRY" cases={[]} /></QueryClientProvider>);
    await screen.findByText(/Henüz genel ekstre yok/); expect(api.list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Para birimi başına ekstreler' }));
    await screen.findByRole('heading', { name: 'Para birimi başına ekstre setleri' }); expect(api.list).toHaveBeenCalledWith('client1');
    expect(clientStatementApi.createClientLevel).not.toHaveBeenCalled();
  });
  it('shows two native currencies with no converted common total and marks accrued interest as noncash', async () => {
    api.list.mockResolvedValue([fixture]); mount(); await screen.findByText(/2 belge/);
    expect(screen.getByText('TRY', { selector: 'strong' })).toBeInTheDocument(); expect(screen.getByText('USD', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.queryByText(/5[.,]100/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Satırları göster / gizle' }));
    const usd = screen.getByRole('table', { name: 'USD ekstre satırları' });
    expect(within(usd).getByText(/bakiyeye dahil değil/)).toBeInTheDocument(); expect(usd.textContent).not.toContain('₺');
  });
  it('month generation uses the same Turkey calendar boundaries and never triggers send/retry', async () => {
    mount(); await screen.findByText('Henüz belge seti yok.');
    fireEvent.change(screen.getByLabelText('Ekstre ayı'), { target: { value: '2026-10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Belge seti oluştur' }));
    await waitFor(() => expect(api.create).toHaveBeenCalledWith('client1', { periodStart: fixture.periodStart, periodEnd: fixture.periodEnd }));
    expect(api.retry).not.toHaveBeenCalled();
  });
  it.each([403, 409, 500])('generation %s cannot be presented as success or an empty accepted result', async status => {
    api.create.mockRejectedValue(Object.assign(new Error('server'), { status })); mount(); await screen.findByText('Henüz belge seti yok.');
    fireEvent.click(screen.getByRole('button', { name: 'Belge seti oluştur' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(status === 403 ? 'erişilemiyor' : 'tamamlanamadı'));
    expect(screen.queryByText('Para birimi başına belge seti oluşturuldu. Gönderim başlatılmadı.')).not.toBeInTheDocument();
  });
  it('a committed financial set with PDF failure is explicit and never claims sent or rolled back', async () => {
    api.create.mockResolvedValue({ ...fixture, artifactOutcome: 'FAILED' }); mount(); await screen.findByText('Henüz belge seti yok.');
    fireEvent.click(screen.getByRole('button', { name: 'Belge seti oluştur' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Belge seti kaydedildi; PDF seti hazır değil. Gönderim yapılmadı.'));
  });
  it('boş dönem reddinde sunucunun nedeni görünür; makine kodu ya da nedensiz 400 genel metne düşer', async () => {
    const reason = 'Bu dönemde bu müvekkile ait hareket ya da devir yok; seti geçersiz kılın.';
    const refuse = (body: object) => Object.assign(new Error('x'), { status: 400, body });
    api.list.mockResolvedValue([fixture]);
    api.supersede.mockRejectedValueOnce(refuse({ code: 'E2_EMPTY_PERIOD', message: reason })).mockRejectedValueOnce(refuse({ message: 'E2_MONTH_REQUIRED' }));
    mount(); const button = await screen.findByRole('button', { name: 'Seti yenile' });
    fireEvent.click(button); await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(reason));
    fireEvent.click(button); await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('İşlem tamamlanamadı.'));
    api.create.mockRejectedValueOnce(refuse({ code: 'E2_EMPTY_PERIOD', message: reason }));
    fireEvent.click(screen.getByRole('button', { name: 'Belge seti oluştur' })); await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(reason));
  });
  it('read denial is a visible error, not an empty list', async () => {
    api.list.mockRejectedValue(Object.assign(new Error('denied'), { status: 403 })); mount();
    await screen.findByRole('alert'); expect(screen.queryByText('Henüz belge seti yok.')).not.toBeInTheDocument();
  });
  it('client changes clear old financial data and a delayed old PDF cannot download in the new context', async () => {
    api.list.mockImplementation(async id => id === 'client1' ? [fixture] : []);
    let release!: (value: Blob) => void; api.pdf.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const old = mount(); await screen.findByText(/2 belge/);
    fireEvent.click(screen.getByRole('button', { name: 'USD PDF' })); await waitFor(() => expect(api.pdf).toHaveBeenCalledTimes(1));
    old.rerender(<QueryClientProvider client={old.cache}><NativeClientStatementSection key="client2" clientId="client2" /></QueryClientProvider>);
    await screen.findByText('Henüz belge seti yok.'); expect(screen.queryByRole('button', { name: 'USD PDF' })).not.toBeInTheDocument();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    await act(async () => release(new Blob(['%PDF-test'], { type: 'application/pdf' }))); expect(click).not.toHaveBeenCalled(); click.mockRestore();
  });
  it.each([false, true])('disabled/unresolved monthly recovery (enabled=%s) cannot claim delivery success', async enabled => {
    api.list.mockResolvedValue([{ ...fixture, artifactOutcome: 'COMPLETE', deliveries: [{ status: 'FAILED', attempts: 1, nextRetryAt: null, sentAt: null }] }]);
    api.retry.mockResolvedValue({ enabled, target: enabled ? { outcome: 'RECONCILIATION_REQUIRED' } : null });
    mount(); await screen.findByText(/Aylık teslim: Başarısız/);
    fireEvent.click(screen.getByRole('button', { name: 'Kayıtlı aylık teslimi uzlaştır / tekrar dene' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('İşlem tamamlanamadı.'));
    expect(screen.queryByText('Aylık teslimin kayıtlı sonucu doğrulandı.')).not.toBeInTheDocument();
  });

  it('S34 (A): hiç gönderilmemiş set avukat onayı ister; kutu işaretlenmeden istek çıkmaz, gönderim kapalıysa neden yazılır (Y-72)', async () => {
    api.list.mockResolvedValue([{ ...fixture, artifactOutcome: 'COMPLETE', deliveries: [{ status: 'FAILED', attempts: 0, nextRetryAt: '2026-11-01T01:00:00Z', sentAt: null }] }]);
    api.reopen.mockResolvedValue({ enabled: true, target: { outcome: 'SKIPPED_OUTBOUND_DISABLED' } });
    mount(); await screen.findByText(/Aylık teslim: Avukat onayı bekliyor, hiç gönderilmedi/);
    expect(screen.queryByText(/Başarısız/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kapanan teslimi yeniden aç ve gönder' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kayıtlı aylık teslimi uzlaştır / tekrar dene' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'İncele ve onayla' }));
    const send = screen.getByRole('button', { name: 'Onayla ve gönder' }); fireEvent.click(send); expect(api.reopen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(send);
    await waitFor(() => expect(api.reopen).toHaveBeenCalledTimes(1)); expect(api.reopen).toHaveBeenCalledWith('set1', true);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Gönderim kapalı; e-posta gönderilmedi, deneme hakkı düşmedi'));
  });

  it('adres ya da belge seti değiştiği için gönderilmeyen olağan tekrar nedeni ve yapılacak işi yazar', async () => {
    api.list.mockResolvedValue([{ ...fixture, artifactOutcome: 'COMPLETE', deliveries: [{ status: 'FAILED', attempts: 1, nextRetryAt: null, sentAt: null }] }]);
    api.retry.mockResolvedValue({ enabled: true, target: { outcome: 'RECONCILIATION_REQUIRED', reason: 'native-reservation-scope-changed' } });
    mount(); await screen.findByText(/Aylık teslim: Başarısız/);
    fireEvent.click(screen.getByRole('button', { name: 'Kayıtlı aylık teslimi uzlaştır / tekrar dene' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Bu işlemde e-posta gönderilmedi: .*e-posta adresi ya da dönemin belge seti.*değişmiş.*doğrulayın.*yeniden açıp gönderin/));
    expect(screen.getByRole('status')).not.toHaveTextContent(/tamamlanamadı|sonucu doğrulandı/);
    expect(screen.getByRole('button', { name: 'Kapanan teslimi yeniden aç ve gönder' })).toBeInTheDocument(); expect(api.reopen).not.toHaveBeenCalled();
  });
  it.each([['SENT', 'daha önce gönderilmiş; yeniden gönderilmez'], ['PENDING', 'sonucu belirsiz']] as const)('aynı neden %s teslimde yeniden açmaya yönlendirmez', async (status, text) => {
    api.list.mockResolvedValue([{ ...fixture, deliveries: [{ status, attempts: 1, nextRetryAt: null, sentAt: null }] }]);
    api.retry.mockResolvedValue({ enabled: true, target: { outcome: 'RECONCILIATION_REQUIRED', reason: 'native-reservation-scope-changed' } });
    mount(); fireEvent.click(await screen.findByRole('button', { name: 'Kayıtlı aylık teslimi uzlaştır / tekrar dene' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text));
    expect(screen.getByRole('status')).not.toHaveTextContent('yeniden açıp gönderin');
  });

  it('ortak dosyanın toplam faizini taşıyan set gönderilmeyince nedeni yazar; yenilemenin reddedileceğini gizlemez', async () => {
    api.list.mockResolvedValue([{ ...fixture, deliveries: [{ status: 'FAILED', attempts: 1, nextRetryAt: null, sentAt: null }] }]);
    const target = { outcome: 'RECONCILIATION_REQUIRED', reason: 'statement-renewal-required' };
    api.retry.mockResolvedValue({ enabled: true, target }); api.reopen.mockResolvedValue({ enabled: true, target });
    mount(); fireEvent.click(await screen.findByRole('button', { name: 'Kayıtlı aylık teslimi uzlaştır / tekrar dene' }));
    const text = /Bu işlemde e-posta gönderilmedi: .*birden çok müvekkilli bir dosyanın toplam faizini.*yenilenemez/;
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text));
    fireEvent.click(await screen.findByRole('button', { name: 'Kapanan teslimi yeniden aç ve gönder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Göndermeyi onayla' }));
    await waitFor(() => expect(api.reopen).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text));
    expect(screen.getByRole('status')).not.toHaveTextContent(/ulaşmış olabilir|sonucu doğrulandı/);
  });

  it('hiç denenmemiş (bekletilen) sette aynı neden, setin yenilenebileceğini söyler', async () => {
    api.list.mockResolvedValue([{ ...fixture, deliveries: [{ status: 'FAILED', attempts: 0, nextRetryAt: null, sentAt: null }] }]);
    const target = { outcome: 'RECONCILIATION_REQUIRED', reason: 'statement-renewal-required' };
    api.reopen.mockResolvedValue({ enabled: true, target });
    mount(); fireEvent.click(await screen.findByRole('button', { name: 'İncele ve onayla' }));
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button', { name: 'Onayla ve gönder' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/e-posta gönderilmedi: .*hiç denenmediği için.*yenileyin/));
    expect(screen.getByRole('status')).not.toHaveTextContent('yenilenemez'); expect(api.reopen).toHaveBeenCalledTimes(1);
  });

  it('gönderimi denenmiş set yenilenmek ya da geçersiz kılınmak istenince nedeni yazar', async () => {
    api.list.mockResolvedValue([{ ...fixture, deliveries: [{ status: 'FAILED', attempts: 1, nextRetryAt: null, sentAt: null }] }]);
    api.supersede.mockRejectedValue(Object.assign(new Error('x'), { status: 409, body: { message: 'E2_DELIVERY_BOUND_SET' } }));
    mount(); fireEvent.click(await screen.findByRole('button', { name: 'Seti yenile' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/gönderimi daha önce denenmiş/));
  });

  describe('F07 K14 — kapanan dövizli aylık teslimi yetkili yeniden açar', () => {
    const delivery = (status: 'PENDING' | 'SENT' | 'FAILED') => ({ ...fixture, deliveries: [{ status, attempts: 3, nextRetryAt: null, sentAt: null }] });
    const open = async () => {
      api.list.mockResolvedValue([delivery('FAILED')]); mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Kapanan teslimi yeniden aç ve gönder' }));
      return screen.getByRole('group', { name: 'Yeniden açma onayı' });
    };
    it('onaylanmadan istek çıkmaz; onaylanınca yalnız bu set için tek istek gider', async () => {
      api.reopen.mockResolvedValue({ enabled: true, target: { outcome: 'DELIVERED' } });
      let confirm = await open(); expect(confirm).toHaveTextContent('bir kez gönderilir');
      fireEvent.click(within(confirm).getByRole('button', { name: 'Vazgeç' })); expect(api.reopen).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Kapanan teslimi yeniden aç ve gönder' })); confirm = screen.getByRole('group', { name: 'Yeniden açma onayı' });
      const button = within(confirm).getByRole('button', { name: 'Göndermeyi onayla' }); fireEvent.click(button); fireEvent.click(button);
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sağlayıcı kabulü kaydedildi.'));
      expect(api.reopen).toHaveBeenCalledTimes(1); expect(api.reopen).toHaveBeenCalledWith('set1'); expect(api.retry).not.toHaveBeenCalled();
    });
    it.each([
      [{ enabled: true, target: { outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'delivery-not-closed' } }, 'Teslim kapalı değil; gönderim yapılmadı.'],
      [{ enabled: true, target: { outcome: 'FAILED' } }, 'Gönderilemedi; teslim yine kapalı.'],
      [{ enabled: true, target: { outcome: 'RECONCILIATION_REQUIRED' } }, 'Sistem yeniden göndermez'],
      [{ enabled: false, target: null }, 'Aylık teslim kapalı; işlem yapılmadı.'],
      [{ enabled: true, target: { outcome: 'SKIPPED_OUTBOUND_DISABLED' } }, 'Gönderim kapalı; e-posta gönderilmedi, deneme hakkı düşmedi'],
    ])('gönderilmeyen sonuç başarı gibi gösterilmez (%o)', async (result, text) => {
      api.reopen.mockResolvedValue(result); const confirm = await open();
      fireEvent.click(within(confirm).getByRole('button', { name: 'Göndermeyi onayla' }));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text)); expect(screen.queryByText('Sağlayıcı kabulü kaydedildi.')).not.toBeInTheDocument();
    });
    it('gönderilmiş, belirsiz ya da yenilenmiş sette yeniden açma sunulmaz', async () => {
      api.list.mockResolvedValue([{ ...delivery('SENT'), id: 'a' }, { ...delivery('PENDING'), id: 'b' }, { ...delivery('FAILED'), id: 'c', status: 'SUPERSEDED' }, { ...fixture, id: 'd' }]);
      mount(); expect((await screen.findAllByText(/2 belge/))).toHaveLength(4);
      expect(screen.queryByRole('button', { name: 'Kapanan teslimi yeniden aç ve gönder' })).not.toBeInTheDocument();
    });
  });
});
