import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import CasesPage from '../page';
import { api } from '@/lib/api';

/**
 * Takip listesinin arama kutusu yüklenmiş satırları tarayıcıda süzer. Türkçe harflerde büyük / küçük ayrımı yapmaz ve ortak alacaklının
 * adıyla da bulur (sunucu araması: api modules/case/case-list-search.ts). Gerçek sayfa (jsdom); `api` ikamedir, veriler sentetiktir.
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
const A = { id: 'client-A', name: 'IŞIKLI İNŞAAT LTD', displayName: 'Yapı Birincil' };
const B = { id: 'client-B', name: 'Ortakgil Sentetik', displayName: 'Ortakgil İşletmesi' };
const aCase = (key: string, extra: Record<string, unknown>) => ({
  id: `case-${key}`, fileNumber: `SENT-${key}/1`, type: 'ICRA', status: 'ACTIVE', debtors: [], createdAt: '2026-08-01T10:00:00.000Z', ...extra,
});
const CASES = [
  aCase('ISIK', { client: A }),
  aCase('ORTAK', { client: { id: 'client-C', name: 'Başka Sentetik' }, caseClients: [{ clientId: B.id, role: 'ORTAK_ALACAKLI' }] }),
  aCase('BASKAROL', { client: null, caseClients: [{ clientId: B.id, role: 'BORCLU' }] }),
  aCase('BORCLU', { client: null, debtors: [{ debtor: { id: 'd1', name: 'Çiğdem Örnekgil' } }] }),
];
const shown = () => CASES.map((c) => c.fileNumber).filter((n) => screen.queryByText(n));

beforeEach(() => {
  vi.clearAllMocks();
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

describe('takip listesi arama kutusu', () => {
  it.each([
    ['ışıklı inşaat', ['SENT-ISIK/1']],
    ['IŞIKLI', ['SENT-ISIK/1']],
    ['ÇİĞDEM', ['SENT-BORCLU/1']],
    ['ORTAKGİL', ['SENT-ORTAK/1']],
    ['sent-isik', ['SENT-ISIK/1']], // noktasız yazılan dosya numarası eskisi gibi bulunur
    ['eşleşmeyen', []],
    ['   ', CASES.map((c) => c.fileNumber)],
  ])('%s', async (text, expected) => {
    render(<CasesPage />);
    await screen.findByText('SENT-ISIK/1');
    fireEvent.change(screen.getByPlaceholderText('Dosya no, borçlu, müvekkil ara...'), { target: { value: text } });
    await waitFor(() => expect(shown()).toEqual(expected));
  });
});
