import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { turkeyToday } from '@/common/turkey-calendar';
import { postageAmountOn } from '@/modules/tariff/postage-on';
import { TariffService } from '@/modules/tariff/tariff.service';
import { Decimal } from '@prisma/client/runtime/library';
import type { Tariff } from '@shared/types';

export interface CaseData {
  principalAmount: number;
  interestAmount?: number;
  caseType: string; // ILAMSIZ, ILAMLI, KAMBIYO, KIRA, TAHLIYE, REHIN, IFLAS
  debtorCount?: number;
  /** Takip günü (YYYY-MM-DD): açılış harçları bu günün yılının tarifesindendir. Verilmezse bugün. */
  takipTarihi?: string;
  currency?: string;
}

export interface ExpenseItemCalculation {
  itemCode: string;
  label: string;
  suggestedAmount: number;
  calcParams?: Record<string, any>;
}

/** Tarifede olmayan kalem için ret kodu; hiçbir talep yazılmaz. */
export const TARIFF_ITEM_MISSING = 'TARIFF_ITEM_MISSING';

// Masraf Seti Şablonları
export const EXPENSE_SET_TEMPLATES = {
  OPENING: {
    code: 'OPENING',
    name: 'Takip Açılış Masrafları',
    items: [
      { code: 'BASVURMA_HARCI', label: 'Başvurma Harcı', calculator: 'calculateBasvurmaHarci' },
      { code: 'PESIN_HARC', label: 'Peşin Harç', calculator: 'calculatePesinHarc' },
      { code: 'VEKALET_HARCI', label: 'Vekalet Harcı', calculator: 'calculateVekaletHarci' },
      { code: 'TEBLIGAT_GIDERI', label: 'Tebligat Gideri', calculator: 'calculateTebligatGideri', params: { count: 1 } },
      { code: 'DOSYA_GIDERI', label: 'Dosya Gideri', calculator: 'calculateDosyaGideri' },
      { code: 'VEKALET_PULU', label: 'Vekalet Pulu', calculator: 'calculateVekaletPulu' },
    ],
    gateType: 'BLOCKING',
  },
  RE_NOTIFICATION: {
    code: 'RE_NOTIFICATION',
    name: 'Yeniden Tebligat Masrafları',
    items: [
      { code: 'YENIDEN_TEBLIGAT', label: 'Yeniden Tebligat Gideri', calculator: 'calculateTebligatGideri', params: { count: 1 } },
    ],
    gateType: 'BLOCKING',
  },
  SEIZURE: {
    code: 'SEIZURE',
    name: 'Haciz Masrafları',
    items: [
      { code: 'HACIZ_HARCI', label: 'Haciz Harcı', calculator: 'calculateHacizHarci' },
      { code: 'HACIZ_YOLLUK', label: 'Haciz Yolluk', calculator: 'calculateHacizYolluk' },
    ],
    gateType: 'BLOCKING',
  },
  SALE: {
    code: 'SALE',
    name: 'Satış Masrafları',
    items: [
      { code: 'ILAN_GIDERI', label: 'İlan Gideri', calculator: 'calculateIlanGideri' },
      { code: 'SATIS_HARCI', label: 'Satış Harcı', calculator: 'calculateSatisHarci' },
    ],
    gateType: 'BLOCKING',
  },
} as const;

/** Açılış masrafı hesaplanabilen takip türleri (`fee-profiles.yaml` ile aynı küme). */
const OPENING_CASE_TYPES = ['ILAMSIZ', 'ILAMLI', 'KAMBIYO', 'KIRA', 'TAHLIYE', 'REHIN', 'IFLAS'];

@Injectable()
export class ExpenseCalculatorService {
  private readonly logger = new Logger(ExpenseCalculatorService.name);

  constructor(private tariffService: TariffService) {}

  /**
   * Günün yılının tarifesi. Yoksa ret: başka yılın ya da koddaki sabit bir tutar yerine geçmez (S42).
   *
   * <remarks>Çağrıldığı yerler: bu sınıfın kalem hesapları (aşağıda)</remarks>
   */
  private tariffOn(day: string): Tariff {
    const year = Number(day.slice(0, 4));
    const tariff = day.slice(0, 4) === turkeyToday().slice(0, 4) ? this.tariffService.getActiveSharedTariff() : this.tariffService.getTariff(year);
    if (!tariff) throw this.missing(`${year} yılı harç ve masraf tarifesi kayıtlı değil`);
    return tariff;
  }

  private missing(reason: string): ConflictException {
    return new ConflictException({
      code: TARIFF_ITEM_MISSING,
      message: `${reason}; masraf hesaplanamadı ve talep oluşturulmadı. Yönetici tarifeyi tamamlamalı ya da masrafı elle girmelisiniz.`,
    });
  }

  private amountOf(fee: { amount?: number | null } | undefined, label: string): Decimal {
    if (typeof fee?.amount !== 'number') throw this.missing(`Tarifede "${label}" tutarı yok`);
    return new Decimal(fee.amount);
  }

  /**
   * Başvurma Harcı hesapla (sabit tutar)
   */
  calculateBasvurmaHarci(_principalAmount: number, day: string = turkeyToday()): Decimal {
    return this.amountOf(this.tariffOn(day).fixedFees?.application_fee, 'Başvurma Harcı');
  }

  /**
   * Peşin Harç hesapla (binde 5). Asgari tutarı yoktur; ilama dayanan takipte alınmaz (492 s. Kanun m.29).
   */
  calculatePesinHarc(principalAmount: number, interestAmount: number = 0, caseType: string = 'ILAMSIZ', day: string = turkeyToday()): Decimal {
    if (caseType === 'ILAMLI') return new Decimal(0);
    const rate = this.tariffOn(day).rateFees?.[caseType === 'KAMBIYO' ? 'kambiyo_pesin_harc' : 'ilamsiz_pesin_harc']?.rate;
    if (typeof rate !== 'number') throw this.missing('Tarifede "Peşin Harç" oranı yok');
    return new Decimal(principalAmount).plus(interestAmount).times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  /**
   * Vekalet Harcı hesapla (sabit tutar)
   */
  calculateVekaletHarci(day: string = turkeyToday()): Decimal {
    return this.amountOf(this.tariffOn(day).fixedFees?.poa_copy_fee, 'Vekalet Harcı');
  }

  /**
   * Tebligat Gideri hesapla (adet bazlı). Tebligat henüz çıkarılmadığı için bugünün ücreti alınır.
   */
  calculateTebligatGideri(count: number = 1, type: 'NORMAL' | 'UETS' | 'FAST' = 'NORMAL'): Decimal {
    const today = turkeyToday();
    const postage = this.tariffOn(today).postage?.[type];
    const amount = postageAmountOn(postage, today);
    if (postage?.amount != null && amount === null) throw this.missing('Bugün için tebligat ücreti kayıtlı değil');
    return this.amountOf(postage && { ...postage, amount }, 'Tebligat Gideri').times(count);
  }

  /**
   * Dosya Gideri hesapla (sabit tutar; büro tahmini)
   */
  calculateDosyaGideri(day: string = turkeyToday()): Decimal {
    return this.amountOf(this.tariffOn(day).fixedFees?.file_expense, 'Dosya Gideri');
  }

  /**
   * Vekalet Pulu hesapla (sabit tutar)
   */
  calculateVekaletPulu(day: string = turkeyToday()): Decimal {
    return this.amountOf(this.tariffOn(day).fixedFees?.bar_stamp_fee, 'Vekalet Pulu');
  }

  /**
   * Haciz Harcı (maktu): daire dışında memur eliyle yapılan her işlem için; alacağın tutarına bağlı değildir.
   */
  calculateHacizHarci(): Decimal {
    return this.amountOf(this.tariffOn(turkeyToday()).seizureFees?.haciz_harci, 'Haciz Harcı');
  }

  /**
   * Haciz Yolluk hesapla (sabit tutar; büro tahmini)
   */
  calculateHacizYolluk(): Decimal {
    return this.amountOf(this.tariffOn(turkeyToday()).seizureFees?.haciz_yolluk, 'Haciz Yolluk');
  }

  /**
   * İlan Gideri hesapla (sabit tutar; büro tahmini)
   */
  calculateIlanGideri(): Decimal {
    return this.amountOf(this.tariffOn(turkeyToday()).saleFees?.ilan_gideri, 'İlan Gideri');
  }

  /**
   * Satış Harcı (maktu). Satış bedelinden alınan tahsil harcı ayrıdır; bu kaleme girmez.
   */
  calculateSatisHarci(): Decimal {
    return this.amountOf(this.tariffOn(turkeyToday()).saleFees?.satis_harci, 'Satış Harcı');
  }

  /**
   * Açılış masrafları hesapla (6 kalem; ilama dayanan takipte peşin harç yoktur, 5 kalem).
   *
   * <remarks>Çağrıldığı yerler: ExpenseRequestService.createOpeningExpenseSet(), POST /expense-requests/calculate-preview</remarks>
   */
  calculateOpeningExpenses(caseData: CaseData): ExpenseItemCalculation[] {
    if (!OPENING_CASE_TYPES.includes(caseData.caseType)) throw this.missing('Bu takip türü için masraf profili tanımlı değil');
    const template = EXPENSE_SET_TEMPLATES.OPENING;
    const day = caseData.takipTarihi ?? turkeyToday();
    const items: ExpenseItemCalculation[] = [];

    for (const item of template.items) {
      let amount: Decimal;
      let calcParams: Record<string, any> = {};

      switch (item.calculator) {
        case 'calculateBasvurmaHarci':
          amount = this.calculateBasvurmaHarci(caseData.principalAmount, day);
          calcParams = { principalAmount: caseData.principalAmount };
          break;
        case 'calculatePesinHarc':
          amount = this.calculatePesinHarc(caseData.principalAmount, caseData.interestAmount || 0, caseData.caseType, day);
          calcParams = { principalAmount: caseData.principalAmount, interestAmount: caseData.interestAmount || 0 };
          break;
        case 'calculateVekaletHarci':
          amount = this.calculateVekaletHarci(day);
          break;
        case 'calculateTebligatGideri':
          const count = caseData.debtorCount || item.params?.count || 1;
          amount = this.calculateTebligatGideri(count);
          calcParams = { count };
          break;
        case 'calculateDosyaGideri':
          amount = this.calculateDosyaGideri(day);
          break;
        case 'calculateVekaletPulu':
          amount = this.calculateVekaletPulu(day);
          break;
        default:
          amount = new Decimal(0);
      }

      if (item.code === 'PESIN_HARC' && caseData.caseType === 'ILAMLI') continue;

      items.push({
        itemCode: item.code,
        label: item.label,
        suggestedAmount: amount.toNumber(),
        calcParams,
      });
    }

    return items;
  }

  /**
   * Aşama bazlı masraflar hesapla
   */
  calculateStageExpenses(stageCode: string, caseData: CaseData): ExpenseItemCalculation[] {
    const template = EXPENSE_SET_TEMPLATES[stageCode as keyof typeof EXPENSE_SET_TEMPLATES];
    if (!template) {
      this.logger.warn(`Unknown stage code: ${stageCode}`);
      return [];
    }

    const items: ExpenseItemCalculation[] = [];

    for (const item of template.items) {
      let amount: Decimal;
      let calcParams: Record<string, any> = {};

      switch (item.calculator) {
        case 'calculateTebligatGideri':
          const count = item.params?.count || 1;
          amount = this.calculateTebligatGideri(count);
          calcParams = { count };
          break;
        case 'calculateHacizHarci':
          amount = this.calculateHacizHarci();
          break;
        case 'calculateHacizYolluk':
          amount = this.calculateHacizYolluk();
          break;
        case 'calculateIlanGideri':
          amount = this.calculateIlanGideri();
          break;
        case 'calculateSatisHarci':
          amount = this.calculateSatisHarci();
          break;
        default:
          amount = new Decimal(0);
      }

      items.push({
        itemCode: item.code,
        label: item.label,
        suggestedAmount: amount.toNumber(),
        calcParams,
      });
    }

    return items;
  }

  /**
   * Toplam masraf hesapla
   */
  calculateTotal(items: ExpenseItemCalculation[]): number {
    return items.reduce((sum, item) => sum.plus(item.suggestedAmount), new Decimal(0)).toNumber();
  }

  /**
   * Masraf seti şablonunu getir
   */
  getTemplate(stageCode: string) {
    return EXPENSE_SET_TEMPLATES[stageCode as keyof typeof EXPENSE_SET_TEMPLATES] || null;
  }

  /**
   * Tüm şablonları getir
   */
  getAllTemplates() {
    return EXPENSE_SET_TEMPLATES;
  }
}
