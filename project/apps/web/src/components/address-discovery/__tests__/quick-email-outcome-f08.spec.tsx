import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AddressResearchWidget } from '../AddressResearchWidget';
import { api } from '@/lib/api';

/**
 * F08 R03 PR-2 — HIZLI E-POSTA: GÖNDERİM SONUCU.
 *
 * Eskiden her hatada yeniden gönderim penceresi kendiliğinden açılıyordu. Belirsiz sonuçta ya da
 * "gönderildi ama kaydedilemedi" durumunda e-posta alıcıya ulaşmış olabilir; pencereyi açmak
 * kullanıcıyı ikinci gönderime iter. Artık pencere YALNIZ kesin başarısızlıkta açılır; her
 * durumda kullanıcıya ne olduğu satır içinde söylenir.
 */

vi.mock('@/lib/api', () => ({
  api: {
    getDebtorAddresses: vi.fn(),
    getUyapQueriesForDebtor: vi.fn(),
    getInstitutionLettersForDebtor: vi.fn(),
    getClientInfoRequestsForCase: vi.fn(),
    createClientInfoRequest: vi.fn(),
  },
}));

vi.mock('../modals/ClientInfoRequestModal', () => ({
  ClientInfoRequestModal: ({ open, onSuccess }: { open: boolean; onSuccess?: () => void }) =>
    open ? <button data-testid="resend-form" onClick={() => onSuccess?.()} /> : null,
}));
vi.mock('../modals/UyapQueryModal', () => ({ UyapQueryModal: () => null }));
vi.mock('../modals/UyapQueryResponseModal', () => ({ UyapQueryResponseModal: () => null }));
vi.mock('../modals/InstitutionLetterModal', () => ({ InstitutionLetterModal: () => null }));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const props = {
  caseId: 'case-1',
  caseDebtorId: 'cd-1',
  debtorId: 'dbt-1',
  clientId: 'client-1',
  clientEmail: 'muvekkil@test.invalid',
  compact: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocked.getDebtorAddresses.mockResolvedValue([]);
  mocked.getUyapQueriesForDebtor.mockResolvedValue([]);
  mocked.getInstitutionLettersForDebtor.mockResolvedValue([]);
  mocked.getClientInfoRequestsForCase.mockResolvedValue([]);
});

afterEach(() => cleanup());

async function quickSend(body?: Record<string, unknown>) {
  mocked.createClientInfoRequest.mockRejectedValue(Object.assign(new Error('sunucu ham metni'), body ? { body } : {}));
  render(<AddressResearchWidget {...props} />);
  fireEvent.click(await screen.findByTitle('Müvekkile adres sor'));
  return screen.findByTestId('quick-email-message');
}

describe('Hızlı e-posta — gönderim sonucu', () => {
  it('kesin başarısız: ne olduğu söylenir ve yeniden gönderim penceresi açılır', async () => {
    const message = await quickSend({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED' });
    expect(message.textContent).toContain('E-posta gönderilemedi');
    expect(screen.getByTestId('resend-form')).toBeTruthy();
  });

  it('Y-62: geçici arızada sunucunun "tekrar deneyin" iletisi ekrana çıkar', async () => {
    const text = 'Bilgi talebi e-postası gönderilemedi; talep kaydı oluşturulmadı. Lütfen birkaç dakika sonra tekrar deneyin.';
    const message = await quickSend({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', message: text });
    expect(message.textContent).toBe(text);
    expect(mocked.createClientInfoRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE', 'Gönderim sonucu doğrulanamadı'],
    ['CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', 'E-posta gönderildi ancak talep kaydı oluşturulamadı'],
  ])('%s: yeniden gönderim penceresi kendiliğinden AÇILMAZ', async (reasonCode, text) => {
    const message = await quickSend({ reasonCode });
    expect(message.textContent).toContain(text);
    expect(message.textContent).toContain('alıcıyla teyit edin');
    expect(screen.queryByTestId('resend-form')).toBeNull();
    expect(mocked.createClientInfoRequest).toHaveBeenCalledTimes(1);
  });

  it('neden kodu olmayan hata (ör. ağ kesintisi): sonuç bilinmez; ham metin gösterilmez, pencere açılmaz, düğme kilitlenir', async () => {
    const message = await quickSend();
    expect(message.textContent).toContain('gönderilip gönderilmediği bilinmiyor');
    expect(message.textContent).not.toContain('sunucu ham metni');
    expect(screen.queryByTestId('resend-form')).toBeNull();
    expect((screen.getByTestId('quick-email-button') as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(['CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE', 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED'])(
    '%s: hızlı düğme kilitlenir; ikinci tıklama ikinci isteği GÖNDERMEZ',
    async (reasonCode) => {
      await quickSend({ reasonCode });
      const button = screen.getByTestId('quick-email-button') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      await Promise.resolve();
      expect(mocked.createClientInfoRequest).toHaveBeenCalledTimes(1);
    },
  );

  it('kesin başarısızlıkta düğme kilitlenmez; pencereden başarılı gönderim eski uyarıyı siler', async () => {
    await quickSend({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED' });
    expect((screen.getByTestId('quick-email-button') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('resend-form'));
    await waitFor(() => expect(screen.queryByTestId('quick-email-message')).toBeNull());
  });

  // F08 K3: yalnız kayıtlı adrese gönderilir. Kayıtlı adres yokken pencereye adres yazmak sonuç vermez; pencere açılmaz.
  it('kayıtlı alıcı yok: hiçbir şey gönderilmediği ve önce karta adres ekleneceği söylenir; pencere AÇILMAZ', async () => {
    const message = await quickSend({ reasonCode: 'CLIENT_INFO_REQUEST_NO_RECIPIENT' });
    expect(message.textContent).toBe(
      'Müvekkil kartında kayıtlı e-posta adresi yok; hiçbir e-posta gönderilmedi. Önce müvekkil kartına e-posta adresi ekleyin.',
    );
    expect(screen.queryByTestId('resend-form')).toBeNull();
    expect((screen.getByTestId('quick-email-button') as HTMLButtonElement).disabled).toBe(false);
  });

  it('sağlayıcı yapılandırılmamış: "adresi düzeltin" denmez ve pencere açılmaz', async () => {
    const message = await quickSend({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', emailProviderUnavailable: true });
    expect(message.textContent).toContain('bu ortamda yapılandırılmamış');
    expect(screen.queryByTestId('resend-form')).toBeNull();
  });

  it('OLUMLU: başarılı gönderimde uyarı yoktur, pencere açılmaz ve kullanılan adres gösterilir', async () => {
    mocked.createClientInfoRequest.mockResolvedValue({ id: 'ir-1', emailTo: 'birincil@test.invalid' });
    render(<AddressResearchWidget {...props} />);
    fireEvent.click(await screen.findByTitle('Müvekkile adres sor'));
    await waitFor(() => expect(mocked.createClientInfoRequest).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('quick-email-message')).toBeNull();
    expect(screen.queryByTestId('resend-form')).toBeNull();
    expect((await screen.findByTestId('quick-email-sent')).textContent).toBe('Bilgi talebi e-postası gönderildi: birincil@test.invalid');
  });

  // §3.5: elle (hızlı) yol alıcıyı kendisi seçmez; sunucunun kanonik çözümleyicisi seçer.
  it('kanonik alıcı: hızlı gönderim `emailTo` GÖNDERMEZ (ekrandaki müvekkil e-postası olsa da)', async () => {
    mocked.createClientInfoRequest.mockResolvedValue({ id: 'ir-1', emailTo: 'birincil@test.invalid' });
    render(<AddressResearchWidget {...props} />);
    fireEvent.click(await screen.findByTitle('Müvekkile adres sor'));
    await waitFor(() => expect(mocked.createClientInfoRequest).toHaveBeenCalledTimes(1));
    expect(mocked.createClientInfoRequest).toHaveBeenCalledWith({ caseId: 'case-1', clientId: 'client-1', debtorId: 'dbt-1' });
  });

  it('ekranda müvekkil e-postası yoksa da gönderim denenir (e-posta yalnız iletişim satırında olabilir)', async () => {
    mocked.createClientInfoRequest.mockResolvedValue({ id: 'ir-1', emailTo: 'satir@test.invalid' });
    render(<AddressResearchWidget {...props} clientEmail={undefined} />);
    fireEvent.click(await screen.findByTitle('Müvekkile adres sor'));
    await waitFor(() => expect(mocked.createClientInfoRequest).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('resend-form')).toBeNull();
  });
});
