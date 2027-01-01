import { buildMinimumRecoveryDue } from '../../case/minimum-recovery-claim';
import { interestDay } from '../../template-engine/takip-talebi-interest-parity';
import { readAccruedInterest } from '../orchestration/accrued-interest-coverage';

/** Saatli eski kayıtta gün Türkiye takvimindedir (N-1): 31.12.2026 21:30 UTC, 01.01.2027 günüdür. Veri sentetiktir. */
const SAATLI = new Date('2026-12-31T21:30:00.000Z');

describe('saatli kayıtta Türkiye günü', () => {
  it('belge ile UYAP satırının karşılaştırdığı gün', () => {
    expect([interestDay(SAATLI), interestDay(new Date('2027-01-01')), interestDay(null)]).toEqual(['2027-01-01', '2027-01-01', null]);
  });

  it('asgari giderimin yılı ve günü faizin Türkiye günündeki başlangıcından okunur', () => {
    const alacak = {
      id: 'k1', status: 'ACTIVE', itemType: 'PRINCIPAL', currency: 'TRY', interestTypeCode: 'TTK_1530', interestStartDate: SAATLI,
      ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2026-12-31', sourceReference: 'Sentetik fatura' },
    } as never;
    const onayli = { amount: 777.43, sourceRef: 'Sentetik kaynak' };
    expect(buildMinimumRecoveryDue(alacak, 2027, onayli, '2027-02-01').dueDate).toBe('2027-01-01');
    expect(() => buildMinimumRecoveryDue(alacak, 2026, onayli, '2027-02-01')).toThrow(/yıl/);
  });

  it('faizi ödeme gününde başlayan alacakta ödeme gününe kadar faiz yoktur; hesap motoru çağrılmaz', async () => {
    const computeCaseBalance = jest.fn().mockRejectedValue(new Error('çağrılmamalı'));
    const db = {
      claimItem: { findMany: async () => [{ itemType: 'PRINCIPAL', status: 'ACTIVE', amount: 777.43, demandedAmount: 777.43, interestAccrualStatus: 'ACCRUES', interestStartDate: SAATLI, currency: 'TRY' }] },
      case: { findFirst: async () => null, findUnique: async () => null },
    };
    const sonuc = await readAccruedInterest({ computeCaseBalance } as never, db as never, { tenantId: 't', caseId: 'c', day: '2027-01-01' });
    expect(sonuc).toMatchObject({ resolved: true, accruedCents: 0n });
    expect(computeCaseBalance).not.toHaveBeenCalled();
  });
});
