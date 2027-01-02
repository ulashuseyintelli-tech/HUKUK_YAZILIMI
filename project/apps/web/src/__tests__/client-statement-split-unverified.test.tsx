/**
 * YR-4b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — tahsilatın anapara / faiz ayrımı doğrulanamadığında ekranlar sunucunun nedenini
 * gösterir: ekstre oluşmuş, inmiş ya da gönderilmiş gibi görünmez; "e-posta ulaşmış olabilir" ya da makine kodu yazılmaz.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientLevelStatementSection } from '@/components/client-accounting/ClientLevelStatementSection';
import { MonthlyStatementDeliveryRecovery, type MonthlyDeliveryRow } from '@/components/client-accounting/MonthlyStatementDeliveryRecovery';
import { NativeClientStatementSection } from '@/components/client-accounting/NativeClientStatementSection';
import { StatementSection } from '@/components/client-accounting/StatementSection';
import { clientStatementApi } from '@/lib/api/client-statement';
import { nativeStatementApi, type NativeStatementSet } from '@/lib/api/client-statement-native';

vi.mock('@/lib/api/client-statement-native', () => ({ nativeStatementApi: { list: vi.fn(), create: vi.fn(), supersede: vi.fn(), void: vi.fn(), retry: vi.fn(), reopen: vi.fn(), pdf: vi.fn() } }));
vi.mock('@/lib/api/client-statement', async (original) => ({
  ...await original<typeof import('@/lib/api/client-statement')>(),
  clientStatementApi: { list: vi.fn(), listByClient: vi.fn(), get: vi.fn(), create: vi.fn(), createClientLevel: vi.fn(), supersede: vi.fn(), recoverMonthlyDelivery: vi.fn(), reopenMonthlyDelivery: vi.fn() },
}));

const api = clientStatementApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const native = nativeStatementApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const refusal = (message: string) => Object.assign(new Error(message), { status: 409, body: { code: 'CLIENT_STATEMENT_COLLECTION_SPLIT_UNVERIFIED', message } });
const CREATE = 'Bu dönemdeki bir tahsilatın anapara ve faiz ayrımı doğrulanamadı; ekstre oluşturulmadı ve hiçbir kayıt değişmedi. Dosyanın faiz bilgilerini ve tahsilatın mahsubunu kontrol edin.';
const EXPORT = 'Bu ekstredeki bir tahsilatın anapara ve faiz ayrımı doğrulanamadı; belge indirilemez ve gönderilemez. Dosyanın faiz bilgilerini ve tahsilatın mahsubunu kontrol edin. Ardından ekstreyi yenileyin.';
const target = { outcome: 'RECONCILIATION_REQUIRED', reason: 'statement-collection-split-unverified' };
const set = {
  id: 'set1', clientId: 'c1', status: 'ACTIVE', memberCount: 1, memberHash: 'test', periodStart: '2026-09-30T21:00:00.000Z', periodEnd: '2026-10-31T20:59:59.999Z',
  sourceCutAt: '2026-11-01T01:00:00Z', documents: [{ id: 'TRY', currency: 'TRY', renderHash: 'test', render: { currency: 'TRY', openingBalance: '0', closingBalance: '1000', lines: [] } }],
} as unknown as NativeStatementSet;
const show = (ui: React.ReactElement) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>{ui}</QueryClientProvider>);
const status = () => screen.getByRole('status').textContent ?? '';
const noCode = () => expect(document.body.textContent).not.toMatch(/SPLIT_UNVERIFIED|split-unverified|RECONCILIATION/);

describe('YR-4b — doğrulanamayan tahsilat ayrımı ekranda', () => {
  beforeEach(() => { vi.clearAllMocks(); api.list.mockResolvedValue([]); api.listByClient.mockResolvedValue([]); native.list.mockResolvedValue([set]); });
  afterEach(cleanup);

  it('dosya ekstresi: neden görünür, pencere açık kalır, liste yenilenmez', async () => {
    api.create.mockRejectedValue(refusal(CREATE));
    show(<StatementSection caseId="k1" clientId="c1" currency="TRY" caseOpenedAt={null} />);
    await screen.findByText(/Henüz ekstre oluşturulmamış/);
    fireEvent.click(screen.getByRole('button', { name: /Ekstre Oluştur/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Oluştur' }));
    expect(await screen.findByText(CREATE)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Oluştur' })).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(1);
    noCode();
  });

  it('genel ekstre: neden görünür, ekstre oluşmuş gibi davranılmaz', async () => {
    api.createClientLevel.mockRejectedValue(refusal(CREATE));
    show(<ClientLevelStatementSection clientId="c1" currency="TRY" cases={[]} />);
    await screen.findByText(/Henüz genel ekstre yok/);
    fireEvent.click(screen.getByRole('button', { name: /Ekstre Oluştur/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Oluştur' }));
    expect(await screen.findByText(CREATE)).toBeTruthy();
    expect(api.listByClient).toHaveBeenCalledTimes(1);
    noCode();
  });

  it('para birimi başına set: oluşturma, yenileme ve PDF nedeni yazar; dosya inmez', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    native.create.mockRejectedValue(refusal(CREATE)); native.supersede.mockRejectedValue(refusal(CREATE)); native.pdf.mockRejectedValue(refusal(EXPORT));
    show(<NativeClientStatementSection clientId="c1" />);
    for (const [name, text] of [['Belge seti oluştur', CREATE], ['TRY PDF', EXPORT], ['Seti yenile', CREATE]]) {
      fireEvent.click(await screen.findByRole('button', { name }));
      await waitFor(() => expect(status()).toBe(text));
      await waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
    }
    expect(click).not.toHaveBeenCalled();
    noCode();
    click.mockRestore();
  });

  it('aylık teslim: gönderilmediği ve ne yapılacağı yazılır, sonuç belirsiz gösterilmez', async () => {
    api.recoverMonthlyDelivery.mockResolvedValue({ enabled: true, target }); api.reopenMonthlyDelivery.mockResolvedValue({ enabled: true, target });
    const row: MonthlyDeliveryRow = { statementId: 's1', periodKey: '2026-10', attempts: 1, nextRetryAt: null, state: 'RETRY_ELIGIBLE', canRecover: true };
    render(<MonthlyStatementDeliveryRecovery rows={[row, { ...row, statementId: 's2', attempts: 3, state: 'EXHAUSTED', canRecover: false, canReopen: true }]} onRefresh={async () => {}} />);
    for (const start of ['Güvenli tekrar', 'Yeniden aç ve gönder']) {
      fireEvent.click(screen.getByRole('button', { name: start }));
      if (start !== 'Güvenli tekrar') fireEvent.click(screen.getByRole('button', { name: 'Göndermeyi onayla' }));
      await waitFor(() => expect(status()).toMatch(/Bu işlemde e-posta gönderilmedi: .*anapara ve faiz ayrımı doğrulanamadı.*ekstreyi yenileyin/));
      expect(status()).not.toMatch(/ulaşmış olabilir|belirsiz/);
    }
    expect(api.reopenMonthlyDelivery).toHaveBeenCalledTimes(1);
    noCode();
  });

  it.each([[0, /ekstreyi yenileyin/], [1, /yenilenemez/]])('para birimi başına teslim (%s deneme): neden ve yapılabilecek iş yazılır', async (attempts, text) => {
    native.list.mockResolvedValue([{ ...set, deliveries: [{ status: 'FAILED', attempts, nextRetryAt: null, sentAt: null }] }]);
    native.retry.mockResolvedValue({ enabled: true, target }); native.reopen.mockResolvedValue({ enabled: true, target });
    show(<NativeClientStatementSection clientId="c1" />);
    // S34 (A): hiç denenmemiş set yalnız avukat onayıyla denenir.
    if (attempts) fireEvent.click(await screen.findByRole('button', { name: 'Kayıtlı aylık teslimi uzlaştır / tekrar dene' }));
    else {
      fireEvent.click(await screen.findByRole('button', { name: 'İncele ve onayla' }));
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: 'Onayla ve gönder' }));
    }
    await waitFor(() => expect(status()).toMatch(/ayrımı doğrulanamadı/));
    expect(status()).toMatch(text);
    noCode();
  });
});
