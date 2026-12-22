import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DisclosureCancelPanel } from '../DisclosureCancelPanel';
import { FinancialDisclosureWorkspace } from '../FinancialDisclosureWorkspace';
import type {
  OfficeDisclosureActionCapabilities,
  OfficeDisclosureDetail,
  OfficeDisclosureStatus,
  OfficeDisclosureSummary,
} from '@/lib/api/client-financial-disclosure';

/**
 * F09 R03 PR-3 — çıkış yolları (web): "Vazgeç / iptal et" (gerekçe zorunlu, onay adımı) ve iptal / geri alma
 * sonrası "Yeni bildirim hazırla". Düğmeler yalnız sunucunun verdiği yetenekle görünür; nihai kapı sunucudadır.
 */
const cancel = vi.fn(), reissue = vi.fn(), post = vi.fn();
const list = vi.fn(), getDetail = vi.fn(), getHistory = vi.fn(), listPreparationSources = vi.fn(), getPreview = vi.fn(), getTimeline = vi.fn();
let actor: { id: string; tenantId: string } | null = { id: 'actor-a', tenantId: 'tenant-a' };
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: actor }) }));
vi.mock('@/lib/api/client', () => ({ apiClient: { post: (...args: unknown[]) => post(...args) } }));
vi.mock('@/lib/api/client-financial-disclosure', async importOriginal => {
  const original = await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>();
  return { ...original, clientFinancialDisclosureApi: { ...original.clientFinancialDisclosureApi,
    cancel: (...args: unknown[]) => cancel(...args), reissue: (...args: unknown[]) => reissue(...args),
    list: (...args: unknown[]) => list(...args), getDetail: (...args: unknown[]) => getDetail(...args),
    getHistory: (...args: unknown[]) => getHistory(...args), listPreparationSources: (...args: unknown[]) => listPreparationSources(...args),
    getPreview: (...args: unknown[]) => getPreview(...args), getTimeline: (...args: unknown[]) => getTimeline(...args) } };
});

const noActions: OfficeDisclosureActionCapabilities = { canRequestOfficeApproval: false, canCompleteOfficeApproval: false,
  canRequestContentApproval: false, canCompleteContentApproval: false, canReconcileConsumedApproval: false,
  canPublish: false, canRetryPublication: false, canReverse: false, canSupersede: false };

function setup(actions: Partial<OfficeDisclosureActionCapabilities> = { canCancel: true }, status: OfficeDisclosureStatus = 'OFFICE_APPROVED') {
  const selected = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const panel = (clientId = 'client-a', versionId = 'version-a') => <QueryClientProvider client={qc}>
    <DisclosureCancelPanel clientId={clientId} versionId={versionId} status={status} actions={{ ...noActions, ...actions }} onSelectVersion={selected} />
  </QueryClientProvider>;
  return { ...render(panel()), panel, selected, qc };
}
function fill(reason = '  Alıcı yeniden seçilecek  ') {
  fireEvent.change(screen.getByLabelText('İptal gerekçesi (büro içi)'), { target: { value: reason } });
  fireEvent.click(screen.getByRole('checkbox'));
}
beforeEach(() => {
  vi.clearAllMocks(); actor = { id: 'actor-a', tenantId: 'tenant-a' };
  cancel.mockResolvedValue({ disclosureVersionId: 'version-a', status: 'CANCELLED' });
  reissue.mockResolvedValue({ disclosureId: 'root-a', disclosureVersionId: 'version-b', version: 2, status: 'DRAFT', replayed: false });
});

describe('F09 PR-3 — iptal / yeni bildirim paneli', () => {
  it('sunucu yeteneği ya da oturum yoksa hiçbir düğme göstermez', () => {
    const view = setup({});
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText('Bildirimden vazgeçme')).not.toBeInTheDocument();
    actor = null; view.rerender(view.panel());
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('iptal için boş olmayan gerekçe ve açık onay ister; ikisi tamamlanmadan komut gitmez', () => {
    setup(); fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' }));
    const submit = screen.getByRole('button', { name: 'Bildirimi iptal et' });
    expect(submit).toBeDisabled();
    fill('   ');
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('İptal gerekçesi (büro içi)'), { target: { value: 'Gerekçe' } });
    expect(submit).toBeEnabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form')!);
    expect(cancel).not.toHaveBeenCalled();
    expect(screen.getByLabelText('İptal gerekçesi (büro içi)')).toHaveAttribute('maxlength', '500');
  });

  it('iptali ekranın gördüğü durumla gönderir, kapsamlı yüzeyleri yeniler ve müvekkile gönderim yapılmadığını söyler', async () => {
    const view = setup({ canCancel: true }, 'CONTENT_APPROVAL_PENDING'), invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' })); fill();
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi iptal et' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Bildirim iptal edildi');
    expect(screen.getByRole('status')).toHaveTextContent('Müvekkile gönderim yapılmadı');
    expect(cancel).toHaveBeenCalledExactlyOnceWith('version-a', 'Alıcı yeniden seçilecek', 'CONTENT_APPROVAL_PENDING');
    expect(reissue).not.toHaveBeenCalled();
    for (const surface of ['office-list', 'office-detail', 'office-history', 'office-timeline', 'office-preview']) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['client-financial-disclosures', surface, 'client-a'] });
    }
    expect(view.selected).not.toHaveBeenCalled();
    // Sunucu yeteneği kaldırdıktan sonra da (ör. iptal edilen düzeltme taslağı) sonuç görünür kalır; düğme kalmaz.
    view.rerender(<QueryClientProvider client={view.qc}>
      <DisclosureCancelPanel clientId="client-a" versionId="version-a" status="CANCELLED" actions={noActions} onSelectVersion={view.selected} />
    </QueryClientProvider>);
    expect(screen.getByRole('status')).toHaveTextContent('Bildirim iptal edildi');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('durum değişmişse (409) başarı göstermez, yenilemeyi söyler ve yüzeyleri yeniler; sunucu ayrıntısını sızdırmaz', async () => {
    cancel.mockRejectedValue(Object.assign(new Error('PRIVATE-SERVER-DETAIL'), { response: { status: 409 } }));
    const view = setup(), invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' })); fill();
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi iptal et' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Bildirimin durumu değişti');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PRIVATE-SERVER-DETAIL');
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['client-financial-disclosures', 'office-detail', 'client-a'] }));
  });

  it('başka hatada (yetki / ağ) genel hata gösterir; doğrulanmamış yanıtı başarı saymaz', async () => {
    cancel.mockRejectedValue(Object.assign(new Error('PRIVATE-SERVER-DETAIL'), { response: { status: 403 } }));
    setup(); fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' })); fill();
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi iptal et' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('tamamlanamadı');
    cancel.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi iptal et' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('komut sürerken ikinci gönderimi engeller', async () => {
    let resolve!: (value: unknown) => void;
    cancel.mockImplementation(() => new Promise(r => { resolve = r; }));
    setup(); fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' })); fill();
    const button = screen.getByRole('button', { name: 'Bildirimi iptal et' }); fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled()); fireEvent.click(button);
    expect(cancel).toHaveBeenCalledTimes(1);
    resolve({ disclosureVersionId: 'version-a', status: 'CANCELLED' });
    await screen.findByRole('status');
  });

  it('önceki müvekkilin gerekçesini ve geciken yanıtını sonraki müvekkile taşımaz', async () => {
    let resolve!: (value: unknown) => void;
    cancel.mockImplementation(() => new Promise(r => { resolve = r; }));
    const view = setup(); fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' })); fill('PRIVATE-CLIENT-A');
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi iptal et' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    view.rerender(view.panel('client-b', 'version-c'));
    expect(document.body.textContent).not.toContain('PRIVATE-CLIENT-A');
    resolve({ disclosureVersionId: 'version-a', status: 'CANCELLED' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Vazgeç / iptal et' })).toBeEnabled());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('yeni bildirim: yalnız sunucu yeteneğiyle görünür, taslağı oluşturur, yüzeyleri yeniler ve yeni sürümü seçer', async () => {
    const view = setup({ canPrepareNew: true }, 'CANCELLED'), invalidate = vi.spyOn(view.qc, 'invalidateQueries');
    expect(screen.queryByRole('button', { name: 'Vazgeç / iptal et' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Yeni bildirim hazırla' }));
    await waitFor(() => expect(view.selected).toHaveBeenCalledWith('version-b'));
    expect(reissue).toHaveBeenCalledExactlyOnceWith('client-a', 'version-a');
    expect(cancel).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['client-financial-disclosures', 'office-list', 'client-a'] });
    expect(screen.getByRole('status')).toHaveTextContent('Onaylar ve alıcı seçimi baştan alınır');
  });

  it('yeni bildirim reddedilirse (409) başarı göstermez ve sürüm seçmez', async () => {
    reissue.mockRejectedValue(Object.assign(new Error('PRIVATE-SERVER-DETAIL'), { response: { status: 409 } }));
    const view = setup({ canPrepareNew: true }, 'REVERSED');
    fireEvent.click(screen.getByRole('button', { name: 'Yeni bildirim hazırla' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Bildirimin durumu değişti');
    expect(view.selected).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('PRIVATE-SERVER-DETAIL');
    // "Gönderimi başladı" yalnız iptal için anlamlıdır; kapanmış sürümden yeni bildirimde söylenmez.
    expect(screen.getByRole('alert')).not.toHaveTextContent('gönderimi başladı');
  });

  it.each(['DISCLOSURE_SOURCE_STATE_INVALID', 'DISCLOSURE_SOURCE_NOT_FOUND'])(
    'yeni bildirim kaynak kapısında reddedilirse (409 %s) asıl nedeni söyler; "durum değişti" demez', async code => {
      reissue.mockRejectedValue(Object.assign(new Error('PRIVATE-SERVER-DETAIL'),
        { response: { status: 409, data: { code, message: 'PRIVATE-SERVER-MESSAGE' } } }));
      const view = setup({ canPrepareNew: true }, 'REVERSED'), invalidate = vi.spyOn(view.qc, 'invalidateQueries');
      fireEvent.click(screen.getByRole('button', { name: 'Yeni bildirim hazırla' }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('tahsilat veya dağıtım kaydı artık geçerli değil');
      expect(alert).toHaveTextContent('yeni bildirim hazırlanamaz');
      expect(alert).not.toHaveTextContent('durumu değişti');
      expect(alert).not.toHaveTextContent('gönderimi başladı');
      expect(view.selected).not.toHaveBeenCalled();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain('PRIVATE-SERVER');
      await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['client-financial-disclosures', 'office-detail', 'client-a'] }));
    });

  it('iptalin 409 metni kaynak kodundan etkilenmez (kaynak kolu yalnız yeni bildirim içindir)', async () => {
    cancel.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 409, data: { code: 'DISCLOSURE_SOURCE_STATE_INVALID' } } }));
    setup(); fireEvent.click(screen.getByRole('button', { name: 'Vazgeç / iptal et' })); fill();
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi iptal et' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Bildirimin durumu değişti ya da gönderimi başladı');
    expect(alert).not.toHaveTextContent('tahsilat veya dağıtım');
  });
});

describe('F09 PR-3 — SDK sözleşmeleri', () => {
  it('iptal: yalnız gerekçe ve beklenen durumu gönderir; yanıtı sürüm ve durumla doğrular, iç alanları atar', async () => {
    const actual = await vi.importActual<typeof import('@/lib/api/client-financial-disclosure')>('@/lib/api/client-financial-disclosure');
    post.mockResolvedValue({ data: { disclosureVersionId: 'old', previousStatus: 'DRAFT', status: 'CANCELLED', replayed: false, providerMessageId: 'SECRET' } });
    await expect(actual.clientFinancialDisclosureApi.cancel('old', 'Gerekçe', 'DRAFT')).resolves.toEqual({ disclosureVersionId: 'old', status: 'CANCELLED' });
    expect(post).toHaveBeenCalledWith('/client-financial-disclosures/old/cancel', { reason: 'Gerekçe', expectedStatus: 'DRAFT' });
    post.mockResolvedValue({ data: { disclosureVersionId: 'other', status: 'CANCELLED' } });
    await expect(actual.clientFinancialDisclosureApi.cancel('old', 'Gerekçe', 'DRAFT')).rejects.toThrow();
    post.mockResolvedValue({ data: { disclosureVersionId: 'old', status: 'DRAFT' } });
    await expect(actual.clientFinancialDisclosureApi.cancel('old', 'Gerekçe', 'DRAFT')).rejects.toThrow();
  });

  it('yeni bildirim: gövdesiz çağırır ve yeni sürüm sonucunu doğrular', async () => {
    const actual = await vi.importActual<typeof import('@/lib/api/client-financial-disclosure')>('@/lib/api/client-financial-disclosure');
    post.mockResolvedValue({ data: { disclosureId: 'root', disclosureVersionId: 'new', version: 2, status: 'DRAFT', replayed: false } });
    await expect(actual.clientFinancialDisclosureApi.reissue('client', 'old')).resolves.toMatchObject({ disclosureVersionId: 'new', version: 2 });
    expect(post).toHaveBeenCalledWith('/client-financial-disclosures/office/clients/client/versions/old/reissue');
    for (const data of [{ status: 'DRAFT' }, { disclosureId: 'root', disclosureVersionId: 'old', version: 2, status: 'DRAFT', replayed: false },
      { disclosureId: 'root', disclosureVersionId: 'new', version: 2, status: 'PUBLISHED', replayed: false }]) {
      post.mockResolvedValue({ data });
      await expect(actual.clientFinancialDisclosureApi.reissue('client', 'old')).rejects.toThrow();
    }
  });
});

describe('F09 PR-3 — çalışma alanı bağlantısı', () => {
  const summary = (versionId: string, version: number, status: OfficeDisclosureStatus, actions: Partial<OfficeDisclosureActionCapabilities> = {}): OfficeDisclosureSummary => ({
    disclosureId: 'root-a', versionId, version, status, clientName: 'Örnek Müvekkil', officeFileNumber: 'BÜRO-ÖRNEK-1', currency: 'TRY',
    totalCollected: '1200.00', clientNetAmount: '900.00', updatedAt: '2026-03-03T10:00:00.000Z', publishedAt: status === 'PUBLISHED' ? '2026-03-03T09:00:00.000Z' : null,
    isCurrentEffective: status === 'PUBLISHED', actions: { ...noActions, ...actions },
  });
  const detailOf = (item: OfficeDisclosureSummary): OfficeDisclosureDetail => ({
    ...item, lines: [], approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
    delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: item.publishedAt },
    supersedesVersionId: null, supersededByVersionId: null, correctionReason: null, reversedAt: null,
    cancelledAt: item.status === 'CANCELLED' ? '2026-03-03T10:00:00.000Z' : null, sourceStatus: null,
  });
  const mount = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <FinancialDisclosureWorkspace clientId="client-a" />
  </QueryClientProvider>);
  beforeEach(() => {
    listPreparationSources.mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] });
    getPreview.mockRejectedValue(new Error('no preview in this test'));
    getTimeline.mockResolvedValue({ surface: 'OFFICE_TIMELINE', versionId: 'x', events: [] });
  });

  it('iptal edilebilir sürümde paneli gösterir; yetenek yoksa göstermez', async () => {
    const open = summary('v1', 1, 'OFFICE_APPROVED', { canCancel: true });
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [open] });
    getDetail.mockResolvedValue(detailOf(open));
    getHistory.mockResolvedValue({ surface: 'OFFICE_HISTORY', disclosureId: 'root-a', currentEffectiveVersionId: null, items: [open] });
    const view = mount();
    expect(await screen.findByRole('button', { name: 'Vazgeç / iptal et' })).toBeInTheDocument();
    view.unmount();

    const closed = summary('v1', 1, 'OFFICE_APPROVED');
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [closed] });
    getDetail.mockResolvedValue(detailOf(closed));
    mount();
    await screen.findByText('Bildirim detayı');
    await waitFor(() => expect(getDetail).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Vazgeç / iptal et' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Yeni bildirim hazırla' })).not.toBeInTheDocument();
  });

  it('iptal edilen düzeltme taslağından sonra güncel kalan önceki sürüm geçmişten açılabilir', async () => {
    const published = summary('v1', 1, 'PUBLISHED', { canCreateCorrection: true });
    const cancelled = summary('v2', 2, 'CANCELLED');
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [cancelled] });
    getDetail.mockImplementation(async (_client: string, id: string) => detailOf(id === 'v1' ? published : cancelled));
    getHistory.mockResolvedValue({ surface: 'OFFICE_HISTORY', disclosureId: 'root-a', currentEffectiveVersionId: 'v1', items: [cancelled, published] });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Sürüm 1' }));
    await waitFor(() => expect(getDetail).toHaveBeenCalledWith('client-a', 'v1'));
    expect(await screen.findByRole('button', { name: 'Düzeltme hazırla' })).toBeInTheDocument();
    expect(getHistory).toHaveBeenLastCalledWith('client-a', 'root-a');
  });
});
