import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CaseDebtReport } from '../CaseDebtReport';
import { reportCaseStatusLabel, reportRateText } from '../report-interest-display';
import { api } from '@/lib/api';

/** D09-7: kapak raporunda ortalama oran gerçek oran gibi görünmez; sıfat ve durum kod olarak yazılmaz. Değerler sentetiktir. */
vi.mock('@/lib/api', () => ({ api: { get: vi.fn() } }));

const report = (claim: object, role = 'MUSETEREK_BORCLU') => ({
  caseInfo: { id: 'd1', fileNumber: 'SENTETIK-1', clientName: 'Sentetik', status: 'MUVEKKILE_IADE', openDate: '2026-01-01' },
  debtors: [{ id: 'b1', name: 'Sentetik Borçlu', role }],
  claimDetails: { principalAmount: 777.43, currency: 'TRY', interestAmount: 10, interestType: 'LEGAL_3095', interestEndDate: '2026-02-01', expenseAmount: 0, feeAmount: 0, attorneyFeeAmount: 0, otherAmount: 0, totalClaim: 787.43, ...claim },
  collectionDetails: { totalCollected: 0, collectionCount: 0, byType: {} },
  balance: { remainingDebt: 787.43, remainingPrincipal: 777.43, remainingInterest: 10, remainingExpense: 0, remainingFee: 0, remainingAttorneyFee: 0 },
  calculationDate: '2026-02-01', generatedAt: '2026-02-01',
});
const open = async (body: object) => {
  vi.mocked(api.get).mockImplementation((async (url: string) => (url.startsWith('/reports/case-debt/') ? { data: { data: body } } : new Promise(() => undefined))) as never);
  render(<CaseDebtReport />);
  fireEvent.change(screen.getByLabelText('Dosya numarası'), { target: { value: 'd1' } });
  fireEvent.click(screen.getByRole('button', { name: /Hesapla/ }));
  await screen.findByText('SENTETIK-1');
  return document.body.textContent ?? '';
};

beforeEach(() => {
  vi.mocked(api.get).mockReset();
});

describe('kapak raporu', () => {
  it('oran dönem içinde değiştiyse dönem oranları yazılır, ortalama tek oran gibi gösterilmez', async () => {
    const text = await open(report({ interestRate: 28.69, interestRates: [24, 31] }));
    expect(text).toContain('%24, %31 kalem ve dönemlere göre');
    expect(text).not.toMatch(/28[.,]69/);
  });

  it('borçlunun sıfatı ve dosyanın durumu Türkçe yazılır', async () => {
    const text = await open(report({ interestRate: 24, interestRates: [24] }));
    expect(text).toContain('Sentetik Borçlu (Müşterek Borçlu)');
    expect(text).toContain('Müvekkile İade');
    expect(text).not.toMatch(/[A-Z]{3,}_[A-Z]{3,}/);
  });

  it('tanınmayan sıfat ham kod göstermez', async () => {
    expect(await open(report({}, 'YENI_SIFAT'))).not.toContain('YENI_SIFAT');
  });
});

it('oran metni: tek oran, çok oran ve eski sunucu yanıtı', () => {
  expect(reportRateText([24], 24)).toBe('%24');
  expect(reportRateText([9, 24, 31.5, 12, 48], 20)).toBe('%9 ile %48 arasında, kalem ve dönemlere göre');
  expect(reportRateText(undefined, 28.69)).toBe('ortalama %28,69');
  expect(reportRateText([], undefined)).toBeNull();
  expect(reportCaseStatusLabel('YENI_DURUM')).toBe('Tanımsız durum');
});
