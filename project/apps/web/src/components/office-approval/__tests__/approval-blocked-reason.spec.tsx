import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// FINAL R03 / B03-b — kimliği kanıtsız talep edenin talebi karara kapalıdır; askıda kaldığı ve ne yapılacağı ekranda yazar.
// FINAL R03 / K-EK-03 — tek avukatlı büroda kilit sürer; neden ve çözüm (ikinci onaycı ekleyin + nerede) ekranda yazar.
// Masraf dağıtım kararı bölümünün kendi testi var: components/expense/__tests__/pending-distribution-decisions.spec.tsx
vi.mock("@/components/expense/PendingDistributionDecisions", () => ({ PendingDistributionDecisions: () => null }));
vi.mock('@/lib/api/office-approval', () => ({
  officeApprovalApi: {
    getInbox: vi.fn(), getMine: vi.fn(), getDetail: vi.fn(), approve: vi.fn(), reject: vi.fn(),
    requestRevision: vi.fn(), approveWithChanges: vi.fn(), cancel: vi.fn(),
  },
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'onayci-1' } }) }));
import { officeApprovalApi } from '@/lib/api/office-approval';
import { OFFICE_DELEGATE_LABEL } from '@/lib/office-delegate-scope';
import OfficeApprovalsPage from '@/app/(dashboard)/office-approvals/page';
import { ApproverAvailability } from '../ApproverAvailability';
import { APPROVAL_BLOCKED_TEXT } from '../approval-blocked-reason';

const ROW = {
  id: 'req1', actionCode: 'CHANGE_STATUS', targetType: 'LegalCase', targetRef: 'case-1', status: 'PENDING_APPROVAL' as const,
  executionStatus: 'NOT_RUN', requesterUserId: 'talep-1', approverUserId: null, hasReplacement: false, reason: null,
  createdAt: '2026-12-01T09:00:00Z', decidedAt: null, expiresAt: null,
  independentApproverCount: null, canDecide: false, canCancel: false,
};
const blocked = (blockedReason: string, over: Record<string, unknown> = {}) => ({ ...ROW, blockedReason, ...over });
const KIMLIK = APPROVAL_BLOCKED_TEXT.REQUESTER_IDENTITY_UNPROVEN;

beforeEach(() => {
  for (const mock of Object.values(officeApprovalApi)) vi.mocked(mock).mockReset();
});

describe('tek ve iki kişilik büro — masraf e-postası ve mali kapanış (K-EK-03)', () => {
  const TEK = APPROVAL_BLOCKED_TEXT.NO_INDEPENDENT_APPROVER;
  const WORKS = [
    ['masraf e-postası', { actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' }],
    ['mali kapanış', { actionCode: 'FINANCIAL_CASE_CLOSE', targetType: 'LegalCase' }],
  ] as const;

  it.each(WORKS)('TEK KİŞİLİK BÜRO — %s: talep sahibi nedeni ve çözümü görür; karar düğmesi yoktur, geri çekebilir', async (_label, work) => {
    const mine = blocked('NO_INDEPENDENT_APPROVER', { ...work, independentApproverCount: 0, requesterUserId: 'onayci-1', canCancel: true });
    vi.mocked(officeApprovalApi.getInbox).mockResolvedValue([mine]);
    vi.mocked(officeApprovalApi.getMine).mockResolvedValue([mine]);
    vi.mocked(officeApprovalApi.getDetail).mockResolvedValue({ ...mine, savedIntent: {} } as never);
    render(<OfficeApprovalsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Taleplerim' }));
    fireEvent.click(await screen.findByText('Uygun bağımsız onaycı yok'));
    const drawer = await screen.findByRole('dialog', { name: 'Onay talebi detayı' });
    await within(drawer).findByRole('button', { name: 'Talebi Geri Çek' });
    for (const text of [TEK.title, TEK.reason, TEK.solution]) expect(screen.getAllByText(text)).toHaveLength(2);
    for (const name of ['Onayla', 'Reddet', 'Revizyon İste', 'Değiştirerek Onayla']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it.each(WORKS)('İKİ KİŞİLİK BÜRO — %s: ikinci onaycı karar düğmelerini görür; "onaycı yok" yazmaz', async (_label, work) => {
    const row = { ...ROW, ...work, independentApproverCount: 1, canDecide: true };
    vi.mocked(officeApprovalApi.getInbox).mockResolvedValue([row]);
    vi.mocked(officeApprovalApi.getDetail).mockResolvedValue({ ...row, savedIntent: {} } as never);
    render(<OfficeApprovalsPage />);
    fireEvent.click(await screen.findByText('Uygun bağımsız onaycı sayısı 1'));
    const drawer = await screen.findByRole('dialog', { name: 'Onay talebi detayı' });
    for (const name of ['Onayla', 'Reddet', 'Revizyon İste']) expect(await within(drawer).findByRole('button', { name })).toBeEnabled();
    expect(screen.queryByTestId('approval-blocked-notice')).toBeNull();
    expect(screen.queryByText(TEK.title)).toBeNull();
  });

  it('çözümde yazan yerler gerçek ekran adlarıdır', () => {
    const office = readFileSync(resolvePath(__dirname, '../../../app/(dashboard)/settings/office/page.tsx'), 'utf8');
    const binding = readFileSync(resolvePath(__dirname, '../../settings/account-card-link-card.tsx'), 'utf8');
    expect(TEK.solution).toContain('"' + OFFICE_DELEGATE_LABEL + '"');
    expect(TEK.solution).toContain('"Ortak Avukat" tipini');
    expect(office).toMatch(/value: 'PARTNER', label: 'Ortak Avukat'/);
    expect(office).toContain('>Avukatlar</span>');
    expect(office).toContain('<label>TCKN</label>');
    expect(binding).toContain('title: "Giriş Hesabı Bağlama"');
  });

  it('Y-8 — dosyayı gören onaycı yoksa: talep sahibi ayrı nedeni ve çözümü görür, geri çekebilir; çözümdeki yerler gerçek ekran adlarıdır', async () => {
    const Y8 = APPROVAL_BLOCKED_TEXT.NO_APPROVER_WITH_CASE_ACCESS;
    const mine = blocked('NO_APPROVER_WITH_CASE_ACCESS', { independentApproverCount: 0, requesterUserId: 'onayci-1', canCancel: true });
    vi.mocked(officeApprovalApi.getInbox).mockResolvedValue([]);
    vi.mocked(officeApprovalApi.getMine).mockResolvedValue([mine]);
    vi.mocked(officeApprovalApi.getDetail).mockResolvedValue({ ...mine, savedIntent: {} } as never);
    render(<OfficeApprovalsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Taleplerim' }));
    fireEvent.click(await screen.findByText(Y8.title));
    const drawer = await screen.findByRole('dialog', { name: 'Onay talebi detayı' });
    await within(drawer).findByRole('button', { name: 'Talebi Geri Çek' });
    for (const text of [Y8.reason, Y8.solution]) expect(within(drawer).getByText(text)).toBeInTheDocument();
    for (const name of ['Onayla', 'Reddet', 'Revizyon İste']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByText(TEK.title)).toBeNull();

    const permission = readFileSync(resolvePath(__dirname, '../../settings/work-scope-permission-card.tsx'), 'utf8');
    const caseDetail = readFileSync(resolvePath(__dirname, '../../../app/(dashboard)/cases/[id]/page.tsx'), 'utf8');
    expect(permission).toContain('Büro Geneli Görünüm İzinleri');
    expect(permission).toContain('key: "office.cases.view_all", label: "Dosyalar"');
    expect(caseDetail).toContain('>Dosya Ekibi</span>');
    for (const place of ['"Dosya Ekibi"', '"Büro Geneli Görünüm İzinleri"', '"Dosyalar"']) expect(Y8.solution).toContain(place);
  });

  it('R06b — tutarları gören onaycı yoksa neden ve çözüm ayrı yazar; çözümdeki izin adı gerçek ekran adıdır', () => {
    const { title, reason, solution } = APPROVAL_BLOCKED_TEXT.NO_APPROVER_WITH_EXPENSE_ACCESS;
    render(<ApproverAvailability request={blocked('NO_APPROVER_WITH_EXPENSE_ACCESS', { independentApproverCount: 0, canCancel: true })} />);
    for (const text of [title, reason, solution]) expect(screen.getByText(text)).toBeInTheDocument();
    const permission = readFileSync(resolvePath(__dirname, '../../settings/work-scope-permission-card.tsx'), 'utf8');
    expect(permission).toContain('key: "office.expenses.view_all", label: "Masraflar"');
    expect(solution).toContain('"Masraflar"');
  });

  it('Soru 17 — müvekkil mali bilgisini gören onaycı yoksa neden ve çözüm yazar; çözümdeki bölüm gerçek ekran adıdır', () => {
    const { title, reason, solution } = APPROVAL_BLOCKED_TEXT.NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS;
    render(<ApproverAvailability request={blocked('NO_APPROVER_WITH_CLIENT_FINANCE_ACCESS', { independentApproverCount: 0, canCancel: true })} />);
    for (const text of [title, reason, solution]) expect(screen.getByText(text)).toBeInTheDocument();
    const section = readFileSync(resolvePath(__dirname, '../../settings/client-finance-permissions.tsx'), 'utf8');
    expect(section).toContain('>Müvekkil Mali Bilgileri</div>');
    expect(solution).toContain('"Müvekkil Mali Bilgileri"');
  });

  it('Y-8 — talebin dosyası bulunamıyorsa: talep sahibi geri çekmesi gerektiğini görür; onaycı ekleme ya da izin önerilmez', () => {
    const { reason, solution } = APPROVAL_BLOCKED_TEXT.APPROVAL_CASE_NOT_FOUND;
    render(<ApproverAvailability request={blocked('APPROVAL_CASE_NOT_FOUND', { canCancel: true })} />);
    for (const text of [reason, solution]) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(APPROVAL_BLOCKED_TEXT.NO_APPROVER_WITH_CASE_ACCESS.solution)).toBeNull();
  });

  it('sunucu neden yazmadıysa (ör. müvekkile ödemenin kendi kuralı) yalnız "onaycı yok" görünür; neden uydurulmaz', () => {
    render(<ApproverAvailability request={{ ...ROW, actionCode: 'CLIENT_PAYOUT_POST', independentApproverCount: 0 }} />);
    expect(screen.getByText('Uygun bağımsız onaycı yok')).toBeInTheDocument();
    expect(screen.queryByText(TEK.reason)).toBeNull();
    expect(screen.queryByText(TEK.solution)).toBeNull();
  });
});

describe('karara kapalı onay talebi — neden ve çözüm', () => {
  it('Onay Kutusu satırında ve ayrıntıda neden ile yapılacak iş yazar; karar düğmesi ve "alınamadı" çıkmaz', async () => {
    const row = blocked('REQUESTER_IDENTITY_UNPROVEN');
    vi.mocked(officeApprovalApi.getInbox).mockResolvedValue([row]);
    vi.mocked(officeApprovalApi.getDetail).mockResolvedValue({ ...row, savedIntent: { status: 'HITAM' } } as never);
    render(<OfficeApprovalsPage />);

    fireEvent.click(await screen.findByText('Talep karara kapalı'));
    const drawer = await screen.findByRole('dialog', { name: 'Onay talebi detayı' });
    await within(drawer).findByText('Talep karara kapalı');
    for (const text of ['Talep karara kapalı', KIMLIK.reason, KIMLIK.solution]) expect(screen.getAllByText(text)).toHaveLength(2);
    expect(KIMLIK.solution).toMatch(/Büro Ayarları.*giriş hesabını.*TCKN/);
    expect(screen.queryByText('Bağımsız onaycı sayısı alınamadı')).toBeNull();
    for (const name of ['Onayla', 'Reddet', 'Revizyon İste', 'Değiştirerek Onayla']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('talep sahibi "Taleplerim"de nedeni görür ve talebini geri çekebilir', async () => {
    const mine = blocked('EXPENSE_NOT_FOUND', { requesterUserId: 'onayci-1', canCancel: true, actionCode: 'EXPENSE_REQUEST_SEND', targetType: 'ExpenseRequest' });
    vi.mocked(officeApprovalApi.getInbox).mockResolvedValue([]);
    vi.mocked(officeApprovalApi.getMine).mockResolvedValue([mine]);
    vi.mocked(officeApprovalApi.getDetail).mockResolvedValue({ ...mine, savedIntent: {} } as never);
    render(<OfficeApprovalsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Taleplerim' }));
    fireEvent.click(await screen.findByText('Talebin bağlı olduğu masraf bulunamıyor.'));
    await waitFor(() => expect(screen.getAllByText(APPROVAL_BLOCKED_TEXT.EXPENSE_NOT_FOUND.solution)).toHaveLength(2));
    expect(await screen.findByRole('button', { name: 'Talebi Geri Çek' })).toBeEnabled();
  });

  it('karara açık, sayısı bilinmeyen ya da kodu tanınmayan talepte neden uydurulmaz', () => {
    const { rerender } = render(<ApproverAvailability request={{ ...ROW, independentApproverCount: 2 }} />);
    expect(screen.getByText('Uygun bağımsız onaycı sayısı 2')).toBeInTheDocument();
    for (const request of [ROW, blocked('BILINMEYEN_KOD')]) {
      rerender(<ApproverAvailability request={request} />);
      expect(screen.getByText('Bağımsız onaycı sayısı alınamadı')).toBeInTheDocument();
      expect(screen.queryByText('Talep karara kapalı')).toBeNull();
    }
    // Karara bağlanmış talepte eski neden gösterilmez.
    rerender(<ApproverAvailability request={{ ...blocked('REQUESTER_IDENTITY_UNPROVEN'), status: 'APPROVED' }} />);
    expect(screen.queryByText('Talep karara kapalı')).toBeNull();
  });

  it('kodlar ve metinler sunucudaki tabloyla birebir aynıdır', () => {
    const source = readFileSync(
      resolvePath(__dirname, '../../../../../api/src/modules/office-approval/office-approval-blocked-reason.ts'), 'utf8',
    );
    const table = [...source.matchAll(/^ {2}([A-Z_]+): \{\n {4}title: '(.*)',\n {4}reason: '(.*)',\n {4}solution: '(.*)',\n {2}\},$/gm)]
      .map(([, code, title, reason, solution]) => [code, { title, reason, solution }]);
    expect(table.length).toBeGreaterThan(0);
    expect(Object.fromEntries(table)).toEqual(APPROVAL_BLOCKED_TEXT);
  });
});
