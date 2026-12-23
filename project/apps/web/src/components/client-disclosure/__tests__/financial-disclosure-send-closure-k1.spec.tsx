import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildApiHttpError } from '@/lib/api-error';
import { FinancialDisclosureWorkspace } from '../FinancialDisclosureWorkspace';
import type { OfficeDisclosureActionCapabilities, OfficeDisclosureStatus } from '@/lib/api/client-financial-disclosure';

/**
 * F09 K1 / K2 (web) — yayımlanamayan gönderimin gerekçeyle kapatılması. Bütün davranış çalışma alanı üzerinden
 * ölçülür: düğme yalnız sunucunun kapatma bilgisiyle görünür, komut gerçek istemciye (`apiClient.post`) giden
 * istekle doğrulanır. Fikstürler sentetiktir.
 */
type Closure = { state: string; canClose: boolean; availableAt: string | null; mayHaveReachedClient: boolean };
type Row = {
  versionId: string; version: number; status: OfficeDisclosureStatus; actions?: Partial<OfficeDisclosureActionCapabilities>;
  sendClosure?: Closure | null; sendClosed?: true; delivery?: string; supersedesVersionId?: string;
};
const AVAILABLE: Closure = { state: 'AVAILABLE', canClose: true, availableAt: null, mayHaveReachedClient: true };
const CLOSED: Closure = { state: 'CLOSED', canClose: false, availableAt: null, mayHaveReachedClient: true };

const post = vi.fn(), list = vi.fn(), getDetail = vi.fn(), getHistory = vi.fn(), getTimeline = vi.fn();
let actor: { id: string; tenantId: string } | null;
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: actor }) }));
vi.mock('@/lib/api/client', () => ({ apiClient: { post: (...args: unknown[]) => post(...args) } }));
vi.mock('@/lib/api/client-financial-disclosure', async importOriginal => {
  const original = await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>();
  return { ...original, clientFinancialDisclosureApi: { ...original.clientFinancialDisclosureApi,
    list: (...args: unknown[]) => list(...args), getDetail: (...args: unknown[]) => getDetail(...args),
    getHistory: (...args: unknown[]) => getHistory(...args), getTimeline: (...args: unknown[]) => getTimeline(...args),
    listPreparationSources: async () => ({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] }),
    getPreview: async () => { throw new Error('Önizleme bu testin konusu değil'); } } };
});

const noActions: OfficeDisclosureActionCapabilities = {
  canRequestOfficeApproval: false, canCompleteOfficeApproval: false, canRequestContentApproval: false, canCompleteContentApproval: false,
  canReconcileConsumedApproval: false, canPublish: false, canRetryPublication: false, canReverse: false, canSupersede: false,
};
/** Sunucunun o anki hâli; ekran her okumada bunu alır. */
let rows: Row[];
const summary = (row: Row) => ({
  disclosureId: 'root-a', versionId: row.versionId, version: row.version, status: row.status, clientName: 'Örnek Müvekkil',
  officeFileNumber: 'BÜRO-ÖRNEK-1', currency: 'TRY', totalCollected: '1200.00', clientNetAmount: '900.00',
  updatedAt: '2026-03-03T10:00:00.000Z', publishedAt: null, isCurrentEffective: false, actions: { ...noActions, ...row.actions },
  ...(row.sendClosed ? { sendClosed: true } : {}),
});
const detailOf = (row: Row) => ({
  ...summary(row), lines: [], approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
  delivery: { state: row.delivery ?? 'RECONCILIATION_REQUIRED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
  supersedesVersionId: row.supersedesVersionId ?? null, supersededByVersionId: null, correctionReason: null, reversedAt: null, cancelledAt: null,
  sourceStatus: null, ...(row.sendClosure === undefined ? {} : { sendClosure: row.sendClosure }),
});

async function open(row: Omit<Row, 'versionId' | 'version'>, clientId = 'client-a') {
  rows = [{ versionId: 'version-a', version: 1, ...row }];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = (id: string) => <QueryClientProvider client={qc}><FinancialDisclosureWorkspace clientId={id} /></QueryClientProvider>;
  const view = render(ui(clientId));
  const settled = () => waitFor(() => expect(qc.isFetching() + qc.isMutating()).toBe(0));
  await screen.findByText('Bildirim detayı');
  await settled();
  return { ...view, qc, ui, settled };
}
const openButton = () => screen.getByRole('button', { name: 'Gönderimi kapat' });
const submitButton = () => screen.getByRole('button', { name: 'Kapatmayı onayla' });
const reasonBox = () => screen.getByLabelText('Kapatma gerekçesi (büro içi)');
function fill(reason = '  Sağlayıcıdan yanıt alınamadı  ') {
  fireEvent.click(openButton());
  fireEvent.change(reasonBox(), { target: { value: reason } });
  fireEvent.click(screen.getByRole('checkbox'));
}

beforeEach(() => {
  vi.clearAllMocks();
  actor = { id: 'actor-a', tenantId: 'tenant-a' };
  list.mockImplementation(async () => ({ surface: 'OFFICE_LIST', items: rows.slice(0, 1).map(summary) }));
  getDetail.mockImplementation(async (_client: string, id: string) => detailOf(rows.find(row => row.versionId === id)!));
  getHistory.mockImplementation(async () => ({ surface: 'OFFICE_HISTORY', disclosureId: 'root-a', currentEffectiveVersionId: null, items: rows.map(summary) }));
  getTimeline.mockImplementation(async (_client: string, id: string) => ({ surface: 'OFFICE_TIMELINE', versionId: id, events: [] }));
  post.mockImplementation(async () => {
    rows = [{ versionId: 'version-a', version: 1, status: 'CANCELLED', sendClosed: true, sendClosure: CLOSED, delivery: 'SEND_CLOSED', actions: { canPrepareNew: true } }];
    return { data: { disclosureVersionId: 'version-a', previousStatus: 'SEND_FAILED', status: 'CANCELLED', replayed: false, mayHaveReachedClient: true } };
  });
});

describe('F09 K1 — kapatma penceresi', () => {
  it('sonucu belirsiz gönderimde sonucu, e-postanın yeniden gitmeyeceğini ve müvekkilin iki bildirim görebileceğini söyler', async () => {
    await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
    fireEvent.click(openButton());
    const form = submitButton().closest('form')!;
    expect(form).toHaveTextContent('E-posta müvekkile ulaşmış olabilir');
    expect(form).toHaveTextContent('E-posta yeniden gönderilmez ve bu bildirim yayımlanmaz');
    expect(form).toHaveTextContent('daha önce yayımlanmış bir sürüm varsa güncel kalır');
    expect(form).toHaveTextContent('iki yeni onay ve yeniden alıcı seçimi');
    expect(form).toHaveTextContent('müvekkil iki bildirim görebilir');
    expect(form).toHaveTextContent('Gerekçe müvekkile gösterilmez');
  });

  it('kalıcı reddedilen adreste aynı yol açılır; ret kanıtlı olduğu için "ulaşmış olabilir" denmez', async () => {
    await open({ status: 'SEND_FAILED', delivery: 'FAILED_RETRY_AVAILABLE', actions: { canRetryPublication: true }, sendClosure: { ...AVAILABLE, mayHaveReachedClient: false } });
    // Yeniden gönderim seçeneği durur; kapatma onun yanına gelir.
    expect(screen.getByRole('button', { name: 'Kontrollü gönderim retry’ını başlat' })).toBeEnabled();
    fireEvent.click(openButton());
    const form = submitButton().closest('form')!;
    expect(form).toHaveTextContent('E-posta sağlayıcısı bu e-postayı kabul etmedi');
    expect(form).toHaveTextContent('E-posta yeniden gönderilmez ve bu bildirim yayımlanmaz');
    expect(form).toHaveTextContent('iki yeni onay ve yeniden alıcı seçimi');
    expect(form).not.toHaveTextContent('ulaşmış olabil');
    expect(form).not.toHaveTextContent('iki bildirim');
  });

  it('boş, aşırı uzun ya da onaysız gerekçeyle komut gitmez', async () => {
    await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
    fireEvent.click(openButton());
    const form = submitButton().closest('form')!;
    expect(submitButton()).toBeDisabled();
    expect(reasonBox()).toHaveAttribute('maxlength', '500');
    fireEvent.change(reasonBox(), { target: { value: 'Gerekçe' } });
    expect(submitButton()).toBeDisabled();
    fireEvent.submit(form);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(submitButton()).toBeEnabled();
    for (const invalid of ['   ', 'g'.repeat(501)]) {
      fireEvent.change(reasonBox(), { target: { value: invalid } });
      expect(submitButton()).toBeDisabled();
      fireEvent.submit(form);
    }
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Vazgeç' }));
    expect(screen.queryByRole('button', { name: 'Kapatmayı onayla' })).not.toBeInTheDocument();
    expect(openButton()).toBeEnabled();
  });

  it.each(['SEND_PENDING', 'SEND_FAILED'] as const)(
    '%s: komut ekranın gördüğü durumla BİR kez gider; ekran yenilenir, sonuç "gönderim yapılmadı" demez ve yeni bildirim hazırlanabilir', async status => {
      const { settled } = await open({ status, sendClosure: AVAILABLE });
      const reads = getDetail.mock.calls.length;
      fill();
      fireEvent.click(submitButton());
      const result = await screen.findByRole('status');
      await settled();
      expect(post).toHaveBeenCalledExactlyOnceWith('/client-financial-disclosures/version-a/close-send', { reason: 'Sağlayıcıdan yanıt alınamadı', expectedStatus: status });
      expect(result).toHaveTextContent('Gönderim kapatıldı');
      expect(result).not.toHaveTextContent('gönderim yapılmadı');
      expect(getDetail.mock.calls.length).toBeGreaterThan(reads);
      expect(screen.getByTestId('financial-disclosure-send-closure')).toHaveTextContent('E-posta müvekkile ulaşmış olabilir');
      expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Kapatmayı onayla' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Yeni bildirim hazırla' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Vazgeç / iptal et' })).not.toBeInTheDocument();
    });

  it('komut sürerken ikinci kapatmayı engeller', async () => {
    const { settled } = await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
    let resolve!: (value: unknown) => void;
    post.mockImplementation(() => new Promise(done => { resolve = done; }));
    fill();
    const button = submitButton(), form = button.closest('form')!;
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button); fireEvent.submit(form);
    expect(post).toHaveBeenCalledTimes(1);
    resolve({ data: { disclosureVersionId: 'version-a', status: 'CANCELLED' } });
    await screen.findByRole('status');
    await settled();
  });

  it('önceki müvekkilin gerekçesini ve geciken sonucunu sonraki müvekkile taşımaz', async () => {
    const { rerender, ui, settled } = await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
    let resolve!: (value: unknown) => void;
    post.mockImplementation(() => new Promise(done => { resolve = done; }));
    fill('PRIVATE-CLIENT-A');
    fireEvent.click(submitButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    rows = [{ versionId: 'version-c', version: 1, status: 'SEND_FAILED', sendClosure: AVAILABLE }];
    rerender(ui('client-b'));
    await waitFor(() => expect(getDetail).toHaveBeenCalledWith('client-b', 'version-c'));
    resolve({ data: { disclosureVersionId: 'version-a', status: 'CANCELLED' } });
    await settled();
    expect(openButton()).toBeEnabled();
    expect(document.body.textContent).not.toContain('PRIVATE-CLIENT-A');
    expect(screen.queryByDisplayValue('PRIVATE-CLIENT-A')).not.toBeInTheDocument();
    expect(screen.queryByText(/Gönderim kapatıldı/)).not.toBeInTheDocument();
  });
});

describe('F09 K1 — reddedilen kapatma', () => {
  // Gerçek istemcinin hata biçimi (`buildApiHttpError`): durum ve gövde hatanın üzerindedir.
  it.each([
    [409, 'DISCLOSURE_PUBLICATION_SEND_IN_PROGRESS', 'Gönderim sürüyor olabilir; kapatılmadı'],
    [409, 'DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED', 'Bildirimin durumu değişti; gönderim kapatılmadı'],
    [409, 'DISCLOSURE_PUBLICATION_CONCURRENT_TRANSITION', 'Bildirimin durumu değişti; gönderim kapatılmadı'],
    [403, 'DISCLOSURE_PUBLICATION_NOT_ELIGIBLE', 'İşlem tamamlanamadı. Güncel yetki ve bildirim durumunu kontrol edin'],
  ])('%i %s: nedeni söyler, ekranı yeniler, başarı göstermez, sunucu ayrıntısını sızdırmaz', async (status, code, text) => {
    const { settled } = await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
    const reads = getDetail.mock.calls.length;
    post.mockRejectedValue(buildApiHttpError({ code, message: 'PRIVATE-SERVER-DETAIL' }, status));
    fill();
    fireEvent.click(submitButton());
    await waitFor(() => expect(screen.getByTestId('financial-disclosure-send-closure')).toHaveTextContent(text));
    await settled();
    expect(getDetail.mock.calls.length).toBeGreaterThan(reads);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PRIVATE-SERVER-DETAIL');
  });

  it.each([undefined, null, { status: 'CANCELLED' }, { disclosureVersionId: 'baska', status: 'CANCELLED' }, { disclosureVersionId: 'version-a', status: 'SEND_FAILED' }])(
    'doğrulanamayan yanıtı başarı saymaz (%j)', async data => {
      const { settled } = await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
      post.mockResolvedValue({ data });
      fill();
      fireEvent.click(submitButton());
      await waitFor(() => expect(screen.getByTestId('financial-disclosure-send-closure')).toHaveTextContent('İşlem tamamlanamadı'));
      await settled();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

  it('ekran yenilenince gönderim artık kapatılamıyorsa pencere kapanır ve nedeni görünür', async () => {
    const { settled } = await open({ status: 'SEND_PENDING', sendClosure: AVAILABLE });
    post.mockImplementation(async () => {
      rows = [{ versionId: 'version-a', version: 1, status: 'SEND_PENDING', delivery: 'PROVIDER_ACCEPTED', sendClosure: { ...AVAILABLE, state: 'PROVIDER_ACCEPTED', canClose: false } }];
      throw buildApiHttpError({ code: 'DISCLOSURE_PUBLICATION_SEND_CLOSE_NOT_ALLOWED' }, 409);
    });
    fill();
    fireEvent.click(submitButton());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Kapatmayı onayla' })).not.toBeInTheDocument());
    await settled();
    expect(screen.getByTestId('financial-disclosure-send-closure')).toHaveTextContent('sağlayıcısı bu bildirimi kabul etti; gönderimi kapatılamaz');
  });
});

describe('F09 K1 / K2 — kapatılamayan ve kapatılmış gönderim', () => {
  it('K2: sağlayıcının kabul ettiği bildirimde kapatma düğmesi yoktur, nedeni yazılıdır; yayını tamamlama yolu aynen durur', async () => {
    await open({ status: 'SEND_PENDING', delivery: 'PROVIDER_ACCEPTED', actions: { canRetryPublication: true }, sendClosure: { ...AVAILABLE, state: 'PROVIDER_ACCEPTED', canClose: false } });
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).not.toBeInTheDocument();
    expect(screen.getByTestId('financial-disclosure-send-closure')).toHaveTextContent('E-posta sağlayıcısı bu bildirimi kabul etti; gönderimi kapatılamaz');
    expect(screen.getByRole('button', { name: 'Yeniden göndermeden yayınlamayı tamamla' })).toBeEnabled();
  });

  it('süren gönderimde düğme yoktur; ne zaman kapatılabileceği yazar', async () => {
    const availableAt = '2026-03-03T10:15:00.000Z';
    await open({ status: 'SEND_PENDING', sendClosure: { ...AVAILABLE, state: 'SEND_IN_PROGRESS', canClose: false, availableAt } });
    const panel = screen.getByTestId('financial-disclosure-send-closure');
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).not.toBeInTheDocument();
    expect(panel).toHaveTextContent('Gönderim sürüyor olabilir');
    expect(panel).toHaveTextContent(new Date(availableAt).toLocaleString('tr-TR'));
  });

  it('kapatma yetkisi olmayan kişi düğmeyi görmez, nedenini okur', async () => {
    await open({ status: 'SEND_FAILED', sendClosure: { ...AVAILABLE, canClose: false } });
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).not.toBeInTheDocument();
    expect(screen.getByTestId('financial-disclosure-send-closure')).toHaveTextContent('Gönderimi kapatmak için onay yetkisi gerekir');
  });

  it.each([
    ['sunucu alanı göndermiyorsa', undefined], ['kapatılacak gönderim yoksa', null], ['durum tanınmıyorsa', { ...AVAILABLE, state: 'YENI_DURUM' }],
  ])('%s hiçbir şey çizilmez', async (_name, sendClosure) => {
    await open({ status: 'SEND_FAILED', sendClosure });
    expect(screen.queryByTestId('financial-disclosure-send-closure')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).not.toBeInTheDocument();
  });

  it('oturum yoksa düğme görünmez', async () => {
    actor = null;
    await open({ status: 'SEND_FAILED', sendClosure: AVAILABLE });
    expect(screen.queryByRole('button', { name: 'Gönderimi kapat' })).not.toBeInTheDocument();
  });

  it('kapatılan gönderim listede, geçmişte, detayda ve çizelgede iptalden ayrı görünür; iptal edilen sürüm eskisi gibi kalır', async () => {
    getTimeline.mockImplementation(async (_client: string, id: string) => ({ surface: 'OFFICE_TIMELINE', versionId: id, events: [
      { type: 'SEND_FAILED', occurredAt: '2026-03-03T09:00:00.000Z', actor: 'SYSTEM' },
      { type: 'SEND_CLOSED', occurredAt: '2026-03-03T10:00:00.000Z', actor: 'OFFICE_USER' },
    ] }));
    const { settled, qc } = await open({ status: 'CANCELLED', sendClosed: true, sendClosure: { ...CLOSED, mayHaveReachedClient: false }, delivery: 'SEND_CLOSED' });
    rows = [...rows, { versionId: 'version-0', version: 0, status: 'CANCELLED', delivery: 'NOT_REQUESTED', sendClosure: null }];
    await qc.invalidateQueries({ queryKey: ['client-financial-disclosures', 'office-history'] });
    await settled();
    // Liste satırı + detay + geçmiş satırı.
    expect(await screen.findAllByLabelText('Durum: Gönderimi kapatıldı')).toHaveLength(3);
    expect(screen.getAllByLabelText('Durum: İptal edildi')).toHaveLength(1);
    expect(screen.getByText('Gönderim gerekçeyle kapatıldı').closest('li')).toHaveTextContent('Büro kullanıcısı');
    const panel = screen.getByTestId('financial-disclosure-send-closure');
    expect(panel).toHaveTextContent('E-posta sağlayıcısı bu e-postayı kabul etmemişti');
    expect(panel).not.toHaveTextContent('ulaşmış olabil');
  });
});
