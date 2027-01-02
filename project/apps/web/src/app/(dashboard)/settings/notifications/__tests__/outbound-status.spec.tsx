import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import NotificationsPage from '../page';
import { api } from '@/lib/api';

/**
 * K-EK-23 — "gönderim kapalı" ve "sistem e-postası ayarlı değil" durumları yöneticiye AÇIKÇA bildirilir; kapalıyken ekran
 * hiçbir kanalı "hazır" göstermez, gönderilmeyen iletinin nedeni kod olarak değil Türkçe görünür.
 */

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('next/link', () => ({ default: (p: { href: string; children: string }) => <a href={p.href}>{p.children}</a> }));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const OVERVIEW = {
  generatedAt: '2026-08-12T00:00:00.000Z',
  channels: {
    email: { configured: true, host: 'smtp.test', sender: 'test@x' },
    sms: { configured: true, provider: 'NETGSM', title: 'BURO' },
  },
  engines: {
    greeting: { status: 'ACTIVE', time: '09:00' },
    escalation: { status: 'ACTIVE', reminderDays: 3, founderDays: 6, channels: ['EMAIL'], last24hSent: 0, last24hFailed: 0 },
    poa: { status: 'PLANNED', reason: 'flag kapali' },
  },
  stats: {
    last24hSent: 0, last24hFailed: 1, last24hPending: 0, last24hEscalationSent: 0, last24hEscalationFailed: 0,
    activeEngines: 2, attentionEngines: 0, plannedEngines: 1,
  },
  recentDeliveries: [] as unknown[],
  failureGroups: [] as unknown[],
};

async function open(over: Record<string, unknown> = {}) {
  mocked.get.mockImplementation((url: string) => Promise.resolve({
    data: { data: String(url).startsWith('/clients') ? [{ id: 'c1', displayName: 'Sentetik Müvekkil', email: 'c@x.test', phone: '05001112233', contacts: [] }] : { ...OVERVIEW, ...over } },
  }));
  render(<NotificationsPage />);
  await screen.findByRole('option', { name: 'Sentetik Müvekkil' });
}

const armedButtons = () => {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'c1' } });
  fireEvent.click(screen.getByRole('checkbox'));
  return screen.getAllByRole('button', { name: /Gerçek test/ }) as HTMLButtonElement[];
};

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});
afterEach(cleanup);

describe('Bildirim Kontrol Merkezi — gönderim durumu', () => {
  it('F09 K18: bildirim geçmişi izni ekranına buradan gidilir', async () => {
    await open();
    expect(screen.getByRole('link', { name: 'Bildirim Geçmişi İzni' })).toHaveAttribute('href', '/settings/notifications/history-permissions');
  });

  it('sayılar mali izne göre daraltıldıysa açıklaması yazılır, tam izinli kişide yazılmaz (soru 61-A)', async () => {
    await open({ financeNotice: 'Sentetik daraltma açıklaması' });
    expect(screen.getByText('Sentetik daraltma açıklaması')).toBeTruthy();
    cleanup();
    await open({ financeNotice: null });
    expect(screen.queryByText('Sentetik daraltma açıklaması')).toBeNull();
  });

  it('gönderim kapalı: açık uyarı; hiçbir kanal "hazır" görünmez ve test gönderimi yapılamaz', async () => {
    await open({ outbound: { disabled: true, systemEmailConfigured: true } });

    expect(screen.getByRole('alert').textContent).toMatch(/Gönderim kapalı.*e-posta ve SMS.*hiçbir ileti gönderilmiyor/);
    expect(screen.queryByText('E-posta hazır')).toBeNull();
    expect(screen.queryByText('SMS hazır')).toBeNull();
    expect(screen.queryByText('Yapılandırıldı')).toBeNull();
    expect(screen.getAllByText('Gönderim kapalı', { exact: true }).length).toBeGreaterThanOrEqual(2);
    for (const button of armedButtons()) {
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it.each([[true, /Avukat onayı bekliyor — hiç gönderilmedi; gönderim şu an kapalı, açılınca onaylanabilir/], [false, /Avukat onayı bekliyor — hiç gönderilmedi(?!;)/]])('bekletilen aylık teslim avukat onayı beklediğini ve gönderimin şu anki durumunu yazar (kapalı=%s) (S34 (A) / Y-61)', async (disabled, text) => {
    await open({
      outbound: { disabled, systemEmailConfigured: true },
      monthlyDeliveries: [{ statementId: 's1', periodKey: '2026-11', state: 'NOT_STARTED', attempts: 0, canRecover: false, canReopen: false }],
    });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/sonraki aylık koşu/)).toBeNull();
  });

  it('sistem e-postası ayarlı değil: hangi e-postaların gidemeyeceği yazılır; büro kanalı etkilenmez', async () => {
    await open({ outbound: { disabled: false, systemEmailConfigured: false } });

    expect(screen.getByRole('alert').textContent).toMatch(/Sistem e-postası ayarlı değil.*davet.*parola sıfırlama.*bilgi talebi.*gönderilemez/);
    expect(screen.getByText('E-posta hazır')).toBeTruthy();
    for (const button of armedButtons()) expect(button.disabled).toBe(false);
  });

  it.each([
    ['her şey ayarlı', { outbound: { disabled: false, systemEmailConfigured: true } }],
    ['bilgi yok (eski sunucu)', {}],
  ])('%s: uyarı yok', async (_title, over) => {
    await open(over);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('E-posta hazır')).toBeTruthy();
  });

  it('gönderilmeme nedeni kod değil Türkçe metindir; sağlayıcının kendi iletisi olduğu gibi kalır', async () => {
    const row = (id: string, errorMessage: string) => ({ id, createdAt: OVERVIEW.generatedAt, channel: 'EMAIL', type: 'RAPOR', status: 'FAILED', subject: null, recipientName: id, errorMessage });
    const reasons: Array<[string, RegExp]> = [
      ['outbound-disabled', /^Gönderim kapalı/],
      ['smtp-temporarily-unavailable', /sunucusuna ulaşılamadı.*tekrar deneyin/],
      ['smtp-not-configured', /SMTP ayarları eksik/],
      ['sms-not-configured', /SMS sağlayıcısı ayarlı değil/],
      ['recipient-missing', /iletişim bilgisi.*yok/],
      ['client-inactive', /^Müvekkil pasif.*etkinleştirin\. Etkinleştirme şu anda uygulama ekranlarından yapılamıyor$/],
      ['pre-send-check-incomplete', /son denetim tamamlanamadı; ileti gönderilmedi, tekrar deneyin$/],
      ['statement-delivery-pre-send-denied', /gönderim anında değişmişti; ileti gönderilmedi$/],
      ['550 mailbox unavailable', /^550 mailbox unavailable$/],
    ];
    await open({
      recentDeliveries: reasons.map(([code], index) => row(`satir-${index}`, code)),
      failureGroups: reasons.map(([code]) => ({ reason: code, count: 1, channel: 'EMAIL', lastSeenAt: OVERVIEW.generatedAt })),
    });

    const groups = screen.getByRole('heading', { name: /Neden Gitmedi/ }).parentElement!;
    for (const [index, [code, text]] of reasons.entries()) {
      const delivery = screen.getByText(`satir-${index}`).closest('tr')!;
      expect(within(delivery).getByText(text)).toBeTruthy();
      expect(within(groups).getByText(text)).toBeTruthy();
      if (/^[a-z-]+$/.test(code)) expect(document.body.textContent).not.toContain(code);
    }
  });
});
