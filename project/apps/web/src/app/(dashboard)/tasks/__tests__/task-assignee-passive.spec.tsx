/** FINAL R03 Y-5 — görev formunda pasif kişi yeni atamada sunulmaz; mevcut pasif atanan ve süzgeç "(pasif)" ekiyle kalır. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import TasksPage from '../page';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'aktif', tenantId: 'office', role: 'USER' } }) }));
vi.mock('@/components/scope/ViewScopeBadge', () => ({ ViewScopeBadge: () => null }));

const users = [
  { id: 'aktif', name: 'Aktif', surname: 'Kişi', isActive: true },
  { id: 'pasif', name: 'Pasif', surname: 'Kişi', isActive: false },
  { id: 'eski', name: 'Alansız', surname: 'Kişi' },
];
const task = { id: 't1', title: 'Görev A', priority: 'MEDIUM', status: 'PENDING', assigneeId: 'pasif', assignee: { id: 'pasif', name: 'Pasif', surname: 'Kişi' } };

beforeEach(() => {
  api.get.mockImplementation(async (path: string) => ({ data: { data: path.startsWith('/tasks?') ? [task] : path === '/users' ? users : [] } }));
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const options = async () => {
  const select = await screen.findByLabelText('Atanan Kişi');
  await within(select).findByText('Aktif Kişi');
  return [...(select as HTMLSelectElement).options].map(o => [o.textContent!.replace(/\s+/g, ' ').trim(), o.disabled]);
};

it('yeni görevde yalnız pasif olmayan kişiler seçilebilir; süzgeçte pasif kişi ekiyle kalır', async () => {
  render(<TasksPage />);
  await screen.findByText('Görev A');
  fireEvent.click(screen.getByRole('button', { name: /Yeni Görev/ }));
  expect(await options()).toEqual([['Seçiniz', false], ['Aktif Kişi', false], ['Alansız Kişi', false]]);
  expect(within(screen.getByLabelText('Atanana göre')).getByRole('option', { name: 'Pasif Kişi (pasif)' })).toBeEnabled();
});

it('düzenlemede mevcut pasif atanan "(pasif)" ekiyle, seçilemez satır olarak görünür', async () => {
  render(<TasksPage />);
  await screen.findByText('Görev A');
  fireEvent.click(screen.getByRole('button', { name: 'Görev A görevini düzenle' }));
  expect(await options()).toEqual([['Seçiniz', false], ['Pasif Kişi (pasif)', true], ['Aktif Kişi', false], ['Alansız Kişi', false]]);
  expect(screen.getByLabelText('Atanan Kişi')).toHaveValue('pasif');
});
