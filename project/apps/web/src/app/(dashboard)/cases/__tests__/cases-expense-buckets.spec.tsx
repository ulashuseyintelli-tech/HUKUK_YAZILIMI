import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import CasesPage from '../page';
import { api } from '@/lib/api';

/**
 * F07 R03 PR-5 — takip listesi: masraf hızlı süzgeçleri ve sayaçları.
 *
 * Kusur (ölçüldü): sayaç dosyanın yalnız SON masraf talebinin durumuna bakıyordu (son kayıt önceki gecikmeyi gizliyor),
 * "Masraf Alındı" yalnız eski RECEIVED değerini sayıyordu (ödenmiş talep sayılmıyor, eski kayıt ödeme gibi sayılıyor) ve
 * çipe basmak listeyi süzmüyordu.
 *
 * Kural: sayaç ve süzgeç aynı kovayı kullanır; kaynak dosyanın BÜTÜN taleplerinin durum kümesidir
 * (GET /expense-requests/case-buckets). Okuma düşerse dosyanın son talep durumuna dönülür ve bu ekranda söylenir.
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

const aCase = (key: string, expenseRequestStatus?: string) => ({
  id: `case-${key}`, fileNumber: `SENT-${key}/1`, type: 'ICRA', status: 'ACTIVE', debtors: [], createdAt: '2026-08-01T10:00:00.000Z',
  ...(expenseRequestStatus ? { expenseRequestStatus } : {}),
});
// A: eski gecikmiş + daha yeni bekleyen · B: iki gecikmiş · C: yalnız eski "alındı" kaydı · D: ödenmiş · E: talep yok
const CASES = [aCase('A', 'PENDING'), aCase('B', 'OVERDUE'), aCase('C', 'RECEIVED'), aCase('D', 'PAID'), aCase('E')];
const BUCKETS = [
  { caseId: 'case-A', statuses: ['OVERDUE', 'PENDING'] },
  { caseId: 'case-B', statuses: ['OVERDUE'] },
  { caseId: 'case-C', statuses: ['RECEIVED'] },
  { caseId: 'case-D', statuses: ['PAID'] },
];

let bucketCalls: string[] = [];
function applyDefaults(buckets: () => Promise<unknown>) {
  mocked.getLawyers.mockResolvedValue([]);
  mocked.getCases.mockResolvedValue({ data: CASES, meta: { total: CASES.length, totalPages: 1 } });
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/expense-requests/case-buckets')) { bucketCalls.push(u); return buckets(); }
    if (u.startsWith('/lookups')) return Promise.resolve({ data: { data: { risk: [], asama: [] } } });
    if (u.startsWith('/cases/stats')) return Promise.resolve({ data: { ownerless: 0, legalResponsibleMissing: 0 } });
    return Promise.resolve({ data: { data: [] } });
  });
}

const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const chip = (label: string) => {
  const hit = screen.getAllByRole('button').find((b) => norm(b.textContent).replace(/\d+$/, '') === label);
  if (!hit) throw new Error(`çip yok: ${label}`);
  return hit;
};
const chipCount = (label: string) => norm(chip(label).textContent).slice(label.length);
/** Masraf çiplerini üst bara ekler ("Filtre Ekle" paneli) ve paneli kapatır. */
async function showExpenseChips() {
  await screen.findByText('SENT-A/1');
  fireEvent.click(screen.getByRole('button', { name: 'Filtre Ekle' }));
  for (const label of ['Masraf Bekleniyor', 'Masraf Talebi Gönderildi', 'Masraf Süresi Geçti', 'Masraf Alındı']) {
    const option = screen.getAllByText(label).map((el) => el.closest('label')).find(Boolean);
    if (!option) throw new Error(`panel seçeneği yok: ${label}`);
    fireEvent.click(option.querySelector('input[type="checkbox"]')!);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Filtre Ekle' }));
}
const shownFiles = () => CASES.map((c) => c.fileNumber).filter((n) => screen.queryByText(n));

beforeEach(() => {
  vi.clearAllMocks();
  bucketCalls = [];
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('masraf sayaçları dosyanın bütün taleplerinden hesaplanır', () => {
  it('eski gecikme yeni bekleyen taleple gizlenmez; iki gecikmiş talepli dosya bir kez sayılır; eski RECEIVED "alındı" sayılmaz, ödenmiş talep sayılır', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    render(<CasesPage />);
    await showExpenseChips();
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('2'));
    expect(chipCount('Masraf Bekleniyor')).toBe('1');
    expect(chipCount('Masraf Talebi Gönderildi')).toBe('0');
    expect(chipCount('Masraf Alındı')).toBe('1');
    expect(bucketCalls).toHaveLength(1);
    expect(decodeURIComponent(bucketCalls[0])).toBe('/expense-requests/case-buckets?caseIds=case-A,case-B,case-C,case-D,case-E');
    expect(screen.queryByTestId('expense-buckets-fallback-notice')).toBeNull();
  });
});

describe('masraf çipi listeyi aynı kuralla süzer', () => {
  it('"Masraf Süresi Geçti": A ve B kalır; çip kaldırılınca liste geri gelir', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    render(<CasesPage />);
    await showExpenseChips();
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('2'));
    fireEvent.click(chip('Masraf Süresi Geçti'));
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-A/1', 'SENT-B/1']));
    fireEvent.click(chip('Masraf Süresi Geçti'));
    await waitFor(() => expect(shownFiles()).toHaveLength(5));
  });

  it('"Masraf Alındı": yalnız ödenmiş talepli dosya (D); eski RECEIVED kayıtlı dosya (C) listelenmez', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    render(<CasesPage />);
    await showExpenseChips();
    await waitFor(() => expect(chipCount('Masraf Alındı')).toBe('1'));
    fireEvent.click(chip('Masraf Alındı'));
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-D/1']));
  });
});

describe('kova okuması düşerse eksik veri "talep yok" sayılmaz', () => {
  it('okuma hatası: son talep durumuna dönülür ve bu açıkça yazılır', async () => {
    applyDefaults(() => Promise.reject(new Error('network down')));
    render(<CasesPage />);
    await showExpenseChips();
    const notice = await screen.findByTestId('expense-buckets-fallback-notice');
    expect(norm(notice.textContent)).toMatch(/yalnız son talebine göre/);
    // Son talep durumu: A=PENDING, B=OVERDUE, C=RECEIVED (sayılmaz), D=PAID
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('1'));
    expect(chipCount('Masraf Bekleniyor')).toBe('1');
    expect(chipCount('Masraf Alındı')).toBe('1');
  });

  it('bozuk gövde de okuma hatasıdır', async () => {
    applyDefaults(() => Promise.resolve({ data: { data: [] } }));
    render(<CasesPage />);
    await showExpenseChips();
    expect(await screen.findByTestId('expense-buckets-fallback-notice')).toBeTruthy();
  });
});
