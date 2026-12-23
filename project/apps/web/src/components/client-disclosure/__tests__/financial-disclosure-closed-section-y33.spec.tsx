import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildApiHttpError } from '@/lib/api-error';
import { FinancialDisclosureWorkspace } from '../FinancialDisclosureWorkspace';

/** F09 Y-33 — kısıtlı kurulumda bölüm kapalıdır: ekran bunu söyler, yetki hatası gibi göstermez, yeniden denetmez. */
const api = vi.hoisted(() => ({ list: vi.fn(), getDetail: vi.fn(), getHistory: vi.fn(), listPreparationSources: vi.fn(), getPreview: vi.fn() }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'actor-a', tenantId: 'tenant-a' } }) }));
vi.mock('@/lib/api/client-financial-disclosure', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>()), clientFinancialDisclosureApi: api,
}));

// Uygulamanın gerçek ayarı (app/providers.tsx) yeniden denemeyi kapatmaz; burada da varsayılan bırakılır.
const open = (retry?: false, client = new QueryClient({ defaultOptions: { queries: retry === false ? { retry } : {} } })) => render(
  <QueryClientProvider client={client}>
    <FinancialDisclosureWorkspace clientId="client-a" />
  </QueryClientProvider>);

beforeEach(() => {
  vi.resetAllMocks();
  api.listPreparationSources.mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] });
});

describe('F09 Y-33 — kapalı bölüm', () => {
  it.each(['F03_READ_ONLY', 'F03_ROLE_DENIED'])('403 %s: bölümün kapalı olduğu yazılır; yeniden dene düğmesi ve yetki iletisi yoktur, istek yinelenmez', async code => {
    const refusal = () => Promise.reject(buildApiHttpError({ code, message: 'sunucu iletisi' }, 403));
    api.list.mockImplementation(refusal);
    api.listPreparationSources.mockImplementation(refusal);
    const view = open();
    await waitFor(() => expect(view.container).toHaveTextContent('Bu bölüm bu kurulumda kapalı'));
    await waitFor(() => expect(screen.getAllByText(/Bu bölüm bu kurulumda kapalı/)).toHaveLength(1));
    expect(view.container).toHaveTextContent('Gerekiyorsa sistem yöneticinize başvurun.');
    expect(screen.queryByRole('button')).toBeNull();
    expect(view.container).not.toHaveTextContent('yüklenemedi');
    expect(view.container).not.toHaveTextContent('kapsamını kontrol edin');
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.listPreparationSources).toHaveBeenCalledTimes(1);
    expect(api.getDetail).not.toHaveBeenCalled();
  });

  it('yalnız hazırlama kaynakları kapalıysa liste kalır; kapalı yüzey düğmesiz söylenir', async () => {
    api.list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [] });
    api.listPreparationSources.mockRejectedValue(buildApiHttpError({ code: 'F03_ROLE_DENIED', message: 'x' }, 403));
    open();
    expect(await screen.findByText(/Bu bölüm bu kurulumda kapalı/)).toBeInTheDocument();
    expect(await screen.findByText('Bu müvekkil için finansal bildirim bulunmuyor.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Yeniden dene/ })).toBeNull();
  });

  it('sunucunun boş yanıtı kapalı bölüm sayılmaz; hata olarak kalır', async () => {
    api.list.mockResolvedValue(null);
    api.listPreparationSources.mockResolvedValue(null);
    open(false);
    expect(await screen.findByText(/Finansal bildirimler yüklenemedi/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Yeniden dene' })).toBeInTheDocument();
    expect(screen.queryByText(/kurulumda kapalı/)).toBeNull();
  });

  it('liste yenilemesi hata verirse bayat liste hatanın yanında gösterilmez (bugünkü davranış)', async () => {
    api.list.mockResolvedValueOnce({ surface: 'OFFICE_LIST', items: [{ disclosureId: 'r1', versionId: 'v1', version: 1, status: 'DRAFT', clientName: 'Sentetik',
      officeFileNumber: 'BÜRO-1', currency: 'TRY', totalCollected: '1.00', clientNetAmount: '1.00', updatedAt: '2026-12-01T10:00:00.000Z', publishedAt: null, isCurrentEffective: false, actions: {} }] });
    for (const read of [api.getDetail, api.getHistory, api.getPreview]) read.mockRejectedValue(new Error('konu dışı'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    open(false, client);
    expect(await screen.findByText('BÜRO-1')).toBeInTheDocument();
    api.list.mockRejectedValue(new Error('ağ'));
    await act(async () => { await client.invalidateQueries({ queryKey: ['client-financial-disclosures', 'office-list'] }); });
    expect(await screen.findByText(/Finansal bildirimler yüklenemedi/)).toBeInTheDocument();
    expect(screen.queryByText('BÜRO-1')).toBeNull();
  });

  it.each([
    ['kodsuz 403', buildApiHttpError({}, 403)],
    ['başka kodlu 403', buildApiHttpError({ code: 'CLIENT_READ_DENIED' }, 403)],
    ['aynı kodlu ama 403 olmayan yanıt', buildApiHttpError({ code: 'F03_READ_ONLY' }, 500)],
    ['ağ hatası', new Error('ağ')],
  ])('%s kapalı bölüm sayılmaz; bugünkü hata ve yeniden dene kalır', async (_name, error) => {
    api.list.mockRejectedValue(error);
    api.listPreparationSources.mockRejectedValue(error);
    open(false);
    expect(await screen.findByText(/Finansal bildirimler yüklenemedi/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Yeniden dene' })).toBeInTheDocument();
    expect(screen.queryByText(/kurulumda kapalı/)).toBeNull();
  });
});
