import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import CasesPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL-R01 B13-a1 — takip listesi: müvekkil süzgeci CL-R06 üyelik kuralını okur.
 *
 * Kusur (ölçüldü): `/cases?clientId=X` açıldığında sunucu doğru dosyaları dönse bile istemci süzgeci satırı yalnız
 * BİRİNCİL müvekkile (`client.id`) göre yeniden eliyordu; ortak alacaklının dosyası listeden düşüyordu.
 *
 * Kural: satır müvekkile aittir ⇔ birincil müvekkili odur YA DA satırın `caseClients` üyeliğinde ALACAKLI /
 * ORTAK_ALACAKLI rolüyle yer alır (sunucu: `modules/client/client-case-membership.ts`).
 *
 * Ölçülen katman: gerçek sayfa (jsdom); `api` ikamedir. Veriler sentetiktir.
 */
const nav = vi.hoisted(() => ({ search: '' }));
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), getLawyers: vi.fn(), getCases: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn>; getLawyers: ReturnType<typeof vi.fn>; getCases: ReturnType<typeof vi.fn> };

const A = { id: 'client-A', name: 'Sentetik Müvekkil A' };
const B = { id: 'client-B', name: 'Sentetik Müvekkil B' };
const aCase = (key: string, extra: Record<string, unknown>) => ({
  id: `case-${key}`, fileNumber: `SENT-${key}/1`, type: 'ICRA', status: 'ACTIVE', debtors: [], createdAt: '2026-08-01T10:00:00.000Z', ...extra,
});
const CASES = [
  aCase('BIRINCIL', { client: A }), // A birincil müvekkil
  aCase('ORTAK', { client: B, caseClients: [{ clientId: B.id, role: 'ALACAKLI' }, { clientId: A.id, role: 'ORTAK_ALACAKLI' }] }),
  aCase('BOS', { client: null, caseClients: [{ clientId: A.id, role: 'ORTAK_ALACAKLI' }] }), // birincil müvekkil boş
  aCase('BASKAROL', { client: B, caseClients: [{ clientId: A.id, role: 'BORCLU' }] }), // alacaklı rolü DIŞI bağ
  aCase('ILGISIZ', { client: B }),
];
const shownFiles = () => CASES.map((c) => c.fileNumber).filter((n) => screen.queryByText(n));

beforeEach(() => {
  vi.clearAllMocks();
  nav.search = '';
  mocked.getLawyers.mockResolvedValue([]);
  mocked.getCases.mockResolvedValue({ data: CASES, meta: { total: CASES.length, page: 1, limit: 100, totalPages: 1 } });
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/expense-requests/case-buckets')) return Promise.resolve({ data: [] });
    if (u.startsWith('/lookups')) return Promise.resolve({ data: { data: { risk: [], asama: [] } } });
    if (u.startsWith('/cases/stats')) return Promise.resolve({ data: { ownerless: 0, legalResponsibleMissing: 0 } });
    if (u.startsWith('/clients')) return Promise.resolve({ data: { data: [A, B] } });
    return Promise.resolve({ data: { data: [] } });
  });
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('müvekkil süzgeci üyelik kuralını okur', () => {
  it('olumlu: `?clientId=A` — birincil, ortak alacaklı ve birincil müvekkili boş dosya satırları elenmez', async () => {
    nav.search = `clientId=${A.id}`;
    render(<CasesPage />);
    await screen.findByText('SENT-BIRINCIL/1');
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-BIRINCIL/1', 'SENT-ORTAK/1', 'SENT-BOS/1']));
    expect(mocked.getCases).toHaveBeenCalledWith(expect.objectContaining({ clientId: A.id }));
  });

  it('olumsuz: alacaklı rolü dışındaki bağ ve ilgisiz dosya, yanıtta bulunsa bile A süzgecinde gösterilmez', async () => {
    nav.search = `clientId=${A.id}`;
    render(<CasesPage />);
    await screen.findByText('SENT-BIRINCIL/1');
    await waitFor(() => expect(screen.queryByText('SENT-ILGISIZ/1')).toBeNull());
    expect(screen.queryByText('SENT-BASKAROL/1')).toBeNull();
  });

  it('karşı örnek: `?clientId=B` yalnız B\'nin dosyalarını bırakır; süzgeç yokken bütün satırlar görünür', async () => {
    nav.search = `clientId=${B.id}`;
    const first = render(<CasesPage />);
    await screen.findByText('SENT-ORTAK/1');
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-ORTAK/1', 'SENT-BASKAROL/1', 'SENT-ILGISIZ/1']));
    first.unmount();

    nav.search = '';
    render(<CasesPage />);
    await screen.findByText('SENT-BIRINCIL/1');
    await waitFor(() => expect(shownFiles()).toHaveLength(CASES.length));
  });
});
