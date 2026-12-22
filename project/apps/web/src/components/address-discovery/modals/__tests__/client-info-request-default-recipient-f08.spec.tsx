/**
 * F08 R03 (§3.5 / §7.4) — BİLGİ TALEBİ PENCERESİ: VARSAYILAN ALICI.
 *
 * Pencere alıcı alanını dosya okumasındaki düz müvekkil e-postasından dolduruyordu. Sunucu ise
 * açık alıcı verilmediğinde kanonik çözümleyiciyi kullanır (birincil e-posta satırı → uygun
 * e-posta satırı → müvekkil e-postası). Birincil satır düz e-postadan farklıysa pencerenin
 * önerdiği adres otomatik yolun seçtiğinden farklıydı; e-posta yalnız iletişim satırındaysa
 * pencere boş açılıyor ve gönderemiyordu.
 *
 * Artık varsayılan alıcı sunucudan okunur; kullanıcı göndermeden önce adresi görür ve
 * değiştirebilir. Okuma başarısızsa pencere sessizce düz alana DÜŞMEZ.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientInfoRequestModal } from '../ClientInfoRequestModal';
import { api } from '@/lib/api';
import { addressDiscoveryApi } from '@/lib/api/address-discovery';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { createClientInfoRequest: vi.fn() } };
});

vi.mock('@/lib/api/address-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/address-discovery')>();
  return {
    ...actual,
    addressDiscoveryApi: { ...actual.addressDiscoveryApi, getClientInfoRequestDefaultRecipient: vi.fn() },
  };
});

const send = (api as unknown as { createClientInfoRequest: ReturnType<typeof vi.fn> }).createClientInfoRequest;
const readDefault = (addressDiscoveryApi as unknown as { getClientInfoRequestDefaultRecipient: ReturnType<typeof vi.fn> })
  .getClientInfoRequestDefaultRecipient;

const FLAT = 'duz@example.test';
const PRIMARY = 'birincil@example.test';

function mount(props: { clientEmail?: string; clientId?: string } = {}) {
  const onSuccess = vi.fn();
  render(
    <ClientInfoRequestModal
      open
      onClose={() => undefined}
      caseId="case-1"
      clientId={'clientId' in props ? props.clientId : 'client-1'}
      clientEmail={props.clientEmail}
      debtorId="debtor-1"
      debtorName="Sentetik Borçlu"
      onSuccess={onSuccess}
    />,
  );
  return { onSuccess };
}

const recipient = () => screen.getByTestId('client-info-request-recipient') as HTMLInputElement;
const sendButton = () => screen.getByRole('button', { name: /Gönder/i }) as HTMLButtonElement;
const note = () => screen.getByTestId('client-info-request-recipient-note');

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ id: 'ir-1' });
  readDefault.mockReset();
});

afterEach(() => cleanup());

describe('Bilgi talebi penceresi — varsayılan alıcı sunucunun seçeceği adrestir', () => {
  it('birincil iletişim satırı düz e-postadan FARKLI: pencere birincil satırı önerir ve onu gönderir', async () => {
    readDefault.mockResolvedValue({ emailTo: PRIMARY });
    const { onSuccess } = mount({ clientEmail: FLAT });

    await waitFor(() => expect(recipient().value).toBe(PRIMARY));
    expect(readDefault).toHaveBeenCalledWith('case-1', 'client-1');
    expect(note().getAttribute('data-recipient-state')).toBe('loaded');
    expect(screen.queryByText(FLAT)).toBeNull();

    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].emailTo).toBe(PRIMARY);
  });

  it('düz e-posta boş, e-posta yalnız iletişim satırında: pencere satırı önerir ve gönderebilir', async () => {
    readDefault.mockResolvedValue({ emailTo: 'satir@example.test' });
    const { onSuccess } = mount();

    await waitFor(() => expect(recipient().value).toBe('satir@example.test'));
    expect(sendButton().disabled).toBe(false);
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0].emailTo).toBe('satir@example.test');
  });

  it('kullanıcı alıcıyı değiştirirse ONUN yazdığı gider', async () => {
    readDefault.mockResolvedValue({ emailTo: PRIMARY });
    const { onSuccess } = mount({ clientEmail: FLAT });
    await waitFor(() => expect(recipient().value).toBe(PRIMARY));

    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    expect(screen.queryByTestId('client-info-request-recipient-note')).toBeNull();
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0].emailTo).toBe('elle@example.test');
  });

  it('okuma sürerken yazılan alıcı, okuma gelince DEĞİŞTİRİLMEZ', async () => {
    let resolve: (value: { emailTo: string | null }) => void = () => undefined;
    readDefault.mockReturnValue(new Promise((r) => { resolve = r; }));
    const { onSuccess } = mount({ clientEmail: FLAT });

    // Okuma bitmeden alan boştur (düz e-posta kendiliğinden yazılmaz) ve gönderim kapalıdır.
    expect(recipient().value).toBe('');
    expect(sendButton().disabled).toBe(true);
    expect(note().getAttribute('data-recipient-state')).toBe('loading');

    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    resolve({ emailTo: PRIMARY });
    // Alan kullanıcının adresini taşır: "varsayılan alıcı" notu gösterilmez.
    await waitFor(() => expect(screen.queryByTestId('client-info-request-recipient-note')).toBeNull());
    expect(recipient().value).toBe('elle@example.test');

    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0].emailTo).toBe('elle@example.test');
  });

  it('kayıtlı e-posta yok: alan boş kalır, kullanıcıya söylenir; yazılan adres gönderilir', async () => {
    readDefault.mockResolvedValue({ emailTo: null });
    const { onSuccess } = mount();

    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('none'));
    expect(recipient().value).toBe('');
    expect(note().textContent).toContain('kayıtlı e-posta adresi yok');

    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0].emailTo).toBe('elle@example.test');
  });
});

describe('Bilgi talebi penceresi — varsayılan alıcı okunamazsa', () => {
  it.each([403, 404, 409])('sunucu reddi (%s): "yazarak gönderebilirsiniz" DENMEZ, düz e-posta önerilmez', async (status) => {
    readDefault.mockRejectedValue(Object.assign(new Error('sunucu ham metni'), { status }));
    mount({ clientEmail: FLAT });

    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('denied'));
    expect(note().textContent).toContain('bilgi talebi gönderilemiyor');
    expect(note().textContent).not.toContain('gönderebilirsiniz');
    expect(note().textContent).not.toContain(FLAT);
    expect(note().textContent).not.toContain('sunucu ham metni');
    expect(screen.queryByTestId('client-info-request-use-stored-email')).toBeNull();
    expect(recipient().value).toBe('');
  });

  it('okuma sürerken adres yazılınca "okunuyor" notu hemen kalkar (takılı kalmaz)', async () => {
    readDefault.mockReturnValue(new Promise(() => undefined));
    mount({ clientEmail: FLAT });
    expect(note().getAttribute('data-recipient-state')).toBe('loading');
    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    expect(screen.queryByTestId('client-info-request-recipient-note')).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });

  it('hata GÖRÜNÜR; alan sessizce düz e-postayla dolmaz; düz e-posta yalnız açık öneridir', async () => {
    readDefault.mockRejectedValue(Object.assign(new Error('sunucu ham metni'), { status: 500 }));
    const { onSuccess } = mount({ clientEmail: FLAT });

    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('error'));
    expect(note().textContent).toContain('Varsayılan alıcı okunamadı');
    expect(note().textContent).not.toContain('sunucu ham metni');
    expect(recipient().value).toBe('');

    // Öneri etiketlidir ve kullanıcı açıkça seçmeden alana yazılmaz.
    expect(note().textContent).toContain(`Müvekkil kaydındaki e-posta: ${FLAT}`);
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('client-info-request-use-stored-email'));
    expect(recipient().value).toBe(FLAT);

    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0].emailTo).toBe(FLAT);
  });

  it('düz e-posta da yoksa öneri sunulmaz; kullanıcı alıcıyı yazarak gönderebilir', async () => {
    readDefault.mockRejectedValue(new Error('ağ kesintisi'));
    const { onSuccess } = mount();

    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('error'));
    expect(screen.queryByTestId('client-info-request-use-stored-email')).toBeNull();

    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0][0].emailTo).toBe('elle@example.test');
  });

  it('maske kalıbı taşıyan düz e-posta öneri olarak sunulmaz', async () => {
    readDefault.mockRejectedValue(new Error('ağ kesintisi'));
    mount({ clientEmail: 'd***@example.test' });

    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('error'));
    expect(screen.queryByTestId('client-info-request-use-stored-email')).toBeNull();
    expect(recipient().value).toBe('');
  });
});

describe('Bilgi talebi penceresi — okuma yalnız gerektiğinde yapılır', () => {
  it('müvekkil yoksa okuma yapılmaz (mevcut "Müvekkil Bilgisi Eksik" uyarısı)', () => {
    mount({ clientId: undefined });
    expect(readDefault).not.toHaveBeenCalled();
    expect(screen.getByText('Müvekkil Bilgisi Eksik')).toBeTruthy();
  });

  it('kapalı pencere okuma yapmaz', () => {
    render(<ClientInfoRequestModal open={false} onClose={() => undefined} caseId="case-1" clientId="client-1" clientEmail={FLAT} />);
    expect(readDefault).not.toHaveBeenCalled();
  });
  describe('yeniden açılış ve bağlam değişimi (pencere sökülmez)', () => {
    const node = (open: boolean, clientId = 'client-1') => (
      <ClientInfoRequestModal open={open} onClose={() => undefined} caseId="case-1" clientId={clientId}
        clientEmail={FLAT} debtorId="debtor-1" debtorName="Sentetik Borçlu" />
    );

    it('her açılışta varsayılan yeniden okunur; önceki girişimde yazılan tek seferlik adres taşınmaz', async () => {
      readDefault.mockResolvedValue({ emailTo: PRIMARY });
      const view = render(node(true));
      await waitFor(() => expect(recipient().value).toBe(PRIMARY));
      fireEvent.change(recipient(), { target: { value: 'gecici@example.test' } });
      view.rerender(node(false));
      view.rerender(node(true));
      await waitFor(() => expect(recipient().value).toBe(PRIMARY));
      expect(readDefault).toHaveBeenCalledTimes(2);
      expect(note().getAttribute('data-recipient-state')).toBe('loaded');
    });

    it('yeniden açılışta taze okuma bitmeden gönderim kapalıdır ve alan boştur', async () => {
      readDefault.mockResolvedValueOnce({ emailTo: PRIMARY });
      const view = render(node(true));
      await waitFor(() => expect(recipient().value).toBe(PRIMARY));
      let release: (value: { emailTo: string }) => void = () => undefined;
      readDefault.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      view.rerender(node(false));
      view.rerender(node(true));
      expect(recipient().value).toBe('');
      expect(sendButton().disabled).toBe(true);
      release({ emailTo: 'yeni@example.test' });
      await waitFor(() => expect(recipient().value).toBe('yeni@example.test'));
      expect(sendButton().disabled).toBe(false);
    });

    it('önceki açılışın ret notu bayat kalmaz: yeniden açılışta okuma tekrarlanır', async () => {
      readDefault.mockRejectedValueOnce({ status: 403 });
      const view = render(node(true));
      await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('denied'));
      fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
      readDefault.mockResolvedValueOnce({ emailTo: PRIMARY });
      view.rerender(node(false));
      view.rerender(node(true));
      await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('loaded'));
      expect(recipient().value).toBe(PRIMARY);
    });

    it('kapanmış pencereye geç gelen eski yanıt yazılmaz', async () => {
      let release: (value: { emailTo: string }) => void = () => undefined;
      readDefault.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      const view = render(node(true));
      view.rerender(node(false));
      readDefault.mockResolvedValueOnce({ emailTo: PRIMARY });
      view.rerender(node(true));
      await waitFor(() => expect(recipient().value).toBe(PRIMARY));
      release({ emailTo: 'bayat@example.test' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(recipient().value).toBe(PRIMARY);
    });

    it('müvekkil değişince önceki müvekkilin adresi ve elle yazılan değer taşınmaz', async () => {
      readDefault.mockImplementation(async (_caseId: string, clientId: string) => ({
        emailTo: clientId === 'client-1' ? PRIMARY : 'ikinci@example.test',
      }));
      const view = render(node(true, 'client-1'));
      await waitFor(() => expect(recipient().value).toBe(PRIMARY));
      fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
      view.rerender(node(true, 'client-2'));
      await waitFor(() => expect(recipient().value).toBe('ikinci@example.test'));
      expect(readDefault).toHaveBeenLastCalledWith('case-1', 'client-2');
    });
  });
});
