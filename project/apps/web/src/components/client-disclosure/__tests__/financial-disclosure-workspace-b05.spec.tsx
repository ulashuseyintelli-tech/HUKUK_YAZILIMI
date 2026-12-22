import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DisclosureAuditPanel } from '@/components/client-disclosure/DisclosureAuditPanel';
import type {
  OfficeDisclosureActionCapabilities,
  OfficeDisclosureDetail,
} from '@/lib/api/client-financial-disclosure';

const getTimeline = vi.fn();
const retryPublication = vi.fn();

vi.mock('@/lib/api/client-financial-disclosure', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>();
  return {
    ...original,
    clientFinancialDisclosureApi: {
      getTimeline: (...args: unknown[]) => getTimeline(...args),
      retryPublication: (...args: unknown[]) => retryPublication(...args),
    },
  };
});

const noActions: OfficeDisclosureActionCapabilities = {
  canRequestOfficeApproval: false,
  canCompleteOfficeApproval: false,
  canRequestContentApproval: false,
  canCompleteContentApproval: false,
  canReconcileConsumedApproval: false,
  canPublish: false,
  canRetryPublication: false,
  canReverse: false,
  canSupersede: false,
};

const pendingDelivery: OfficeDisclosureDetail['delivery'] = {
  state: 'PENDING',
  sendRequestedAt: '2026-08-08T08:30:00.000Z',
  providerAcceptedAt: null,
  publishedAt: null,
};

function renderPanel({
  actions = noActions,
  delivery = pendingDelivery,
}: {
  actions?: OfficeDisclosureActionCapabilities;
  delivery?: OfficeDisclosureDetail['delivery'];
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <DisclosureAuditPanel
        clientId="client-scope"
        versionId="version-secret-id"
        delivery={delivery}
        actions={actions}
      />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

beforeEach(() => {
  vi.clearAllMocks();
  getTimeline.mockResolvedValue({
    surface: 'OFFICE_TIMELINE',
    versionId: 'version-secret-id',
    events: [
      {
        type: 'VERSION_CREATED',
        occurredAt: '2026-08-08T08:00:00.000Z',
        actor: 'OFFICE_USER',
      },
      {
        type: 'SEND_REQUESTED',
        occurredAt: '2026-08-08T08:30:00.000Z',
        actor: 'SYSTEM',
      },
    ],
  });
  retryPublication.mockResolvedValue({ status: 'PUBLISHED' });
});

describe('DisclosureAuditPanel X1-B05', () => {
  it('KI-230 distinguishes operator events, unrecorded legacy attribution and provider system facts', async () => {
    getTimeline.mockResolvedValue({
      surface: 'OFFICE_TIMELINE', versionId: 'version-secret-id',
      events: [
        { type: 'PUBLISHED', occurredAt: '2026-11-13T10:00:00Z', actor: 'OFFICE_USER' },
        { type: 'REVERSED', occurredAt: '2026-11-13T10:01:00Z', actor: 'SYSTEM' },
        { type: 'SUPERSEDED', occurredAt: '2026-11-13T10:02:00Z', actor: 'SYSTEM' },
        { type: 'PROVIDER_ACCEPTED', occurredAt: '2026-11-13T10:00:00Z', actor: 'SYSTEM' },
      ],
    });
    const view = renderPanel();
    expect(await screen.findByText('Bildirim yayımlandı')).toBeInTheDocument();
    expect(screen.getByText(/Büro kullanıcısı/)).toBeInTheDocument();
    expect(screen.getAllByText(/Kullanıcı atfı kaydedilmemiş/)).toHaveLength(2);
    expect(screen.getByText(/^Sistem ·/)).toBeInTheDocument();
    expect(view.container.textContent).not.toContain('version-secret-id');
    expect(view.container.textContent).not.toContain('userId');
  });

  it('CL-R10 uncertain evidence never presents a resend button, even with stale capability', async () => {
    renderPanel({ delivery: { ...pendingDelivery, state: 'RECONCILIATION_REQUIRED' }, actions: { ...noActions, canRetryPublication: true } });
    expect(await screen.findByText(/Gönderim sonucu belirsiz/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(retryPublication).not.toHaveBeenCalled();
  });

  it('CL-R10 accepted evidence offers publication completion explicitly without resend', async () => {
    renderPanel({ delivery: { ...pendingDelivery, state: 'PROVIDER_ACCEPTED', providerAcceptedAt: '2026-11-13T00:00:00Z' }, actions: { ...noActions, canRetryPublication: true } });
    fireEvent.click(await screen.findByRole('button', { name: 'Yeniden göndermeden yayınlamayı tamamla' }));
    await waitFor(() => expect(retryPublication).toHaveBeenCalledWith('version-secret-id'));
    expect(await screen.findByRole('status')).toHaveTextContent('Bildirim yayımlandı');
    expect(screen.queryByRole('button', { name: 'Kontrollü gönderim retry’ını başlat' })).not.toBeInTheDocument();
  });

  it('CL-R10 retry result SEND_FAILED does not produce a success notice', async () => {
    retryPublication.mockResolvedValue({ status: 'SEND_FAILED' });
    renderPanel({ delivery: { ...pendingDelivery, state: 'FAILED_RETRY_AVAILABLE' }, actions: { ...noActions, canRetryPublication: true } });
    fireEvent.click(await screen.findByRole('button', { name: 'Kontrollü gönderim retry’ını başlat' }));
    await waitFor(() => expect(screen.getAllByRole('alert').some(n => n.textContent?.includes('Bildirim yayımlanmadı'))).toBe(true));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('curated olayları kullanıcı etiketleriyle gösterir ve teknik kimliği render etmez', async () => {
    const view = renderPanel();

    expect(await screen.findByText('Bildirim sürümü oluşturuldu')).toBeInTheDocument();
    expect(screen.getByText('Gönderim işlemi başlatıldı')).toBeInTheDocument();
    expect(screen.getByText(/Büro kullanıcısı/)).toBeInTheDocument();
    expect(screen.getByText(/Sistem/)).toBeInTheDocument();
    expect(view.container.textContent).not.toContain('version-secret-id');
  });

  it('timeline yükleme hatasında backend ayrıntısını göstermeden generic mesaj verir', async () => {
    getTimeline.mockRejectedValue(new Error('actorId=secret providerMessageId=secret'));
    const view = renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Audit zaman çizelgesi yüklenemedi.',
    );
    expect(view.container.textContent).not.toContain('actorId');
    expect(view.container.textContent).not.toContain('providerMessageId');
  });

  it('SEND_FAILED durumunu anlamlı açıklar ancak capability yoksa retry aksiyonu sunmaz', async () => {
    renderPanel({
      delivery: { ...pendingDelivery, state: 'FAILED_RETRY_AVAILABLE' },
    });

    expect(await screen.findByText('Bildirim sürümü oluşturuldu')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('E-posta sağlayıcısının bildirimi kabul etmediği doğrulandı');
    expect(
      screen.queryByRole('button', { name: 'Kontrollü gönderim retry’ını başlat' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/tekrar gönder/i)).not.toBeInTheDocument();
    expect(retryPublication).not.toHaveBeenCalled();
  });

  it('kontrollü retry komutunu yalnız server capability true olduğunda ayrı aksiyonla çağırır', async () => {
    renderPanel({
      actions: { ...noActions, canRetryPublication: true },
      delivery: { ...pendingDelivery, state: 'FAILED_RETRY_AVAILABLE' },
    });
    const button = await screen.findByRole('button', {
      name: 'Kontrollü gönderim retry’ını başlat',
    });
    fireEvent.click(button);

    await waitFor(() => expect(retryPublication).toHaveBeenCalledWith('version-secret-id'));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Bildirim yayımlandı; sağlayıcı kabulü posta kutusuna teslim veya okunma kanıtı değildir.',
    );
    expect(screen.queryByText(/tekrar gönder/i)).not.toBeInTheDocument();
  });

  it('retry reddinde sağlayıcı hata gövdesini ekrana taşımaz', async () => {
    retryPublication.mockRejectedValue(new Error('raw SMTP failure providerMessageId=secret'));
    const view = renderPanel({
      actions: { ...noActions, canRetryPublication: true },
      delivery: { ...pendingDelivery, state: 'FAILED_RETRY_AVAILABLE' },
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Kontrollü gönderim retry’ını başlat' }),
    );

    await waitFor(() =>
      expect(screen.getAllByRole('alert').some((node) =>
        node.textContent?.includes('İşlem tamamlanamadı; güncel gönderim durumu kontrol edilmelidir.'),
      )).toBe(true),
    );
    expect(view.container.textContent).not.toContain('SMTP');
    expect(view.container.textContent).not.toContain('providerMessageId');
  });

  it('F09 R03 PR-2: retry hatası gönderim hakkında hüküm vermez ve denetim sorgularını yeniler', async () => {
    // Retry sırasında sağlayıcı kabul edip yayın kapısı düşebilir (409) ya da kabul kanıtlı sürümde hiç gönderim
    // denenmez; iki hâlde de "gönderim tamamlanamadı" yanlış olgu bildirir.
    retryPublication.mockRejectedValue({ status: 409, message: 'private' });
    const view = renderPanel({
      actions: { ...noActions, canRetryPublication: true },
      delivery: { ...pendingDelivery, state: 'FAILED_RETRY_AVAILABLE' },
    });
    const invalidate = vi.spyOn(view.queryClient, 'invalidateQueries');
    fireEvent.click(
      await screen.findByRole('button', { name: 'Kontrollü gönderim retry’ını başlat' }),
    );

    await waitFor(() =>
      expect(screen.getAllByRole('alert').some((node) =>
        node.textContent?.includes('İşlem tamamlanamadı; güncel gönderim durumu kontrol edilmelidir.'),
      )).toBe(true),
    );
    expect(view.container.textContent).not.toContain('gönderim işlemi tamamlanamadı');
    await waitFor(() => {
      for (const surface of ['office-list', 'office-detail', 'office-history', 'office-timeline']) {
        expect(invalidate.mock.calls.some(([filter]) =>
          Array.isArray(filter?.queryKey) && filter.queryKey[1] === surface)).toBe(true);
      }
    });
  });
});
