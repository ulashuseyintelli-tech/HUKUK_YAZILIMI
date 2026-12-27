/**
 * Owner kararı 27.12.2026, soru 17 (B) — kişi kartında "Müvekkil Mali Bilgileri": liste, izin verme, geri alma; reddin nedeni.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkScopePermissionCard } from '@/components/settings/work-scope-permission-card';
import { api } from '@/lib/api';

let role: 'ADMIN' | 'USER' = 'ADMIN';
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role }, loading: false }) }));
vi.mock('@/lib/api', () => ({
  api: { getWorkScopePermissions: vi.fn(), setWorkScopePermission: vi.fn(), revokeWorkScopePermission: vi.fn(), getClients: vi.fn() },
}));
const mocked = vi.mocked(api);
const PERSON = { personType: 'lawyer' as const, personId: 'l1' };
const state = (clientFinance: unknown[], linked = true) => ({ ...PERSON, linked, permissions: [], clientFinance }) as never;
const show = (formDirty = false) => render(<WorkScopePermissionCard {...PERSON} formDirty={formDirty} />);
const section = () => screen.findByRole('region', { name: 'Müvekkil Mali Bilgileri' });

describe('Soru 17 — müvekkil bazında mali görme izni', () => {
  beforeEach(() => {
    role = 'ADMIN';
    Object.values(mocked).forEach((fn) => fn.mockReset());
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    mocked.getClients.mockResolvedValue({ data: [{ id: 'c1', displayName: 'Örnek Müvekkil A' }, { id: 'c2', name: 'Örnek Müvekkil B' }] });
    mocked.setWorkScopePermission.mockResolvedValue({} as never);
    mocked.revokeWorkScopePermission.mockResolvedValue({} as never);
  });
  afterEach(cleanup);

  it('izin yoksa kapalı olduğunu yazar; seçilen müvekkil için izin, bitiş ve nedenle kaydedilir ve liste yeniden okunur', async () => {
    show();
    const box = within(await section());
    expect(box.getByText(/Hiçbir müvekkil için izin verilmemiş/)).toBeInTheDocument();
    await waitFor(() => expect(box.getByLabelText('Müvekkil ara')).toBeEnabled());
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: ' Örnek ' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.change(await box.findByLabelText('Müvekkil'), { target: { value: 'c2' } });
    expect(mocked.getClients).toHaveBeenCalledWith('Örnek');
    fireEvent.change(box.getByLabelText(/Bitiş/), { target: { value: '2027-03-01' } });
    fireEvent.change(box.getByLabelText('Neden'), { target: { value: 'vekâlet devri' } });
    mocked.getWorkScopePermissions.mockResolvedValue(state([{ clientId: 'c2', clientName: 'Örnek Müvekkil B', effect: 'ALLOW', validUntil: null }]));
    fireEvent.click(box.getByRole('button', { name: 'İzni kaydet' }));
    await waitFor(() => expect(mocked.setWorkScopePermission).toHaveBeenCalledWith({
      ...PERSON, key: 'office.client_finance.view:c2', effect: 'ALLOW', validUntil: new Date('2027-03-01T23:59:59.999').toISOString(), reason: 'vekâlet devri',
    }));
    expect(await screen.findByRole('button', { name: 'Örnek Müvekkil B iznini geri al' })).toBeInTheDocument();
    expect(screen.queryByText(/Hiçbir müvekkil için izin verilmemiş/)).toBeNull();
  });

  it('müvekkil seçilmeden kaydedilemez; geri alma yalnız o müvekkilin iznini kaldırır', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([
      { clientId: 'c1', clientName: 'Örnek Müvekkil A', effect: 'ALLOW', validUntil: null }, { clientId: 'c2', clientName: 'Örnek Müvekkil B', effect: 'DENY', validUntil: null },
    ]));
    show();
    const box = within(await section());
    expect(box.getByText('Mali bilgileri görür')).toBeInTheDocument();
    expect(box.getByText('Açık ret (görmez)')).toBeInTheDocument();
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: 'Örnek' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    expect(await box.findByRole('button', { name: 'İzni kaydet' })).toBeDisabled();
    fireEvent.click(box.getByRole('button', { name: 'Örnek Müvekkil A iznini geri al' }));
    await waitFor(() => expect(mocked.revokeWorkScopePermission).toHaveBeenCalledWith({ ...PERSON, key: 'office.client_finance.view:c1' }));
    expect(mocked.setWorkScopePermission).not.toHaveBeenCalled();
  });

  it('sunucu reddederse nedeni yazılır; izin verilmiş gibi görünmez', async () => {
    mocked.setWorkScopePermission.mockRejectedValue(Object.assign(new Error('403'), { status: 403, body: { message: 'Bu işlem için yönetici hesabı gerekir.' } }));
    show();
    const box = within(await section());
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: 'Örnek' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.change(await box.findByLabelText('Müvekkil'), { target: { value: 'c1' } });
    fireEvent.click(box.getByRole('button', { name: 'İzni kaydet' }));
    expect(await box.findByRole('alert')).toHaveTextContent('Bu işlem için yönetici hesabı gerekir.');
    expect(box.getByText(/Hiçbir müvekkil için izin verilmemiş/)).toBeInTheDocument();
  });

  it('giriş hesabı olmayan kişide ve kaydedilmemiş formda kapalıdır; yönetici olmayan hiç görmez', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([], false));
    const first = show();
    expect(within(await section()).getByLabelText('Müvekkil ara')).toBeDisabled();
    first.unmount();
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    const second = show(true);
    expect(within(await section()).getByLabelText('Müvekkil ara')).toBeDisabled();
    second.unmount();
    role = 'USER';
    show();
    expect(screen.queryByTestId('client-finance-permissions')).toBeNull();
  });
});
