import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CaseDetailPage from '../page';
import { api } from '@/lib/api';

/** E-6: takip tarihi sunucuda reddedilince ekran genel cümle değil, sunucunun yazdığı nedeni ve sırayı gösterir. */

vi.mock('@/lib/api', () => {
  const registry: Record<string, ReturnType<typeof vi.fn>> = {};
  return {
    api: new Proxy({} as Record<string, unknown>, {
      get: (_target, prop: string) => (registry[prop] ??= vi.fn().mockResolvedValue([])),
    }),
  };
});
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'case-1' }),
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/cases/case-1',
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }) }));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const NEDEN =
  'Takip tarihindeki kur seçildi; kur günü takip tarihiyle aynı olmalıdır. Kayıtlı dosyada takip tarihini değiştirecekseniz ' +
  'önce kur gününü, kuru ve Türk Lirası karşılığını boşaltın, sonra takip tarihini değiştirip yeni günün kurunu yazın.';

vi.setConfig({ testTimeout: 20_000 });
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal('alert', vi.fn());
  mocked.getCase.mockResolvedValue({ id: 'case-1', fileNumber: '2026/1', caseDate: '2026-02-01T00:00:00.000Z', currency: 'USD', debtors: [], caseClients: [], lawyers: [], claimItems: [] });
  mocked.getCaseDebtors.mockResolvedValue({ summary: { total: 0, delivered: 0, pending: 0, returned: 0, danger: 0 }, items: [] });
  mocked.getAddressTasksForCase.mockResolvedValue({ tasks: [] });
  mocked.getAddressNotesForCase.mockResolvedValue({ notes: [] });
  mocked.getActiveCaseFeeAgreement.mockResolvedValue(null);
  mocked.getCaseResponsibilityAt.mockResolvedValue({
    caseId: 'case-1', asOf: '2026-02-01T00:00:00.000Z', operationOwner: { type: 'NONE', id: null, confidence: 'EVENT_CONFIRMED' },
    legalResponsibleLawyer: { lawyerId: null, confidence: 'EVENT_CONFIRMED' }, horizon: {},
  });
  mocked.getCaseResponsibilityHistory.mockResolvedValue({ caseId: 'case-1', from: null, to: null, events: [], horizon: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('takip tarihi düzenleme', () => {
  it('sunucunun ret nedenini gösterir', async () => {
    mocked.updateCase.mockRejectedValue(Object.assign(new Error(NEDEN), { status: 400, response: { status: 400, data: { code: 'FX_CLAIM_INVALID', message: NEDEN } } }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><CaseDetailPage /></QueryClientProvider>);
    fireEvent.click(await screen.findByTitle('Tarihi Düzenle', {}, { timeout: 8_000 }));
    fireEvent.click(screen.getByTitle('Kaydet'));
    await waitFor(() => expect(globalThis.alert).toHaveBeenCalledWith(NEDEN));
  });
});
