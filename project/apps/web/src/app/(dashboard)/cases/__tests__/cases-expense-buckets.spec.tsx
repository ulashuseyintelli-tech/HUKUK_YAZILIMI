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
/** Sunucu satırı: kayıtlı "Gecikmiş" talep `overdue` işaretini kendiliğinden taşır (F07 EK-2). */
const bucketRow = (key: string, statuses: string[], overdue = statuses.includes('OVERDUE')) => ({ caseId: `case-${key}`, statuses, overdue });
const BUCKETS = [bucketRow('A', ['OVERDUE', 'PENDING']), bucketRow('B', ['OVERDUE']), bucketRow('C', ['RECEIVED']), bucketRow('D', ['PAID'])];

let bucketCalls: string[] = [];
function applyDefaults(buckets: () => Promise<unknown>) {
  mocked.getLawyers.mockResolvedValue([]);
  mocked.getCases.mockResolvedValue({ data: CASES, meta: { total: CASES.length, totalPages: 1 } });
  applyBuckets(buckets);
}
function applyBuckets(buckets: () => Promise<unknown>) {
  mocked.get.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/expense-requests/case-buckets')) { bucketCalls.push(u); return buckets(); }
    if (u.startsWith('/lookups')) return Promise.resolve({ data: { data: { risk: [], asama: [] } } });
    if (u.startsWith('/cases/stats')) return Promise.resolve({ data: { ownerless: 0, legalResponsibleMissing: 0 } });
    return Promise.resolve({ data: { data: [] } });
  });
}

const EXPENSE_CHIP_LABELS = ['Masraf Bekleniyor', 'Masraf Talebi Gönderildi', 'Masraf Süresi Geçti', 'Masraf Alındı'];
const norm = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const chip = (label: string) => {
  const hit = screen.getAllByRole('button').find((b) => norm(b.textContent).replace(/\d+$/, '') === label);
  if (!hit) throw new Error(`çip yok: ${label}`);
  return hit;
};
const chipCount = (label: string) => norm(chip(label).textContent).slice(label.length);
/** Masraf çiplerini üst bara ekler ("Filtre Ekle" paneli) ve paneli kapatır. */
async function showExpenseChips(labels: readonly string[] = EXPENSE_CHIP_LABELS, firstFile = 'SENT-A/1') {
  await screen.findByText(firstFile);
  fireEvent.click(screen.getByRole('button', { name: 'Filtre Ekle' }));
  for (const label of labels) {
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

describe('Soru 17 — görme izni olmayan dosyanın masrafı "yok" gibi okunmaz', () => {
  it.each([[null, true], [[], false]])('expenseTotals %j → uyarı %s', async (expenseTotals, shown) => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    mocked.getCases.mockResolvedValue({ data: [{ ...aCase('A'), expenseTotals }], meta: { total: 1, totalPages: 1 } });
    render(<CasesPage />);
    await screen.findByText('SENT-A/1');
    expect(screen.queryByTestId('expense-hidden-notice') !== null).toBe(shown);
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

/** Etkin çipler: sayaç rozeti etkin çipte farklı sınıf taşır (components/ui/QuickFilterChip). */
const activeExpenseChips = (labels: readonly string[] = EXPENSE_CHIP_LABELS) =>
  labels.filter((label) => chip(label).querySelector('span + span')?.className.includes('bg-white/20'));

describe('masraf çipleri tek seçimlidir: listelenen küme her zaman etkin çipin kümesidir', () => {
  /**
   * Kusur (ölçüldü): süzgeç tek değerli alandan okunur, ama iki masraf çipi aynı anda etkin kalabiliyordu. İkinci çip
   * değeri eziyor, kapatılınca süzgeç "tümü"ne dönüyor, ilk çip ise etkin görünmeye devam ediyordu (sayaç 2, liste 5 dosya).
   */
  it('ikinci masraf çipi birincinin yerini alır; kapatılınca etkin masraf çipi kalmaz ve liste geri gelir', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    render(<CasesPage />);
    await showExpenseChips();
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('2'));

    fireEvent.click(chip('Masraf Süresi Geçti'));
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-A/1', 'SENT-B/1']));
    expect(activeExpenseChips()).toEqual(['Masraf Süresi Geçti']);

    fireEvent.click(chip('Masraf Bekleniyor'));
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-A/1']));
    expect(activeExpenseChips()).toEqual(['Masraf Bekleniyor']);

    fireEvent.click(chip('Masraf Bekleniyor'));
    await waitFor(() => expect(shownFiles()).toHaveLength(5));
    expect(activeExpenseChips()).toEqual([]);
  });

  it('yerini bırakan çip yeniden seçilebilir: liste yine onun kümesidir', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    render(<CasesPage />);
    await showExpenseChips();
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('2'));
    fireEvent.click(chip('Masraf Süresi Geçti'));
    fireEvent.click(chip('Masraf Alındı'));
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-D/1']));
    fireEvent.click(chip('Masraf Süresi Geçti'));
    await waitFor(() => expect(shownFiles()).toEqual(['SENT-A/1', 'SENT-B/1']));
    expect(activeExpenseChips()).toEqual(['Masraf Süresi Geçti']);
  });
});

describe('F07 EK-1 (owner kararı: c) — kısmi ödenen ve avukatın karşıladığı masraf ayrı sayaçlardadır', () => {
  /** Kusur (ölçüldü): kısmi ödenmiş ya da avukatın karşıladığı talebi olan dosya hiçbir masraf sayacında görünmüyor, süzülemiyordu. */
  const LABELS = [...EXPENSE_CHIP_LABELS, 'Masraf Kısmen Ödendi', 'Masrafı Avukat Karşıladı'];
  // H: kısmi · I: avukat karşıladı · J: kısmi + ödenmiş (çok talepli) · K: ödenmiş · L: iptal
  const FILES = ['H', 'I', 'J', 'K', 'L'].map((key) => aCase(key));
  const STATUSES: Record<string, string[]> = { H: ['PARTIAL'], I: ['LAWYER_PAID'], J: ['PAID', 'PARTIAL'], K: ['PAID'], L: ['CANCELLED'] };
  const listed = () => FILES.map((file) => file.fileNumber).filter((number) => screen.queryByText(number));

  it('her sayaç çipin listelediği dosya sayısına eşittir; "Masraf Alındı" yalnız tam ödenmişi sayar; çipler tek seçimli kalır', async () => {
    applyDefaults(() => Promise.resolve({ data: Object.entries(STATUSES).map(([key, statuses]) => bucketRow(key, statuses)) }));
    mocked.getCases.mockResolvedValue({ data: FILES, meta: { total: FILES.length, totalPages: 1 } });
    render(<CasesPage />);
    await showExpenseChips(LABELS, 'SENT-H/1');
    await waitFor(() => expect(chipCount('Masraf Kısmen Ödendi')).toBe('2'));
    expect(LABELS.map(chipCount)).toEqual(['0', '0', '0', '2', '2', '1']);

    const expected: Record<string, string[]> = {
      'Masraf Alındı': ['SENT-J/1', 'SENT-K/1'],
      'Masraf Kısmen Ödendi': ['SENT-H/1', 'SENT-J/1'],
      'Masrafı Avukat Karşıladı': ['SENT-I/1'],
    };
    for (const [label, files] of Object.entries(expected)) {
      fireEvent.click(chip(label));
      await waitFor(() => expect(listed()).toEqual(files));
      expect(chipCount(label)).toBe(String(files.length));
      expect(activeExpenseChips(LABELS)).toEqual([label]);
    }
  });

  it('okuma düşerse son talep durumu aynı kovalara girer', async () => {
    applyDefaults(() => Promise.reject(new Error('network down')));
    const files = [aCase('M', 'PARTIAL'), aCase('N', 'LAWYER_PAID')];
    mocked.getCases.mockResolvedValue({ data: files, meta: { total: files.length, totalPages: 1 } });
    render(<CasesPage />);
    await showExpenseChips(LABELS, 'SENT-M/1');
    await screen.findByTestId('expense-buckets-fallback-notice');
    await waitFor(() => expect(LABELS.map(chipCount)).toEqual(['0', '0', '0', '0', '1', '1']));
  });
});

describe('F07 EK-2 (owner kararı: c) — "Masraf Süresi Geçti" sunucunun gecikme işaretini okur', () => {
  /** Kusur (ölçüldü): vadesi geçmiş ama elle "Gecikmiş" işaretlenmemiş talebi olan dosya sayaçta görünmüyordu. */
  it('vadesi geçmiş, işaretlenmemiş talep sayılır ve listelenir; talep "gönderildi" çipinde de kalır; yardım metni kuralı söyler', async () => {
    const files = [aCase('P', 'SENT'), aCase('Q', 'OVERDUE'), aCase('R', 'SENT')];
    applyDefaults(() => Promise.resolve({ data: [bucketRow('P', ['SENT'], true), bucketRow('Q', ['OVERDUE']), bucketRow('R', ['SENT'])] }));
    mocked.getCases.mockResolvedValue({ data: files, meta: { total: files.length, totalPages: 1 } });
    const listed = () => files.map((file) => file.fileNumber).filter((number) => screen.queryByText(number));
    render(<CasesPage />);
    await showExpenseChips(EXPENSE_CHIP_LABELS, 'SENT-P/1');
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('2'));
    expect(chipCount('Masraf Talebi Gönderildi')).toBe('2');

    fireEvent.click(chip('Masraf Süresi Geçti'));
    await waitFor(() => expect(listed()).toEqual(['SENT-P/1', 'SENT-Q/1']));
    expect(screen.getByText("Bu dosyalarda 'Gecikmiş' işaretli ya da vadesi geçmiş, tamamı ödenmemiş masraf talebi var.")).toBeTruthy();
    fireEvent.click(chip('Masraf Talebi Gönderildi'));
    await waitFor(() => expect(listed()).toEqual(['SENT-P/1', 'SENT-R/1']));
  });

  it('gecikme işareti gelmezse sayaç eksik sayıyı doğruymuş gibi göstermez: okuma hatası sayılır ve vadeye bakılmadığı yazılır', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS.map(({ caseId, statuses }) => ({ caseId, statuses })) }));
    render(<CasesPage />);
    await showExpenseChips();
    const notice = await screen.findByTestId('expense-buckets-fallback-notice');
    expect(norm(notice.textContent)).toBe(
      'Masraf talepleri okunamadı; masraf süzgeçleri ve sayaçları dosyanın yalnız son talebine göre hesaplandı, vadeye bakılmadı.',
    );
  });
});

describe('liste yeniden yüklenince önceki listenin kova haritası yeni dosyalara uygulanmaz', () => {
  /**
   * Kusur (ölçüldü): yeni dosyalar geldiğinde, kova yanıtı dönene kadar ÖNCEKİ listenin haritası duruyordu; haritada
   * olmayan yeni dosya "talebi yok" sayılıyor, sayaçlar 0 yazıyordu. Kural: yanıt gelene kadar son talep durumu kullanılır.
   */
  it('yanıt beklenirken sayaç son talep durumundan hesaplanır; yanıt gelince bütün taleplerden', async () => {
    applyDefaults(() => Promise.resolve({ data: BUCKETS }));
    render(<CasesPage />);
    await showExpenseChips();
    await waitFor(() => expect(chipCount('Masraf Süresi Geçti')).toBe('2'));

    const NEXT = [aCase('F', 'OVERDUE'), aCase('G')];
    let release: (value: unknown) => void = () => undefined;
    mocked.getCases.mockResolvedValue({ data: NEXT, meta: { total: NEXT.length, totalPages: 1 } });
    applyBuckets(() => new Promise((resolve) => { release = resolve; }));
    fireEvent.click(screen.getByTitle('Yenile'));

    await screen.findByText('SENT-F/1');
    await waitFor(() => expect(bucketCalls).toHaveLength(2));
    expect(chipCount('Masraf Süresi Geçti')).toBe('1');
    expect(chipCount('Masraf Bekleniyor')).toBe('0');
    expect(screen.queryByTestId('expense-buckets-fallback-notice')).toBeNull();

    release({ data: [bucketRow('F', ['OVERDUE', 'PENDING'])] });
    await waitFor(() => expect(chipCount('Masraf Bekleniyor')).toBe('1'));
    expect(chipCount('Masraf Süresi Geçti')).toBe('1');
  });
});
