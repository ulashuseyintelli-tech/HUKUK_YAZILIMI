import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import EditCasePage from '../page';
import { api } from '@/lib/api';

/** Owner kararı 31.12.2026, soru 28-A — kart ile kalem çelişirse belge durur; kart bu ekrandan düzeltilir. */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), put: vi.fn(), changeCaseStatus: vi.fn() } }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, loading: false }) }));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'case-1' }), useRouter: () => ({ push: vi.fn() }) }));

const put = vi.mocked(api.put);
const open = async (card: object) => {
  const row = { id: 'case-1', fileNumber: '2026/1', type: 'GENERAL_EXECUTION', status: 'ACTIVE', executionPath: 'HACIZ', caseStatus: 'DERDEST', ...card };
  vi.mocked(api.get).mockImplementation((url: string) => Promise.resolve({ data: { data: url === '/cases/case-1' ? row : [] } }) as never);
  render(<EditCasePage />);
  await screen.findByLabelText('Asıl alacak (dosya kartı)');
};
const principal = () => screen.getByLabelText('Asıl alacak (dosya kartı)') as HTMLInputElement;
const type = () => screen.getByLabelText('Faiz türü (dosya kartı)') as HTMLSelectElement;
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
const body = async () => { await screen.findByText(/Değişiklikler kaydedildi/); return put.mock.calls[0][1] as Record<string, unknown>; };

beforeEach(() => { vi.clearAllMocks(); put.mockResolvedValue({ data: {} } as never); });
afterEach(cleanup);

describe('S28 — dosya kartındaki alacak bilgisi', () => {
  it('kayıtlı değerler gösterilir; değişmeyen alan gönderilmez', async () => {
    await open({ principalAmount: '900.00', interestType: 'TICARI' });
    expect([principal().value, type().value]).toEqual(['900', 'TICARI']);
    save();
    const sent = await body();
    for (const key of ['principalAmount', 'interestType']) expect(sent).not.toHaveProperty(key);
  });

  it('düzeltilen tutar ve faiz türü gönderilir', async () => {
    await open({ principalAmount: '900.00', interestType: 'TICARI' });
    change(principal(), '777.43');
    change(type(), 'YASAL');
    save();
    expect(await body()).toMatchObject({ principalAmount: 777.43, interestType: 'YASAL' });
  });

  it.each(['', '0'])('kayıtlı tutar "%s" yapılırsa kayıt yapılmaz, neden yazar', async (value) => {
    await open({ principalAmount: '900.00', interestType: 'YASAL' });
    change(principal(), value);
    save();
    expect(await screen.findByText(/Asıl alacak sıfırdan büyük bir tutar olmalı/)).toBeTruthy();
    expect(put).not.toHaveBeenCalled();
  });

  it('kartta tutar hiç yoksa ve listede olmayan tür kayıtlıysa öteki alanlar yine kaydedilir', async () => {
    await open({ principalAmount: null, interestType: 'TEMERRUT' });
    expect(type().value).toBe('TEMERRUT');
    save();
    const sent = await body();
    for (const key of ['principalAmount', 'interestType']) expect(sent).not.toHaveProperty(key);
  });
});
