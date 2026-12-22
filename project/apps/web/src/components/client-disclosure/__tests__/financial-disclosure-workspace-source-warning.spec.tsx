import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  type OfficeDisclosureDetail,
  type OfficeDisclosureSummary,
} from '@/lib/api/client-financial-disclosure';
import { FinancialDisclosureWorkspace } from '@/components/client-disclosure/FinancialDisclosureWorkspace';

const list = vi.fn();
const getDetail = vi.fn();
const getHistory = vi.fn();
const listPreparationSources = vi.fn();
const getPreview = vi.fn();

vi.mock('@/lib/api/client-financial-disclosure', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>();
  return {
    ...original,
    clientFinancialDisclosureApi: {
      list: (...args: unknown[]) => list(...args),
      getDetail: (...args: unknown[]) => getDetail(...args),
      getHistory: (...args: unknown[]) => getHistory(...args),
      listPreparationSources: (...args: unknown[]) => listPreparationSources(...args),
      getPreview: (...args: unknown[]) => getPreview(...args),
    },
  };
});

const actions = {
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

const current: OfficeDisclosureSummary = {
  disclosureId: 'root-secret-id',
  versionId: 'version-secret-id-v2',
  version: 2,
  status: 'PUBLISHED',
  clientName: 'Ada Müvekkil',
  officeFileNumber: 'BÜRO-2026-0042',
  currency: 'TRY',
  totalCollected: '1250.00',
  clientNetAmount: '1000.00',
  updatedAt: '2026-08-08T10:00:00.000Z',
  publishedAt: '2026-08-08T09:00:00.000Z',
  isCurrentEffective: true,
  actions,
};

const detail: OfficeDisclosureDetail = {
  ...current,
  lines: [{ type: 'CLIENT_NET', amount: '1000.00' }],
  approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
  delivery: {
    state: 'PUBLISHED',
    sendRequestedAt: null,
    providerAcceptedAt: null,
    publishedAt: current.publishedAt,
  },
  supersedesVersionId: 'must-not-render-supersedes-id',
  supersededByVersionId: null,
  correctionReason: null,
  reversedAt: null,
  cancelledAt: null,
};

const previous: OfficeDisclosureSummary = {
  ...current,
  versionId: 'version-secret-id-v1',
  version: 1,
  status: 'SUPERSEDED',
  isCurrentEffective: false,
};

function renderWorkspace() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <FinancialDisclosureWorkspace clientId="client-scope" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  list.mockReset();
  getDetail.mockReset();
  getHistory.mockReset();
  listPreparationSources.mockReset();
  getPreview.mockReset();
  listPreparationSources.mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] });
  getPreview.mockResolvedValue({
    surface: 'OFFICE_PREVIEW',
    rendered: {
      contractVersion: 'ClientFinancialDisclosureRenderV1',
      subject: 'Renderer subject',
      text: 'Renderer text',
    },
  });
  list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [current] });
  getDetail.mockResolvedValue(detail);
  getHistory.mockResolvedValue({
    surface: 'OFFICE_HISTORY',
    disclosureId: current.disclosureId,
    currentEffectiveVersionId: current.versionId,
    items: [current, previous],
  });
});

/**
 * F09 R03 PR-1 (tercih 5) — kaynak uyarısı yalnız büro ekranında, sunucunun okuma anında türettiği
 * `sourceStatus` değerinden gösterilir. Ekran durumu kendi tahmin etmez; müvekkile bildirim ya da otomatik
 * geri alma vaat etmez. Bütün fikstürler sentetiktir.
 */
describe('FinancialDisclosureWorkspace — F09 PR-1 kaynak uyarısı', () => {
  const WARNING = 'financial-disclosure-source-changed';

  it('yayımlanmış sürümde kaynak değiştiyse yayın sonrası uyarısını gösterir; otomatik işlem vaat etmez', async () => {
    getDetail.mockResolvedValue({ ...detail, sourceStatus: 'CHANGED' });
    renderWorkspace();

    const warning = await screen.findByTestId(WARNING);
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).toContain('yayından sonra değişti');
    expect(warning.textContent).toContain('Müvekkile otomatik bilgilendirme yapılmadı');
    expect(warning.textContent).toContain('kendiliğinden geri alınmadı');
  });

  it('yayımlanmamış sürümde kaynak değiştiyse onay ve yayının reddedileceğini söyler', async () => {
    const draft: OfficeDisclosureDetail = {
      ...detail,
      status: 'OFFICE_APPROVAL_PENDING',
      publishedAt: null,
      isCurrentEffective: false,
      delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
      sourceStatus: 'CHANGED',
    };
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [{ ...current, status: draft.status, publishedAt: null, isCurrentEffective: false }] });
    getDetail.mockResolvedValue(draft);
    renderWorkspace();

    const warning = await screen.findByTestId(WARNING);
    expect(warning.textContent).toContain('onaylanamaz ve yayınlanamaz');
    expect(warning.textContent).not.toContain('yayından sonra');
  });

  it('sağlayıcı kabulünden sonra yayın tamamlanmadıysa gönderimi teslim ya da yayın gibi göstermez', async () => {
    const accepted: OfficeDisclosureDetail = {
      ...detail,
      status: 'SEND_PENDING',
      publishedAt: null,
      isCurrentEffective: false,
      delivery: {
        state: 'PROVIDER_ACCEPTED',
        sendRequestedAt: '2026-08-08T09:00:00.000Z',
        providerAcceptedAt: '2026-08-08T09:00:05.000Z',
        publishedAt: null,
      },
      sourceStatus: 'CHANGED',
    };
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [{ ...current, status: accepted.status, publishedAt: null, isCurrentEffective: false }] });
    getDetail.mockResolvedValue(accepted);
    renderWorkspace();

    const warning = await screen.findByTestId(WARNING);
    expect(warning.textContent).toContain('sağlayıcı tarafından kabul edildi');
    expect(warning.textContent).toContain('yayın tamamlanmadı');
    expect(warning.textContent).toContain('e-posta yeniden gönderilmez');
    expect(warning.textContent).not.toContain('teslim edildi');
  });

  it('yayımlanmış sürümün bekleyen düzeltme sürümü varsa geri almanın reddedilebileceğini söyler; kilitli işleme yönlendirmez', async () => {
    getDetail.mockResolvedValue({ ...detail, sourceStatus: 'CHANGED', supersededByVersionId: 'correction-version-secret-id' });
    renderWorkspace();

    const warning = await screen.findByTestId(WARNING);
    expect(warning.textContent).toContain('yayından sonra değişti');
    expect(warning.textContent).toContain('düzeltme sürümü');
    expect(warning.textContent).toContain('gönderimi beklemedeyken bu bildirim geri alınamaz');
    expect(warning.textContent).not.toContain('geri alma gerekip gerekmediğini değerlendirin');
    expect(warning.textContent).not.toContain('correction-version-secret-id');
  });

  it('gönderimi bekleyen düzeltme sürümünde önceki bildirimin güncel kaldığını ve geri alınamadığını söyler', async () => {
    const correction: OfficeDisclosureDetail = {
      ...detail,
      status: 'SEND_PENDING',
      publishedAt: null,
      isCurrentEffective: false,
      delivery: { state: 'PENDING', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
      sourceStatus: 'CHANGED',
    };
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [{ ...current, status: correction.status, publishedAt: null, isCurrentEffective: false }] });
    getDetail.mockResolvedValue(correction);
    renderWorkspace();

    const warning = await screen.findByTestId(WARNING);
    expect(warning.textContent).toContain('onaylanamaz ve yayınlanamaz');
    expect(warning.textContent).toContain('Önceki yayımlanmış bildirim müvekkil portalında güncel kalır');
    expect(warning.textContent).toContain('geri alınamaz');
    expect(warning.textContent).not.toContain('must-not-render-supersedes-id');
  });

  it('düzeltme olmayan ya da gönderimi beklemeyen sürümde önceki bildirim notu eklenmez', async () => {
    const draft: OfficeDisclosureDetail = {
      ...detail,
      status: 'CONTENT_APPROVED',
      publishedAt: null,
      isCurrentEffective: false,
      delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
      sourceStatus: 'CHANGED',
    };
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [{ ...current, status: draft.status, publishedAt: null, isCurrentEffective: false }] });
    getDetail.mockResolvedValue(draft);
    renderWorkspace();
    expect((await screen.findByTestId(WARNING)).textContent).not.toContain('Önceki yayımlanmış bildirim');

    getDetail.mockResolvedValue({ ...draft, status: 'SEND_PENDING', supersedesVersionId: null });
    list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [{ ...current, status: 'SEND_PENDING', publishedAt: null, isCurrentEffective: false }] });
    const second = renderWorkspace();
    const warnings = await second.findAllByTestId(WARNING);
    expect(warnings[warnings.length - 1].textContent).not.toContain('Önceki yayımlanmış bildirim');
  });

  it.each([
    ['CURRENT', { sourceStatus: 'CURRENT' as const }],
    ['null (kapanmış sürüm)', { sourceStatus: null }],
    ['alan yok (eski yanıt)', {}],
  ])('kaynak durumu %s ise uyarı göstermez', async (_label, extra) => {
    getDetail.mockResolvedValue({ ...detail, ...extra });
    renderWorkspace();

    expect(await screen.findByText('CLIENT_NET')).toBeTruthy();
    expect(screen.queryByTestId(WARNING)).toBeNull();
  });

  it('uyarı ham kaynak kimliği ya da durum kodu göstermez', async () => {
    getDetail.mockResolvedValue({ ...detail, sourceStatus: 'CHANGED' });
    const view = renderWorkspace();
    await screen.findByTestId(WARNING);

    const visible = view.container.textContent ?? '';
    for (const leak of ['CHANGED', 'sourceStatus', 'sourceFingerprint', 'collectionDispositionId', 'sourceCollectionId', 'CANCELLED']) {
      expect(visible).not.toContain(leak);
    }
  });
});

vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'fd-fixture-actor', tenantId: 'fd-fixture-tenant' } }) }));
