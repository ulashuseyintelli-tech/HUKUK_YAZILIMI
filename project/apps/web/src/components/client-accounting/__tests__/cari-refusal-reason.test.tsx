/**
 * Y-40: müvekkil carisi masraf görünüm yetkisi yüzünden reddedilirse (403) ekran NEDENİ yazar; sıfır toplam ya da boş liste
 * göstermez. Neden gelmeyen hatada ekranın kendi metni kalır.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clientAccountingApi } from '@/lib/api/client-accounting';
import { clientOffsetApi } from '@/lib/api/client-offset';
import { clientStatementApi, type ClientStatement } from '@/lib/api/client-statement';
import { nativeStatementApi } from '@/lib/api/client-statement-native';
import { ClientCariNativeSummary } from '../ClientCariNativeSummary';
import { ClientCariView } from '../ClientCariView';
import { ClientLevelStatementSection } from '../ClientLevelStatementSection';
import { ClientMovementsTable } from '../ClientMovementsTable';
import { NativeClientStatementSection } from '../NativeClientStatementSection';
import { StatementSection } from '../StatementSection';
import { readRefusalText } from '../read-refusal';

const REASON = 'Bu müvekkilin tüm masraflarını görme yetkiniz olmadığı için müvekkil carisi gösterilemiyor';
const refusal = () => ({ status: 403, response: { status: 403, data: { code: 'EXPENSE_VIEW_SCOPE_CLIENT_TOTAL', message: REASON } } });

const SCREENS: Array<[string, ReactElement, string]> = [
  ['hareketler', <ClientMovementsTable key="m" clientId="c1" cases={[]} />, 'Hareketler yüklenemedi.'],
  ['genel cari', <ClientCariView key="v" clientId="c1" />, 'Genel cari yüklenemedi.'],
  ['para birimine göre özet', <ClientCariNativeSummary key="n" clientId="c1" />, 'Genel cari özeti hesaplanamadı veya erişim sağlanamadı.'],
];
const show = (node: ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const reject = (error: unknown) => {
  vi.spyOn(clientAccountingApi, 'getMovements').mockRejectedValue(error);
  vi.spyOn(clientAccountingApi, 'getClientSummary').mockRejectedValue(error);
  vi.spyOn(clientAccountingApi, 'getClientSummaryByCurrency').mockRejectedValue(error);
  vi.spyOn(clientOffsetApi, 'getEligibility').mockRejectedValue(error);
};

describe('Y-40 cari okuma reddinin nedeni', () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each(SCREENS)('%s: sunucunun yazdığı neden görünür; tutar ve boş liste görünmez', async (_ad, node) => {
    reject(refusal());
    show(node);
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.queryByText(/hareket bulunmuyor|mali kayıt yok/)).toBeNull();
    expect(screen.queryByText(/₺/)).toBeNull();
  });

  it.each(SCREENS)('%s: yanıt gelmezse ekranın kendi metni kalır', async (_ad, node, fallback) => {
    reject(new TypeError('Failed to fetch'));
    show(node);
    expect(await screen.findByText(fallback)).toBeInTheDocument();
  });
});

describe('Y-73 ekstre okuma reddinin nedeni', () => {
  const STATEMENT_REASON = 'Bu ekstredeki tüm masrafları görme yetkiniz olmadığı için ekstre gösterilemiyor ve değiştirilemiyor';
  const denied = (message = STATEMENT_REASON) => Object.assign(new Error(message), { status: 403, body: { code: 'EXPENSE_VIEW_SCOPE_CLIENT_TOTAL', message } });
  const row = { id: 's1', caseId: null, clientId: 'c1', periodStart: '2026-01-01T00:00:00.000Z', periodEnd: '2026-01-31T00:00:00.000Z', openingBalance: '0',
    closingBalance: '10', currency: 'TRY', status: 'ACTIVE', supersededById: null, note: null, generatedById: 'u1', createdAt: '2026-02-01T00:00:00.000Z' } as ClientStatement;
  const caseLevel = <StatementSection key="s" caseId="d1" clientId="c1" currency="TRY" caseOpenedAt={null} />;
  const clientLevel = <ClientLevelStatementSection key="g" clientId="c1" currency="TRY" cases={[]} />;
  const native = <NativeClientStatementSection key="n" clientId="c1" />;
  const LISTS: Array<[string, ReactElement, string]> = [
    ['dosya ekstresi', caseLevel, 'Ekstreler yüklenemedi.'],
    ['genel ekstre', clientLevel, 'Genel ekstreler yüklenemedi.'],
    ['para birimi başına setler', native, 'Belge setleri yüklenemedi. Erişim ve bağlantı durumunu kontrol edin.'],
  ];
  const lists = (run: (spy: { mockRejectedValue(e: unknown): unknown; mockResolvedValue(v: never): unknown }) => void) => {
    run(vi.spyOn(clientStatementApi, 'list') as never);
    run(vi.spyOn(clientStatementApi, 'listByClient') as never);
    run(vi.spyOn(nativeStatementApi, 'list') as never);
  };
  beforeEach(() => vi.restoreAllMocks());

  it.each(LISTS)('%s listesi: sunucunun yazdığı neden görünür', async (_ad, node, fallback) => {
    lists(spy => spy.mockRejectedValue(denied()));
    show(node);
    expect(await screen.findByText(STATEMENT_REASON)).toBeInTheDocument();
    expect(screen.queryByText(fallback)).toBeNull();
  });

  it.each(LISTS)('%s listesi: sunucu arızasında ekranın kendi metni kalır', async (_ad, node, fallback) => {
    lists(spy => spy.mockRejectedValue(Object.assign(new Error('x'), { status: 500, body: { statusCode: 500, message: 'Internal server error' } })));
    show(node);
    expect(await screen.findByText(fallback)).toBeInTheDocument();
  });

  it.each([['dosya ekstresi', caseLevel], ['genel ekstre', clientLevel]])('%s ayrıntısı: sunucunun yazdığı neden görünür', async (_ad, node) => {
    lists(spy => spy.mockResolvedValue([row] as never));
    vi.spyOn(clientStatementApi, 'get').mockRejectedValue(denied());
    show(node);
    fireEvent.click(await screen.findByRole('button', { name: /Görüntüle/ }));
    expect(await screen.findByText(STATEMENT_REASON)).toBeInTheDocument();
  });

  it.each([
    [STATEMENT_REASON, STATEMENT_REASON],
    ['E2_COMPLETE_CLIENT_SCOPE_REQUIRED', 'Bu işlem veya belge kapsamına erişilemiyor.'],
  ])('para birimi başına set işlemi: neden yazılır, makine kodu yazılmaz (%s)', async (message, expected) => {
    lists(spy => spy.mockResolvedValue([] as never));
    vi.spyOn(nativeStatementApi, 'create').mockRejectedValue(denied(message));
    show(native);
    await screen.findByText('Henüz belge seti yok.');
    fireEvent.click(screen.getByRole('button', { name: 'Belge seti oluştur' }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });

  it('makine kodu ve çerçevenin İngilizce varsayılan metni neden sayılmaz', () => {
    for (const message of ['E2_ACTOR_REQUIRED', 'Unauthorized', 'Forbidden resource', 'Internal server error']) {
      expect(readRefusalText(denied(message), 'Ekran metni')).toBe('Ekran metni');
    }
  });
});
