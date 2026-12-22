import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientPortalTab } from '@/components/client/client-portal-tab';
import { api } from '@/lib/api';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: {
      enablePortalAccess: vi.fn(),
      disablePortalAccess: vi.fn(),
    },
  };
});

const apiMock = api as unknown as {
  enablePortalAccess: ReturnType<typeof vi.fn>;
  disablePortalAccess: ReturnType<typeof vi.fn>;
};

describe('ClientPortalTab — durum rozeti', () => {
  beforeEach(() => vi.clearAllMocks());

  it('hasPortalAccess=true → "Aktif" rozeti gösterir', () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={true} onChanged={vi.fn()} />);
    expect(screen.getByText('Portal Erişimi: Aktif')).toBeTruthy();
    expect(screen.getByText('Bu müvekkil portala giriş yapabilir.')).toBeTruthy();
  });

  it('hasPortalAccess=false → "Pasif" rozeti gösterir', () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    expect(screen.getByText('Portal Erişimi: Pasif')).toBeTruthy();
    expect(screen.getByText('Bu müvekkil için portal erişimi henüz açılmamış.')).toBeTruthy();
  });

  it('hasPortalAccess undefined → "Pasif" olarak ele alınır (güvenli varsayılan)', () => {
    render(<ClientPortalTab clientId="c1" onChanged={vi.fn()} />);
    expect(screen.getByText('Portal Erişimi: Pasif')).toBeTruthy();
  });

  it('her durumda sabit yetki politikası notu gösterilir (owner kararı: proaktif buton gizleme yok)', () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    expect(
      screen.getByText('Bu işlemi yalnız PARTNER veya yetkilendirilmiş avukat yapabilir.'),
    ).toBeTruthy();
  });
});

describe('ClientPortalTab — access YOK: enable formu (A2B)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('e-posta/şifre formu ve "Portal Erişimini Aç" butonu gösterilir', () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    expect(screen.getByText('E-posta')).toBeTruthy();
    expect(screen.getByText('Şifre')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Portal Erişimini Aç' })).toBeTruthy();
  });

  it('boş alanlarla submit → BE çağrılmaz, inline validasyon mesajı gösterilir', async () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Aç' }));
    await waitFor(() => expect(screen.getByText('E-posta ve şifre zorunludur.')).toBeTruthy());
    expect(apiMock.enablePortalAccess).not.toHaveBeenCalled();
  });

  it('geçerli form → api.enablePortalAccess çağrılır, başarıda onChanged tetiklenir', async () => {
    apiMock.enablePortalAccess.mockResolvedValue({ data: { success: true, portalUserId: 'pu-1' } });
    const onChanged = vi.fn();
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={onChanged} />);

    fireEvent.change(document.querySelector('input[type="email"]')!, {
      target: { value: 'muvekkil@example.com' },
    });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'sifre123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Aç' }));

    await waitFor(() =>
      expect(apiMock.enablePortalAccess).toHaveBeenCalledWith('c1', 'muvekkil@example.com', 'sifre123'),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('unauthorized (403) → generic alert YOK, backend\'in okunabilir hata mesajı inline gösterilir', async () => {
    apiMock.enablePortalAccess.mockRejectedValue(
      new Error('Portal erişimi yönetimi için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir)'),
    );
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);

    fireEvent.change(document.querySelector('input[type="email"]')!, { target: { value: 'x@example.com' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'sifre123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Aç' }));

    await waitFor(() =>
      expect(
        screen.getByText('Portal erişimi yönetimi için yetki yok (PARTNER veya yetkilendirilmiş avukat gerekir)'),
      ).toBeTruthy(),
    );
    expect(alertSpy).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });
});

describe('ClientPortalTab — access VAR: portalUser bilgisi + disable (A2B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('confirm', vi.fn(() => true));
  });
  afterEach(() => vi.unstubAllGlobals());

  const portalUser = { email: 'muvekkil@example.com', lastLoginAt: '2026-06-01T10:00:00.000Z', loginCount: 4 };

  it('portalUser whitelist bilgisi (email/son giriş/toplam giriş) gösterilir', () => {
    render(
      <ClientPortalTab clientId="c1" hasPortalAccess={true} portalUser={portalUser} onChanged={vi.fn()} />,
    );
    expect(screen.getByText('muvekkil@example.com')).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
  });

  it('"Portal Erişimini Kaldır" butonu gösterilir, tıklanınca onay ister', async () => {
    apiMock.disablePortalAccess.mockResolvedValue({ data: { success: true } });
    const onChanged = vi.fn();
    render(
      <ClientPortalTab clientId="c1" hasPortalAccess={true} portalUser={portalUser} onChanged={onChanged} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Kaldır' }));
    await waitFor(() => expect(apiMock.disablePortalAccess).toHaveBeenCalledWith('c1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('unauthorized (403) disable → okunabilir hata mesajı inline gösterilir, generic alert YOK', async () => {
    apiMock.disablePortalAccess.mockRejectedValue(new Error('Yetki yok'));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(
      <ClientPortalTab clientId="c1" hasPortalAccess={true} portalUser={portalUser} onChanged={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Kaldır' }));
    await waitFor(() => expect(screen.getByText('Yetki yok')).toBeTruthy());
    expect(alertSpy).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });
});

/**
 * FINAL-R01 B06-a2 — sekme müvekkil AYRINTI okumasıyla beslenir; o okuma `portalUser.email` değerini MASKELEMEZ
 * (maske yalnız liste okumasındadır), yani gerçek akışta kapalı hesabın tam adresi önden dolar (aşağıdaki karşı örnek).
 * Bu blok İKİNCİ SAVUNMAYI sınar: bileşene maske kalıbı taşıyan bir değer verilirse form o değerle önden dolmaz ve
 * maskeli değeri göndermez. Kusur bu ekranda tetiklenmez; maskeli değer burada yapay girdidir. Veriler sentetiktir.
 */
describe('ClientPortalTab — FINAL-R01 B06-a2: maskeli e-posta taşınmaz', () => {
  beforeEach(() => vi.clearAllMocks());
  const MASKED = 'sy****@example.test';
  const closed = (email: string) => ({ email, lastLoginAt: null, loginCount: 0 });
  const emailInput = () => document.querySelector('input[type="email"]') as HTMLInputElement;
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Aç' }));

  it('kapalı hesabın maskeli e-postası forma önden DOLMAZ (alan boş gelir)', () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} portalUser={closed(MASKED)} onChanged={vi.fn()} />);
    expect(emailInput().value).toBe('');
  });

  it('kullanıcı tam adresi yazınca yalnız o adres gönderilir; maskeli dize gönderilmez', async () => {
    apiMock.enablePortalAccess.mockResolvedValue({ data: { success: true, portalUserId: 'pu-1' } });
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} portalUser={closed(MASKED)} onChanged={vi.fn()} />);
    fireEvent.change(emailInput(), { target: { value: 'sentetik@example.test' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'Abc12345' } });
    submit();
    await waitFor(() => expect(apiMock.enablePortalAccess).toHaveBeenCalledWith('c1', 'sentetik@example.test', 'Abc12345'));
    expect(JSON.stringify(apiMock.enablePortalAccess.mock.calls)).not.toContain(MASKED);
  });

  it('alana maskeli değer yazılırsa istek gönderilmez, satır içi uyarı gösterilir', async () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    fireEvent.change(emailInput(), { target: { value: MASKED } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'Abc12345' } });
    submit();
    await waitFor(() => expect(screen.getByText(/maskeli/)).toBeTruthy());
    expect(apiMock.enablePortalAccess).not.toHaveBeenCalled();
  });

  it('KARŞI ÖRNEK: maskesiz e-posta önceki gibi önden dolar; tek / iki yıldızlı adres maske sayılmaz', async () => {
    apiMock.enablePortalAccess.mockResolvedValue({ data: { success: true, portalUserId: 'pu-1' } });
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} portalUser={closed('acik@example.test')} onChanged={vi.fn()} />);
    expect(emailInput().value).toBe('acik@example.test');
    fireEvent.change(emailInput(), { target: { value: 'a**b@example.test' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'Abc12345' } });
    submit();
    await waitFor(() => expect(apiMock.enablePortalAccess).toHaveBeenCalledWith('c1', 'a**b@example.test', 'Abc12345'));
  });
});

/**
 * FINAL-R01 B06-c (KI-101) — ilk portal şifresi için büro ekranı sunucuyla AYNI asgari uzunluğu (8) uygular.
 * Önceden ekran 6 karakteri kabul edip isteği gönderiyor, sunucu 400 veriyordu. Personel parolası kuralı (6) ayrıdır.
 */
describe('ClientPortalTab — FINAL-R01 B06-c: ilk portal şifresi en az 8 karakter', () => {
  beforeEach(() => vi.clearAllMocks());
  const fill = (password: string) => {
    fireEvent.change(document.querySelector('input[type="email"]')!, { target: { value: 'sentetik@example.test' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: password } });
    fireEvent.click(screen.getByRole('button', { name: 'Portal Erişimini Aç' }));
  };

  it.each([['6 karakter', 'Abc123'], ['7 karakter', 'Abc1234']])('OLUMSUZ: %s → istek gönderilmez, "en az 8" iletisi gösterilir', async (_label, password) => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    fill(password);
    await waitFor(() => expect(screen.getByText('Şifre en az 8 karakter olmalıdır.')).toBeTruthy());
    expect(apiMock.enablePortalAccess).not.toHaveBeenCalled();
  });

  it('OLUMLU: tam 8 karakter → istek gönderilir', async () => {
    apiMock.enablePortalAccess.mockResolvedValue({ data: { success: true, portalUserId: 'pu-1' } });
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    fill('Abc12345');
    await waitFor(() => expect(apiMock.enablePortalAccess).toHaveBeenCalledWith('c1', 'sentetik@example.test', 'Abc12345'));
    expect(screen.queryByText(/en az 8/)).toBeNull();
  });

  it('şifre alanının tarayıcı asgari uzunluğu da 8 dir', () => {
    render(<ClientPortalTab clientId="c1" hasPortalAccess={false} onChanged={vi.fn()} />);
    expect((document.querySelector('input[type="password"]') as HTMLInputElement).minLength).toBe(8);
  });
});
