import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DisclosureApprovalPanel } from '@/components/client-disclosure/DisclosureApprovalPanel';
import { APPROVAL_BLOCKED_TEXT } from '@/components/office-approval/approval-blocked-reason';
import type { DisclosureApprovalTransitionResult, OfficeDisclosureActionCapabilities } from '@/lib/api/client-financial-disclosure';

/**
 * F09 K10 — onay ve yayın dosya görünüm kapsamına bağlıdır; ofis ekranı.
 *
 * - Bağımsız onaycı sayısı eşiğin (2) altındaysa sonuç NEDENİNİ de söyler: onay yetkisi olduğu hâlde dosyayı
 *   göremediği için sayılmayan kişi varsa kaç kişi olduğu ve ne yapılacağı yazılır (ad / kimlik yok).
 * - Sunucu 404 dönerse (bildirim yok ya da dosya görünmüyor; ikisi ayırt edilmez) bütün komutlarda aynı, ne
 *   yapılacağını söyleyen ileti gösterilir.
 */
const api = vi.hoisted(() => ({
  requestOfficeApproval: vi.fn(),
  completeOfficeApproval: vi.fn(),
  reconcileConsumedOfficeApproval: vi.fn(),
  requestContentApproval: vi.fn(),
  completeContentApproval: vi.fn(),
  publish: vi.fn(),
  getRecipientSelection: vi.fn(),
}));

vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'fd-office-actor', tenantId: 'fd-office-tenant' } }) }));
vi.mock('@/lib/api/client-financial-disclosure', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client-financial-disclosure')>()),
  clientFinancialDisclosureApi: api,
}));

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
const RECIPIENT = { email: 'client@example.test', label: 'Müvekkil iletişim kaydı' };
const NOT_FOUND = 'Bildirim bulunamadı ya da bu dosyayı görme yetkiniz yok. Sayfayı yenileyin.';
const reason = (count: number) =>
  `Onay yetkisi olan ${count} kişi bu dosyayı göremiyor; onay verebilmesi için dosyada görevlendirilmesi gerekir.`;
/** Komut ve ardından gelen yenilemeler bitene kadar bekler (yarım kalan güncelleme sonraki teste sarkmaz). */
const settled = (run: () => void) => act(async () => {
  run();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const panel = (actions: Partial<OfficeDisclosureActionCapabilities>) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DisclosureApprovalPanel clientId="client-scope" versionId="version-scope" actions={{ ...noActions, ...actions }} />
    </QueryClientProvider>,
  );
};
const requestOffice = async () => {
  panel({ canRequestOfficeApproval: true });
  await settled(() => fireEvent.click(screen.getByRole('button', { name: 'Ofis onayına gönder' })));
};
const requestContent = async () => {
  panel({ canRequestContentApproval: true });
  await screen.findByRole('option', { name: /client@example.test/ });
  fireEvent.change(screen.getByLabelText('Onaylanacak alıcı e-postası'), { target: { value: RECIPIENT.email } });
  await settled(() => fireEvent.submit(screen.getByRole('button', { name: 'İçerik onayına gönder' }).closest('form')!));
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getRecipientSelection.mockResolvedValue({ surface: 'OFFICE_RECIPIENT_SELECTION', options: [RECIPIENT], selectedRecipient: null });
});

describe('F09 K10 — eşik altındaki onaycı sayısının nedeni', () => {
  const REQUESTS = [
    ['ofis onayı', requestOffice, api.requestOfficeApproval, 'OFFICE_APPROVAL_PENDING', 'Ofis onay talebi oluşturuldu.'],
    ['içerik onayı', requestContent, api.requestContentApproval, 'CONTENT_APPROVAL_PENDING', 'İçerik ve alıcı onaya gönderildi.'],
  ] as const;

  it.each(REQUESTS)('%s talebi: hiç onaycı yoksa sonuç, dosyayı göremeyen onaycı sayısı ve yapılacak iş yazılır', async (_name, run, command, status, done) => {
    command.mockResolvedValueOnce({ status, independentApproverCount: 0, approversWithoutCaseAccess: 2 });
    await run();
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent(done);
    expect(result).toHaveTextContent(`Uygun bağımsız onaycı yok. ${reason(2)}`);
  });

  it.each(REQUESTS)('%s talebi: tek onaycı varsa eşik ve neden birlikte yazılır', async (_name, run, command, status) => {
    command.mockResolvedValueOnce({ status, independentApproverCount: 1, approversWithoutCaseAccess: 1 });
    await run();
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent(
      `Yalnız bir bağımsız onaycı var; ofis onayı ve içerik onayı için iki ayrı onaycı gerekir. ${reason(1)}`);
  });

  it('alan ortak API tipindedir: tam tipli yanıt (döküm yok) nedeni ekrana taşır', async () => {
    const response: DisclosureApprovalTransitionResult = {
      disclosureVersionId: 'sentetik-surum', previousStatus: 'DRAFT', status: 'OFFICE_APPROVAL_PENDING', replayed: false,
      independentApproverCount: 0, approversWithoutCaseAccess: 2,
    };
    api.requestOfficeApproval.mockResolvedValueOnce(response);
    await requestOffice();
    expect(await screen.findByRole('status')).toHaveTextContent(reason(2));
  });

  // FINAL R03 / paket-o madde 7: hiç onaycı yoksa neden tek başına kalmaz; onay ekranındaki çözüm aynen yazılır.
  it.each(REQUESTS)('%s talebi: hiç onaycı yoksa ve dosyayı göremeyen de yoksa onaycının nasıl ekleneceği yazılır', async (_name, run, command, status, done) => {
    command.mockResolvedValueOnce({ status, independentApproverCount: 0 });
    await run();
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent(done);
    expect(result).toHaveTextContent(`Uygun bağımsız onaycı yok. ${APPROVAL_BLOCKED_TEXT.NO_INDEPENDENT_APPROVER.solution}`);
  });

  // Owner kararı 27.12.2026, soru 51 (B): sayı mali yetkilileri sayar; ikinci mali yetkili yokken "ortak ekleyin" demek yanlış yola gönderir.
  it.each(['NO_SECOND_FINANCE_APPROVER', 'NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS'] as const)('sunucunun verdiği neden (%s) ve çözümü yazılır; genel onaycı ekleme yolu yazılmaz', async (blockedReason) => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', independentApproverCount: 0, blockedReason });
    await requestOffice();
    const result = await screen.findByRole('status');
    const text = APPROVAL_BLOCKED_TEXT[blockedReason];
    expect(result).toHaveTextContent(`${text.title}. ${text.solution}`);
    expect(result).not.toHaveTextContent(APPROVAL_BLOCKED_TEXT.NO_INDEPENDENT_APPROVER.solution);
  });

  it.each([
    ['dosyayı göremeyen onaycı varsa çözüm onu görevlendirmektir; ikinci bir çözüm yazılmaz', { independentApproverCount: 0, approversWithoutCaseAccess: 1 }],
    ['onaycı sayısı yeterliyse çözüm yazılmaz', { independentApproverCount: 2 }],
    ['sunucu sayı vermediyse çözüm uydurulmaz', {}],
  ])('%s', async (_name, result) => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', ...result });
    await requestOffice();
    expect(await screen.findByRole('status')).not.toHaveTextContent('Büro Ayarları');
  });

  it('ofis onayı talebinde onaycı yokken Taleplerim bağlantısı nedenle birlikte durur', async () => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', independentApproverCount: 0, approversWithoutCaseAccess: 1 });
    await requestOffice();
    expect(await screen.findByRole('link', { name: 'Taleplerim' })).toHaveAttribute('href', '/office-approvals?view=mine');
  });

  it('onaycı sayısı eşiği karşılıyorsa dosyayı göremeyen onaycılar anılmaz', async () => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', independentApproverCount: 2, approversWithoutCaseAccess: 3 });
    await requestOffice();
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent('Ofis onay talebi oluşturuldu.');
    expect(result).not.toHaveTextContent('göremiyor');
  });

  it.each([undefined, 0, -1, 1.5, '2', null])('dosyayı göremeyen onaycı sayısı %s ise neden uydurulmaz', async (approversWithoutCaseAccess) => {
    api.requestOfficeApproval.mockResolvedValueOnce({ status: 'OFFICE_APPROVAL_PENDING', independentApproverCount: 0, approversWithoutCaseAccess });
    await requestOffice();
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent('Uygun bağımsız onaycı yok');
    expect(result).not.toHaveTextContent('göremiyor');
  });
});

describe('F09 K10 — dosyayı göremeyen kişinin komutu (404)', () => {
  const click = (name: string) => async () => {
    const button = screen.getByRole('button', { name });
    await waitFor(() => expect(button).toBeEnabled());
    await settled(() => fireEvent.click(button));
  };
  const COMMANDS: ReadonlyArray<[string, Partial<OfficeDisclosureActionCapabilities>, ReturnType<typeof vi.fn>, () => Promise<void>]> = [
    ['Ofis onayına gönder', { canRequestOfficeApproval: true }, api.requestOfficeApproval, click('Ofis onayına gönder')],
    ['Ofis onayını tamamla', { canCompleteOfficeApproval: true }, api.completeOfficeApproval, click('Ofis onayını tamamla')],
    ['Onay kararını bildirime uygula', { canCompleteOfficeApproval: true, canReconcileConsumedApproval: true }, api.reconcileConsumedOfficeApproval,
      click('Onay kararını bildirime uygula')],
    ['İçerik onayını tamamla', { canCompleteContentApproval: true }, api.completeContentApproval, click('İçerik onayını tamamla')],
    ['Yayınla ve gönder', { canPublish: true }, api.publish, click('Yayınla ve gönder')],
  ];

  it.each(COMMANDS)('%s: neden ve yapılacak iş söylenir; teknik ayrıntı ve başarı iletisi yoktur', async (_name, actions, command, run) => {
    api.getRecipientSelection.mockResolvedValue({ surface: 'OFFICE_RECIPIENT_SELECTION', options: [RECIPIENT], selectedRecipient: RECIPIENT });
    command.mockRejectedValueOnce({ status: 404, message: 'DISCLOSURE_APPROVAL_VERSION_NOT_FOUND private' });
    const view = panel(actions);
    await run();
    expect(await screen.findByRole('alert')).toHaveTextContent(NOT_FOUND);
    expect(screen.queryByRole('status')).toBeNull();
    expect(view.container.textContent).not.toContain('private');
    expect(command).toHaveBeenCalledTimes(1);
  });

  it('İçerik onayına gönder: aynı ileti', async () => {
    api.requestContentApproval.mockRejectedValueOnce({ status: 404, message: 'private' });
    await requestContent();
    expect(await screen.findByRole('alert')).toHaveTextContent(NOT_FOUND);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each([
    [403, 'Yetkiniz yok'],
    [409, 'Ofis onayı tamamlanamadı.'],
    [500, 'Ofis onayı tamamlanamadı.'],
  ])('diğer ret kodlarının iletisi değişmez (%s)', async (status, message) => {
    api.completeOfficeApproval.mockRejectedValueOnce({ status, message: 'private' });
    panel({ canCompleteOfficeApproval: true });
    await settled(() => fireEvent.click(screen.getByRole('button', { name: 'Ofis onayını tamamla' })));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent('görme yetkiniz yok');
  });
});
