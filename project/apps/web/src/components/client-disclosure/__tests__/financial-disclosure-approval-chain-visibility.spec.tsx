import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DisclosureApprovalPanel } from '@/components/client-disclosure/DisclosureApprovalPanel';
import { DisclosureAuditPanel } from '@/components/client-disclosure/DisclosureAuditPanel';
import { DisclosureCorrectionPanel } from '@/components/client-disclosure/DisclosureCorrectionPanel';
import {
  CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH,
  OFFICE_DISCLOSURE_TIMELINE_EVENT_TYPES,
  type OfficeDisclosureActionCapabilities,
} from '@/lib/api/client-financial-disclosure';

/**
 * F09 R03 PR-4 — onay zinciri görünürlüğü (tercih 7 ve 8), ofis ekranı.
 *
 * - "Ofis onayını tamamla" genel Onay Kutusu'na BAŞVURMAZ ve talep kimliği taşımaz (MANAGER onaycının kutusunda
 *   FD talebi yoktur); talebi sunucu sürümden çözer.
 * - Bağımsız onaycı sayısı ikiden azsa ofis onayı ve içerik onayı talebinin sonucunda açıkça söylenir.
 * - Müvekkile gösterilen gerekçe alanının yanında uyarı ve 500 karakter sınırı vardır.
 * - Zaman çizelgesi düzeltme taslağının açılışını ve içerik onayı talebini kişi SINIFIYLA gösterir (ad / kimlik yok).
 */
const api = vi.hoisted(() => ({
  requestOfficeApproval: vi.fn(),
  completeOfficeApproval: vi.fn(),
  requestContentApproval: vi.fn(),
  getRecipientSelection: vi.fn(),
  getTimeline: vi.fn(),
  createCorrection: vi.fn(),
  reverse: vi.fn(),
  getInbox: vi.fn(),
  post: vi.fn(),
}));

vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'fd-office-actor', tenantId: 'fd-office-tenant' } }) }));
vi.mock('@/lib/api/office-approval', () => ({ officeApprovalApi: { getInbox: (...args: unknown[]) => api.getInbox(...args) } }));
vi.mock('@/lib/api/client', () => ({ apiClient: { post: (...args: unknown[]) => api.post(...args) } }));
vi.mock('@/lib/api/client-financial-disclosure', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>();
  return {
    ...original,
    clientFinancialDisclosureApi: {
      // Gerçek istemci işlevi ayrıca sınanır (aşağıda `importActual`); paneller sahte işlevleri görür.
      ...original.clientFinancialDisclosureApi,
      getRecipientSelection: (...args: unknown[]) => api.getRecipientSelection(...args),
      requestOfficeApproval: (...args: unknown[]) => api.requestOfficeApproval(...args),
      requestContentApproval: (...args: unknown[]) => api.requestContentApproval(...args),
      getTimeline: (...args: unknown[]) => api.getTimeline(...args),
      createCorrection: (...args: unknown[]) => api.createCorrection(...args),
      reverse: (...args: unknown[]) => api.reverse(...args),
      completeOfficeApproval: (...args: unknown[]) => api.completeOfficeApproval(...args),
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

const wrap = (node: React.ReactNode) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
};
const approvalPanel = (actions: Partial<OfficeDisclosureActionCapabilities>) =>
  wrap(<DisclosureApprovalPanel clientId="client-scope" versionId="version-scope" actions={{ ...noActions, ...actions }} />);
const correctionPanel = () =>
  wrap(<DisclosureCorrectionPanel clientId="client-scope" versionId="version-scope"
    actions={{ ...noActions, canCreateCorrection: true, canReverse: true }} successorVersionId={null} onSelectVersion={vi.fn()} />);

beforeEach(() => {
  vi.clearAllMocks();
  api.getRecipientSelection.mockResolvedValue({
    surface: 'OFFICE_RECIPIENT_SELECTION',
    options: [{ email: 'client@example.test', label: 'Müvekkil iletişim kaydı' }],
    selectedRecipient: null,
  });
  api.requestOfficeApproval.mockResolvedValue({ status: 'OFFICE_APPROVAL_PENDING' });
  api.completeOfficeApproval.mockResolvedValue({ status: 'OFFICE_APPROVED' });
  api.requestContentApproval.mockResolvedValue({ status: 'CONTENT_APPROVAL_PENDING' });
  api.createCorrection.mockResolvedValue({ disclosureId: 'root-a', disclosureVersionId: 'version-b', version: 2, status: 'DRAFT', replayed: false });
  api.reverse.mockResolvedValue({ disclosureVersionId: 'version-scope', status: 'REVERSED', replayed: false });
  api.post.mockResolvedValue({ data: { status: 'OFFICE_APPROVED' } });
});

describe('F09 R03 PR-4 — ofis onayı genel Onay Kutusu olmadan tamamlanır', () => {
  it('onaycı (ör. MANAGER) düğmeye basınca kutu sorgulanmaz; komut yalnız sürüm kimliğiyle gider', async () => {
    const view = approvalPanel({ canCompleteOfficeApproval: true });
    fireEvent.click(screen.getByRole('button', { name: 'Ofis onayını tamamla' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Ofis onayı tamamlandı.');
    expect(api.completeOfficeApproval).toHaveBeenCalledExactlyOnceWith('version-scope');
    expect(api.getInbox).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain('version-scope');
  });

  it('sunucu 403 dönerse yetki reddi gösterilir; teknik ayrıntı ekrana çıkmaz ve başarı mesajı yazılmaz', async () => {
    api.completeOfficeApproval.mockRejectedValueOnce({ status: 403, message: 'DISCLOSURE_APPROVAL_SELF_APPROVAL_FORBIDDEN private' });
    const view = approvalPanel({ canCompleteOfficeApproval: true });
    fireEvent.click(screen.getByRole('button', { name: 'Ofis onayını tamamla' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Yetkiniz yok');
    expect(screen.queryByRole('status')).toBeNull();
    expect(view.container.textContent).not.toContain('private');
    expect(api.getInbox).not.toHaveBeenCalled();
  });

  it('sunucu çakışma (409) dönerse genel hata gösterilir; onay tamamlandı denmez', async () => {
    api.completeOfficeApproval.mockRejectedValueOnce({ status: 409, message: 'private' });
    approvalPanel({ canCompleteOfficeApproval: true });
    fireEvent.click(screen.getByRole('button', { name: 'Ofis onayını tamamla' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Ofis onayı tamamlanamadı.');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('yetenek bayrağı yoksa düğme yoktur ve hiçbir komut gitmez', () => {
    approvalPanel({});
    expect(screen.queryByRole('button', { name: 'Ofis onayını tamamla' })).toBeNull();
    expect(api.completeOfficeApproval).not.toHaveBeenCalled();
    expect(api.getInbox).not.toHaveBeenCalled();
  });

  it('istemci işlevi gövdede talep kimliği GÖNDERMEZ', async () => {
    const actual = await vi.importActual<typeof import('@/lib/api/client-financial-disclosure')>('@/lib/api/client-financial-disclosure');
    await actual.clientFinancialDisclosureApi.completeOfficeApproval('version scope/1');
    expect(api.post).toHaveBeenCalledTimes(1);
    // Katı eşitlik: gövdede `approvalRequestId` anahtarı (tanımsız değerle bile) yoktur.
    expect(api.post.mock.calls[0]).toStrictEqual(['/client-financial-disclosures/version%20scope%2F1/complete-office-approval', {}]);
  });
});

describe('F09 R03 PR-4 (tercih 8) — bağımsız onaycı eşiği 2', () => {
  const ONE = 'Yalnız bir bağımsız onaycı var';
  const requestOffice = () => {
    approvalPanel({ canRequestOfficeApproval: true });
    fireEvent.click(screen.getByRole('button', { name: 'Ofis onayına gönder' }));
  };
  const requestContent = async () => {
    approvalPanel({ canRequestContentApproval: true });
    await screen.findByRole('option', { name: /client@example.test/ });
    fireEvent.change(screen.getByLabelText('Onaylanacak alıcı e-postası'), { target: { value: 'client@example.test' } });
    fireEvent.submit(screen.getByRole('button', { name: 'İçerik onayına gönder' }).closest('form')!);
  };

  it('ofis onayı talebinde tek bağımsız onaycı varsa sonuç bunu açıkça söyler (talep yine oluşur)', async () => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', independentApproverCount: 1 });
    requestOffice();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Ofis onay talebi oluşturuldu.');
    expect(status).toHaveTextContent(ONE);
    expect(status).toHaveTextContent('iki ayrı onaycı gerekir');
  });

  it.each([2, 3, undefined])('ofis onayı talebinde sayım %s ise eşik uyarısı yoktur', async (independentApproverCount) => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', independentApproverCount });
    requestOffice();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Ofis onay talebi oluşturuldu.');
    expect(status).not.toHaveTextContent(ONE);
    expect(status).not.toHaveTextContent('Uygun bağımsız onaycı yok');
  });

  it('içerik onayı talebinde tek bağımsız onaycı varsa sonuç bunu açıkça söyler', async () => {
    api.requestContentApproval.mockResolvedValueOnce({ status: 'CONTENT_APPROVAL_PENDING', independentApproverCount: 1 });
    await requestContent();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('İçerik ve alıcı onaya gönderildi.');
    expect(status).toHaveTextContent(ONE);
    expect(api.requestContentApproval).toHaveBeenCalledExactlyOnceWith('version-scope', 'client@example.test');
  });

  it('içerik onayı talebinde hiç bağımsız onaycı yoksa sonuç bunu açıkça söyler', async () => {
    api.requestContentApproval.mockResolvedValueOnce({ status: 'CONTENT_APPROVAL_PENDING', independentApproverCount: 0 });
    await requestContent();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('İçerik ve alıcı onaya gönderildi.');
    expect(status).toHaveTextContent('Uygun bağımsız onaycı yok');
  });

  it.each([2, undefined])('içerik onayı talebinde sayım %s ise eşik uyarısı yoktur', async (independentApproverCount) => {
    api.requestContentApproval.mockResolvedValueOnce({ status: 'CONTENT_APPROVAL_PENDING', independentApproverCount });
    await requestContent();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('İçerik ve alıcı onaya gönderildi.');
    expect(status).not.toHaveTextContent(ONE);
    expect(status).not.toHaveTextContent('Uygun bağımsız onaycı yok');
  });

  it('talep reddedilirse eşik bilgisi değil hata gösterilir', async () => {
    api.requestContentApproval.mockRejectedValueOnce({ status: 409, message: 'private' });
    await requestContent();
    expect(await screen.findByRole('alert')).toHaveTextContent('İçerik onay talebi oluşturulamadı.');
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('F09 R03 PR-4 (tercih 7) — müvekkile gösterilen gerekçe', () => {
  const MAX = 500;
  const field = () => screen.getByLabelText('Müvekkile gösterilecek gerekçe') as HTMLTextAreaElement;

  it('üst sınır tek tanımdan gelir ve 500 karakterdir', () => {
    expect(CLIENT_FINANCIAL_DISCLOSURE_CLIENT_VISIBLE_REASON_MAX_LENGTH).toBe(MAX);
  });

  it.each([
    ['Düzeltme hazırla', 'Düzeltme taslağını oluştur'],
    ['Geri al', 'Bildirimi geri al'],
  ])('%s: alanın yanında uyarı, 500 karakter sınırı ve sayaç vardır', (open, submit) => {
    correctionPanel();
    fireEvent.click(screen.getByRole('button', { name: open }));
    expect(screen.getByText('Bu metin müvekkile gösterilir.')).toBeInTheDocument();
    expect(field()).toHaveAttribute('maxLength', String(MAX));
    expect(screen.getByText(`0 / ${MAX}`)).toBeInTheDocument();
    fireEvent.change(field(), { target: { value: 'Sentetik gerekçe' } });
    expect(screen.getByText(`16 / ${MAX}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: submit })).toBeDisabled(); // onay kutusu işaretlenmedi
  });

  it('500 karakter gönderilir; 501 karakter (yapıştırma / betik) gönderilmez', async () => {
    correctionPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Geri al' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(field(), { target: { value: 'g'.repeat(MAX + 1) } });
    expect(screen.getByRole('button', { name: 'Bildirimi geri al' })).toBeDisabled();
    fireEvent.submit(field().closest('form')!);
    expect(api.reverse).not.toHaveBeenCalled();

    fireEvent.change(field(), { target: { value: 'g'.repeat(MAX) } });
    fireEvent.click(screen.getByRole('button', { name: 'Bildirimi geri al' }));
    await waitFor(() => expect(api.reverse).toHaveBeenCalledExactlyOnceWith('version-scope', 'g'.repeat(MAX)));
  });

  it('düzeltmede de 501 karakter gönderilmez', () => {
    correctionPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Düzeltme hazırla' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(field(), { target: { value: 'g'.repeat(MAX + 1) } });
    fireEvent.submit(field().closest('form')!);
    expect(screen.getByRole('button', { name: 'Düzeltme taslağını oluştur' })).toBeDisabled();
    expect(api.createCorrection).not.toHaveBeenCalled();
  });
});

describe('F09 R03 PR-4 — zaman çizelgesi', () => {
  it('yeni olay türleri sözleşmede vardır', () => {
    expect(OFFICE_DISCLOSURE_TIMELINE_EVENT_TYPES).toEqual(expect.arrayContaining(['CORRECTION_DRAFT_CREATED', 'CONTENT_APPROVAL_REQUESTED']));
  });

  it('düzeltme taslağını açanı ve içerik onayını isteyeni kişi sınıfıyla gösterir; ad / kimlik göstermez', async () => {
    api.getTimeline.mockResolvedValue({
      surface: 'OFFICE_TIMELINE',
      versionId: 'version-secret-id',
      events: [
        { type: 'CORRECTION_DRAFT_CREATED', occurredAt: '2026-03-05T08:00:00.000Z', actor: 'OFFICE_USER' },
        { type: 'CONTENT_APPROVAL_REQUESTED', occurredAt: '2026-03-05T09:00:00.000Z', actor: 'OFFICE_USER' },
        { type: 'VERSION_CREATED', occurredAt: '2026-03-01T08:00:00.000Z', actor: 'SYSTEM' },
      ],
    });
    const view = wrap(<DisclosureAuditPanel clientId="client-scope" versionId="version-secret-id" actions={noActions}
      delivery={{ state: 'PENDING', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null }} />);

    const draft = (await screen.findByText('Düzeltme taslağı açıldı')).closest('li')!;
    expect(draft).toHaveTextContent('Büro kullanıcısı');
    const requested = screen.getByText('İçerik ve alıcı onayı istendi').closest('li')!;
    expect(requested).toHaveTextContent('Büro kullanıcısı');
    expect(screen.getByText('Bildirim sürümü oluşturuldu').closest('li')!).toHaveTextContent('Sistem');
    expect(view.container.textContent).not.toContain('version-secret-id');
    expect(view.container.textContent).not.toContain('CORRECTION_DRAFT_CREATED');
  });
});
