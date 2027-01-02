import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ClientsPage from '@/app/(dashboard)/clients/page';
import { ActivityFeed } from '@/components/dashboard/activity-feed';
import { caseExpenseRefusalText } from '@/components/client-accounting/read-refusal';
import { OFFICE_APPROVAL_DENIED } from '@/components/office-approval/status-labels';
import { api } from '@/lib/api';
import { auditActionLabel, auditDescription, auditEntityLabel } from '@/lib/audit-labels';
import { financialStatementNoteLabel, financialStatementSourceLabel, financialStatementWarningLabel } from '@/lib/api/financial-statement';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'USER' } }) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const RAW = /[A-Z]{3,}_|[a-z]+-derived|Statement projection|Legal ledger/;

describe('ham kod ve İngilizce metin ekrana çıkmaz', () => {
  it('denetim eylemi ve varlığı Türkçedir; iki yazım aynı ada gider; bilinmeyen kod ham yazılmaz', () => {
    expect(auditActionLabel('COLLECTION_VOID_EXECUTED')).toBe('Tahsilat iptal edildi');
    expect(auditActionLabel('PERMISSION_WOULD_DENY')).toBe('Yetki uyarısı (işlem engellenmedi)');
    expect([auditEntityLabel('Case'), auditEntityLabel('CASE')]).toEqual(['Takip', 'Takip']);
    expect([auditActionLabel('BILINMEYEN_KOD'), auditEntityLabel('constructor')]).toEqual(['Diğer işlem', 'Diğer kayıt']);
    expect([auditActionLabel('CLAIM_ITEM_SYSTEM_CREATED'), auditDescription('ClaimItem lifecycle continuity audit'), auditDescription('Dekont yüklendi')]).toEqual(['Alacak kalemi sistemce eklendi', null, 'Dekont yüklendi']);
  });

  it('tarife işlemleri "Diğer işlem" değil kendi adıyla görünür', () => {
    expect(['TARIFF_CREATE', 'TARIFF_UPDATE', 'TARIFF_IMPORT', 'TARIFF_RETIRE'].map(auditActionLabel)).toEqual(['Tarife eklendi', 'Tarife güncellendi', 'Tarife içe aktarıldı', 'Tarife yürürlükten kaldırıldı']);
    expect(auditEntityLabel('TARIFF')).toBe('Tarife');
  });

  it('pano aktivite satırı kod değil ad gösterir', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: { logs: [{ id: 'k1', action: 'OFFICE_APPROVAL_REQUESTED', entityType: 'OFFICE_APPROVAL', createdAt: '2026-12-01T10:00:00.000Z' }] } } as never);
    render(<ActivityFeed />);
    expect(await screen.findByText('Onay istendi - Onay talebi')).toBeInTheDocument();
  });

  it('muhasebe defterinin kaynak, not ve uyarı metinleri Türkçedir', () => {
    expect(financialStatementSourceLabel({ sourceType: 'COLLECTION_DISPOSITION_LINE', sourceAction: 'posted' })).toBe('Tahsilat dağıtımı');
    expect(financialStatementSourceLabel({ sourceType: 'CLIENT_PAYOUT', sourceAction: 'refunded' })).toBe('Müvekkile ödeme (iade)');
    expect(financialStatementNoteLabel('Journal-derived client payable movement')).toBe('—');
    expect(financialStatementNoteLabel('Sentetik not')).toBe('Sentetik not');
    for (const code of ['TRIAL_BALANCE_REQUIRED', 'DIMENSION_SCOPED_EVIDENCE', 'NO_FX_CONVERSION', 'LEGAL_LEDGER_COMPARISON_NOT_AUTHORITATIVE', 'YENI_KOD']) {
      expect(financialStatementWarningLabel(code)).not.toMatch(RAW);
    }
  });
});

describe('ret ve boş liste nedenini söyler', () => {
  it('dosyanın masrafı 404 ise neden ve başvurulacak yer yazar; başka hatada eski metin kalır', () => {
    expect(caseExpenseRefusalText({ status: 404, body: { message: 'Takip bulunamadı' } })).toMatch(/size açık değil.*büro yöneticisine/);
    expect(caseExpenseRefusalText(new TypeError('ağ'))).toBe('Yüklenemedi.');
  });

  it('onay talebi reddi nedeni ve kime başvurulacağını söyler', () => {
    expect(OFFICE_APPROVAL_DENIED).toMatch(/^Yetkiniz yok\. .*onay yetkisi olanlar.*büro yöneticisine/);
  });

  it('boş müvekkil listesi kapsamı söyler: büroda hiç müvekkil yokmuş gibi okunmaz', async () => {
    vi.spyOn(api, 'getClients').mockResolvedValue({ data: [] } as never);
    render(<ClientsPage />);
    expect(await screen.findByText('Görevli olduğunuz dosyalarda müvekkil yok.')).toBeInTheDocument();
    expect(screen.getByText(/yalnız görevli olduğunuz dosyaların müvekkillerini gösterir/)).toBeInTheDocument();
  });
});
