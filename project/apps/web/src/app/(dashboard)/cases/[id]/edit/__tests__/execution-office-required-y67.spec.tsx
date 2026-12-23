import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import EditCasePage from '../page';
import { api } from '@/lib/api';

/** FINAL R03 Y-67 — il değişip icra dairesi seçilmeden kayıt yapılmaz; ekran "kaydedildi" demez, öteki alanlar kaybolmaz. */
const push = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), put: vi.fn(), changeCaseStatus: vi.fn() } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }) }));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'case-1' }), useRouter: () => ({ push }) }));

const get = vi.mocked(api.get), put = vi.mocked(api.put);
const OFFICES = [
  { id: 'ank-1', name: 'Ankara 1. İcra Dairesi', city: 'Ankara' },
  { id: 'izm-1', name: 'İzmir 1. İcra Dairesi', city: 'İzmir' },
];
const open = async (executionOfficeId: string | null) => {
  const row = { id: 'case-1', fileNumber: '2026/1', type: 'GENERAL_EXECUTION', status: 'ACTIVE', executionPath: 'HACIZ', caseStatus: 'DERDEST', notes: 'eski', executionOfficeId };
  get.mockImplementation((url: string) => Promise.resolve({ data: { data: url === '/cases/case-1' ? row : OFFICES } }) as never);
  render(<EditCasePage />);
  await screen.findByLabelText('İl');
};
const city = () => screen.getByLabelText('İl') as HTMLSelectElement;
const office = () => screen.getByLabelText('İcra Dairesi') as HTMLSelectElement;
const notes = () => screen.getByPlaceholderText('Dosya ile ilgili notlar...') as HTMLTextAreaElement;
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
const saved = () => screen.findByText(/Değişiklikler kaydedildi/);

beforeEach(() => { vi.clearAllMocks(); put.mockResolvedValue({ data: {} } as never); });
afterEach(cleanup);

describe('Y-67 — dosya düzenlemede icra dairesi', () => {
  it('il değişip daire seçilmezse istek gitmez, neden daire alanında yazar, öteki alanlar durur; daire seçilince kaydedilir', async () => {
    await open('ank-1');
    change(notes(), 'yeni not');
    change(city(), 'İzmir');
    save();

    expect(screen.getByRole('alert').textContent).toBe('Değişiklikler kaydedilmedi. Yeni ile ait icra dairesini seçin.');
    expect(document.activeElement).toBe(office());
    expect(office().getAttribute('aria-invalid')).toBe('true');
    expect(put).not.toHaveBeenCalled();
    expect(screen.queryByText(/Değişiklikler kaydedildi/)).toBeNull();
    expect([notes().value, city().value]).toEqual(['yeni not', 'İzmir']);

    change(office(), 'izm-1');
    expect(screen.queryByRole('alert')).toBeNull();
    save();
    await saved();
    expect(put).toHaveBeenCalledExactlyOnceWith('/cases/case-1', expect.objectContaining({ executionOfficeId: 'izm-1', notes: 'yeni not' }));
  });

  it.each([
    ['il boşaltılırsa', () => change(city(), '')],
    ['aynı ilde daire boşaltılırsa', () => change(office(), '')],
    ['il değiştirilip geri alınırsa', () => { change(city(), 'İzmir'); change(city(), 'Ankara'); }],
  ])('kayıtlı daire %s kayıt yapılmaz ve dairenin seçilmesi istenir', async (_ad, clear) => {
    await open('ank-1');
    clear();
    save();
    expect(screen.getByRole('alert').textContent).toBe('Değişiklikler kaydedilmedi. İcra dairesini seçin.');
    expect(put).not.toHaveBeenCalled();
  });

  it('dairesi baştan boş dosyada öteki alanlar kaydedilir', async () => {
    await open(null);
    change(notes(), 'yalnız not');
    save();
    await saved();
    expect(put).toHaveBeenCalledExactlyOnceWith('/cases/case-1', expect.objectContaining({ notes: 'yalnız not' }));
  });

  it('dairesi baştan boş dosyada il seçilip daire seçilmezse kaydedilmez; il seçimi geri alınınca kaydedilir', async () => {
    await open(null);
    change(city(), 'İzmir');
    save();
    expect(screen.getByRole('alert').textContent).toContain('Yeni ile ait icra dairesini seçin.');
    expect(put).not.toHaveBeenCalled();
    change(city(), '');
    save();
    await saved();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('kayıtlı daire listede yoksa öteki alanların kaydı engellenmez ve daire değişmez', async () => {
    await open('listede-yok');
    save();
    await saved();
    expect(put).toHaveBeenCalledExactlyOnceWith('/cases/case-1', expect.objectContaining({ executionOfficeId: 'listede-yok' }));
  });

  it('sunucu boş daireyi reddederse (400) ileti görünür, başarı gösterilmez', async () => {
    const message = 'İcra dairesi boş bırakılamaz. İl değiştiyse yeni ile ait icra dairesini seçin.';
    put.mockRejectedValue(Object.assign(new Error('ham'), { status: 400, body: { code: 'CASE_EXECUTION_OFFICE_REQUIRED', message } }));
    await open(null); // form açıldıktan sonra başka biri daireyi yazdı
    save();
    await waitFor(() => expect(screen.getByText(`Değişiklikler kaydedilmedi. ${message}`)).toBeTruthy());
    expect(screen.queryByText(/Değişiklikler kaydedildi/)).toBeNull();
    expect(push).not.toHaveBeenCalled();
  });
});
