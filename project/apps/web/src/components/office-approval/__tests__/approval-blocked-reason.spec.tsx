import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// FINAL R03 / B03-b — kimliği kanıtsız talep edenin talebi karara kapalıdır; askıda kaldığı ve ne yapılacağı ekranda yazar.
vi.mock('@/lib/api/office-approval', () => ({
  officeApprovalApi: {
    getInbox: vi.fn(), getMine: vi.fn(), getDetail: vi.fn(), approve: vi.fn(), reject: vi.fn(),
    requestRevision: vi.fn(), approveWithChanges: vi.fn(), cancel: vi.fn(),
  },
}));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'onayci-1' } }) }));
import { officeApprovalApi } from '@/lib/api/office-approval';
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
