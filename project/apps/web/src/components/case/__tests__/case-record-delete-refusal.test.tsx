// @vitest-environment jsdom
/** Owner kararı 27.12.2026, soru 68: dosya kaydı silinemiyorsa sunucunun nedeni ve yerine geçen yol kullanıcıya aynen gösterilir. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/api', () => ({ api: { getInstrumentsByCase: vi.fn(), deleteInstrument: vi.fn() } }));
import { api } from '@/lib/api';
import { InstrumentForm } from '../InstrumentForm';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('dosya kaydı silme reddi', () => {
  it.each([
    'Bu dosyada mali hareket var; dosyanın kayıtları kalıcı olarak silinemez. Kayıt yanlışsa düzenleyip doğru bilgiyi yazın.',
    'Kalıcı silme için dosyadaki bütün müvekkillerin mali bilgilerini ve dosyanın bütün masraflarını görme izni gerekir; bu koşul sağlanmıyor.',
    'Bu dosyanın kayıtları kalıcı olarak silinemez: dosyada mali hareket ya da silmeyi engelleyen başka bir korumalı kayıt var. Kayıt yanlışsa düzenleyip doğru bilgiyi yazın.',
  ])('neden yazılır, kayıt listede kalır: %s', async (message) => {
    const alert = vi.fn();
    vi.stubGlobal('alert', alert); vi.stubGlobal('confirm', () => true);
    vi.mocked(api.getInstrumentsByCase).mockResolvedValue([{ id: 'senet-1', instrumentType: 'SENET', serialNo: 'S-778', amount: 1, currency: 'TRY', maturityDate: '2026-01-01' }] as never);
    vi.mocked(api.deleteInstrument).mockRejectedValue(new Error(message));
    const { container } = render(<InstrumentForm caseId="dosya-1" />);
    await screen.findByText(/S-778/);
    fireEvent.click(container.querySelector('svg.lucide-trash-2, svg.lucide-trash2')!.closest('button')!);
    await waitFor(() => expect(alert).toHaveBeenCalledWith(message));
    expect(screen.getByText(/S-778/)).toBeTruthy();
    expect(api.getInstrumentsByCase).toHaveBeenCalledTimes(1);
  });
});
