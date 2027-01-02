import { Test, TestingModule } from '@nestjs/testing';
import { ExpenseCalculatorService, CaseData, EXPENSE_SET_TEMPLATES } from './expense-calculator.service';
import { TariffService } from '@/modules/tariff/tariff.service';

// Mock TariffService.
// NOT: ExpenseCalculatorService artık getActiveSharedTariff() çağırıp camelCase okuyor
// (fixedFees/rateFees/seizureFees/saleFees).
// Eski getActiveTariff mock'u (snake_case) servisin camelCase okumalarıyla eşleşmiyordu → eklendi.
const sharedTariff = {
  fixedFees: {
    application_fee: { amount: 738.50 },
    poa_copy_fee: { amount: 105.00 },
    bar_stamp_fee: { amount: 165.60 },
    file_expense: { amount: 50.00 },
  },
  rateFees: {
    ilamsiz_pesin_harc: { rate: 0.005, minAmount: 120 }, // eski metindeki asgari tutar uygulanmaz (S42)
  },
  postage: {
    NORMAL: { amount: 252.00 },
    UETS: { amount: 18.00 },
    FAST: { amount: 504.00 },
  },
  seizureFees: {
    haciz_harci: { amount: 1718.80 },
    haciz_yolluk: { amount: 350.00 },
  },
  saleFees: {
    ilan_gideri: { amount: 2500.00 },
    satis_harci: { amount: 1718.80 },
  },
};
const mockTariffService = {
  getActiveSharedTariff: jest.fn().mockReturnValue(sharedTariff),
  getActiveTariff: jest.fn().mockReturnValue(sharedTariff),
};

describe('ExpenseCalculatorService', () => {
  let service: ExpenseCalculatorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseCalculatorService,
        { provide: TariffService, useValue: mockTariffService },
      ],
    }).compile();

    service = module.get<ExpenseCalculatorService>(ExpenseCalculatorService);
  });

  describe('Property 8: Tariff Calculation Correctness', () => {
    /**
     * Property: For any principal amount, the calculated Başvurma Harcı 
     * should match the fixed amount in the current tariff table.
     */
    it('should calculate Başvurma Harcı as fixed amount from tariff', () => {
      const testAmounts = [1000, 10000, 100000, 1000000, 5000000];
      
      for (const amount of testAmounts) {
        const result = service.calculateBasvurmaHarci(amount);
        expect(result.toNumber()).toBe(738.50);
      }
    });

    /**
     * Property: For any principal amount, the calculated Peşin Harç 
     * should be principal * 0.005 (no statutory minimum; 492 s. Kanun m.29).
     */
    it('should calculate Peşin Harç without a minimum threshold', () => {
      const smallAmount = service.calculatePesinHarc(10000); // 10000 * 0.005
      expect(smallAmount.toNumber()).toBe(50);

      const largeAmount = service.calculatePesinHarc(100000); // 100000 * 0.005 = 500
      expect(largeAmount.toNumber()).toBe(500);

      // With interest
      const withInterest = service.calculatePesinHarc(100000, 20000); // (100000 + 20000) * 0.005 = 600
      expect(withInterest.toNumber()).toBe(600);
    });

    /**
     * Property: Peşin Harç is exactly five per mille, rounded to kuruş; zero for judgment enforcement.
     */
    it('should return exactly five per mille', () => {
      const testAmounts = [0, 100, 1000, 5000, 10000, 20000];

      for (const amount of testAmounts) {
        expect(service.calculatePesinHarc(amount).toNumber()).toBe(amount * 0.005);
      }
      expect(service.calculatePesinHarc(777.43).toNumber()).toBe(3.89);
      expect(service.calculatePesinHarc(100000, 0, 'ILAMLI').toNumber()).toBe(0);
    });

    /**
     * Property: Tebligat Gideri should scale linearly with count.
     */
    it('should calculate Tebligat Gideri linearly with count', () => {
      const unitPrice = 252.00;
      
      for (let count = 1; count <= 5; count++) {
        const result = service.calculateTebligatGideri(count);
        expect(result.toNumber()).toBe(unitPrice * count);
      }
    });

    /**
     * Property: Fixed fees should always return the same value.
     */
    it('should return consistent fixed fees', () => {
      expect(service.calculateVekaletHarci().toNumber()).toBe(105.00);
      expect(service.calculateDosyaGideri().toNumber()).toBe(50.00);
      expect(service.calculateVekaletPulu().toNumber()).toBe(165.60);
      expect(service.calculateHacizYolluk().toNumber()).toBe(350.00);
      expect(service.calculateIlanGideri().toNumber()).toBe(2500.00);
    });

    /**
     * Property: Haciz Harcı is a fixed fee per act ((1) sayılı tarife B/III), independent of the claim.
     */
    it('should return the fixed Haciz Harcı', () => {
      expect(service.calculateHacizHarci().toNumber()).toBe(1718.8);
    });

    /**
     * Property: Satış Harcı is a fixed fee; the collection fee on the sale price is separate.
     */
    it('should return the fixed Satış Harcı', () => {
      expect(service.calculateSatisHarci().toNumber()).toBe(1718.8);
    });

    it.each([
      ['tarife yok', null],
      ['eski metin: haciz harcı oranlı, tutarsız', { ...sharedTariff, seizureFees: { haciz_harci: {}, haciz_yolluk: { amount: 350 } } }],
    ])('%s: haciz seti reddedilir, koddan tutar konmaz', (_ad, tariff) => {
      mockTariffService.getActiveSharedTariff.mockReturnValueOnce(tariff);
      expect(() => service.calculateStageExpenses('SEIZURE', { principalAmount: 1000, caseType: 'ILAMSIZ' })).toThrow('hesaplanamadı');
    });

    it('bugün yürürlükte olmayan tebligat ücreti kullanılmaz', () => {
      mockTariffService.getActiveSharedTariff.mockReturnValueOnce({ ...sharedTariff, postage: { NORMAL: { amount: 300, effectiveFrom: '9999-01-01' } } });
      expect(() => service.calculateTebligatGideri(1)).toThrow('tebligat ücreti kayıtlı değil');
    });

    it('yıl içinde değişen tebligat ücretinde bugünün dönemi kullanılır (D05-07)', () => {
      const earlier = [{ amount: 11.11, effectiveFrom: '2000-01-01' }, { amount: 777.43, effectiveFrom: '2001-01-01' }];
      mockTariffService.getActiveSharedTariff.mockReturnValueOnce({ ...sharedTariff, postage: { NORMAL: { amount: 300, effectiveFrom: '9999-01-01', earlier } } });
      expect(service.calculateTebligatGideri(1).toNumber()).toBe(777.43);
    });

    it('masraf profili olmayan takip türü hesaplanmaz', () => {
      expect(() => service.calculateOpeningExpenses({ principalAmount: 1000, caseType: 'KAMU_ALACAGI' })).toThrow('profili tanımlı değil');
    });
  });

  describe('Opening Expenses Calculation', () => {
    /**
     * Property: Opening expenses should always contain exactly 6 items.
     */
    it('should return exactly 6 items for opening expenses', () => {
      const caseData: CaseData = {
        principalAmount: 100000,
        interestAmount: 10000,
        caseType: 'ILAMSIZ',
        debtorCount: 1,
      };

      const items = service.calculateOpeningExpenses(caseData);
      expect(items).toHaveLength(6);
    });

    /**
     * Property: All opening expense items should have positive amounts.
     */
    it('should return positive amounts for all opening expense items', () => {
      const caseData: CaseData = {
        principalAmount: 100000,
        caseType: 'ILAMSIZ',
      };

      const items = service.calculateOpeningExpenses(caseData);
      
      for (const item of items) {
        expect(item.suggestedAmount).toBeGreaterThan(0);
      }
    });

    /**
     * Property: Opening expenses should include all required item codes.
     */
    it('should include all required item codes', () => {
      const caseData: CaseData = {
        principalAmount: 100000,
        caseType: 'ILAMSIZ',
      };

      const items = service.calculateOpeningExpenses(caseData);
      const itemCodes = items.map(i => i.itemCode);

      expect(itemCodes).toContain('BASVURMA_HARCI');
      expect(itemCodes).toContain('PESIN_HARC');
      expect(itemCodes).toContain('VEKALET_HARCI');
      expect(itemCodes).toContain('TEBLIGAT_GIDERI');
      expect(itemCodes).toContain('DOSYA_GIDERI');
      expect(itemCodes).toContain('VEKALET_PULU');
    });

    /**
     * Property: Total should equal sum of all items.
     */
    it('should calculate correct total', () => {
      const caseData: CaseData = {
        principalAmount: 100000,
        caseType: 'ILAMSIZ',
      };

      const items = service.calculateOpeningExpenses(caseData);
      const calculatedTotal = service.calculateTotal(items);
      const manualTotal = items.reduce((sum, item) => sum + item.suggestedAmount, 0);

      expect(calculatedTotal).toBe(manualTotal);
    });
  });

  describe('Stage Expenses Calculation', () => {
    /**
     * Property: RE_NOTIFICATION stage should have 1 item.
     */
    it('should return 1 item for RE_NOTIFICATION stage', () => {
      const caseData: CaseData = { principalAmount: 100000, caseType: 'ILAMSIZ' };
      const items = service.calculateStageExpenses('RE_NOTIFICATION', caseData);
      expect(items).toHaveLength(1);
      expect(items[0].itemCode).toBe('YENIDEN_TEBLIGAT');
    });

    /**
     * Property: SEIZURE stage should have 2 items.
     */
    it('should return 2 items for SEIZURE stage', () => {
      const caseData: CaseData = { principalAmount: 100000, caseType: 'ILAMSIZ' };
      const items = service.calculateStageExpenses('SEIZURE', caseData);
      expect(items).toHaveLength(2);
    });

    /**
     * Property: SALE stage should have 2 items.
     */
    it('should return 2 items for SALE stage', () => {
      const caseData: CaseData = { principalAmount: 100000, caseType: 'ILAMSIZ' };
      const items = service.calculateStageExpenses('SALE', caseData);
      expect(items).toHaveLength(2);
    });

    /**
     * Property: Unknown stage should return empty array.
     */
    it('should return empty array for unknown stage', () => {
      const caseData: CaseData = { principalAmount: 100000, caseType: 'ILAMSIZ' };
      const items = service.calculateStageExpenses('UNKNOWN_STAGE', caseData);
      expect(items).toHaveLength(0);
    });
  });

  describe('Template Management', () => {
    it('should return correct template for valid stage code', () => {
      const template = service.getTemplate('OPENING');
      expect(template).toBeDefined();
      expect(template?.code).toBe('OPENING');
      expect(template?.gateType).toBe('BLOCKING');
    });

    it('should return null for invalid stage code', () => {
      const template = service.getTemplate('INVALID');
      expect(template).toBeNull();
    });

    it('should return all templates', () => {
      const templates = service.getAllTemplates();
      expect(Object.keys(templates)).toContain('OPENING');
      expect(Object.keys(templates)).toContain('RE_NOTIFICATION');
      expect(Object.keys(templates)).toContain('SEIZURE');
      expect(Object.keys(templates)).toContain('SALE');
    });
  });
});
