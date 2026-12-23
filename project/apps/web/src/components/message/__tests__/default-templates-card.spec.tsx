import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DefaultTemplatesCard } from '../DefaultTemplatesCard';

/** F07 K17 — Büro Ayarları'ndan eksik şablon yükleme kartı: ne eklendiğini ve neyin değişmediğini söyler. */

const seed = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ api: { seedMessageTemplates: seed } }));

const button = () => screen.getByRole('button', { name: /Eksik şablonları yükle|Yükleniyor/ }) as HTMLButtonElement;
const click = async () => { await act(async () => { fireEvent.click(button()); }); };

beforeEach(() => { seed.mockReset(); });
afterEach(cleanup);

describe('Eksik şablon yükleme kartı', () => {
  it('açılışta yükleme yapmaz; mevcut şablonların değişmeyeceğini baştan yazar', () => {
    render(<DefaultTemplatesCard />);

    expect(seed).not.toHaveBeenCalled();
    expect(screen.getByText(/Mevcut şablonlarınız değişmez/)).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('yükleme sonunda eklenen şablonların adı görünür', async () => {
    seed.mockResolvedValue({
      success: true, keptCount: 10, message: '2 eksik şablon eklendi. Mevcut şablonlar değiştirilmedi.',
      added: [{ code: 'EXPENSE_REMINDER', name: 'Masraf Hatırlatma' }, { code: 'PAYMENT_RECEIVED', name: 'Ödeme Alındı Teyidi' }],
    });
    render(<DefaultTemplatesCard />);

    await click();

    const status = screen.getByRole('status');
    expect(status.textContent).toContain('2 eksik şablon eklendi. Mevcut şablonlar değiştirilmedi.');
    expect(status.textContent).toContain('Masraf Hatırlatma');
    expect(status.textContent).toContain('Ödeme Alındı Teyidi');
    expect(status.textContent).not.toContain('EXPENSE_REMINDER');
  });

  it('eksik şablon yoksa bunu söyler; liste göstermez', async () => {
    seed.mockResolvedValue({ success: true, added: [], keptCount: 12, message: 'Eksik şablon yok. Mevcut şablonlar değiştirilmedi.' });
    render(<DefaultTemplatesCard />);

    await click();

    expect(screen.getByRole('status').textContent).toBe('Eksik şablon yok. Mevcut şablonlar değiştirilmedi.');
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('istek sürerken ikinci tıklama yeni istek göndermez', async () => {
    let finish!: (value: unknown) => void;
    seed.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<DefaultTemplatesCard />);

    await click();
    expect(button().disabled).toBe(true);
    await click();
    await act(async () => { finish({ success: true, added: [], keptCount: 12, message: 'Eksik şablon yok.' }); });

    expect(seed).toHaveBeenCalledTimes(1);
    expect(button().disabled).toBe(false);
  });

  it.each([
    ['yetki yoksa', { status: 403, body: { message: 'OFFICE_F01_AUTHORIZATION_REQUIRED' } }, 'Şablon yükleme yetkiniz yok. Büro yöneticisine başvurun.'],
    ['sunucu hata verirse', { status: 500, body: {} }, 'Şablonlar yüklenemedi. Lütfen tekrar deneyin.'],
  ])('%s neden görünür, başarı yazmaz', async (_case, failure, text) => {
    seed.mockRejectedValue(failure);
    render(<DefaultTemplatesCard />);

    await click();

    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(screen.queryByRole('status')).toBeNull();
    expect(button().disabled).toBe(false);
  });
});
