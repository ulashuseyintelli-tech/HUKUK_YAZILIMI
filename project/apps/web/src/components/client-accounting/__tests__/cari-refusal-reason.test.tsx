/**
 * Y-40: müvekkil carisi masraf görünüm yetkisi yüzünden reddedilirse (403) ekran NEDENİ yazar; sıfır toplam ya da boş liste
 * göstermez. Neden gelmeyen hatada ekranın kendi metni kalır.
 */
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clientAccountingApi } from '@/lib/api/client-accounting';
import { clientOffsetApi } from '@/lib/api/client-offset';
import { ClientCariNativeSummary } from '../ClientCariNativeSummary';
import { ClientCariView } from '../ClientCariView';
import { ClientMovementsTable } from '../ClientMovementsTable';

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
