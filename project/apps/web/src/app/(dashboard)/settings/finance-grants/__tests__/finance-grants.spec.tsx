import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FinanceGrantsPage from '../page';
import { api } from '@/lib/api';

/** S17 (owner 31.12.2026) — eski mali izinlerin salt okunur listesi. Kişiler sentetiktir. */

vi.mock('@/lib/api', () => ({ api: { getFinanceGrantReport: vi.fn() } }));
const read = vi.mocked(api.getFinanceGrantReport);
const row = (id: string, more: object) => ({
  id, kind: 'CLIENT_VIEW', effect: 'ALLOW', personName: `Kişi ${id}`, accountActive: true, clientName: 'Örnek Müvekkil', grantedByName: 'Sentetik Sahip',
  byManager: true, reason: null, from: '2026-01-02T09:00:00.000Z', until: null, ...more,
});
const REPORT = {
  grants: [
    row('sahip', { kind: 'MANAGER', clientName: null, byManager: false }), row('yeni', { reason: 'Dosya sorumlusu' }),
    row('eski', { byManager: false, grantedByName: 'Eski Yönetici', accountActive: false }),
  ],
  legacy: [{ cardType: 'STAFF', cardId: 's1', personName: 'Sentetik Muhasebe', flags: ['canApproveFinance'], caseCount: null }, { cardType: 'LAWYER', cardId: 'l1', personName: 'Sentetik Avukat', flags: ['canEditFinance'], caseCount: 4 }],
};

beforeEach(() => read.mockReset());
afterEach(cleanup);

describe('Mali İzinler', () => {
  it('sahibin vermediği izni ayırır, sahibin kendi kurulum satırını eski saymaz; süzgeç yalnız eskileri bırakır; değiştirme düğmesi yoktur', async () => {
    read.mockResolvedValue(REPORT as never);
    render(<FinanceGrantsPage />);
    expect(await screen.findByText(/^1 izni bugünkü mali yetki sahibi vermemiş/)).toBeTruthy();
    const table = screen.getByRole('table');
    const old = within(table).getByText('Kişi eski').closest('tr')!;
    expect(old.textContent).toContain('Eski Yönetici');
    expect(old.textContent).toContain('Mali yetki sahibi vermedi');
    expect(old.textContent).toContain('Hesabı kapalı');
    expect(within(table).getByText('Kişi sahip').closest('tr')!.textContent).not.toContain('vermedi');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(within(table).queryByText('Kişi yeni')).toBeNull();
    expect(within(table).getByText('Kişi eski')).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('eski işaretlerin bugün ne yaptığını yazar', async () => {
    read.mockResolvedValue(REPORT as never);
    render(<FinanceGrantsPage />);
    const legacy = await screen.findByRole('region', { name: 'Eski mali işaretler' });
    expect(legacy.textContent).toContain('bugün hiçbir işlemi açmaz');
    expect(legacy.textContent).toContain('avukat, 4 dosyada');
  });

  it('yetkisiz kişiye nedeni yazar; okuma hatası boş liste gibi görünmez ve yeniden denenir', async () => {
    read.mockRejectedValueOnce(Object.assign(new Error('403'), { status: 403 }));
    render(<FinanceGrantsPage />);
    expect((await screen.findByRole('note')).textContent).toContain('yalnız büronun mali yetki sahibi');
    expect(screen.queryByRole('table')).toBeNull();
    cleanup();
    read.mockRejectedValueOnce(new Error('ağ')).mockResolvedValueOnce({ grants: [], legacy: [] } as never);
    render(<FinanceGrantsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Tekrar dene' }));
    await waitFor(() => expect(screen.getByRole('table')).toBeTruthy());
  });
});
