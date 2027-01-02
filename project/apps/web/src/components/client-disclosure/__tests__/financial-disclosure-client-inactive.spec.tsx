/** Owner kararı 3 — pasif müvekkile mali bildirim gönderilmez; ekran nedeni yazar. Kararı sunucu verir. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FinancialDisclosureWorkspace } from '@/components/client-disclosure/FinancialDisclosureWorkspace';
import { DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT, DISCLOSURE_CLIENT_INACTIVE_TEXT } from '@/components/client-disclosure/disclosure-client-inactive';
import { DISCLOSURE_FINANCE_AUTHORITY_TEXT, DISCLOSURE_IDENTITY_UNPROVEN_TEXT, DISCLOSURE_LAWYER_REQUIRED_TEXT, DISCLOSURE_SAME_PERSON_APPROVAL_TEXT } from '@/components/client-disclosure/disclosure-same-person-approval';

const { fd } = vi.hoisted(() => ({
  fd: {
    list: vi.fn(), getDetail: vi.fn(), getHistory: vi.fn(), listPreparationSources: vi.fn(), getPreview: vi.fn(),
    getRecipientSelection: vi.fn(), getTimeline: vi.fn(), publish: vi.fn(), retryPublication: vi.fn(),
  },
}));
vi.mock('@/lib/api/client-financial-disclosure', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>(),
  clientFinancialDisclosureApi: fd,
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'fd-fixture-actor', tenantId: 'fd-fixture-tenant' } }) }));

const actions = {
  canRequestOfficeApproval: false, canCompleteOfficeApproval: false, canRequestContentApproval: false,
  canCompleteContentApproval: false, canReconcileConsumedApproval: false, canPublish: false,
  canRetryPublication: false, canReverse: false, canSupersede: false,
};
const row = {
  disclosureId: 'd1', versionId: 'v1', version: 1, status: 'CONTENT_APPROVED', clientName: 'Sentetik Müvekkil',
  officeFileNumber: 'S-1', currency: 'TRY', totalCollected: '10.00', clientNetAmount: '10.00',
  updatedAt: '2026-08-08T10:00:00.000Z', publishedAt: null, isCurrentEffective: false, actions,
};
const detail = {
  ...row, lines: [{ type: 'CLIENT_NET', amount: '10.00' }],
  approval: { officeRequestedAt: null, officeApprovedAt: null, contentApprovedAt: null },
  delivery: { state: 'NOT_REQUESTED', sendRequestedAt: null, providerAcceptedAt: null, publishedAt: null },
  supersedesVersionId: null, supersededByVersionId: null, correctionReason: null, reversedAt: null, cancelledAt: null,
  sourceStatus: 'CURRENT',
};
const refused = { status: 409, body: { code: 'DISCLOSURE_PUBLICATION_CLIENT_INACTIVE' } };
const show = (extra: object = {}) => {
  const item = { ...row, ...extra };
  fd.list.mockResolvedValue({ surface: 'OFFICE_LIST', items: [item] });
  fd.getDetail.mockResolvedValue({ ...detail, ...extra });
  fd.getHistory.mockResolvedValue({ surface: 'OFFICE_HISTORY', disclosureId: 'd1', currentEffectiveVersionId: null, items: [item] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FinancialDisclosureWorkspace clientId="client-scope" />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  vi.resetAllMocks();
  fd.listPreparationSources.mockResolvedValue({ surface: 'OFFICE_PREPARATION_SOURCES', items: [] });
  fd.getPreview.mockResolvedValue({ surface: 'OFFICE_PREVIEW', rendered: { contractVersion: 'ClientFinancialDisclosureRenderV1', subject: 'k', text: 'm' } });
  fd.getTimeline.mockResolvedValue({ surface: 'OFFICE_TIMELINE', events: [] });
  fd.getRecipientSelection.mockResolvedValue({
    options: [{ label: 'Kayıt', email: 'alici@example.test' }], selectedRecipient: { label: 'Kayıt', email: 'alici@example.test' },
  });
});

it('sunucu müvekkili pasif bildirirse neden ekranda yazar', async () => {
  show({ clientInactive: true });
  expect(await screen.findByTestId('financial-disclosure-client-inactive')).toHaveTextContent(DISCLOSURE_CLIENT_INACTIVE_TEXT);
  // Müvekkili etkinleştiren ekran yok; uyarı yapılamayan adımı yapılabilir gibi göstermez.
  expect(screen.getByTestId('financial-disclosure-client-inactive')).toHaveTextContent(/Etkinleştirme şu anda uygulama ekranlarından yapılamıyor\.$/);
});

it('müvekkil etkinse neden yazılmaz', async () => {
  show();
  expect(await screen.findByText('CLIENT_NET')).toBeTruthy();
  expect(screen.queryByTestId('financial-disclosure-client-inactive')).toBeNull();
});

it('ekran açıkken pasifleşen müvekkile yayın reddedilirse genel hata yerine neden yazar', async () => {
  fd.publish.mockRejectedValue(refused);
  show({ actions: { ...actions, canPublish: true } });
  const button = await screen.findByRole('button', { name: 'Yayınla ve gönder' });
  await vi.waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByText(DISCLOSURE_CLIENT_INACTIVE_TEXT)).toHaveAttribute('role', 'alert');
});

it('yeniden gönderme reddedilirse neden yazar', async () => {
  fd.retryPublication.mockRejectedValue(refused);
  show({ status: 'SEND_PENDING', delivery: { ...detail.delivery, state: 'FAILED_RETRY_AVAILABLE' }, actions: { ...actions, canRetryPublication: true } });
  fireEvent.click(await screen.findByRole('button', { name: /retry/ }));
  expect(await screen.findByText(DISCLOSURE_CLIENT_INACTIVE_TEXT)).toHaveAttribute('role', 'alert');
});

const acceptedRefusal = { status: 409, body: { code: 'DISCLOSURE_PUBLICATION_ACCEPTED_CLIENT_INACTIVE' } };
const accepted = { status: 'SEND_PENDING', delivery: { ...detail.delivery, state: 'PROVIDER_ACCEPTED' } };

it('sağlayıcı kabulünden sonra pasifse uyarı e-postanın gittiğini, yalnız portal yayımının durduğunu yazar', async () => {
  show({ ...accepted, clientInactive: true });
  const banner = await screen.findByTestId('financial-disclosure-client-inactive');
  expect(banner).toHaveTextContent('E-posta sağlayıcı tarafından kabul edildi; müvekkil pasif olduğu için portalda yayımlanmadı.');
  expect(banner).not.toHaveTextContent(/gönderilmez|gönderilmedi/);
});

it('yayın sırasında kabul sonrası pasiflik reddi aynı ayrımı gösterir', async () => {
  fd.publish.mockRejectedValue(acceptedRefusal);
  show({ actions: { ...actions, canPublish: true } });
  const button = await screen.findByRole('button', { name: 'Yayınla ve gönder' });
  await vi.waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByText(DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT)).toHaveAttribute('role', 'alert');
});

it('yayını tamamlama kabul sonrası pasiflikle reddedilirse aynı ayrımı gösterir', async () => {
  fd.retryPublication.mockRejectedValue(acceptedRefusal);
  show({ ...accepted, actions: { ...actions, canRetryPublication: true } });
  fireEvent.click(await screen.findByRole('button', { name: 'Yeniden göndermeden yayınlamayı tamamla' }));
  expect(await screen.findByText(DISCLOSURE_ACCEPTED_CLIENT_INACTIVE_TEXT)).toHaveAttribute('role', 'alert');
});

describe('OFF/OD-11 — onaylar ayrı kişilerden gelmiyorsa ekran nedeni ve kapatma yolunu yazar', () => {
  const samePerson = { status: 403, body: { code: 'DISCLOSURE_PUBLICATION_SAME_PERSON_APPROVAL' } };
  const failed = { status: 'SEND_FAILED', delivery: { ...detail.delivery, state: 'FAILED_RETRY_AVAILABLE' } };

  it('sunucu bildirirse neden yazar; yeniden gönderme düğmesi ve "başlatılabilir" ifadesi görünmez', async () => {
    show({ ...failed, samePersonApproval: true });
    const banner = await screen.findByTestId('financial-disclosure-same-person');
    expect(banner).toHaveTextContent(DISCLOSURE_SAME_PERSON_APPROVAL_TEXT);
    expect(banner).toHaveTextContent('Gönderimi kapat');
    expect(await screen.findByText(/kabul etmediği doğrulandı/)).not.toHaveTextContent('başlatılabilir');
    expect(screen.queryByRole('button', { name: /retry/ })).toBeNull();
  });

  it('ayrı kişilerde neden yazılmaz; yeniden gönderme sunulur', async () => {
    show({ ...failed, actions: { ...actions, canRetryPublication: true } });
    expect(await screen.findByRole('button', { name: /retry/ })).toBeEnabled();
    expect(screen.getByText(/kabul etmediği doğrulandı/)).toHaveTextContent('başlatılabilir');
    expect(screen.queryByTestId('financial-disclosure-same-person')).toBeNull();
  });

  it('ekran açıkken belli olan aynı kişi reddinde yeniden gönderme genel hata yerine nedeni yazar', async () => {
    fd.retryPublication.mockRejectedValue(samePerson);
    show({ ...failed, actions: { ...actions, canRetryPublication: true } });
    fireEvent.click(await screen.findByRole('button', { name: /retry/ }));
    expect(await screen.findByText(DISCLOSURE_SAME_PERSON_APPROVAL_TEXT)).toHaveAttribute('role', 'alert');
  });

  it('R06 / S34 — taraflardan birinin kişi kimliği kanıtsızsa neden ve çözüm yazılır; gönderme düğmesi çıkmaz', async () => {
    show({ ...failed, approvalIdentityUnproven: true });
    const banner = await screen.findByTestId('financial-disclosure-identity-unproven');
    expect(banner).toHaveTextContent(DISCLOSURE_IDENTITY_UNPROVEN_TEXT);
    expect(banner).toHaveTextContent('kart tamamlanınca');
    expect(screen.queryByTestId('financial-disclosure-same-person')).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/ })).toBeNull();
  });

  it('S34 (A) — onaylayanların hiçbiri avukat değilse neden yazılır, gönderme düğmesi çıkmaz; sunucu reddi aynı metni verir', async () => {
    show({ ...failed, approvalLawyerMissing: true });
    const banner = await screen.findByTestId('financial-disclosure-lawyer-required');
    expect(banner).toHaveTextContent(DISCLOSURE_LAWYER_REQUIRED_TEXT);
    expect(banner).toHaveTextContent('stajyer olmayan');
    expect(screen.queryByRole('button', { name: /retry/ })).toBeNull();
    cleanup();
    fd.retryPublication.mockRejectedValue({ status: 403, body: { code: 'DISCLOSURE_PUBLICATION_LAWYER_REQUIRED' } });
    show({ ...failed, actions: { ...actions, canRetryPublication: true } });
    fireEvent.click(await screen.findByRole('button', { name: /retry/ }));
    expect(await screen.findByText(DISCLOSURE_LAWYER_REQUIRED_TEXT)).toHaveAttribute('role', 'alert');
  });

  it.each([
    ['SECOND_APPROVER_MISSING', 'SECOND_FINANCE_APPROVER_MISSING', 'İkinci mali yetkili henüz belirlenmedi'],
    ['APPROVAL_SUPERSEDED', 'FINANCE_APPROVAL_SUPERSEDED', 'Gönderimi kapat'],
  ] as const)('Soru 51 (B) — mali yetki engeli %s: neden yazılır; gönderme düğmesi çıkmaz, sunucu reddi aynı metni verir', async (block, code, words) => {
    show({ ...failed, financeAuthorityBlock: block });
    const banner = await screen.findByTestId('financial-disclosure-finance-authority');
    expect(banner).toHaveTextContent(DISCLOSURE_FINANCE_AUTHORITY_TEXT[block]);
    expect(banner).toHaveTextContent(words);
    expect(screen.queryByRole('button', { name: /retry/ })).toBeNull();
    cleanup();
    fd.retryPublication.mockRejectedValue({ status: 409, body: { code } });
    show({ ...failed, actions: { ...actions, canRetryPublication: true } });
    fireEvent.click(await screen.findByRole('button', { name: /retry/ }));
    expect(await screen.findByText(DISCLOSURE_FINANCE_AUTHORITY_TEXT[block])).toHaveAttribute('role', 'alert');
  });

  it('R06 / S34 — kanıtsız kimlik nedeniyle reddedilen yeniden gönderme genel hata yerine nedeni yazar', async () => {
    fd.retryPublication.mockRejectedValue({ status: 403, body: { code: 'DISCLOSURE_PUBLICATION_IDENTITY_UNPROVEN' } });
    show({ ...failed, actions: { ...actions, canRetryPublication: true } });
    fireEvent.click(await screen.findByRole('button', { name: /retry/ }));
    expect(await screen.findByText(DISCLOSURE_IDENTITY_UNPROVEN_TEXT)).toHaveAttribute('role', 'alert');
  });

  it('ilk yayın aynı nedenle reddedilirse de nedeni yazar', async () => {
    fd.publish.mockRejectedValue(samePerson);
    show({ actions: { ...actions, canPublish: true } });
    const button = await screen.findByRole('button', { name: 'Yayınla ve gönder' });
    await vi.waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByText(DISCLOSURE_SAME_PERSON_APPROVAL_TEXT)).toHaveAttribute('role', 'alert');
  });
});
