import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { api } from '@/lib/api';
import { HeldClientMessagesSection } from '../HeldClientMessagesSection';

/** Owner kararı 27.12.2026, soru 15 (A) — önizleme + açık onay olmadan ileti gitmez; yalnız sayfadaki müvekkile, tek tek. */
const message = (over: object = {}) => ({
  id: 'ileti-1', clientId: 'a', clientName: 'Müvekkil A', preparedAt: '2026-12-27T10:00:00.000Z', state: 'READY', recipient: 'b***@local.test',
  subject: 'Masraf Bilgilendirmesi', body: 'Sayın müvekkilimiz, … Saygılarımızla, Sentetik Büro', contentHash: 'h1', blockedReason: null, ...over,
});
let get: MockInstance;
let post: MockInstance;
let data: { canSend: boolean; blockedReason: string | null; messages: ReturnType<typeof message>[] };
let fail: unknown;
const posts = () => post.mock.calls.map(([path, body]) => ({ path, body }));

beforeEach(() => {
  data = { canSend: true, blockedReason: null, messages: [message()] };
  fail = null;
  get = vi.spyOn(api, 'get').mockImplementation(async () => ({ data: structuredClone(data) }) as never);
  post = vi.spyOn(api, 'post').mockImplementation(async () => {
    if (fail) throw fail;
    data.messages = [];
    return { data: { status: 'SENT', clientId: 'a' } } as never;
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><HeldClientMessagesSection caseId="case-1" clientId="a" /></QueryClientProvider>,
);
const open = async () => fireEvent.click(await screen.findByRole('button', { name: /^Önizle/ }));
const sendButton = () => screen.getByRole('button', { name: 'Bu müvekkile gönder' });

describe('Bekleyen müvekkil iletileri', () => {
  it('önizleme alıcıyı ve metni gösterir; onay kutusu işaretlenmeden gönderilemez; gönderilince sonuç yazar', async () => {
    show();
    await open();
    expect(screen.getByText('Müvekkil A (b***@local.test)')).toBeInTheDocument();
    expect(screen.getByText(message().body)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByRole('checkbox', { name: /yalnız Müvekkil A adlı müvekkile gönderilmesini onaylıyorum/ }));
    fireEvent.click(sendButton());
    expect(await screen.findByRole('status')).toHaveTextContent('İleti Müvekkil A adlı müvekkile gönderildi.');
    expect(posts()).toEqual([{ path: '/cases/case-1/held-client-messages/ileti-1/send', body: { confirmed: true, contentHash: 'h1' } }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Önizle/ })).toBeNull());
  });

  it('bekleyen ileti yoksa ya da yalnız öteki müvekkilinki varsa bölüm görünmez', async () => {
    data.messages = [message({ clientId: 'b', clientName: 'Müvekkil B' })];
    const { container } = show();
    await waitFor(() => expect(get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(screen.queryByText(/Müvekkil B/)).toBeNull();
  });

  it.each([
    ['kişi gönderemez', () => { data.canSend = false; data.blockedReason = 'Mali iletiyi yalnız dosyanın sorumlu avukatı gönderebilir.'; }, 'Mali iletiyi yalnız dosyanın sorumlu avukatı gönderebilir.'],
    ['ileti gönderilemez', () => { data.messages = [message({ state: 'UNCERTAIN', blockedReason: 'Önceki gönderimin sonucu belli değil.' })]; }, 'Önceki gönderimin sonucu belli değil.'],
  ])('%s: neden yazar, gönderme düğmesi ve onay kutusu yoktur', async (_name, arrange, reason) => {
    arrange();
    show();
    expect(await screen.findByText(reason)).toBeInTheDocument();
    await open();
    expect(screen.queryByRole('button', { name: 'Bu müvekkile gönder' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('önizlemeden sonra değişen ileti: sunucunun nedeni yazar, onay kutusu boşalır, yeni metin gelir', async () => {
    show();
    await open();
    fireEvent.click(screen.getByRole('checkbox'));
    data.messages = [message({ contentHash: 'h1', recipient: 'y***@local.test' })];
    fail = { status: 409, body: { code: 'HELD_MESSAGE_CHANGED', message: 'İleti gönderilmedi. Önizlemeden sonra alıcı adresi ya da metin değişti; yeniden önizleyip onaylayın.' } };
    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Önizlemeden sonra alıcı adresi ya da metin değişti');
    expect(await screen.findByText('Müvekkil A (y***@local.test)')).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(sendButton()).toBeDisabled();
  });

  it('Ü-5: dosyanın ekibinde olmayan kişi sunucunun yazdığı nedeni okur; ileti, önizleme ve gönderme düğmesi yoktur', async () => {
    const reason = 'Bekleyen müvekkil iletilerini yalnız dosyanın avukatı ve dosyayı görme izni olan dosya personeli görebilir. Sizde bu koşul sağlanmıyor ya da dosya kayıtlı değil.';
    get.mockRejectedValue({ status: 404, body: { code: 'HELD_MESSAGE_CASE_NOT_ASSIGNED', message: reason } });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('bağlantı koptuysa "gönderilmedi" denmez', async () => {
    show();
    await open();
    fireEvent.click(screen.getByRole('checkbox'));
    fail = new TypeError('Failed to fetch');
    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('ileti gönderilmiş olabilir');
  });
});
