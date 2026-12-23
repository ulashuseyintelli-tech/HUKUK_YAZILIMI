import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientInfoRequestsTab } from '@/components/client/client-info-requests-tab';
import { api } from '@/lib/api';

/**
 * FINAL-R03 — müvekkil ekranındaki "Bilgi Talepleri" sekmesi (bütün veri sentetiktir).
 *  - F08 K4 + EK-1: sunucu içeriği okuyucuya göre daraltır (maskeli adres; metin ve yanıt notu null). Satır yine görünür.
 *  - F08 K3: hatırlatma, talebin alıcısı kartta kayıtlı değilse reddedilir; ekran nedeni ve ne yapılacağını söyler.
 */
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'user-1', tenantId: 'tenant-1', role: 'USER' } }) }));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: { getClientInfoRequestsForCase: vi.fn(), sendClientInfoRequestReminder: vi.fn() } };
});

const apiMock = api as unknown as {
  getClientInfoRequestsForCase: ReturnType<typeof vi.fn>;
  sendClientInfoRequestReminder: ReturnType<typeof vi.fn>;
};
const CASE = { id: 'case-1', fileNumber: '2026/1', caseStatus: 'DERDEST' };
const infoRequest = (over: Record<string, unknown> = {}) => ({
  id: 'ir-1',
  caseId: 'case-1',
  clientId: 'client-1',
  emailTo: 'muvekkil@example.com',
  emailSubject: 'Adres bilgisi talebi',
  emailBody: 'Lütfen güncel adresinizi iletiniz.',
  status: 'SENT',
  sentAt: '2026-06-20T00:00:00.000Z',
  reminderCount: 0,
  ...over,
});

describe('ClientInfoRequestsTab — okuyucuya göre içerik ve kayıtlı alıcı kuralı (F08 K3, K4, EK-1)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('dar içerikli satır görünür: maskeli adres olduğu gibi gösterilir, gizli alanlar ekranı bozmaz', async () => {
    apiMock.getClientInfoRequestsForCase.mockResolvedValue([
      infoRequest({ emailTo: 'mu****@example.com', emailBody: null, responseNotes: null, status: 'RESPONDED', respondedAt: '2026-06-25T00:00:00.000Z' }),
    ]);
    render(<ClientInfoRequestsTab cases={[CASE]} />);

    expect(await screen.findByText('Yanıtlandı')).toBeTruthy();
    expect(screen.getByText('mu****@example.com')).toBeTruthy();
    expect(screen.getByText('Adres bilgisi talebi')).toBeTruthy();
  });

  it('alıcısı kartta kayıtlı olmayan talebin hatırlatması: neden ve çözüm yazılır, yeniden gönderilmez, başarı gösterilmez', async () => {
    apiMock.getClientInfoRequestsForCase.mockResolvedValue([
      infoRequest({ actions: { canSendReminder: true, canMarkResponded: true, canMarkNoResponse: true } }),
    ]);
    apiMock.sendClientInfoRequestReminder.mockRejectedValue(
      Object.assign(new Error('private provider details'), { body: { reasonCode: 'CLIENT_INFO_REQUEST_RECIPIENT_NOT_REGISTERED' } }),
    );
    render(<ClientInfoRequestsTab clientId="client-1" cases={[CASE]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Hatırlat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hatırlatmayı gönder' }));

    await screen.findByRole('alert');
    expect(
      screen.getByText(
        'Hatırlatma gönderilmedi: talebin alıcı adresi müvekkil kartında kayıtlı değil. Adresi müvekkil kartına ekleyin ya da kayıtlı adrese yeni talep gönderin.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('private provider details')).toBeNull();
    expect(screen.queryByText('Bilgi talebi işlemi tamamlandı.')).toBeNull();
    expect(apiMock.sendClientInfoRequestReminder).toHaveBeenCalledExactlyOnceWith('ir-1', { clientId: 'client-1', caseId: 'case-1' });
    expect(apiMock.getClientInfoRequestsForCase).toHaveBeenCalledTimes(1);
  });
});
