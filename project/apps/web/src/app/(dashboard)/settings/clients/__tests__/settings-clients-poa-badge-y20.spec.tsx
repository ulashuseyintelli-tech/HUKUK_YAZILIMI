import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import ClientsSettingsPage from '../page';
import { api } from '@/lib/api';

/** F09 Y-20 — vekâlet rozeti sunucunun süre durumunu gösterir; süre bilinmiyorsa "Geçerli" yazılmaz. */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/lib/api/client', () => ({ apiClient: { get: vi.fn(async () => ({ data: [] })) } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/client/PoaScannerWizard', () => ({ PoaScannerWizard: () => null }));
vi.mock('@/components/bulk-email-modal', () => ({ BulkEmailModal: () => null }));

const client = (over: object) => ({ id: 'c-1', type: 'PERSON', name: 'Sentetik Müvekkil', displayName: 'Sentetik Müvekkil', powerOfAttorneys: [{ id: 'p-1', status: 'ACTIVE' }], ...over });
const badge = async (over: object) => {
  vi.mocked(api.get).mockImplementation(async (url: string) => ({
    data: { data: url === '/clients' ? [client(over)] : { eligible: false, capabilities: {} } },
  }) as any);
  render(<ClientsSettingsPage />);
  const row = (await screen.findByText('Sentetik Müvekkil')).closest('tr') as HTMLElement;
  return within(row).getByTitle(/Vekalet(leri görüntüle| ekle)/);
};

beforeEach(() => vi.mocked(api.get).mockReset());
afterEach(cleanup);

describe('F09 Y-20 — vekâlet rozeti', () => {
  it.each([
    ['EXPIRED', 'Süresi Dolmuş', 'red'],
    ['EXPIRING', 'Süresi Yakın', 'amber'],
    ['VALID', 'Geçerli', 'green'],
    ['UNKNOWN', 'Vekâlet kaydı var', 'gray'],
    [undefined, 'Vekâlet kaydı var', 'gray'], // durum gelmediyse "Geçerli" varsayılmaz
  ])('%s → %s', async (poaValidity, label, tone) => {
    const button = await badge({ poaValidity });
    expect(button).toHaveTextContent(label);
    expect(button.className).toContain(`bg-${tone}-100`);
    if (poaValidity !== 'VALID') expect(button.textContent).not.toContain('Geçerli');
  });

  it('vekâlet kaydı yoksa ekleme düğmesi görünür', async () => {
    expect(await badge({ powerOfAttorneys: [], poaValidity: null })).toHaveTextContent('Ekle');
  });
});
