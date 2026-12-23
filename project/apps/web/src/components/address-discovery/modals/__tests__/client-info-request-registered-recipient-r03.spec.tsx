/**
 * FINAL-R03 F08 K3 (B) — BİLGİ TALEBİ PENCERESİ: YALNIZ KAYITLI ADRES.
 *
 * Sunucu müvekkil kartında kayıtlı olmayan alıcıyı reddeder. Pencere bu yüzden "istediğiniz adresi yazın" demez; kuralı ve
 * ne yapılacağını (önce adresi müvekkil kartına ekleyin) alıcı alanının altında her durumda söyler. Kararı sunucu verir:
 * pencere yazılan adresi kendisi elemez, ret nedenini gösterir ve düzeltilip yeniden gönderilebilir.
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
  return { ...actual, addressDiscoveryApi: { ...actual.addressDiscoveryApi, getClientInfoRequestDefaultRecipient: vi.fn() } };
});

const send = vi.mocked(api.createClientInfoRequest);
const readDefault = vi.mocked(addressDiscoveryApi.getClientInfoRequestDefaultRecipient);
const REGISTERED = 'kayitli@example.test';
const REJECTED_TEXT =
  'Bu e-posta adresi müvekkil kartında kayıtlı değil; bilgi talebi gönderilmedi. Önce adresi müvekkil kartına ekleyin ya da kayıtlı bir adres yazın.';

const recipient = () => screen.getByTestId('client-info-request-recipient') as HTMLInputElement;
const note = () => screen.getByTestId('client-info-request-recipient-note');
const rule = () => screen.getByTestId('client-info-request-recipient-rule');
const sendButton = () => screen.getByRole('button', { name: /Gönder/i }) as HTMLButtonElement;

function mount() {
  const onSuccess = vi.fn(), onClose = vi.fn();
  render(
    <ClientInfoRequestModal open onClose={onClose} caseId="case-1" clientId="client /1" debtorId="debtor-1" debtorName="Sentetik Borçlu" onSuccess={onSuccess} />,
  );
  return { onSuccess, onClose };
}

beforeEach(() => {
  send.mockReset();
  readDefault.mockReset();
});
afterEach(() => cleanup());

describe('F08 K3 — bilgi talebi penceresi yalnız kayıtlı adrese gönderildiğini söyler', () => {
  it('kural ve çözüm her durumda görünür: alan değişince de kalır; bağlantı müvekkil kartını ayrı sekmede açar', async () => {
    readDefault.mockResolvedValue({ emailTo: REGISTERED });
    mount();
    await waitFor(() => expect(recipient().value).toBe(REGISTERED));
    expect(rule().textContent).toBe(
      'Yalnız müvekkil kartında kayıtlı e-posta adresine gönderilir. Başka bir adres için önce adresi müvekkil kartına ekleyin.',
    );
    const link = screen.getByRole('link', { name: 'müvekkil kartına ekleyin' });
    expect([link.getAttribute('href'), link.getAttribute('target')]).toEqual(['/settings/clients?edit=client%20%2F1', '_blank']);
    // Eski metin serbest adres vaat ediyordu.
    expect(note().textContent).not.toContain('değiştirebilirsiniz');

    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    expect(rule().textContent).toContain('Yalnız müvekkil kartında kayıtlı');
  });

  it('kayıtlı adres yoksa "alıcı adresini yazın" DENMEZ; adres eklenmeden gönderilemeyeceği söylenir', async () => {
    readDefault.mockResolvedValue({ emailTo: null });
    mount();
    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('none'));
    expect(note().textContent).toBe('Müvekkil kartında kayıtlı e-posta adresi yok; adres eklenmeden bilgi talebi gönderilemez.');
    expect(rule()).toBeTruthy();
  });

  it('varsayılan alıcı okunamazsa yalnız KAYITLI adresin yazılabileceği söylenir', async () => {
    readDefault.mockRejectedValue(new Error('ağ kesintisi'));
    mount();
    await waitFor(() => expect(note().getAttribute('data-recipient-state')).toBe('error'));
    expect(note().textContent).toContain('Müvekkil kartında kayıtlı adresi yazarak gönderebilirsiniz.');
  });

  it('sunucu kayıtlı olmayan adresi reddederse neden ve çözüm gösterilir; pencere açık kalır, düzeltilen adres yeniden gönderilir', async () => {
    readDefault.mockResolvedValue({ emailTo: REGISTERED });
    send.mockRejectedValueOnce(Object.assign(new Error('taşıma ham metni'), {
      status: 400, body: { message: REJECTED_TEXT, reasonCode: 'CLIENT_INFO_REQUEST_RECIPIENT_NOT_REGISTERED' },
    }));
    send.mockResolvedValueOnce({ id: 'ir-1' } as never);
    const { onSuccess, onClose } = mount();
    await waitFor(() => expect(recipient().value).toBe(REGISTERED));

    fireEvent.change(recipient(), { target: { value: 'elle@example.test' } });
    fireEvent.click(sendButton());
    const alert = await screen.findByRole('alert');
    expect([alert.getAttribute('data-failure-kind'), alert.textContent]).toEqual(['other', REJECTED_TEXT]);
    expect([onSuccess.mock.calls.length, onClose.mock.calls.length, sendButton().disabled]).toEqual([0, 0, false]);

    fireEvent.change(recipient(), { target: { value: REGISTERED } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(send.mock.calls.map(([body]) => body.emailTo)).toEqual(['elle@example.test', REGISTERED]);
  });

  // Z-23: okuma sırasında var olan adres gönderimden önce karttan silinirse sunucu "alıcı yok" der.
  it('gönderim anında kayıtlı adres kalmamışsa adres yazması değil, karta adres eklemesi istenir', async () => {
    readDefault.mockResolvedValue({ emailTo: REGISTERED });
    send.mockRejectedValueOnce(Object.assign(new Error('taşıma ham metni'), { status: 400, body: { reasonCode: 'CLIENT_INFO_REQUEST_NO_RECIPIENT' } }));
    mount();
    await waitFor(() => expect(recipient().value).toBe(REGISTERED));
    fireEvent.click(sendButton());
    expect((await screen.findByRole('alert')).textContent)
      .toBe('Müvekkil kartında kayıtlı e-posta adresi yok; hiçbir e-posta gönderilmedi. Önce müvekkil kartına e-posta adresi ekleyin.');
  });
});
