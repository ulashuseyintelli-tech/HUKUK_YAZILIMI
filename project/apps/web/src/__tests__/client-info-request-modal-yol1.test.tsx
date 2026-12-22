/**
 * YOL1 ARAYUZ SECENEGI (owner GO 2026-09-06, Faz 2) — "Guvenli form baglantisi ekle".
 *
 * Backend yetenegi #2521 ile geldi ama arayuzde SECENEK YOKTU: kullanici akisi Yol1'i
 * kullanamiyordu. Bu suite secenegin sozlesmesini kilitler:
 *   - VARSAYILAN KAPALI; kapali iken istek govdesinde `attachIntakeLink` alani HIC YOK
 *     (mevcut davranis bit-bit ayni kalir).
 *   - Isaretlendiginde yalniz `attachIntakeLink: true` eklenir; arayuz kapsam/sure/kullanim
 *     ONERMEZ — o sozlesme backend'dedir.
 *   - Kullaniciya tek kullanim, 7 gun ve "inceleme kuyruguna duser, otomatik islenmez"
 *     bilgisi gosterilir (inceleme ≠ terfi ayrimi korunur).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientInfoRequestModal } from '@/components/address-discovery/modals/ClientInfoRequestModal';
import { api } from '@/lib/api';
import { addressDiscoveryApi } from '@/lib/api/address-discovery';

// F08 R03 (§3.5): pencere varsayilan aliciyi sunucudan okur; bu suite'te okuma, muvekkilin
// kayitli adresini dondurur ve gonderim adimlari okuma bittikten sonra baslar.
vi.mock('@/lib/api/address-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/address-discovery')>();
  return {
    ...actual,
    addressDiscoveryApi: {
      ...actual.addressDiscoveryApi,
      getClientInfoRequestDefaultRecipient: vi.fn(async () => ({ emailTo: 'muvekkil@test.invalid' })),
    },
  };
});
const recipientLoaded = () =>
  waitFor(() => expect((screen.getByTestId('client-info-request-recipient') as HTMLInputElement).value).toBe('muvekkil@test.invalid'));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: { createClientInfoRequest: vi.fn() },
  };
});

const apiMock = api as unknown as { createClientInfoRequest: ReturnType<typeof vi.fn> };

async function renderModal() {
  const onSuccess = vi.fn();
  const onClose = vi.fn();
  render(
    <ClientInfoRequestModal
      open
      onClose={onClose}
      caseId="case-1"
      clientId="client-1"
      clientEmail="muvekkil@test.invalid"
      debtorId="debtor-1"
      debtorName="Borclu Probe"
      onSuccess={onSuccess}
    />,
  );
  await recipientLoaded();
  return { onSuccess, onClose };
}

describe('YOL1 — guvenli form baglantisi secenegi', () => {
  beforeEach(() => {
    apiMock.createClientInfoRequest.mockReset();
    apiMock.createClientInfoRequest.mockResolvedValue({ id: 'ir-1' });
  });

  it('secenek VARSAYILAN OLARAK KAPALIDIR', async () => {
    await renderModal();
    const box = screen.getByTestId('attach-intake-link') as HTMLInputElement;
    expect(box.checked).toBe(false);
  });

  it('KAPALI iken govdede `attachIntakeLink` alani HIC GONDERILMEZ', async () => {
    await renderModal();
    fireEvent.click(screen.getByRole('button', { name: /Gönder/i }));

    await waitFor(() => expect(apiMock.createClientInfoRequest).toHaveBeenCalledTimes(1));
    const payload = apiMock.createClientInfoRequest.mock.calls[0][0];
    expect('attachIntakeLink' in payload).toBe(false);
    expect(payload.caseId).toBe('case-1');
    expect(payload.clientId).toBe('client-1');
    expect(payload.emailTo).toBe('muvekkil@test.invalid');
  });

  it('ISARETLENINCE yalniz `attachIntakeLink: true` eklenir (kapsam/sure arayuzden GELMEZ)', async () => {
    await renderModal();
    fireEvent.click(screen.getByTestId('attach-intake-link'));
    fireEvent.click(screen.getByRole('button', { name: /Gönder/i }));

    await waitFor(() => expect(apiMock.createClientInfoRequest).toHaveBeenCalledTimes(1));
    const payload = apiMock.createClientInfoRequest.mock.calls[0][0];
    expect(payload.attachIntakeLink).toBe(true);
    expect(payload.intakeScope).toBeUndefined();
    expect(payload.intakeExpiresAt).toBeUndefined();
    expect(payload.intakeMaxUses).toBeUndefined();
    // Kullanicinin yazdigi mesaj KORUNUR (baglanti eklemesini backend yapar).
    expect(typeof payload.emailBody).toBe('string');
    expect(payload.emailBody.length).toBeGreaterThan(0);
  });

  it('kullaniciya tek kullanim, 7 gun ve INCELEME KUYRUGU bilgisi gosterilir', async () => {
    await renderModal();
    expect(screen.getByText(/Güvenli form bağlantısı ekle/)).toBeTruthy();
    expect(screen.getByText(/tek kullanımlıktır/)).toBeTruthy();
    expect(screen.getByText(/7 gün/)).toBeTruthy();
    expect(screen.getByText(/otomatik işlenmez/)).toBeTruthy();
  });

  // F08 R03 PR-2: hata artik tarayici uyari penceresiyle degil, pencere icinde satir ici gosterilir.
  it('secenek isaretli olsa da gonderim hatasi kullaniciya bildirilir (sessiz basari YOK)', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    apiMock.createClientInfoRequest.mockRejectedValue(new Error('Gonderim basarisiz'));
    const { onSuccess, onClose } = await renderModal();

    fireEvent.click(screen.getByTestId('attach-intake-link'));
    fireEvent.click(screen.getByRole('button', { name: /Gönder/i }));

    // Neden kodu ve durum kodu tasimayan hata: sonuc BILINMIYOR sayilir; tasima katmaninin ham
    // metni gosterilmez (bkz. asagidaki "sonucu bilinmeyen hata" testleri).
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Sunucudan sonuç alınamadı');
    expect(alert.textContent).not.toContain('Gonderim basarisiz');
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });
});

describe('F08 R03 PR-2 — gonderim sonucu: uc neden kodu, uc ayri metin', () => {
  beforeEach(() => {
    apiMock.createClientInfoRequest.mockReset();
  });

  const reject = (body: Record<string, unknown>) =>
    apiMock.createClientInfoRequest.mockRejectedValue(Object.assign(new Error('sunucu ham metni'), { body }));
  const submit = () => fireEvent.click(screen.getByRole('button', { name: /Gönder/i }));

  it('kesin basarisiz: "gonderilemedi" denir, form yeniden gonderilebilir kalir', async () => {
    reject({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED' });
    const { onSuccess } = await renderModal();
    submit();

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-failure-kind')).toBe('failed');
    expect(alert.textContent).toContain('E-posta gönderilemedi; talep kaydı oluşturulmadı.');
    expect(alert.textContent).not.toContain('sunucu ham metni');
    expect((screen.getByRole('button', { name: /Gönder/i }) as HTMLButtonElement).disabled).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();

    // Kullanici acikca yeniden gonderir: ikinci istek gider.
    apiMock.createClientInfoRequest.mockResolvedValue({ id: 'ir-2' });
    submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(apiMock.createClientInfoRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE', 'indeterminate', 'Gönderim sonucu doğrulanamadı; e-posta alıcıya ulaşmış olabilir.'],
    ['CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', 'sent_not_recorded', 'E-posta gönderildi ancak talep kaydı oluşturulamadı. Yeniden göndermeyin;'],
  ])('%s: ayri metin; ayni pencereden yeniden gonderim KAPANIR', async (reasonCode, kind, text) => {
    reject({ reasonCode });
    const { onSuccess, onClose } = await renderModal();
    submit();

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-failure-kind')).toBe(kind);
    expect(alert.textContent).toContain(text);
    expect(alert.textContent).toContain('alıcıyla teyit edin');
    expect(alert.textContent).not.toContain('gönderilemedi');
    const send = screen.getByRole('button', { name: /Gönder/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    // Form dogrudan gonderilse de ikinci istek GITMEZ.
    fireEvent.submit(send.closest('form') as HTMLFormElement);
    await Promise.resolve();
    expect(apiMock.createClientInfoRequest).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Kapat' })).toBeTruthy();
  });

  it.each([
    [true, 'form bağlantısı iptal edildi'],
    [false, 'form bağlantısı iptal edilemedi'],
  ])('form baglantisinin akibeti kullaniciya soylenir (iptal=%s)', async (intakeLinkRevoked, text) => {
    reject({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE', intakeLinkRevoked });
    await renderModal();
    submit();
    expect((await screen.findByRole('alert')).textContent).toContain(text);
  });

  it('baglanti uretilmediyse baglanti cumlesi YOKTUR', async () => {
    reject({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED' });
    await renderModal();
    submit();
    expect((await screen.findByRole('alert')).textContent).not.toContain('form bağlantısı');
  });
});

describe('F08 R03 PR-2 — sonucu bilinmeyen hata, kilit ve yeniden acilis', () => {
  beforeEach(() => {
    apiMock.createClientInfoRequest.mockReset();
  });
  const submit = () => fireEvent.click(screen.getByRole('button', { name: /Gönder/i }));
  const sendButton = () => screen.getByRole('button', { name: /Gönder/i }) as HTMLButtonElement;
  const failWith = (extra: Record<string, unknown>) =>
    apiMock.createClientInfoRequest.mockRejectedValue(Object.assign(new Error('tasima ham metni http://ic-adres.invalid'), extra));

  it.each([
    ['ag kesintisi (durum kodu yok)', {}],
    ['neden kodu tasimayan 502', { status: 502, body: { message: 'Bad Gateway' } }],
    ['neden kodu tasimayan 500', { status: 500 }],
  ])('%s: e-posta gitmis olabilir → kilit; ham metin gosterilmez', async (_label, extra) => {
    failWith(extra);
    await renderModal();
    submit();
    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-failure-kind')).toBe('indeterminate');
    expect(alert.textContent).toContain('gönderilip gönderilmediği bilinmiyor');
    expect(alert.textContent).not.toContain('ham metni');
    expect(alert.textContent).not.toContain('Bad Gateway');
    expect(sendButton().disabled).toBe(true);
  });

  it('sunucunun acik reddi (4xx): sunucunun kendi aciklamasi gosterilir, kilit YOK', async () => {
    failWith({ status: 400, body: { message: 'Müvekkil bu dosyaya bağlı değil' } });
    await renderModal();
    submit();
    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-failure-kind')).toBe('other');
    expect(alert.textContent).toBe('Müvekkil bu dosyaya bağlı değil');
    expect(sendButton().disabled).toBe(false);
  });

  it('dogrulama katmaninin dizi / yabanci dil metni gosterilmez (4xx, message dizi)', async () => {
    failWith({ status: 400, body: { message: ['emailTo must be an email'] } });
    await renderModal();
    submit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Talep kabul edilmedi; hiçbir e-posta gönderilmedi.');
    expect(alert.textContent).not.toContain('must be');
    expect(alert.textContent).not.toContain('ham metni');
  });

  it('saglayici yapilandirilmamis: "adresi duzeltin" DENMEZ', async () => {
    failWith({ status: 503, body: { reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', emailProviderUnavailable: true } });
    await renderModal();
    submit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('bu ortamda yapılandırılmamış');
    expect(alert.textContent).not.toContain('Alıcı adresini kontrol');
  });

  it('belirsiz sonuc: kilit YALNIZ bilincli "teyit ettim" adimiyla acilir', async () => {
    failWith({ status: 503, body: { reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE' } });
    const { onSuccess } = await renderModal();
    submit();
    await screen.findByRole('alert');
    expect(sendButton().disabled).toBe(true);

    fireEvent.click(screen.getByTestId('client-info-request-unlock'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(sendButton().disabled).toBe(false);

    apiMock.createClientInfoRequest.mockResolvedValue({ id: 'ir-3' });
    submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(apiMock.createClientInfoRequest).toHaveBeenCalledTimes(2);
  });

  it('"gonderildi ama kaydedilemedi": kilit acma adimi SUNULMAZ', async () => {
    failWith({ status: 500, body: { reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED' } });
    await renderModal();
    submit();
    await screen.findByRole('alert');
    expect(screen.queryByTestId('client-info-request-unlock')).toBeNull();
    expect(sendButton().disabled).toBe(true);
  });

  async function reopenable() {
    const node = (open: boolean) => (
      <ClientInfoRequestModal open={open} onClose={() => undefined} caseId="case-1" clientId="client-1" clientEmail="muvekkil@test.invalid" />
    );
    const view = render(node(true));
    await recipientLoaded();
    return { reopen: () => { view.rerender(node(false)); view.rerender(node(true)); } };
  }

  it('kapat / yeniden ac: KESIN hata metni yeni girisimin basinda durmaz', async () => {
    failWith({ status: 503, body: { reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED' } });
    const { reopen } = await reopenable();
    submit();
    await screen.findByRole('alert');
    reopen();
    expect(screen.queryByRole('alert')).toBeNull();
    // Yeniden açılışta varsayılan alıcı yeniden okunur; okuma bitince gönderim açıktır (hata kilidi yok).
    await waitFor(() => expect(sendButton().disabled).toBe(false));
  });

  it('kapat / yeniden ac: kilitleyen sonuc SILINMEZ (pencereyi kapatip acmak kilidi asmaz)', async () => {
    failWith({ status: 503, body: { reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE' } });
    const { reopen } = await reopenable();
    submit();
    await screen.findByRole('alert');
    reopen();
    expect(screen.getByRole('alert').getAttribute('data-failure-kind')).toBe('indeterminate');
    expect(sendButton().disabled).toBe(true);
  });

  it('bos mesaj gonderilmez (onizlenen = gonderilen): istek GITMEZ, kullaniciya soylenir', async () => {
    await renderModal();
    fireEvent.change(screen.getByTestId('client-info-request-body'), { target: { value: '   ' } });
    submit();
    expect((await screen.findByRole('alert')).textContent).toContain('Mesaj boş olamaz');
    expect(apiMock.createClientInfoRequest).not.toHaveBeenCalled();
  });
});
