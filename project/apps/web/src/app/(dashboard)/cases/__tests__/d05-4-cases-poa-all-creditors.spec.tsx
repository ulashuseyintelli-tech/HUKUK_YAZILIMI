import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import CasesPage from '../page';
import { api } from '@/lib/api';

/**
 * FINAL R01 D05-4 (owner kararı: B) — takip listesi: "Vekalet Eksik" sayacı, süzgeci ve rozeti AYNI alandan (`hasValidPoa`)
 * beslenir. Sunucu bu alanı dosyanın bütün alacaklı müvekkillerinden hesaplar.
 *
 * Kusur (ölçüldü): sayaç ayrıca birincil müvekkilin dolu olmasını arıyordu; birincil müvekkil alanı boş, ortak alacaklısı
 * vekâletsiz dosya süzgeçte listeleniyor ama sayaca girmiyordu.
 *
 * Ölçülen katman: gerçek sayfa (jsdom); `api` ikamedir. Veriler sentetiktir.
 */
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), getLawyers: vi.fn(), getCases: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn>; getLawyers: ReturnType<typeof vi.fn>; getCases: ReturnType<typeof vi.fn> };

const A = { id: 'client-A', name: 'Sentetik Müvekkil A' };
const lawyers = [{ lawyer: { id: 'lawyer-1', name: 'Sentetik Avukat' } }];
const aCase = (key: string, extra: Record<string, unknown>) => ({
  id: `case-${key}`, fileNumber: `SENT-${key}/1`, type: 'ICRA', status: 'ACTIVE', debtors: [], createdAt: '2026-08-01T10:00:00.000Z', lawyers, ...extra,
});
const CASES = [
  aCase('ORTAK-EKSIK', { client: A, hasValidPoa: false }), // iki alacaklı, ortak alacaklı vekâletsiz
  aCase('BOS-BIRINCIL', { client: null, hasValidPoa: false }), // birincil müvekkil boş, ortak alacaklı vekâletsiz
  aCase('IKISI-GECERLI', { client: A, hasValidPoa: true }),
  aCase('TEK-GECERLI', { client: A, hasValidPoa: true }),
];
const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const poaChip = () => {
  const hit = screen.getAllByRole('button').find((b) => /^Vekalet Eksik\d*$/.test(norm(b.textContent)));
  if (!hit) throw new Error('çip yok: Vekalet Eksik');
  return hit;
};
const shownFiles = () => CASES.map((c) => c.fileNumber).filter((n) => screen.queryByText(n));
const rowOf = (fileNumber: string) => screen.getByText(fileNumber).closest('tr')!;

beforeEach(() => {
  vi.clearAllMocks();
  mocked.getLawyers.mockResolvedValue([]);
  mocked.getCases.mockResolvedValue({ data: CASES, meta: { total: CASES.length, page: 1, limit: 100, totalPages: 1 } });
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/expense-requests/case-buckets')) return Promise.resolve({ data: [] });
    if (u.startsWith('/lookups')) return Promise.resolve({ data: { data: { risk: [], asama: [] } } });
    if (u.startsWith('/cases/stats')) return Promise.resolve({ data: { ownerless: 0, legalResponsibleMissing: 0 } });
    return Promise.resolve({ data: { data: [] } });
  });
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('vekâlet sayacı, süzgeci ve rozeti aynı alandan beslenir', () => {
  it('sayaç, listelenen dosya sayısına eşittir; birincil müvekkili boş dosya da sayılır ve rozet taşır', async () => {
    render(<CasesPage />);
    await screen.findByText('SENT-ORTAK-EKSIK/1');
    await waitFor(() => expect(norm(poaChip().textContent)).toBe('Vekalet Eksik2'));

    fireEvent.click(poaChip());
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-ORTAK-EKSIK/1', 'SENT-BOS-BIRINCIL/1']));
    for (const fileNumber of shownFiles()) expect(norm(rowOf(fileNumber).textContent)).toContain('Vekalet Eksik');
  });

  it('karşı örnek: bütün alacaklıları vekâletli dosya sayılmaz ve süzgeçte listelenmez', async () => {
    render(<CasesPage />);
    await screen.findByText('SENT-IKISI-GECERLI/1');
    fireEvent.click(poaChip());
    await waitFor(() => expect(screen.queryByText('SENT-IKISI-GECERLI/1')).toBeNull());
    expect(screen.queryByText('SENT-TEK-GECERLI/1')).toBeNull();
  });
});
