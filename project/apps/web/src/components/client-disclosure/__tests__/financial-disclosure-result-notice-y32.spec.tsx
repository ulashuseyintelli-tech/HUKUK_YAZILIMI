import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildApiHttpError } from '@/lib/api-error';
import type { OfficeDisclosureActionCapabilities, OfficeDisclosureStatus } from '@/lib/api/client-financial-disclosure';
import { FinancialDisclosureWorkspace } from '../FinancialDisclosureWorkspace';

/**
 * F09 Y-32 — geri alma, düzeltme, iptal ve "Yeni bildirim hazırla" kayıt yazar; yüzeyler yenilenince komutun paneli kalkar.
 * Sonuç çalışma alanında, yenilemeye kadar ve erişilebilir duyuruyla kalır. Sahte sunucu gerçek yetenek değişimini taklit eder.
 */
const api = vi.hoisted(() => ({
  list: vi.fn(), getDetail: vi.fn(), getHistory: vi.fn(), listPreparationSources: vi.fn(), getPreview: vi.fn(), getTimeline: vi.fn(),
  getRecipientSelection: vi.fn(), createCorrection: vi.fn(), reverse: vi.fn(), cancel: vi.fn(), reissue: vi.fn(),
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'actor-a', tenantId: 'tenant-a' } }) }));
vi.mock('@/lib/api/client-financial-disclosure', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>()), clientFinancialDisclosureApi: api,
}));

const noActions: OfficeDisclosureActionCapabilities = { canRequestOfficeApproval: false, canCompleteOfficeApproval: false,
  canRequestContentApproval: false, canCompleteContentApproval: false, canReconcileConsumedApproval: false,
  canPublish: false, canRetryPublication: false, canReverse: false, canSupersede: false };
interface Row { root: string; id: string; version: number; status: OfficeDisclosureStatus; fileNo: string; client: string;
  actions: Partial<OfficeDisclosureActionCapabilities>; successor?: string }
let rows: Row[] = [];
const row = (over: Partial<Row>): Row => ({ root: 'root-1', id: 'v1', version: 1, status: 'PUBLISHED', fileNo: 'BÜRO-1', client: 'client-a', actions: {}, ...over });
const summary = (r: Row) => ({ disclosureId: r.root, versionId: r.id, version: r.version, status: r.status, clientName: 'Sentetik Müvekkil',
  officeFileNumber: r.fileNo, currency: 'TRY', totalCollected: '10.00', clientNetAmount: '8.00', updatedAt: '2026-12-01T10:00:00.000Z',
  publishedAt: null, isCurrentEffective: false, actions: { ...noActions, ...r.actions } });
const latest = (client: string) => rows.filter(r => r.client === client &&
  !rows.some(other => other.root === r.root && other.version > r.version));

function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = (clientId: string) => <QueryClientProvider client={qc}><FinancialDisclosureWorkspace clientId={clientId} /></QueryClientProvider>;
  const view = render(ui('client-a'));
  return { ...view, show: (clientId: string) => view.rerender(ui(clientId)) };
}
const outcome = () => screen.getByTestId('financial-disclosure-outcome');
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
async function correctionForm(open: string, submit: string) {
  await press(open);
  fireEvent.change(screen.getByLabelText('Müvekkile gösterilecek gerekçe'), { target: { value: 'Sentetik gerekçe' } });
  fireEvent.click(screen.getByRole('checkbox'));
  await press(submit);
}
async function cancelForm() {
  await press('Vazgeç / iptal et');
  fireEvent.change(screen.getByLabelText('İptal gerekçesi (büro içi)'), { target: { value: 'Sentetik gerekçe' } });
  fireEvent.click(screen.getByRole('checkbox'));
  await press('Bildirimi iptal et');
}

beforeEach(() => {
  vi.resetAllMocks();
  rows = [row({ actions: { canReverse: true, canCreateCorrection: true } })];
  api.list.mockImplementation(async (client: string) => ({ surface: 'OFFICE_LIST', items: latest(client).map(summary) }));
  api.getDetail.mockImplementation(async (_client: string, id: string) => {
    const r = rows.find(item => item.id === id)!;
    return { ...summary(r), lines: [], approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
      delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
      supersedesVersionId: null, supersededByVersionId: r.successor ?? null, correctionReason: null, reversedAt: null, cancelledAt: null };
  });
  api.getHistory.mockImplementation(async (_client: string, root: string) => ({ surface: 'OFFICE_HISTORY', disclosureId: root,
    currentEffectiveVersionId: null, items: rows.filter(r => r.root === root).map(summary) }));
  api.listPreparationSources.mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] });
  api.getPreview.mockResolvedValue({ surface: 'OFFICE_PREVIEW', rendered: { contractVersion: 'ClientFinancialDisclosureRenderV1', subject: 'k', text: 'm' } });
  api.getTimeline.mockResolvedValue({ surface: 'OFFICE_TIMELINE', events: [] });
  api.getRecipientSelection.mockResolvedValue({ surface: 'OFFICE_RECIPIENT_SELECTION', options: [], selectedRecipient: null });
  api.reverse.mockImplementation(async () => { rows = [row({ status: 'REVERSED', actions: { canPrepareNew: true } })]; return { status: 'REVERSED', replayed: false }; });
  api.createCorrection.mockImplementation(async () => {
    rows = [...rows.map(r => r.id === 'v1' ? { ...r, actions: {}, successor: 'v2' } : r), row({ id: 'v2', version: 2, status: 'DRAFT', actions: { canCancel: true } })];
    return { disclosureId: 'root-1', disclosureVersionId: 'v2', version: 2, status: 'DRAFT', replayed: false };
  });
  api.cancel.mockImplementation(async (id: string) => { rows = rows.map(r => r.id === id ? { ...r, status: 'CANCELLED', actions: {} } : r); return { disclosureVersionId: id, status: 'CANCELLED' }; });
  api.reissue.mockImplementation(async () => {
    rows = [...rows.map(r => r.id === 'v1' ? { ...r, actions: {} } : r), row({ id: 'v2', version: 2, status: 'DRAFT' })];
    return { disclosureId: 'root-1', disclosureVersionId: 'v2', version: 2, status: 'DRAFT', replayed: false };
  });
});

describe('F09 Y-32 — sonuç iletisi panelden sonra da kalır', () => {
  it('geri alma: düzeltme paneli kalkar, sonuç çalışma alanında bildirimin adıyla kalır', async () => {
    open();
    await correctionForm('Geri al', 'Bildirimi geri al');
    await waitFor(() => expect(outcome()).toHaveTextContent('Bildirim geri alındı. Bu işlem para iadesi değildir.'));
    expect(outcome()).toHaveTextContent('BÜRO-1 · v1');
    expect(screen.queryByText('Bildirim düzeltme')).toBeNull();
    expect(screen.getAllByLabelText('Durum: Ters kayıt').length).toBeGreaterThan(0);
    expect(api.reverse).toHaveBeenCalledTimes(1);
  });

  it('düzeltme: sonuç kalır ve açılan sürüm seçilir (müvekkilin başka bildirimi olsa da)', async () => {
    rows = [row({ root: 'root-0', id: 'v0', fileNo: 'BÜRO-0' }), ...rows];
    open();
    await press('BÜRO-1 numaralı finansal bildirimi aç');
    await correctionForm('Düzeltme hazırla', 'Düzeltme taslağını oluştur');
    await waitFor(() => expect(outcome()).toHaveTextContent('Düzeltme sürümü açıldı. Yeni onaylar ve yayın tamamlanana kadar önceki bildirim güncel kalır.'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'BÜRO-1 numaralı finansal bildirimi aç' })).toHaveAttribute('aria-pressed', 'true'));
    expect(await screen.findByRole('button', { name: 'Vazgeç / iptal et' })).toBeInTheDocument();
    expect(outcome()).toHaveTextContent('Düzeltme sürümü açıldı.');
  });

  it('yeni bildirim: panel kalkar, sonuç kalır ve yeni taslak seçilir', async () => {
    rows = [row({ root: 'root-0', id: 'v0', fileNo: 'BÜRO-0' }), row({ status: 'REVERSED', actions: { canPrepareNew: true } })];
    open();
    await press('BÜRO-1 numaralı finansal bildirimi aç');
    await press('Yeni bildirim hazırla');
    await waitFor(() => expect(outcome()).toHaveTextContent('Yeni bildirim taslağı açıldı. Onaylar ve alıcı seçimi baştan alınır.'));
    expect(screen.queryByText('Bildirimden vazgeçme')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'BÜRO-1 numaralı finansal bildirimi aç' })).toHaveAttribute('aria-pressed', 'true'));
    expect(api.reissue).toHaveBeenCalledTimes(1);
  });

  it('iptal: sonuç kalır; tek yerde yazılır', async () => {
    rows = [row({ status: 'OFFICE_APPROVED', actions: { canCancel: true } })];
    open();
    await cancelForm();
    await waitFor(() => expect(outcome()).toHaveTextContent('Bildirim iptal edildi.'));
    expect(screen.getAllByText(/Bildirim iptal edildi\. Müvekkile/)).toHaveLength(1);
    expect(screen.queryByText('Bildirimden vazgeçme')).toBeNull();
  });

  it('sonuç, başka bildirim açılınca da kalır; yenilemede (yeniden kurulumda) kalkar; sonraki sonuç yerine geçer', async () => {
    rows = [row({ status: 'REVERSED', actions: { canPrepareNew: true } }), row({ root: 'root-0', id: 'v0', fileNo: 'BÜRO-0' })];
    api.reissue.mockImplementation(async () => {
      rows = [row({ id: 'v2', version: 2, status: 'DRAFT', actions: { canCancel: true } }), row({ root: 'root-0', id: 'v0', fileNo: 'BÜRO-0' })];
      return { disclosureId: 'root-1', disclosureVersionId: 'v2', version: 2, status: 'DRAFT', replayed: false };
    });
    const view = open();
    await press('Yeni bildirim hazırla');
    await waitFor(() => expect(outcome()).toHaveTextContent('Yeni bildirim taslağı açıldı.'));
    await press('BÜRO-0 numaralı finansal bildirimi aç');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Vazgeç / iptal et' })).toBeNull());
    expect(outcome()).toHaveTextContent('BÜRO-1 · v1');
    await press('BÜRO-1 numaralı finansal bildirimi aç');
    await cancelForm();
    await waitFor(() => expect(outcome()).toHaveTextContent('Bildirim iptal edildi.'));
    expect(outcome()).not.toHaveTextContent('Yeni bildirim taslağı açıldı.');
    view.unmount();
    open();
    await screen.findByText('BÜRO-0');
    expect(outcome()).toBeEmptyDOMElement();
  });

  it('duyuru bölgesi iletiden önce ekrandadır (ekran okuyucu ekleneni okur)', async () => {
    open();
    await screen.findByText('BÜRO-1');
    const region = outcome();
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();
    await correctionForm('Geri al', 'Bildirimi geri al');
    await waitFor(() => expect(region).toHaveTextContent('Bildirim geri alındı.'));
  });

  it('ret: panel yerindeyse hata panelde kalır; panel kalktıysa çalışma alanında uyarı olarak yazılır', async () => {
    api.reverse.mockRejectedValueOnce(buildApiHttpError({}, 500));
    rows = [...rows, row({ root: 'root-0', id: 'v0', fileNo: 'BÜRO-0' })];
    open();
    await correctionForm('Geri al', 'Bildirimi geri al');
    expect(await screen.findByRole('alert')).toHaveTextContent('İşlem tamamlanamadı.');
    expect(outcome()).toBeEmptyDOMElement();

    let refuse!: (error: unknown) => void;
    api.reverse.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await press('Bildirimi geri al');
    await press('BÜRO-0 numaralı finansal bildirimi aç');
    await waitFor(() => expect(screen.queryByText('Bildirim düzeltme')).toBeNull());
    await act(async () => { refuse(buildApiHttpError({}, 500)); });
    expect(within(outcome()).getByRole('alert')).toHaveTextContent('BÜRO-1 · v1: İşlem tamamlanamadı.');
    expect(screen.getByRole('button', { name: 'BÜRO-0 numaralı finansal bildirimi aç' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('kullanıcı bu arada başka bildirimi açtıysa sonuç yazılır, seçimi elinden alınmaz', async () => {
    rows = [...rows, row({ root: 'root-0', id: 'v0', fileNo: 'BÜRO-0' })];
    const write = api.createCorrection.getMockImplementation()!;
    let finish!: () => void;
    api.createCorrection.mockImplementation(async (...args: unknown[]) => { await new Promise<void>(resolve => { finish = resolve; }); return write(...args); });
    open();
    await correctionForm('Düzeltme hazırla', 'Düzeltme taslağını oluştur');
    await press('BÜRO-0 numaralı finansal bildirimi aç');
    await act(async () => { finish(); });
    await waitFor(() => expect(outcome()).toHaveTextContent('BÜRO-1 · v1: Düzeltme sürümü açıldı.'));
    expect(screen.getByRole('button', { name: 'BÜRO-0 numaralı finansal bildirimi aç' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('başka müvekkile geçince sonuç taşınmaz; geç gelen sonuç da yeni müvekkilin ekranına yazılmaz', async () => {
    rows = [...rows, row({ root: 'root-b', id: 'vb', fileNo: 'BÜRO-B', client: 'client-b' })];
    let finish!: () => void;
    api.reverse.mockImplementation(async () => { await new Promise<void>(resolve => { finish = resolve; }); return { status: 'REVERSED', replayed: false }; });
    const view = open();
    await correctionForm('Geri al', 'Bildirimi geri al');
    view.show('client-b');
    await screen.findByText('BÜRO-B');
    await act(async () => { finish(); });
    expect(outcome()).toBeEmptyDOMElement();
  });
});
