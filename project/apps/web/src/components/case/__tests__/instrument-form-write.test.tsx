// @vitest-environment jsdom
/** Çek / senet formu yalnız sunucunun kaydettiği alanları gönderir; ret nedeni ekranda okunur ve form açık kalır. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/api', () => ({ api: { getInstrumentsByCase: vi.fn(), createInstrument: vi.fn(), updateInstrument: vi.fn(), deleteInstrument: vi.fn() } }));
import { api } from '@/lib/api';
import { InstrumentForm } from '../InstrumentForm';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const input = (label: string) => screen.getByText(label).parentElement!.querySelector('input')!;
const fill = (values: Record<string, string>) => { for (const [label, value] of Object.entries(values)) fireEvent.change(input(label), { target: { value } }); };

describe('çek / senet formu', () => {
  it('şube, kimlik ve borçlu bilgisi sunucunun alan adlarıyla gider; sunucunun tanımadığı alan gönderilmez', async () => {
    vi.mocked(api.getInstrumentsByCase).mockResolvedValue([]);
    vi.mocked(api.createInstrument).mockResolvedValue({} as never);
    render(<InstrumentForm caseId="dosya-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Senedi Ekle/ }));
    fill({ 'Seri No *': 'S-1', 'Duzenleme Tarihi *': '2026-01-15', 'Vade Tarihi *': '2026-03-01', 'Tutar *': '777.43', Sube: 'Sentetik Şube', 'Kesideci TC/VKN': '10000000146' });
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'SENET' } });
    expect((input('Borçlu TC/VKN')).value).toBe('10000000146');
    fill({ 'Borçlu Adı': 'Sentetik Borçlu', 'Alacakli TC/VKN': '20000000046' });
    fireEvent.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(api.createInstrument).toHaveBeenCalledTimes(1));
    const body = vi.mocked(api.createInstrument).mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(body).toMatchObject({ caseId: 'dosya-1', instrumentType: 'SENET', amount: 777.43, bankBranch: 'Sentetik Şube', drawerName: 'Sentetik Borçlu', drawerIdentity: '10000000146', payeeIdentity: '20000000046' });
    const dto = readFileSync(resolve(__dirname, '../../../../../api/src/modules/case-instrument/dto/write-instrument.dto.ts'), 'utf8');
    for (const key of Object.keys(body)) expect([key, new RegExp(`\\b${key}\\??: `).test(dto)]).toEqual([key, true]);
  });

  it('sunucunun bildirdiği bütün nedenler gösterilir ve form açık kalır', async () => {
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    vi.mocked(api.getInstrumentsByCase).mockResolvedValue([{ id: 'c1', instrumentType: 'CEK', serialNo: 'S-778', issueDate: '2026-01-01T00:00:00.000Z', maturityDate: '2026-02-01T00:00:00.000Z', amount: 5, currency: 'TRY', bankBranch: 'Kayıtlı Şube' }] as never);
    vi.mocked(api.updateInstrument).mockRejectedValue(Object.assign(new Error('x'), { status: 400, body: { message: ['Tutar sıfırdan büyük olmalı.', 'Seri no yazın.'] } }));
    render(<InstrumentForm caseId="dosya-1" />);
    fireEvent.click(await screen.findByTitle('Duzenle'));
    expect(input('Sube').value).toBe('Kayıtlı Şube');
    fireEvent.click(screen.getByRole('button', { name: 'Guncelle' }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Tutar sıfırdan büyük olmalı.\nSeri no yazın.'));
    expect(input('Seri No *').value).toBe('S-778');
  });
});
