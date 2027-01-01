/** FINAL R03 F07 EK-10 — sistemin kapattığı masraf görevinde kapanış nedeni ayrı etikettir; durum etiketi değişmez. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import TasksPage from '../page';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 'office', role: 'USER' } }) }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const LABELS = {
  EXPENSE_CANCEL: 'Masraf talebi iptal edildiği için kapandı',
  EXPENSE_PAYMENT: 'Ödeme alındığı için kapandı',
  EXPENSE_EMAIL_SENT: 'E-posta gönderildiği için kapandı',
  EXPENSE_OFFSET: 'Kalan mahsupla bittiği için kapandı',
  EXPENSE_REIMBURSEMENT: 'Kalan masraf iadesiyle bittiği için kapandı',
  EXPENSE_PAYMENT_REVERSAL: 'Ödeme ters kaydı sonrasında kapandı',
  EXPENSE_OFFSET_REVERSAL: 'Mahsup ters kaydı sonrasında kapandı',
  EXPENSE_REIMBURSEMENT_REVERSAL: 'Masraf iadesi ters kaydı sonrasında kapandı',
};

it('her kaynak kendi etiketini alır; kullanıcının kapattığı / iptal ettiği, tanınmayan ve eski yanıt etiketsizdir', async () => {
  const task = (id: string, extra: object) => ({ id, title: id, priority: 'MEDIUM', status: 'COMPLETED', ...extra });
  const tasks = [
    ...Object.keys(LABELS).map((closureReason) => task(closureReason, { closureReason })),
    task('kullanici', { closureReason: null }), task('iptal', { status: 'CANCELLED', closureReason: null }),
    task('eski', {}), task('taninmayan', { closureReason: 'toString' }), task('acik', { status: 'PENDING', closureReason: 'EXPENSE_CANCEL' }),
  ];
  api.get.mockImplementation(async (path: string) => ({ data: { data: path.startsWith('/tasks?') ? tasks : [] } }));
  render(<TasksPage />);
  const label = async (id: string) => {
    const card = (await screen.findByRole('heading', { name: id })).parentElement!;
    return [within(card).getByTestId('task-status-label').textContent, within(card).queryByTestId('task-closure-reason')?.textContent ?? null];
  };
  for (const [id, text] of Object.entries(LABELS)) expect(await label(id)).toEqual(['Tamamlandı', text]);
  for (const id of ['kullanici', 'eski', 'taninmayan']) expect(await label(id)).toEqual(['Tamamlandı', null]);
  expect((await label('iptal'))[1]).toBeNull();
  expect((await label('acik'))[1]).toBeNull();
});

it('dar ekranda durum etiketi alt satıra geçer: başlık satırı yatay taşmaz', async () => {
  api.get.mockImplementation(async (path: string) => ({ data: { data: path.startsWith('/tasks?') ? [{ id: 'g1', title: 'Uzun görev', priority: 'MEDIUM', status: 'COMPLETED' }] : [] } }));
  render(<TasksPage />);
  // Ölçü birimi jsdom'da yoktur; 320 pikselde taşan, sarılmayan esnek satırın kendisiydi.
  expect((await screen.findByTestId('task-status-label')).parentElement!.className.split(' ')).toContain('flex-wrap');
});
